import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { type StartedValkeyContainer, ValkeyContainer } from '@testcontainers/valkey';
import type { TestProject } from 'vitest/node';

import { BOOTSTRAP_DATABASE, ROLES_SCRIPT_URL, roleUrl, type PostgresEndpoint } from './roles.js';

/** Banco migrado que serve de molde para o banco de cada worker do Vitest. */
export const TEMPLATE_DATABASE = 'pontocerto_template';
export const POSTGRES_IMAGE = 'postgres:17';
/** Mesma imagem do docker-compose.yml (ADR-003 Adendo A, T11). */
export const VALKEY_IMAGE = 'valkey/valkey:8';
/** Bancos lógicos do Valkey de teste: um por worker (índice = VITEST_POOL_ID; T11). */
export const VALKEY_DATABASES = 64;
// Superusuário só do setup (criar template e bancos por worker; Adendo A5); senha
// aleatória por execução, nunca exposta aos testes.
const SUPERUSER = 'postgres';

export interface IsolationDatabaseInfo extends PostgresEndpoint {
  readonly templateDatabase: string;
  /** Bancos clonados do template, um por worker (índice = VITEST_POOL_ID - 1). */
  readonly workerDatabases: readonly string[];
}

/** Valkey real dos testes de rate limit (T11): URL base, sem banco lógico. */
export interface IsolationValkeyInfo {
  readonly url: string;
  readonly databases: number;
}

declare module 'vitest' {
  export interface ProvidedContext {
    isolationDb: IsolationDatabaseInfo;
    isolationValkey: IsolationValkeyInfo;
  }
}

/**
 * `ValkeyContainer` (12.2.1) monta o comando do servidor no `start()`; aqui só acrescenta
 * `--databases 64`, para que cada worker do Vitest tenha o próprio banco lógico. Evita
 * importar o `GenericContainer` do pacote `testcontainers` transitivo (T11).
 */
class WorkerDatabasesValkeyContainer extends ValkeyContainer {
  override withCommand(command: string[]): this {
    return super.withCommand([...command, '--databases', String(VALKEY_DATABASES)]);
  }
}

async function startValkey(): Promise<StartedValkeyContainer> {
  try {
    return await new WorkerDatabasesValkeyContainer(VALKEY_IMAGE).start();
  } catch (error) {
    throw new Error(
      'Não foi possível subir o Valkey de teste (Testcontainers). A suíte de isolamento ' +
        'exige Docker em execução (Story 1.5, ADR-003 Adendo A, T11).',
      { cause: error },
    );
  }
}

const API_DIR = fileURLToPath(new URL('../../', import.meta.url));

async function psql(container: StartedPostgreSqlContainer, sql: string): Promise<void> {
  const result = await container.exec([
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    SUPERUSER,
    '-d',
    BOOTSTRAP_DATABASE,
    '-c',
    sql,
  ]);
  if (result.exitCode !== 0) {
    throw new Error(`psql falhou (${sql}): ${result.output}`);
  }
}

/** `prisma migrate deploy` como pontocerto_migrator (mesmo comando de `pnpm db:migrate`). */
function migrate(url: string): void {
  const require = createRequire(import.meta.url);
  const prismaCli = join(dirname(require.resolve('prisma/package.json')), 'build', 'index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: API_DIR,
    env: { ...process.env, DATABASE_URL_MIGRATOR: url },
    stdio: 'pipe',
  });
}

/**
 * Sobe PostgreSQL 17 real (Testcontainers), cria os papéis pelo script de infra
 * (Adendo A5), migra um banco-template como pontocerto_migrator e publica os dados de
 * conexão para os workers (que clonam o template: um banco por worker). Sobe também o
 * Valkey 8 real (Story 1.5; ADR-003 Adendo A, T11), com um banco lógico por worker.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const superuserPassword = randomBytes(18).toString('hex');
  let container: StartedPostgreSqlContainer;
  try {
    container = await new PostgreSqlContainer(POSTGRES_IMAGE)
      .withDatabase(BOOTSTRAP_DATABASE)
      .withUsername(SUPERUSER)
      .withPassword(superuserPassword)
      .withCopyFilesToContainer([
        {
          source: fileURLToPath(ROLES_SCRIPT_URL),
          target: '/docker-entrypoint-initdb.d/01-roles.sql',
        },
      ])
      .start();
  } catch (error) {
    throw new Error(
      'Não foi possível subir o PostgreSQL de teste (Testcontainers). A suíte de ' +
        'isolamento exige Docker em execução (Story 1.2 AC5).',
      { cause: error },
    );
  }

  let valkey: StartedValkeyContainer;
  try {
    valkey = await startValkey();
  } catch (error) {
    await container.stop();
    throw error;
  }

  const endpoint: PostgresEndpoint = { host: container.getHost(), port: container.getPort() };
  await psql(
    container,
    `CREATE DATABASE ${TEMPLATE_DATABASE} OWNER pontocerto_migrator TEMPLATE template0`,
  );
  migrate(roleUrl(endpoint, 'pontocerto_migrator', TEMPLATE_DATABASE));

  // Um banco por worker do Vitest, clonado do template migrado (testing-strategy.md).
  const workers = Math.max(1, project.globalConfig.maxWorkers);
  if (workers >= VALKEY_DATABASES) {
    throw new Error(`maxWorkers=${String(workers)} excede os bancos lógicos do Valkey de teste`);
  }
  const workerDatabases = Array.from({ length: workers }, (_, index) => `pontocerto_w${index + 1}`);
  for (const database of workerDatabases) {
    await psql(
      container,
      `CREATE DATABASE ${database} OWNER pontocerto_migrator TEMPLATE ${TEMPLATE_DATABASE}`,
    );
  }

  project.provide('isolationDb', {
    ...endpoint,
    templateDatabase: TEMPLATE_DATABASE,
    workerDatabases,
  });
  project.provide('isolationValkey', {
    url: valkey.getConnectionUrl(),
    databases: VALKEY_DATABASES,
  });

  return async () => {
    await Promise.all([container.stop(), valkey.stop()]);
  };
}
