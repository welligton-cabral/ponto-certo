import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  bootDatabaseModule,
  createIsolationHarness,
  type IsolationHarness,
} from '../setup/isolation-harness.js';
import { UnsafeDatabaseRoleError } from '#platform/database/database-role.js';
import { DatabaseRoleGuard } from '#platform/database/database-role.guard.js';

/**
 * Guarda de papel do banco (QA SEC-001): a API só sobe se o papel por trás de
 * `DATABASE_URL_APP` respeita a RLS (sem SUPERUSER e sem BYPASSRLS).
 */

let h: IsolationHarness;

beforeAll(async () => {
  h = await createIsolationHarness();
});

afterAll(async () => {
  await h?.close();
});

describe('papel de DATABASE_URL_APP', () => {
  it('o runtime (DatabaseModule, já iniciado pelo harness) conecta como pontocerto_app sem BYPASSRLS', async () => {
    await expect(h.tenantPrisma.currentRole()).resolves.toEqual({
      name: 'pontocerto_app',
      superuser: false,
      bypassRls: false,
    });
  });

  it('DATABASE_URL_APP com pontocerto_migrator (BYPASSRLS): o bootstrap falha', async () => {
    await expect(
      bootDatabaseModule(h.urlFor('pontocerto_migrator'), h.urlFor('pontocerto_auth')),
    ).rejects.toThrow(UnsafeDatabaseRoleError);
  });

  it('a guarda rejeita o papel com BYPASSRLS e cita o papel na mensagem', async () => {
    const guard = new DatabaseRoleGuard(h.ormOnly, h.authPrisma);
    await expect(guard.onApplicationBootstrap()).rejects.toThrow(/pontocerto_migrator.*BYPASSRLS/);
  });
});

describe('papel de DATABASE_URL_AUTH (ADR-002 Adendo A, D4)', () => {
  it('o AuthPrismaService do runtime conecta como pontocerto_auth sem BYPASSRLS', async () => {
    await expect(h.authPrisma.currentRole()).resolves.toEqual({
      name: 'pontocerto_auth',
      superuser: false,
      bypassRls: false,
    });
  });

  it('DATABASE_URL_AUTH com pontocerto_migrator (BYPASSRLS): o bootstrap falha citando a variável', async () => {
    await expect(
      bootDatabaseModule(h.urlFor('pontocerto_app'), h.urlFor('pontocerto_migrator')),
    ).rejects.toThrow(/DATABASE_URL_AUTH.*pontocerto_migrator.*BYPASSRLS.*pontocerto_auth/);
  });
});
