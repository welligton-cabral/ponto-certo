import { randomUUID } from 'node:crypto';

import { Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { inject } from 'vitest';

import { buildTestConfig } from '../support/test-app.js';
import { roleUrl, type PontoCertoRole, type PostgresEndpoint } from './roles.js';
import { AppConfig } from '#platform/config/app-config.js';
import { AuthPrismaService } from '#platform/database/auth-prisma.service.js';
import { DatabaseModule } from '#platform/database/database.module.js';
import { OpsPrismaService } from '#platform/database/ops-prisma.service.js';
import {
  type BasePrismaClient,
  createPrismaClient,
} from '#platform/database/prisma-client.factory.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { RequestContext } from '#platform/request-context/request-context.js';
import { RequestContextModule } from '#platform/request-context/request-context.module.js';

/** Tenant semeado pelo harness (linha em app.tenants). */
export interface SeededTenant {
  readonly id: string;
  readonly slug: string;
}

/**
 * Harness de isolamento (Story 1.2; reutilizado pelas 1.3a/1.4/1.6+):
 * - `tenantPrisma`/`ctx`: wiring real do Nest (`DatabaseModule` + `RequestContextModule`)
 *   conectado como `pontocerto_app` ao banco do worker;
 * - `ormOnly`: o mesmo `TenantPrismaService` sobre `pontocerto_migrator` (BYPASSRLS), para
 *   provar a barreira do ORM sem a RLS;
 * - `app`: client base como `pontocerto_app` sem extensão (SQL cru; prova a RLS sem o ORM);
 * - `migrator`: client base como `pontocerto_migrator` — caminho privilegiado restrito a
 *   `test/setup/**` (sementes de `app.tenants` e verificação de dados; Adendo A6);
 * - `authPrisma`: `AuthPrismaService` do wiring real (`pontocerto_auth`; 1.3a);
 * - `ops`: `OpsPrismaService` como `pontocerto_ops` (CLI de provisionamento; 1.3a);
 * - `valkeyUrl`/`flushValkey`: banco lógico do Valkey real do worker (1.5; ADR-003 Adendo A,
 *   T11). As suítes de rate limit limpam o próprio banco em `beforeEach`.
 */
export interface IsolationHarness {
  readonly database: string;
  readonly ctx: RequestContext;
  readonly tenantPrisma: TenantPrismaService;
  readonly ormOnly: TenantPrismaService;
  readonly app: BasePrismaClient;
  readonly migrator: BasePrismaClient;
  readonly authPrisma: AuthPrismaService;
  readonly ops: OpsPrismaService;
  /** `VALKEY_URL` do banco lógico do worker (índice = VITEST_POOL_ID). */
  readonly valkeyUrl: string;
  /** `FLUSHDB` no banco lógico do worker (nunca nos dos outros workers). */
  flushValkey(): Promise<void>;
  /** Insere um tenant novo (slug único) pela conexão pontocerto_migrator. */
  createTenant(label: string): Promise<SeededTenant>;
  /** URL de um papel no banco do worker. */
  urlFor(role: PontoCertoRole): string;
  /**
   * Client base (sem extensão) de um papel no banco do worker, para SQL cru por papel
   * (ex.: `pontocerto_worker`, `pontocerto_ops` na 1.4). Quem chama faz `$disconnect()`.
   */
  connect(role: PontoCertoRole): BasePrismaClient;
  close(): Promise<void>;
}

/** Substitui o ConfigModule: AppConfig apontando para o banco do worker. */
@Module({})
class HarnessConfigModule {}

/** Banco do worker atual (clonado do template migrado no global setup). */
export function workerDatabase(): { endpoint: PostgresEndpoint; database: string } {
  const info = inject('isolationDb');
  const poolId = Number(process.env.VITEST_POOL_ID ?? '1');
  const database = info.workerDatabases[poolId - 1];
  if (database === undefined) {
    throw new Error(`Sem banco para o worker VITEST_POOL_ID=${String(poolId)}`);
  }
  return { endpoint: { host: info.host, port: info.port }, database };
}

/**
 * Wiring real do Nest (`DatabaseModule` + `RequestContextModule`) com `DATABASE_URL_APP`
 * e `DATABASE_URL_AUTH` apontando para o banco do worker; `init()` roda os hooks de
 * bootstrap (inclusive a guarda de papel do banco, SEC-001, para os dois papéis).
 */
export async function bootDatabaseModule(
  databaseUrlApp: string,
  databaseUrlAuth: string,
): Promise<TestingModule> {
  const config = buildTestConfig({ databaseUrlApp, databaseUrlAuth });
  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [
      {
        module: HarnessConfigModule,
        global: true,
        providers: [{ provide: AppConfig, useValue: config }],
        exports: [AppConfig],
      },
      RequestContextModule,
      DatabaseModule,
    ],
  }).compile();
  try {
    await moduleRef.init();
  } catch (error) {
    await moduleRef.close();
    throw error;
  }
  return moduleRef;
}

/** URL do banco lógico do Valkey do worker atual (T11). */
export function workerValkeyUrl(): string {
  const info = inject('isolationValkey');
  const poolId = Number(process.env.VITEST_POOL_ID ?? '1');
  if (!Number.isInteger(poolId) || poolId < 1 || poolId >= info.databases) {
    throw new Error(`Sem banco Valkey para o worker VITEST_POOL_ID=${String(poolId)}`);
  }
  return `${info.url}/${String(poolId)}`;
}

export async function createIsolationHarness(): Promise<IsolationHarness> {
  const { endpoint, database } = workerDatabase();
  const valkeyUrl = workerValkeyUrl();
  let valkey: Redis | undefined;
  const urlFor = (role: PontoCertoRole): string => roleUrl(endpoint, role, database);

  const moduleRef = await bootDatabaseModule(urlFor('pontocerto_app'), urlFor('pontocerto_auth'));

  const ctx = moduleRef.get(RequestContext);
  const tenantPrisma = moduleRef.get(TenantPrismaService);
  const ormOnly = new TenantPrismaService(
    createPrismaClient({ connectionString: urlFor('pontocerto_migrator'), maxConnections: 2 }),
    ctx,
  );
  const app = createPrismaClient({ connectionString: urlFor('pontocerto_app'), maxConnections: 2 });
  const migrator = createPrismaClient({
    connectionString: urlFor('pontocerto_migrator'),
    maxConnections: 2,
  });
  const authPrisma = moduleRef.get(AuthPrismaService);
  const ops = new OpsPrismaService(
    createPrismaClient({ connectionString: urlFor('pontocerto_ops'), maxConnections: 2 }),
  );

  return {
    database,
    ctx,
    tenantPrisma,
    ormOnly,
    app,
    migrator,
    authPrisma,
    ops,
    valkeyUrl,
    async flushValkey(): Promise<void> {
      valkey ??= new Redis(valkeyUrl, { maxRetriesPerRequest: 1 });
      await valkey.flushdb();
    },
    urlFor,
    connect: (role: PontoCertoRole): BasePrismaClient =>
      createPrismaClient({ connectionString: urlFor(role), maxConnections: 1 }),
    async createTenant(label: string): Promise<SeededTenant> {
      const slug = `${label}-${randomUUID()}`;
      const tenant = await migrator.tenant.create({ data: { name: `Tenant ${label}`, slug } });
      return { id: tenant.id, slug: tenant.slug };
    },
    async close(): Promise<void> {
      await Promise.all([
        ormOnly.disconnect(),
        app.$disconnect(),
        migrator.$disconnect(),
        ops.disconnect(),
        valkey?.quit(),
      ]);
      await moduleRef.close();
    },
  };
}
