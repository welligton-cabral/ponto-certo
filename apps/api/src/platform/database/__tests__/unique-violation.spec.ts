import { describe, expect, it } from 'vitest';

import { uniqueViolationOf } from '#platform/database/unique-violation.js';
import { Prisma } from '#generated/prisma/client.js';

/**
 * `uniqueViolationOf` (Story 1.6 Task 2.2; ADR-013, C2). Formas do `P2002` do Prisma 7.10.1 com
 * `@prisma/adapter-pg` (sem `meta.target`); a forma real é provada também na suíte de
 * isolamento (409 de `externalId` contra PostgreSQL).
 */

const p2002 = (constraint: unknown, code = 'P2002'): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code,
    clientVersion: '7.10.1',
    meta: {
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: { kind: 'UniqueConstraintViolation', constraint, table: 'units' },
      },
    },
  });

describe('uniqueViolationOf', () => {
  it('{ index } => nome da constraint', () => {
    expect(uniqueViolationOf(p2002({ index: 'units_tenant_id_external_id_key' }))).toBe(
      'units_tenant_id_external_id_key',
    );
  });

  it('{ fields } (PostgreSQL sem nome) => colunas unidas por vírgula', () => {
    expect(uniqueViolationOf(p2002({ fields: ['tenant_id', 'external_id'] }))).toBe(
      'tenant_id,external_id',
    );
  });

  it.each([
    ['sem constraint', undefined],
    ['index vazio', { index: '' }],
    ['fields vazio', { fields: [] }],
    ['fields não texto', { fields: ['a', 1] }],
    ['forma desconhecida', { target: ['external_id'] }],
    ['constraint não objeto', 'units_tenant_id_external_id_key'],
  ])('forma desconhecida (%s) => undefined', (_label, constraint) => {
    expect(uniqueViolationOf(p2002(constraint))).toBeUndefined();
  });

  it('meta.target (formato antigo, sem adapter) não é lido', () => {
    const legacy = new Prisma.PrismaClientKnownRequestError('x', {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: { target: ['tenant_id', 'external_id'] },
    });
    expect(uniqueViolationOf(legacy)).toBeUndefined();
  });

  it('meta.driverAdapterError sem cause => undefined', () => {
    const error = new Prisma.PrismaClientKnownRequestError('x', {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: { driverAdapterError: 'texto' },
    });
    expect(uniqueViolationOf(error)).toBeUndefined();
  });

  it('outro código do Prisma ou outro erro => undefined', () => {
    expect(uniqueViolationOf(p2002({ index: 'x' }, 'P2003'))).toBeUndefined();
    expect(uniqueViolationOf(new Error('P2002'))).toBeUndefined();
    expect(uniqueViolationOf({ code: 'P2002', meta: {} })).toBeUndefined();
    expect(uniqueViolationOf(undefined)).toBeUndefined();
  });
});
