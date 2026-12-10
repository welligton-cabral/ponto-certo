import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';

/** Atributos do papel com que a conexão roda (`current_user` em `pg_roles`). */
export interface DatabaseRoleAttributes {
  readonly name: string;
  readonly superuser: boolean;
  readonly bypassRls: boolean;
}

/** Papel esperado por variável de conexão de runtime (nenhum ignora a RLS; Adendo A D4). */
const EXPECTED_ROLE: Readonly<Record<string, string>> = {
  DATABASE_URL_APP: 'pontocerto_app',
  DATABASE_URL_AUTH: 'pontocerto_auth',
  DATABASE_URL_OPS: 'pontocerto_ops',
};

/**
 * O papel por trás de uma URL de runtime (`DATABASE_URL_APP`, `_AUTH`, `_OPS`) ignora a
 * RLS (superuser ou BYPASSRLS): a segunda barreira de isolamento estaria desligada. O
 * processo não sobe (falha rápida).
 */
export class UnsafeDatabaseRoleError extends Error {
  constructor(
    readonly role: DatabaseRoleAttributes,
    readonly variable = 'DATABASE_URL_APP',
  ) {
    const attributes = [role.superuser ? 'SUPERUSER' : '', role.bypassRls ? 'BYPASSRLS' : '']
      .filter(Boolean)
      .join(', ');
    const expected = EXPECTED_ROLE[variable] ?? 'pontocerto_*';
    super(
      `${variable} conecta como "${role.name}" (${attributes}): esse papel ignora a RLS. ` +
        `Use a URL do papel ${expected} (NOSUPERUSER, NOBYPASSRLS).`,
    );
    this.name = 'UnsafeDatabaseRoleError';
  }
}

/** Lança `UnsafeDatabaseRoleError` se o papel ignora a RLS. */
export function assertRoleEnforcesRls(
  role: DatabaseRoleAttributes,
  variable = 'DATABASE_URL_APP',
): void {
  if (role.superuser || role.bypassRls) throw new UnsafeDatabaseRoleError(role, variable);
}

/** Lê os atributos do papel efetivo da conexão (`current_user`). */
export async function readCurrentRole(client: BasePrismaClient): Promise<DatabaseRoleAttributes> {
  const rows = await client.$queryRaw<DatabaseRoleAttributes[]>`
    SELECT r.rolname AS name, r.rolsuper AS superuser, r.rolbypassrls AS "bypassRls"
      FROM pg_catalog.pg_roles r
     WHERE r.rolname = current_user`;
  const role = rows[0];
  if (role === undefined) throw new Error('papel da conexão (current_user) não encontrado');
  return role;
}
