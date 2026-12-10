import { getMetadataStorage } from 'class-validator';
import { describe, expect, it } from 'vitest';

import { CreateUnitDto } from '#modules/units/dto/create-unit.dto.js';
import { InactivateUnitDto } from '#modules/units/dto/inactivate-unit.dto.js';
import {
  LIST_UNITS_QUERY_FIELDS,
  ListUnitsQueryDto,
} from '#modules/units/dto/list-units.query.dto.js';
import { UpdateUnitDto } from '#modules/units/dto/update-unit.dto.js';
import { type FieldError, ValidationFailedError } from '#platform/errors/domain-error.js';
import { createValidationPipe } from '#platform/errors/validation.pipe.js';

/** DTOs de unidades pelo `ValidationPipe` global real (Story 1.6 Tasks 3.5–3.8; ADR-013 C3–C5). */

const body = <T>(metatype: new () => T, value: unknown): Promise<T> =>
  createValidationPipe().transform(value, { type: 'body', metatype }) as Promise<T>;

const errorsOf = async (metatype: new () => unknown, value: unknown): Promise<string[]> => {
  const error = await body(metatype, value).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ValidationFailedError);
  return (error as ValidationFailedError).errors.map((e: FieldError) => `${e.field}:${e.code}`);
};

describe('CreateUnitDto', () => {
  it('trim de name e externalId (OQ-49)', async () => {
    await expect(body(CreateUnitDto, { name: ' Matriz ', externalId: ' A1 ' })).resolves.toEqual(
      Object.assign(new CreateUnitDto(), { name: 'Matriz', externalId: 'A1' }),
    );
  });

  it.each([
    [{}, ['name:required']],
    [{ name: '' }, ['name:length']],
    [{ name: 'x'.repeat(201) }, ['name:length']],
    [{ name: 'ok', externalId: '   ' }, ['externalId:length']],
    [{ name: 'ok', externalId: 'x'.repeat(101) }, ['externalId:length']],
    [{ name: 'ok', externalId: 'a\nb' }, ['externalId:controlCharacters']],
    [
      { name: 'ok', tenantId: '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0b' },
      ['tenantId:whitelistValidation'],
    ],
    [{ name: 'ok', status: 'inactive' }, ['status:whitelistValidation']],
    [{ name: 'ok', id: 'x' }, ['id:whitelistValidation']],
  ])('%j => %j', async (value, expected) => {
    await expect(errorsOf(CreateUnitDto, value)).resolves.toEqual(expected);
  });

  it('limites inclusivos: name 200 e externalId 100 aceitos', async () => {
    await expect(
      body(CreateUnitDto, { name: 'x'.repeat(200), externalId: 'y'.repeat(100) }),
    ).resolves.toBeInstanceOf(CreateUnitDto);
  });
});

describe('UpdateUnitDto', () => {
  it('campos ausentes ficam ausentes; externalId null é aceito (limpa)', async () => {
    const dto = await body(UpdateUnitDto, { externalId: null });
    expect(dto.externalId).toBeNull();
    expect(dto.name).toBeUndefined();
  });

  it.each([
    [{ name: null }, ['name:required']],
    [{ name: 5 }, ['name:string']],
    [{ externalId: '' }, ['externalId:length']],
    [{ inactivatedAt: null }, ['inactivatedAt:whitelistValidation']],
    [{ createdAt: 'x' }, ['createdAt:whitelistValidation']],
    [{ updatedAt: 'x' }, ['updatedAt:whitelistValidation']],
  ])('%j => %j', async (value, expected) => {
    await expect(errorsOf(UpdateUnitDto, value)).resolves.toEqual(expected);
  });
});

describe('InactivateUnitDto (vazio; C5)', () => {
  it('sem corpo ou {} => aceito', async () => {
    await expect(body(InactivateUnitDto, undefined)).resolves.toBeInstanceOf(InactivateUnitDto);
    await expect(body(InactivateUnitDto, {})).resolves.toBeInstanceOf(InactivateUnitDto);
  });

  it('qualquer propriedade => 422', async () => {
    await expect(errorsOf(InactivateUnitDto, { reason: 'x' })).resolves.toEqual([
      'reason:whitelistValidation',
    ]);
  });
});

describe('ListUnitsQueryDto', () => {
  it('aceita os três parâmetros sem validar valores (validados por parseListUnitsQuery)', async () => {
    await expect(
      createValidationPipe().transform(
        { status: ['a', 'b'], limit: '999', cursor: 'x' },
        { type: 'query', metatype: ListUnitsQueryDto },
      ),
    ).resolves.toBeInstanceOf(ListUnitsQueryDto);
  });

  it('declara exatamente as chaves da allowlist (nenhuma permitida vira unknownParameter)', () => {
    const declared = getMetadataStorage()
      .getTargetValidationMetadatas(ListUnitsQueryDto, '', false, false)
      .map((m) => m.propertyName);
    expect([...new Set(declared)].sort()).toEqual([...LIST_UNITS_QUERY_FIELDS].sort());
  });

  it('chave fora da allowlist na query => unknownParameter', async () => {
    const error = await createValidationPipe()
      .transform(
        { status: 'active', tenantId: 'x' },
        { type: 'query', metatype: ListUnitsQueryDto },
      )
      .catch((e: unknown) => e);
    expect((error as ValidationFailedError).errors).toEqual([
      { field: 'tenantId', code: 'unknownParameter', message: 'parâmetro desconhecido' },
    ]);
  });
});
