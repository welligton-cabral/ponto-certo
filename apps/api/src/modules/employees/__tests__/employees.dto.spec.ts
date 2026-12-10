import { getMetadataStorage } from 'class-validator';
import { describe, expect, it } from 'vitest';

import { CreateEmployeeDto } from '#modules/employees/dto/create-employee.dto.js';
import { InactivateEmployeeDto } from '#modules/employees/dto/inactivate-employee.dto.js';
import {
  LIST_EMPLOYEES_QUERY_FIELDS,
  ListEmployeesQueryDto,
} from '#modules/employees/dto/list-employees.query.dto.js';
import { SetTerminationDto } from '#modules/employees/dto/set-termination.dto.js';
import { UpdateEmployeeDto } from '#modules/employees/dto/update-employee.dto.js';
import { type FieldError, ValidationFailedError } from '#platform/errors/domain-error.js';
import { createValidationPipe } from '#platform/errors/validation.pipe.js';

/** DTOs de colaboradores pelo `ValidationPipe` global real (Story 1.7 Tasks 3.2–3.10; E2, E4). */

const UNIT = '0190F0B6-1C2D-7E3F-8A4B-5C6D7E8F9A0B';

const body = <T>(metatype: new () => T, value: unknown): Promise<T> =>
  createValidationPipe().transform(value, { type: 'body', metatype }) as Promise<T>;

const errorsOf = async (metatype: new () => unknown, value: unknown): Promise<string[]> => {
  const error = await body(metatype, value).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ValidationFailedError);
  return (error as ValidationFailedError).errors.map((e: FieldError) => `${e.field}:${e.code}`);
};

describe('CreateEmployeeDto', () => {
  it('trim de fullName/externalId e unitId em minúsculas; datas como texto', async () => {
    await expect(
      body(CreateEmployeeDto, {
        unitId: UNIT,
        fullName: '  Ana Souza ',
        externalId: ' A1 ',
        admissionDate: '2026-03-01',
      }),
    ).resolves.toEqual(
      Object.assign(new CreateEmployeeDto(), {
        unitId: UNIT.toLowerCase(),
        fullName: 'Ana Souza',
        externalId: 'A1',
        admissionDate: '2026-03-01',
      }),
    );
  });

  it('null em campo opcional equivale a ausente (C4, nota da 1.6)', async () => {
    await expect(
      body(CreateEmployeeDto, {
        unitId: UNIT,
        fullName: 'x',
        externalId: null,
        admissionDate: null,
      }),
    ).resolves.toMatchObject({ externalId: null, admissionDate: null });
  });

  it.each([
    [{ fullName: 'x' }, ['unitId:uuid']],
    [{ unitId: null, fullName: 'x' }, ['unitId:uuid']],
    [{ unitId: 'nao-uuid', fullName: 'x' }, ['unitId:uuid']],
    [{ unitId: 7, fullName: 'x' }, ['unitId:uuid']],
    [{ unitId: UNIT }, ['fullName:required']],
    [{ unitId: UNIT, fullName: '  ' }, ['fullName:length']],
    [{ unitId: UNIT, fullName: 'x'.repeat(201) }, ['fullName:length']],
    [{ unitId: UNIT, fullName: 'a\u0007b' }, ['fullName:controlCharacters']],
    [{ unitId: UNIT, fullName: 'x', externalId: '' }, ['externalId:length']],
    [{ unitId: UNIT, fullName: 'x', externalId: 'y'.repeat(101) }, ['externalId:length']],
    [{ unitId: UNIT, fullName: 'x', admissionDate: '2026-02-30' }, ['admissionDate:date']],
    [
      { unitId: UNIT, fullName: 'x', admissionDate: '2026-11-25T00:00:00Z' },
      ['admissionDate:date'],
    ],
    [
      { unitId: UNIT, fullName: 'x', terminationDate: '2026-01-01' },
      ['terminationDate:whitelistValidation'],
    ],
    [{ unitId: UNIT, fullName: 'x', status: 'inactive' }, ['status:whitelistValidation']],
    [{ unitId: UNIT, fullName: 'x', inactivatedAt: null }, ['inactivatedAt:whitelistValidation']],
    [
      { unitId: UNIT, fullName: 'x', terminationRecordedAt: '2026-01-01T00:00:00Z' },
      ['terminationRecordedAt:whitelistValidation'],
    ],
    [{ unitId: UNIT, fullName: 'x', tenantId: UNIT }, ['tenantId:whitelistValidation']],
    [{ unitId: UNIT, fullName: 'x', id: UNIT }, ['id:whitelistValidation']],
    [{ unitId: UNIT, fullName: 'x', cpf: '12345678900' }, ['cpf:whitelistValidation']],
  ])('%j => %j', async (value, expected) => {
    await expect(errorsOf(CreateEmployeeDto, value)).resolves.toEqual(expected);
  });

  it('limites inclusivos: fullName 200 e externalId 100 aceitos', async () => {
    await expect(
      body(CreateEmployeeDto, {
        unitId: UNIT,
        fullName: 'x'.repeat(200),
        externalId: 'y'.repeat(100),
      }),
    ).resolves.toBeInstanceOf(CreateEmployeeDto);
  });
});

describe('UpdateEmployeeDto', () => {
  it('campos ausentes ficam ausentes; externalId e admissionDate null são aceitos (limpam)', async () => {
    const dto = await body(UpdateEmployeeDto, { externalId: null, admissionDate: null });
    expect(dto).toMatchObject({ externalId: null, admissionDate: null });
    expect(dto.fullName).toBeUndefined();
    expect(dto.unitId).toBeUndefined();
  });

  it.each([
    [{ fullName: null }, ['fullName:required']],
    [{ unitId: null }, ['unitId:uuid']],
    [{ unitId: 'x' }, ['unitId:uuid']],
    [{ admissionDate: '2026-1-1' }, ['admissionDate:date']],
    [{ terminationDate: '2026-01-01' }, ['terminationDate:whitelistValidation']],
    [{ status: 'inactive' }, ['status:whitelistValidation']],
    [{ createdAt: '2020-01-01T00:00:00Z' }, ['createdAt:whitelistValidation']],
  ])('%j => %j', async (value, expected) => {
    await expect(errorsOf(UpdateEmployeeDto, value)).resolves.toEqual(expected);
  });
});

describe('SetTerminationDto / InactivateEmployeeDto', () => {
  it('terminationDate obrigatório, não nulo e válido; nada além dele', async () => {
    await expect(body(SetTerminationDto, { terminationDate: '2026-12-31' })).resolves.toEqual(
      Object.assign(new SetTerminationDto(), { terminationDate: '2026-12-31' }),
    );
    await expect(errorsOf(SetTerminationDto, {})).resolves.toEqual(['terminationDate:date']);
    await expect(errorsOf(SetTerminationDto, { terminationDate: null })).resolves.toEqual([
      'terminationDate:date',
    ]);
    await expect(
      errorsOf(SetTerminationDto, { terminationDate: '2026-12-31', reason: 'x' }),
    ).resolves.toEqual(['reason:whitelistValidation']);
  });

  it('inactivate: corpo vazio aceito, qualquer campo => 422', async () => {
    await expect(body(InactivateEmployeeDto, {})).resolves.toBeInstanceOf(InactivateEmployeeDto);
    await expect(errorsOf(InactivateEmployeeDto, { reason: 'x' })).resolves.toEqual([
      'reason:whitelistValidation',
    ]);
  });
});

describe('ListEmployeesQueryDto', () => {
  it('declara exatamente as chaves da allowlist (nenhuma permitida vira unknownParameter)', () => {
    const declared = getMetadataStorage()
      .getTargetValidationMetadatas(ListEmployeesQueryDto, '', false, false)
      .map((m) => m.propertyName);
    expect([...new Set(declared)].sort()).toEqual([...LIST_EMPLOYEES_QUERY_FIELDS].sort());
  });
});
