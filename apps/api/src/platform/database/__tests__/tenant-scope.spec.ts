import { describe, expect, it } from 'vitest';

import { injectTenantFilter, withTenantWhere } from '#platform/database/tenant-scope.js';
import { TenantScopeViolationError } from '#platform/database/tenant-scope.errors.js';

const A = '0195f3a0-0000-7000-8000-00000000000a';
const B = '0195f3a0-0000-7000-8000-00000000000b';
const M = 'TenantSettings';

const scope = (operation: string, args: unknown) =>
  injectTenantFilter('tenant', M, operation, args, A);

describe('withTenantWhere', () => {
  it('cria o filtro quando não há where', () => {
    expect(withTenantWhere(undefined, 'tenantId', A)).toEqual({ AND: [{ tenantId: A }] });
  });

  it('preserva campos do topo (WhereUniqueInput) e o AND existente (objeto ou lista)', () => {
    expect(withTenantWhere({ id: 'x', AND: { a: 1 } }, 'tenantId', A)).toEqual({
      id: 'x',
      AND: [{ a: 1 }, { tenantId: A }],
    });
    expect(withTenantWhere({ AND: [{ a: 1 }, { b: 2 }] }, 'tenantId', A)).toEqual({
      AND: [{ a: 1 }, { b: 2 }, { tenantId: A }],
    });
  });

  it('tenantId alheio no where não lança: combina por AND (resultado vazio)', () => {
    expect(withTenantWhere({ tenantId: B }, 'tenantId', A)).toEqual({
      tenantId: B,
      AND: [{ tenantId: A }],
    });
  });
});

describe('injectTenantFilter — model com tenantId', () => {
  it.each([
    'findUnique',
    'findUniqueOrThrow',
    'findFirst',
    'findFirstOrThrow',
    'findMany',
    'count',
    'aggregate',
    'groupBy',
    'delete',
    'deleteMany',
  ])('%s: filtra where pelo tenant do contexto', (operation) => {
    expect(scope(operation, { where: { id: 'x' }, take: 1 })).toEqual({
      where: { id: 'x', AND: [{ tenantId: A }] },
      take: 1,
    });
  });

  it('aceita args ausentes', () => {
    expect(scope('findMany', undefined)).toEqual({ where: { AND: [{ tenantId: A }] } });
  });

  it('create: injeta tenantId em data sem o chamador declarar', () => {
    expect(scope('create', { data: { biometricRetentionGraceDays: 5 } })).toEqual({
      data: { biometricRetentionGraceDays: 5, tenantId: A },
    });
  });

  it.each(['createMany', 'createManyAndReturn'])(
    '%s: injeta em cada item e em objeto único',
    (operation) => {
      expect(scope(operation, { data: [{ a: 1 }, { a: 2 }] })).toEqual({
        data: [
          { a: 1, tenantId: A },
          { a: 2, tenantId: A },
        ],
      });
      expect(scope(operation, { data: { a: 1 } })).toEqual({ data: { a: 1, tenantId: A } });
    },
  );

  it('create com tenantId igual ao do contexto é aceito', () => {
    expect(scope('create', { data: { tenantId: A } })).toEqual({ data: { tenantId: A } });
  });

  it('create com connect ao próprio tenant mantém a relação e não injeta tenantId', () => {
    const args = { data: { tenant: { connect: { id: A } } } };
    expect(scope('create', args)).toEqual(args);
  });

  it.each([
    ['create', { data: { tenantId: B } }],
    ['createMany', { data: [{ tenantId: A }, { tenantId: B }] }],
    ['createManyAndReturn', { data: [{ tenantId: B }] }],
    ['create', { data: { tenant: { connect: { id: B } } } }],
    ['create', { data: { tenant: { create: { name: 'x', slug: 'x' } } } }],
    ['create', { data: { tenant: { connect: { id: A }, create: {} } } }],
    ['create', { data: { tenant: { connect: { slug: 'a' } } } }],
    ['create', { data: { tenant: null } }],
    ['update', { where: { id: 'x' }, data: { tenantId: B } }],
    ['update', { where: { id: 'x' }, data: { tenantId: { set: B } } }],
    ['updateMany', { data: { tenantId: B } }],
    ['updateManyAndReturn', { data: { tenant: { connect: { id: B } } } }],
    ['upsert', { where: { id: 'x' }, create: { tenantId: B }, update: {} }],
    ['upsert', { where: { id: 'x' }, create: {}, update: { tenantId: B } }],
  ])('%s com tenant alheio => TenantScopeViolationError (caso %#)', (operation, args) => {
    expect(() => scope(operation, args)).toThrow(TenantScopeViolationError);
  });

  it.each(['update', 'updateMany', 'updateManyAndReturn'])(
    '%s: filtra where e mantém data válido',
    (operation) => {
      expect(
        scope(operation, { where: { id: 'x' }, data: { tenantId: { set: A }, a: 1 } }),
      ).toEqual({
        where: { id: 'x', AND: [{ tenantId: A }] },
        data: { tenantId: { set: A }, a: 1 },
      });
    },
  );

  it('upsert: filtra where e injeta tenantId no create', () => {
    expect(scope('upsert', { where: { id: 'x' }, create: { a: 1 }, update: { a: 2 } })).toEqual({
      where: { id: 'x', AND: [{ tenantId: A }] },
      create: { a: 1, tenantId: A },
      update: { a: 2 },
    });
  });

  it('data não-objeto é repassado (o Prisma valida)', () => {
    expect(scope('create', { data: 'x' })).toEqual({ data: 'x' });
    expect(scope('update', { data: 'x' })).toEqual({
      data: 'x',
      where: { AND: [{ tenantId: A }] },
    });
  });

  it('operação desconhecida => TenantScopeViolationError (falha fechada)', () => {
    expect(() => scope('findRaw', {})).toThrow(TenantScopeViolationError);
  });

  it('a mensagem identifica model e operação', () => {
    expect(() => scope('create', { data: { tenantId: B } })).toThrow(
      /TenantSettings\.create: tenantId diferente/,
    );
  });
});

describe('injectTenantFilter — model raiz (Tenant)', () => {
  const root = (operation: string, args: unknown) =>
    injectTenantFilter('root', 'Tenant', operation, args, A);

  it('leituras filtram por id', () => {
    expect(root('findMany', {})).toEqual({ where: { AND: [{ id: A }] } });
    expect(root('findUnique', { where: { slug: 's' } })).toEqual({
      where: { slug: 's', AND: [{ id: A }] },
    });
  });

  it.each(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany'])(
    '%s é rejeitado (escrita de tenant é da CLI)',
    (operation) => {
      expect(() => root(operation, { data: {} })).toThrow(TenantScopeViolationError);
    },
  );
});
