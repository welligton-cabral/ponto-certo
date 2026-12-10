import { randomUUID } from 'node:crypto';

import type { DynamicModule, Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { DestinationStream } from 'pino';
import request from 'supertest';

import { CliOutput } from '../../src/cli/cli-output.js';
import { ClientCreateCommand } from '../../src/cli/client-create.command.js';
import { signTestToken } from '../support/jwks.js';
import { bootTestApp, buildTestConfig, TEST_BASE_URL } from '../support/test-app.js';
import type { IsolationHarness } from './isolation-harness.js';
import type { Scope } from '#platform/auth-guard/scopes.js';
import type { Clock } from '#platform/clock/clock.js';
import type { AppEnvironment } from '#platform/config/app-config.js';
import type { OAuthJwks } from '#platform/config/oauth-jwks.js';

/**
 * Fábrica de tokens do harness (Story 1.3a Task 8.1; ADR-001 Adendo A7): clientes dos
 * tenants criados pelo **caminho real** (`client:create`, papel `pontocerto_ops`) e tokens
 * emitidos pelo **próprio `oidc-provider`** em `POST /oauth/token`.
 */

export interface IntegrationClient {
  readonly tenantId: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Saída descartada (o segredo não aparece no log dos testes). */
const silentOutput = (): CliOutput => new CliOutput({ write: () => true }, { write: () => true });

/** Cria cliente de integração com `ClientCreateCommand` (mesmo código da CLI). */
export async function createIntegrationClient(
  h: IsolationHarness,
  tenantId: string,
  scopes: readonly Scope[] = ['units:read'],
): Promise<IntegrationClient> {
  const result = await new ClientCreateCommand(h.ops, silentOutput()).run({
    tenant: tenantId,
    name: `cliente de teste ${tenantId.slice(-4)}`,
    scopes,
  });
  return { tenantId, clientId: result.clientId, clientSecret: result.clientSecret };
}

/**
 * App Nest completa contra o banco do worker (`pontocerto_app` + `pontocerto_auth`) e o Valkey real do
 * worker (1.5), com a sonda. Limites altos por padrão (`buildTestConfig`); `env` os troca
 * (ex.: limites baixos nas suítes de rate limit) e `valkeyUrl` troca o Valkey (porta fechada
 * para o caminho de falha, T5).
 */
export function bootIsolationApp(
  h: IsolationHarness,
  jwks?: OAuthJwks,
  options: {
    readonly extraModules?: readonly (Type | DynamicModule)[];
    readonly clock?: Clock;
    readonly env?: AppEnvironment;
    readonly valkeyUrl?: string;
    readonly logStream?: DestinationStream;
  } = {},
): Promise<NestExpressApplication> {
  const { env, valkeyUrl, ...boot } = options;
  return bootTestApp({
    config: buildTestConfig({
      databaseUrlApp: h.urlFor('pontocerto_app'),
      databaseUrlAuth: h.urlFor('pontocerto_auth'),
      valkeyUrl: valkeyUrl ?? h.valkeyUrl,
      ...(jwks === undefined ? {} : { jwks }),
      ...(env === undefined ? {} : { env }),
    }),
    withProbe: true,
    ...boot,
  });
}

/** `POST /oauth/token` com client credentials (`client_secret_basic`). */
export function requestToken(
  app: NestExpressApplication,
  credentials: { readonly clientId: string; readonly clientSecret: string },
  params: Readonly<Record<string, string>> = {},
): request.Test {
  return request(app.getHttpServer())
    .post('/oauth/token')
    .auth(credentials.clientId, credentials.clientSecret)
    .type('form')
    .send({ grant_type: 'client_credentials', ...params });
}

/** Access token emitido pelo provider (falha o teste se a emissão falhar). */
export async function issueAccessToken(
  app: NestExpressApplication,
  client: IntegrationClient,
  params: Readonly<Record<string, string>> = {},
): Promise<string> {
  const response = await requestToken(app, client, params).expect(200);
  return (response.body as { access_token: string }).access_token;
}

/** `client_id` fixo dos tokens de admin assinados pelo harness (ADR-007 Adendo A, L8). */
export const TEST_ADMIN_CLIENT_ID = 'kci_test_tenant_admin';

export interface TenantAdminToken {
  readonly token: string;
  /** `sub` (id da conta; UUID) — é o `actor_id` do registro de acesso (L5). */
  readonly subject: string;
}

/**
 * Token de `tenant_admin` para os testes (Story 1.4 Task 5.2; ADR-007 Adendo A, L8): nenhum
 * token emitido pela 1.3a carrega `access-logs:read` (exclusivo do admin; D5), e a emissão
 * real para admin (authorization code + PKCE) é da 1.3b. O harness assina, com a chave do
 * JWKS de teste carregado pela app, um access token com os claims de D6 (`iss`, `aud`,
 * `typ: at+jwt`, ES256, `exp` = `iat` + 900, `jti`, `tid`), `actor_type: 'user'`, `sub`
 * UUID aleatório e `client_id` fixo de teste. Só em `test/setup`; nada em `src/`.
 */
export async function signTenantAdminToken(
  jwks: OAuthJwks,
  tenantId: string,
  options: { readonly scopes?: readonly Scope[]; readonly subject?: string } = {},
): Promise<TenantAdminToken> {
  const key = jwks.keys[0];
  if (key === undefined) throw new Error('JWKS de teste sem chave');
  const subject = options.subject ?? randomUUID();
  const iat = Math.floor(Date.now() / 1000);
  const token = await signTestToken(key, {
    iss: `${TEST_BASE_URL}/oauth`,
    aud: `${TEST_BASE_URL}/v1`,
    sub: subject,
    client_id: TEST_ADMIN_CLIENT_ID,
    jti: randomUUID(),
    tid: tenantId,
    actor_type: 'user',
    scope: (options.scopes ?? ['access-logs:read']).join(' '),
    iat,
    exp: iat + 900,
  });
  return { token, subject };
}
