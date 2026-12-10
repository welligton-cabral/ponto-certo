import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createIsolationHarness,
  type IsolationHarness,
  type SeededTenant,
} from '../setup/isolation-harness.js';
import { MODEL_FIXTURES } from './fixtures/registry.js';
import { TenantContextMissingError } from '#platform/request-context/tenant-context.errors.js';

/**
 * Sem contexto de tenant (Story 1.2 AC2): o client estendido lança
 * `TenantContextMissingError` antes de ir ao banco, e SQL cru como `pontocerto_app` falha no
 * banco com KT001 (`app.current_tenant_id()`), em vez de devolver dados.
 */

/** Mensagem do RAISE de app.current_tenant_id() (SQLSTATE KT001). */
const KT001 = /tenant context missing/;

let h: IsolationHarness;
let tenant: SeededTenant;

beforeAll(async () => {
  h = await createIsolationHarness();
  tenant = await h.createTenant('ctx');
  await h.ctx.runInTenant(tenant.id, async () => {
    for (const fixture of MODEL_FIXTURES) await fixture.seed(h.tenantPrisma.client);
  });
});

afterAll(async () => {
  await h?.close();
});

describe.each(MODEL_FIXTURES)('sem contexto — $model', (fixture) => {
  const operations: [string, () => Promise<unknown>][] = [
    ['findMany', () => fixture.delegate(h.tenantPrisma.client).findMany()],
    ['findFirst', () => fixture.delegate(h.tenantPrisma.client).findFirst()],
    [
      'findUnique',
      () => fixture.delegate(h.tenantPrisma.client).findUnique({ where: { id: tenant.id } }),
    ],
    ['count', () => fixture.delegate(h.tenantPrisma.client).count()],
    [
      'aggregate',
      () => fixture.delegate(h.tenantPrisma.client).aggregate({ _count: { _all: true } }),
    ],
    [
      'groupBy',
      () =>
        fixture
          .delegate(h.tenantPrisma.client)
          .groupBy({ by: ['tenantId'], _count: { _all: true } }),
    ],
    [
      'create',
      () => fixture.delegate(h.tenantPrisma.client).create({ data: fixture.createData() }),
    ],
    [
      'updateMany',
      () => fixture.delegate(h.tenantPrisma.client).updateMany({ data: fixture.updateData() }),
    ],
    ['deleteMany', () => fixture.delegate(h.tenantPrisma.client).deleteMany()],
  ];

  it.each(operations)('%s lança TenantContextMissingError', async (_name, run) => {
    await expect(run()).rejects.toThrow(TenantContextMissingError);
  });

  it('nenhuma linha foi alterada pelas tentativas sem contexto', async () => {
    const rows = await fixture.delegate(h.migrator).findMany({ where: { tenantId: tenant.id } });
    expect(rows).toHaveLength(1);
  });
});

describe('sem contexto — client estendido, demais caminhos', () => {
  it('leitura de Tenant (model raiz) lança TenantContextMissingError', async () => {
    await expect(h.tenantPrisma.client.tenant.findMany()).rejects.toThrow(
      TenantContextMissingError,
    );
  });

  it('tenantTx sem contexto lança TenantContextMissingError', async () => {
    await expect(h.tenantPrisma.tenantTx(async () => 1)).rejects.toThrow(TenantContextMissingError);
  });

  it('$queryRaw pelo client estendido sem contexto falha no banco (KT001)', async () => {
    await expect(
      h.tenantPrisma.client.$queryRaw`SELECT id FROM app.tenant_settings`,
    ).rejects.toThrow(KT001);
  });
});

describe('sem contexto — banco (pontocerto_app, SQL cru)', () => {
  it.each([
    ['SELECT em app.tenant_settings', () => h.app.$queryRaw`SELECT id FROM app.tenant_settings`],
    ['SELECT em app.tenants', () => h.app.$queryRaw`SELECT id FROM app.tenants`],
    [
      'UPDATE em app.tenant_settings',
      () => h.app.$executeRaw`UPDATE app.tenant_settings SET biometric_retention_grace_days = 1`,
    ],
    ['DELETE em app.tenant_settings', () => h.app.$executeRaw`DELETE FROM app.tenant_settings`],
    [
      'INSERT sem tenant_id (DEFAULT app.current_tenant_id())',
      () =>
        h.app
          .$executeRaw`INSERT INTO app.tenant_settings (id) VALUES ('0195f3a0-0000-7000-8000-0000000000ff')`,
    ],
  ])('%s => KT001', async (_name, run) => {
    await expect(run()).rejects.toThrow(KT001);
  });

  it('com app.tenant_id vazio também falha (KT001)', async () => {
    await expect(
      h.app.$transaction([
        h.app.$executeRaw`SELECT set_config('app.tenant_id', '', true)`,
        h.app.$queryRaw`SELECT id FROM app.tenant_settings`,
      ]),
    ).rejects.toThrow(KT001);
  });
});
