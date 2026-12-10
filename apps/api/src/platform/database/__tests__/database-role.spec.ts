import { describe, expect, it } from 'vitest';

import {
  assertRoleEnforcesRls,
  readCurrentRole,
  UnsafeDatabaseRoleError,
} from '#platform/database/database-role.js';
import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';

const role = (superuser: boolean, bypassRls: boolean) => ({
  name: 'r',
  superuser,
  bypassRls,
});

describe('assertRoleEnforcesRls', () => {
  it('aceita papel sem SUPERUSER e sem BYPASSRLS', () => {
    expect(() => assertRoleEnforcesRls(role(false, false))).not.toThrow();
  });

  it.each([
    [role(true, false), /"r" \(SUPERUSER\)/],
    [role(false, true), /"r" \(BYPASSRLS\)/],
    [role(true, true), /"r" \(SUPERUSER, BYPASSRLS\)/],
  ])('rejeita %o', (attributes, message) => {
    expect(() => assertRoleEnforcesRls(attributes)).toThrow(UnsafeDatabaseRoleError);
    expect(() => assertRoleEnforcesRls(attributes)).toThrow(message);
  });
});

describe('assertRoleEnforcesRls por variável (1.3a)', () => {
  it.each([
    ['DATABASE_URL_APP', 'pontocerto_app'],
    ['DATABASE_URL_AUTH', 'pontocerto_auth'],
    ['DATABASE_URL_OPS', 'pontocerto_ops'],
    ['OUTRA', 'pontocerto_*'],
  ])('cita %s e o papel esperado (%s)', (variable, expected) => {
    expect(() => assertRoleEnforcesRls(role(false, true), variable)).toThrow(
      new RegExp(
        `^${variable} conecta como "r".*Use a URL do papel ${expected.replace('*', '\\*')}`,
      ),
    );
  });
});

describe('readCurrentRole', () => {
  const clientReturning = (rows: unknown[]): BasePrismaClient =>
    ({ $queryRaw: () => Promise.resolve(rows) }) as unknown as BasePrismaClient;

  it('devolve a linha de pg_roles do current_user', async () => {
    await expect(readCurrentRole(clientReturning([role(false, false)]))).resolves.toEqual(
      role(false, false),
    );
  });

  it('sem linha (papel inexistente em pg_roles) lança erro', async () => {
    await expect(readCurrentRole(clientReturning([]))).rejects.toThrow(/current_user/);
  });
});
