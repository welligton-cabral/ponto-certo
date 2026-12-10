import type { DynamicModule, Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { PARAMS_PROVIDER_TOKEN, type Params } from 'nestjs-pino';
import type { DestinationStream } from 'pino';

import { AppModule } from '../../src/app.module.js';
import { configureHttpApp } from '../../src/app.setup.js';
import { generateTestJwks } from './jwks.js';
import { TestProbeModule } from './test-probe.controller.js';
import { Clock } from '#platform/clock/clock.js';
import {
  AppConfig,
  type AppEnvironment,
  parseAppConfig,
  readPackageVersion,
} from '#platform/config/app-config.js';
import type { OAuthJwks } from '#platform/config/oauth-jwks.js';
import { DatabaseRoleGuard } from '#platform/database/database-role.guard.js';
import { buildLoggerOptions } from '#platform/observability/logger.options.js';

/** Base pública usada nos testes (issuer `.../oauth`, audiência `.../v1`). */
export const TEST_BASE_URL = 'http://api.pontocerto.test';
/** URL válida e inalcançável (porta 1): para e2e que não tocam o banco. */
export const UNUSED_DB_URL = 'postgresql://pontocerto_app:unused@127.0.0.1:1/pontocerto';
/**
 * Valkey em porta fechada (ADR-003 Adendo A, T11): e2e sem Docker; o limitador cai no seguro
 * em memória (T5) e nenhum teste e2e depende dele.
 */
export const CLOSED_VALKEY_URL = 'redis://127.0.0.1:1';
/** Limite alto dos testes que não exercitam o limitador (Task 5.8): nenhum esbarra nele. */
export const HIGH_TEST_RATE_LIMIT = '10000';

export interface TestConfigOptions {
  readonly databaseUrlApp?: string;
  readonly databaseUrlAuth?: string;
  /** `VALKEY_URL`; padrão: porta fechada (`CLOSED_VALKEY_URL`). */
  readonly valkeyUrl?: string;
  readonly jwks?: OAuthJwks;
  readonly env?: AppEnvironment;
}

/** `AppConfig` da API para testes: chaves em memória, sem segredo versionado. */
export function buildTestConfig(options: TestConfigOptions = {}): AppConfig {
  return new AppConfig(
    parseAppConfig(
      {
        APP_ENV: 'test',
        LOG_LEVEL: 'silent',
        PUBLIC_BASE_URL: TEST_BASE_URL,
        DATABASE_URL_APP: options.databaseUrlApp ?? UNUSED_DB_URL,
        DATABASE_URL_AUTH: options.databaseUrlAuth ?? UNUSED_DB_URL,
        OAUTH_JWKS: JSON.stringify(options.jwks ?? generateTestJwks()),
        VALKEY_URL: options.valkeyUrl ?? CLOSED_VALKEY_URL,
        RATE_LIMIT_TENANT_PER_MIN: HIGH_TEST_RATE_LIMIT,
        RATE_LIMIT_TOKEN_PER_MIN: HIGH_TEST_RATE_LIMIT,
        RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN: HIGH_TEST_RATE_LIMIT,
        RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN: HIGH_TEST_RATE_LIMIT,
        ...options.env,
      },
      readPackageVersion(),
    ),
  );
}

export interface BootOptions {
  readonly config: AppConfig;
  /** Registra a rota só de teste `GET|POST /v1/test-probe` (D5). */
  readonly withProbe?: boolean;
  /** Desliga a guarda de papel do banco (e2e sem banco). */
  readonly skipDatabaseRoleGuard?: boolean;
  /** Módulos só de teste (ex.: sondas do registro de acesso, Story 1.4). */
  readonly extraModules?: readonly (Type | DynamicModule)[];
  /** Relógio fixo (ex.: mês sem partição para forçar falha de gravação, OQ-31). */
  readonly clock?: Clock;
  /**
   * Captura o log técnico (Story 1.7, E8): o logger de produção (`buildLoggerOptions`, com os
   * mesmos `REDACTED_PATHS`), em nível `info`, escrevendo neste destino em vez do stdout.
   */
  readonly logStream?: DestinationStream;
}

/** App Nest completa (mesmo `configureHttpApp` de `main.api.ts`). */
export async function bootTestApp(options: BootOptions): Promise<NestExpressApplication> {
  let builder = Test.createTestingModule({
    imports: [
      AppModule,
      ...(options.withProbe === true ? [TestProbeModule] : []),
      ...(options.extraModules ?? []),
    ],
  })
    .overrideProvider(AppConfig)
    .useValue(options.config);
  if (options.clock !== undefined) {
    builder = builder.overrideProvider(Clock).useValue(options.clock);
  }
  if (options.logStream !== undefined) {
    const production = buildLoggerOptions(options.config).pinoHttp;
    const params: Params = {
      pinoHttp: [
        { ...(production as object), level: 'info' },
        options.logStream,
      ] as Params['pinoHttp'],
    };
    builder = builder.overrideProvider(PARAMS_PROVIDER_TOKEN).useValue(params);
  }
  if (options.skipDatabaseRoleGuard === true) {
    builder = builder.overrideProvider(DatabaseRoleGuard).useValue({});
  }
  const moduleRef = await builder.compile();
  const app = configureHttpApp(
    moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true }),
  );
  await app.init();
  return app;
}
