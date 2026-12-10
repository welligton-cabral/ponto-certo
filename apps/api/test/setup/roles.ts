import { readFileSync } from 'node:fs';

/**
 * Papéis do banco (ADR-001, Adendo A4/A5): a fonte única é o script de infra local
 * `docker/postgres/init/01-roles.sql`, copiado para o contêiner de teste. As senhas são
 * valores locais de desenvolvimento definidos nesse script (não são segredos); o harness
 * as lê dali para não manter uma segunda definição.
 */
export const ROLES_SCRIPT_URL = new URL(
  '../../../../docker/postgres/init/01-roles.sql',
  import.meta.url,
);

/** Banco que o script de papéis supõe (`ALTER DATABASE pontocerto OWNER TO pontocerto_migrator`). */
export const BOOTSTRAP_DATABASE = 'pontocerto';

export type PontoCertoRole =
  | 'pontocerto_migrator'
  | 'pontocerto_app'
  | 'pontocerto_auth'
  | 'pontocerto_worker'
  | 'pontocerto_ops';

export function readRolePasswords(): ReadonlyMap<string, string> {
  const script = readFileSync(ROLES_SCRIPT_URL, 'utf8');
  const passwords = new Map<string, string>();
  for (const match of script.matchAll(/CREATE ROLE (\w+)\b[^;]*?PASSWORD '([^']+)'/g)) {
    const [, role, password] = match;
    if (role !== undefined && password !== undefined) passwords.set(role, password);
  }
  return passwords;
}

export interface PostgresEndpoint {
  readonly host: string;
  readonly port: number;
}

/** URL de conexão de um papel `pontocerto_*` (senha lida de 01-roles.sql). */
export function roleUrl(
  endpoint: PostgresEndpoint,
  role: PontoCertoRole,
  database: string,
): string {
  const password = readRolePasswords().get(role);
  if (password === undefined) {
    throw new Error(`Papel ${role} não encontrado em docker/postgres/init/01-roles.sql`);
  }
  return buildUrl(endpoint, role, password, database);
}

export function buildUrl(
  endpoint: PostgresEndpoint,
  user: string,
  password: string,
  database: string,
): string {
  const url = new URL('postgresql://localhost');
  url.hostname = endpoint.host;
  url.port = String(endpoint.port);
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
}
