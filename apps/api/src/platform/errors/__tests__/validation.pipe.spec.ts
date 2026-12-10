import { IsOptional, IsString, ValidateNested, type ValidationError } from 'class-validator';
import { Type } from 'class-transformer';
import { ValidationPipe } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { ValidationFailedError } from '#platform/errors/domain-error.js';
import {
  createValidationPipe,
  PontoCertoValidationPipe,
  toFieldErrors,
} from '#platform/errors/validation.pipe.js';

/** `ValidationPipe` global (Story 1.4 Task 3.1; ADR-007 Adendo A, L7). */

class InnerDto {
  @IsString()
  name!: string;
}

class QueryDto {
  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => InnerDto)
  inner?: InnerDto;
}

const transform = (value: unknown): Promise<unknown> =>
  createValidationPipe().transform(value, { type: 'query', metatype: QueryDto });

describe('createValidationPipe', () => {
  it('aceita parâmetros declarados e devolve a instância do DTO', async () => {
    await expect(transform({ from: '2026-11-17T00:00:00Z' })).resolves.toBeInstanceOf(QueryDto);
  });

  it('query: parâmetro desconhecido (tenantId) => VALIDATION_FAILED unknownParameter, sem ecoar o valor (ADR-013, C1)', async () => {
    const error = await transform({ tenantId: 'segredo-do-b' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationFailedError);
    const failed = error as ValidationFailedError;
    expect(failed.status).toBe(422);
    expect(failed.code).toBe('VALIDATION_FAILED');
    expect(failed.errors).toEqual([
      { field: 'tenantId', code: 'unknownParameter', message: 'parâmetro desconhecido' },
    ]);
    expect(JSON.stringify(failed.errors)).not.toContain('segredo-do-b');
  });

  it('query: só o desconhecido é normalizado; as outras regras passam intactas', async () => {
    const error = await transform({ foo: 'x', from: 7 }).catch((e: unknown) => e);
    const codes = (error as ValidationFailedError).errors.map((e) => `${e.field}:${e.code}`);
    expect(codes.sort()).toEqual(['foo:unknownParameter', 'from:isString']);
  });

  it('corpo: propriedade desconhecida continua whitelistValidation', async () => {
    const error = await createValidationPipe()
      .transform({ tenantId: 'x' }, { type: 'body', metatype: QueryDto })
      .catch((e: unknown) => e);
    expect((error as ValidationFailedError).errors).toEqual([
      {
        field: 'tenantId',
        code: 'whitelistValidation',
        message: 'property tenantId should not exist',
      },
    ]);
  });

  it('é um PontoCertoValidationPipe; erro que não é de validação passa intacto', async () => {
    const pipe = createValidationPipe();
    expect(pipe).toBeInstanceOf(PontoCertoValidationPipe);
    await expect(pipe.transform('7', { type: 'query', metatype: String })).resolves.toBe('7');
    const boom = new Error('boom');
    const spy = vi.spyOn(ValidationPipe.prototype, 'transform').mockRejectedValueOnce(boom);
    try {
      await expect(pipe.transform({}, { type: 'query', metatype: QueryDto })).rejects.toBe(boom);
    } finally {
      spy.mockRestore();
    }
  });

  it('valor repetido (array) num campo de texto => VALIDATION_FAILED', async () => {
    const error = await transform({ from: ['a', 'b'] }).catch((e: unknown) => e);
    expect((error as ValidationFailedError).errors.map((e) => e.field)).toEqual(['from']);
  });
});

describe('toFieldErrors', () => {
  it('achata filhos com caminho pai.filho e um item por restrição', () => {
    const errors = [
      {
        property: 'inner',
        constraints: undefined,
        children: [
          {
            property: 'name',
            constraints: { isString: 'name must be a string', isNotEmpty: 'vazio' },
            children: [],
          },
        ],
      },
      { property: 'x', children: undefined },
    ] as unknown as ValidationError[];
    expect(toFieldErrors(errors)).toEqual([
      { field: 'inner.name', code: 'isString', message: 'name must be a string' },
      { field: 'inner.name', code: 'isNotEmpty', message: 'vazio' },
    ]);
  });
});
