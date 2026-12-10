import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createIsolationHarness,
  type IsolationHarness,
  type SeededTenant,
} from '../setup/isolation-harness.js';
import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';

/**
 * RLS isolada da extensão (Story 1.2 AC3; ADR-001 item 3): conectado como `pontocerto_app`,
 * sem o client estendido, com `app.tenant_id` = A, SQL cru não lê, não altera e não
 * exclui linhas de B, e INSERT/UPDATE para B falham no WITH CHECK. Prova a segunda
 * barreira independente do Prisma.
 */

const RLS_VIOLATION = /row-level security/;

type Tx = Parameters<Parameters<BasePrismaClient['$transaction']>[0]>[0];

let h: IsolationHarness;
let a: SeededTenant;
let b: SeededTenant;
let settingsA: string;
let settingsB: string;

/** Transação interativa como pontocerto_app com app.tenant_id = tenant. */
const asTenant = <T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  h.app.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return fn(tx);
  });

const settingsOf = async (tenantId: string) =>
  h.migrator.tenantSettings.findMany({ where: { tenantId } });

beforeAll(async () => {
  h = await createIsolationHarness();
  a = await h.createTenant('rls-a');
  b = await h.createTenant('rls-b');
  settingsA = (
    await h.ctx.runInTenant(a.id, () =>
      h.tenantPrisma.client.tenantSettings.create({ data: { biometricRetentionGraceDays: 2 } }),
    )
  ).id;
  settingsB = (
    await h.ctx.runInTenant(b.id, () =>
      h.tenantPrisma.client.tenantSettings.create({ data: { biometricRetentionGraceDays: 4 } }),
    )
  ).id;
});

afterAll(async () => {
  await h?.close();
});

describe('RLS como pontocerto_app com app.tenant_id = A', () => {
  it('SELECT enxerga só A (tenant_settings e tenants)', async () => {
    const result = await asTenant(a.id, async (tx) => ({
      settings: await tx.$queryRaw<{ tenant_id: string }[]>`
        SELECT tenant_id::text FROM app.tenant_settings`,
      settingsB: await tx.$queryRaw<unknown[]>`
        SELECT id FROM app.tenant_settings WHERE id = ${settingsB}::uuid`,
      tenants: await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.tenants`,
      tenantB: await tx.$queryRaw<unknown[]>`SELECT id FROM app.tenants WHERE id = ${b.id}::uuid`,
    }));
    expect(result.settings.map((row) => row.tenant_id)).toEqual([a.id]);
    expect(result.settingsB).toEqual([]);
    expect(result.tenants.map((row) => row.id)).toEqual([a.id]);
    expect(result.tenantB).toEqual([]);
  });

  it('UPDATE e DELETE sobre linhas de B afetam 0 linhas', async () => {
    const affected = await asTenant(a.id, async (tx) => ({
      update: await tx.$executeRaw`
        UPDATE app.tenant_settings SET biometric_retention_grace_days = 30
         WHERE id = ${settingsB}::uuid`,
      updateAll: await tx.$executeRaw`
        UPDATE app.tenant_settings SET biometric_retention_grace_days = 29
         WHERE tenant_id = ${b.id}::uuid`,
      delete: await tx.$executeRaw`DELETE FROM app.tenant_settings WHERE id = ${settingsB}::uuid`,
    }));
    expect(affected).toEqual({ update: 0, updateAll: 0, delete: 0 });
  });

  it('INSERT com tenant_id de B falha no WITH CHECK', async () => {
    await expect(
      asTenant(
        a.id,
        (tx) => tx.$executeRaw`
          INSERT INTO app.tenant_settings (id, tenant_id)
          VALUES ('0195f3a0-0000-7000-8000-0000000000b1', ${b.id}::uuid)`,
      ),
    ).rejects.toThrow(RLS_VIOLATION);
  });

  it('UPDATE movendo a linha de A para B falha no WITH CHECK', async () => {
    await expect(
      asTenant(
        a.id,
        (tx) => tx.$executeRaw`
          UPDATE app.tenant_settings SET tenant_id = ${b.id}::uuid WHERE id = ${settingsA}::uuid`,
      ),
    ).rejects.toThrow(RLS_VIOLATION);
  });

  it('pontocerto_app não escreve em app.tenants (só SELECT)', async () => {
    await expect(
      asTenant(
        a.id,
        (tx) => tx.$executeRaw`UPDATE app.tenants SET name = 'x' WHERE id = ${a.id}::uuid`,
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('dados de B continuam intactos', async () => {
    await expect(settingsOf(b.id)).resolves.toEqual([
      expect.objectContaining({ id: settingsB, tenantId: b.id, biometricRetentionGraceDays: 4 }),
    ]);
    await expect(settingsOf(a.id)).resolves.toEqual([
      expect.objectContaining({ id: settingsA, tenantId: a.id, biometricRetentionGraceDays: 2 }),
    ]);
  });
});

describe('RLS: app.tenant_id é local à transação (seguro com pool)', () => {
  it('fora da transação o contexto não persiste na conexão', async () => {
    await asTenant(a.id, async () => undefined);
    await expect(h.app.$queryRaw`SELECT id FROM app.tenant_settings`).rejects.toThrow(
      /tenant context missing/,
    );
  });
});
