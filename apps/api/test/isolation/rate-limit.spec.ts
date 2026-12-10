import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CliOutput } from '../../src/cli/cli-output.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from '../../src/cli/run-cli.js';
import { createIsolationHarness, type IsolationHarness } from '../setup/isolation-harness.js';
import {
  bootIsolationApp,
  createIntegrationClient,
  type IntegrationClient,
  issueAccessToken,
  requestToken,
} from '../setup/token-factory.js';
import { generateTestJwks } from '../support/jwks.js';
import { CLOSED_VALKEY_URL, TEST_BASE_URL } from '../support/test-app.js';
import type { Scope } from '#platform/auth-guard/scopes.js';
import type { OAuthJwks } from '#platform/config/oauth-jwks.js';

/**
 * Rate limit do `/v1` contra Valkey e PostgreSQL reais (Story 1.5 AC1–AC4; ADR-003 + Adendo A,
 * T1/T3/T5/T6/T7/T8/T10/T11): estouro por token (mesmo `client_id`, tokens renovados) e por
 * tenant (vários clientes), outro tenant não afetado, ordem dos guards (429 antes de 403),
 * 429 sem registro de acesso, cabeçalhos só no 429, limites por ambiente e por override do
 * tenant (`tenant:set-rate-limit`, cache de 60 s pelo `Clock`) e o seguro em memória com o
 * Valkey indisponível. Limites baixos por configuração; tokens reais do `oidc-provider`.
 */

let h: IsolationHarness;
let jwks: OAuthJwks;
let valkey: Redis;

const PROBE = '/v1/test-probe';
const RATE_LIMIT_HEADERS = [
  'retry-after',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
];
const silent = (): CliOutput => new CliOutput({ write: () => true }, { write: () => true });

const probe = (app: NestExpressApplication, token: string): request.Test =>
  request(app.getHttpServer()).get(PROBE).set('Authorization', `Bearer ${token}`);

/** Tenant com `tenant_settings` (o override é uma coluna dessa linha). */
async function tenantWithSettings(label: string): Promise<{ id: string; slug: string }> {
  const tenant = await h.createTenant(label);
  await h.ctx.runInTenant(tenant.id, () =>
    h.tenantPrisma.client.tenantSettings.create({ data: {} }),
  );
  return tenant;
}

/** 429 do `/v1` (T1/T10): problem+json `RATE_LIMITED`, `Retry-After` de 1 à janela e `RateLimit-*`. */
function expectRateLimited(response: request.Response, limit: number): void {
  expect(response.status).toBe(429);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(response.body).toMatchObject({
    code: 'RATE_LIMITED',
    status: 429,
    requestId: response.headers['x-request-id'],
  });
  const retryAfter = Number(response.headers['retry-after']);
  expect(retryAfter).toBeGreaterThanOrEqual(1);
  expect(retryAfter).toBeLessThanOrEqual(60);
  expect(response.headers['ratelimit-limit']).toBe(String(limit));
  expect(response.headers['ratelimit-remaining']).toBe('0');
  expect(response.headers['ratelimit-reset']).toBe(response.headers['retry-after']);
}

function expectNoRateLimitHeaders(response: request.Response): void {
  for (const header of RATE_LIMIT_HEADERS) expect(response.headers).not.toHaveProperty(header);
}

const recordsOf = (requestId: string) => h.migrator.accessLog.findMany({ where: { requestId } });

beforeAll(async () => {
  h = await createIsolationHarness();
  jwks = generateTestJwks();
  valkey = new Redis(h.valkeyUrl, { maxRetriesPerRequest: 1 });
});

afterAll(async () => {
  await valkey?.quit();
  await h?.close();
});

beforeEach(async () => {
  await h.flushValkey();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AC1 — limite por token (RATE_LIMIT_TOKEN_PER_MIN=3)', () => {
  let app: NestExpressApplication;
  let client: IntegrationClient;
  let tenantId: string;

  beforeAll(async () => {
    app = await bootIsolationApp(h, jwks, {
      env: { RATE_LIMIT_TOKEN_PER_MIN: '3', RATE_LIMIT_TENANT_PER_MIN: '1000' },
    });
  });

  // Tenant e cliente novos por teste: o bloqueio em memória do processo (T8) sobrevive ao
  // FLUSHDB do Valkey, então um balde já estourado não pode ser reaproveitado.
  beforeEach(async () => {
    tenantId = (await h.createTenant('rl-token')).id;
    client = await createIntegrationClient(h, tenantId);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('mesmo client_id com tokens renovados (jti diferentes) => mesmo balde; 4ª chamada => 429', async () => {
    const tokens = [
      await issueAccessToken(app, client),
      await issueAccessToken(app, client),
      await issueAccessToken(app, client),
      await issueAccessToken(app, client),
    ];
    expect(new Set(tokens).size).toBe(4);
    const info = vi.spyOn(Logger.prototype, 'log');

    for (const token of tokens.slice(0, 3)) {
      const ok = await probe(app, token).expect(200);
      // T10/OQ-39: nenhum cabeçalho de limite em 2xx.
      expectNoRateLimitHeaders(ok);
    }
    const refused = await probe(app, tokens[3] ?? '');
    expectRateLimited(refused, 3);

    // Recusa confirmada pelo contador => um rate_limit.exceeded, sem IP nem token.
    const exceeded = info.mock.calls.filter((call) => call[1] === 'rate_limit.exceeded');
    expect(exceeded).toHaveLength(1);
    expect(exceeded[0]?.[0]).toMatchObject({
      event: 'rate_limit.exceeded',
      limiter: 'api_token',
      requestId: refused.headers['x-request-id'],
      tenantId,
      clientId: client.clientId,
      route: PROBE,
    });
    expect(JSON.stringify(exceeded)).not.toMatch(/127\.0\.0\.1|Bearer|eyJ/);

    // Recusas seguintes (bloqueio em memória) seguem 429 e não logam de novo.
    expectRateLimited(await probe(app, tokens[0] ?? ''), 3);
    expect(info.mock.calls.filter((call) => call[1] === 'rate_limit.exceeded')).toHaveLength(1);
  });

  it('chaves no Valkey (T3): rl:tok:c:{client_id} e rl:ten:{tenant}, TTL ≤ 60 s, sem jti', async () => {
    const token = await issueAccessToken(app, client);
    await probe(app, token).expect(200);
    const keys = (await valkey.keys('rl:*')).sort();
    expect(keys).toContain(`rl:tok:c:${client.clientId}`);
    expect(keys).toContain(`rl:ten:${tenantId}`);
    const ttl = await valkey.pttl(`rl:tok:c:${client.clientId}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);
    expect(keys.some((key) => key.includes('jti') || key.includes(token.slice(-16)))).toBe(false);
  });

  it('429 não gera registro em app.access_logs; as chamadas aceitas geram (L3)', async () => {
    const token = await issueAccessToken(app, client);
    const accepted: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      accepted.push((await probe(app, token).expect(200)).headers['x-request-id'] as string);
    }
    const refused = await probe(app, token).expect(429);
    await expect(recordsOf(refused.headers['x-request-id'] as string)).resolves.toEqual([]);
    for (const requestId of accepted) {
      await expect(recordsOf(requestId)).resolves.toHaveLength(1);
    }
  });

  it('rota @Public (GET /v1/health) não é limitada pela aplicação (T6)', async () => {
    for (let i = 0; i < 6; i += 1) {
      const response = await request(app.getHttpServer()).get('/v1/health').expect(200);
      expectNoRateLimitHeaders(response);
    }
    expect(await valkey.keys('rl:*')).toEqual([]);
  });
});

describe('AC2 — limite agregado por tenant (TOKEN=3, TENANT=5)', () => {
  let app: NestExpressApplication;
  let tokensA: string[];
  let tokenB: string;

  beforeAll(async () => {
    app = await bootIsolationApp(h, jwks, {
      env: { RATE_LIMIT_TOKEN_PER_MIN: '3', RATE_LIMIT_TENANT_PER_MIN: '5' },
    });
  });

  // Tenants novos por teste (o bloqueio em memória sobrevive ao FLUSHDB).
  beforeEach(async () => {
    const a = (await h.createTenant('rl-ten-a')).id;
    const b = (await h.createTenant('rl-ten-b')).id;
    const clientsA = [
      await createIntegrationClient(h, a),
      await createIntegrationClient(h, a),
      await createIntegrationClient(h, a),
    ];
    tokensA = [];
    for (const client of clientsA) tokensA.push(await issueAccessToken(app, client));
    tokenB = await issueAccessToken(app, await createIntegrationClient(h, b));
  });

  afterAll(async () => {
    await app?.close();
  });

  it('três clientes do tenant A, cada um abaixo do limite por token, somam acima do tenant => 429; B não é afetado', async () => {
    const [t1 = '', t2 = '', t3 = ''] = tokensA;
    for (const token of [t1, t1, t2, t2, t3]) await probe(app, token).expect(200);
    expectRateLimited(await probe(app, t3), 5);
    expectRateLimited(await probe(app, t1), 5);
    // Tenant B tem balde próprio.
    for (let i = 0; i < 3; i += 1) await probe(app, tokenB).expect(200);
  });

  it('recusa por token não consome o balde do tenant', async () => {
    const [t1 = '', t2 = ''] = tokensA;
    for (let i = 0; i < 3; i += 1) await probe(app, t1).expect(200);
    // 4ª e 5ª de t1: recusadas pelo limite por token (3), sem tocar o tenant (fica em 3).
    expectRateLimited(await probe(app, t1), 3);
    expectRateLimited(await probe(app, t1), 3);
    await probe(app, t2).expect(200);
    await probe(app, t2).expect(200);
    // Agora o tenant está em 5: a próxima é recusada pelo limite do tenant.
    expectRateLimited(await probe(app, t2), 5);
  });
});

describe('ordem dos guards: JwtAuthGuard → RateLimitGuard → ScopesGuard', () => {
  let app: NestExpressApplication;
  let token: string;

  beforeAll(async () => {
    app = await bootIsolationApp(h, jwks, {
      env: { RATE_LIMIT_TOKEN_PER_MIN: '2', RATE_LIMIT_TENANT_PER_MIN: '1000' },
    });
    const tenantId = (await h.createTenant('rl-order')).id;
    const scopes: Scope[] = ['employees:read'];
    token = await issueAccessToken(app, await createIntegrationClient(h, tenantId, scopes));
  });

  afterAll(async () => {
    await app?.close();
  });

  it('sem o scope exigido e acima do limite => 429 (não 403), sem registro de acesso', async () => {
    const denied = await probe(app, token).expect(403);
    await probe(app, token).expect(403);
    await expect(recordsOf(denied.headers['x-request-id'] as string)).resolves.toHaveLength(1);
    const refused = await probe(app, token);
    expectRateLimited(refused, 2);
    await expect(recordsOf(refused.headers['x-request-id'] as string)).resolves.toEqual([]);
  });

  it('token inválido => 401 antes do limitador (não consome)', async () => {
    for (let i = 0; i < 4; i += 1) await probe(app, 'nao-e-um-jwt').expect(401);
    expect(await valkey.keys('rl:*')).toEqual([]);
  });
});

describe('AC3 — valores sem alteração de código: ambiente e override por tenant (T7)', () => {
  let app: NestExpressApplication;
  let now: number;
  let a: { id: string; slug: string };
  let tokenA: string;
  let tokenB: string;
  const cli = (args: string[]): Promise<number> =>
    runCli(['tenant:set-rate-limit', ...args], {
      output: silent(),
      env: {
        APP_ENV: 'test',
        PUBLIC_BASE_URL: TEST_BASE_URL,
        DATABASE_URL_OPS: h.urlFor('pontocerto_ops'),
      },
    });

  beforeAll(async () => {
    now = Date.now();
    app = await bootIsolationApp(h, jwks, {
      env: { RATE_LIMIT_TOKEN_PER_MIN: '1000', RATE_LIMIT_TENANT_PER_MIN: '3' },
      // Relógio controlado: o cache de 60 s dos limites do tenant é medido pelo Clock.
      clock: { now: () => new Date(now) },
    });
    a = await tenantWithSettings('rl-ovr-a');
    const b = await tenantWithSettings('rl-ovr-b');
    tokenA = await issueAccessToken(app, await createIntegrationClient(h, a.id));
    tokenB = await issueAccessToken(app, await createIntegrationClient(h, b.id));
  });

  afterAll(async () => {
    await app?.close();
  });

  it('override do tenant A vale para A após expirar o cache; B segue no default; default volta ao ambiente', async () => {
    // Default do ambiente (3) em A; o cache de A fica com 3.
    for (let i = 0; i < 3; i += 1) await probe(app, tokenA).expect(200);
    expectRateLimited(await probe(app, tokenA), 3);

    await expect(
      cli(['--tenant', a.slug, '--operator', 'ops.ana', '--tenant-per-min', '6']),
    ).resolves.toBe(EXIT_OK);
    await expect(
      h.migrator.tenantSettings.findUniqueOrThrow({ where: { tenantId: a.id } }),
    ).resolves.toMatchObject({ rateLimitTenantPerMin: 6, rateLimitTokenPerMin: null });

    // Ainda no cache (59 s): continua 3.
    now += 59_000;
    expectRateLimited(await probe(app, tokenA), 3);

    // Cache expirado: limite 6 sobre o mesmo contador da janela (4 até aqui; a recusa servida
    // pelo bloqueio em memória não chegou ao Valkey): 5ª e 6ª aceitas, 7ª recusada.
    now += 1_000;
    await probe(app, tokenA).expect(200);
    await probe(app, tokenA).expect(200);
    expectRateLimited(await probe(app, tokenA), 6);

    // B não é afetado pelo override de A.
    for (let i = 0; i < 3; i += 1) await probe(app, tokenB).expect(200);
    expectRateLimited(await probe(app, tokenB), 3);

    // `default` grava NULL e volta ao valor do ambiente (após o cache).
    await expect(
      cli(['--tenant', a.id, '--operator', 'ops.ana', '--tenant-per-min', 'default']),
    ).resolves.toBe(EXIT_OK);
    now += 60_000;
    expectRateLimited(await probe(app, tokenA), 3);
  });

  it('override do limite por token', async () => {
    await expect(
      cli([
        '--tenant',
        a.slug,
        '--operator',
        'ops.ana',
        '--token-per-min',
        '1',
        '--tenant-per-min',
        '100',
      ]),
    ).resolves.toBe(EXIT_OK);
    now += 60_000;
    await probe(app, tokenA).expect(200);
    expectRateLimited(await probe(app, tokenA), 1);
    await expect(
      cli([
        '--tenant',
        a.slug,
        '--operator',
        'ops.ana',
        '--token-per-min',
        'default',
        '--tenant-per-min',
        'default',
      ]),
    ).resolves.toBe(EXIT_OK);
  });

  it('pontocerto_ops: UPDATE de outra coluna => permission denied; valor fora da faixa => CHECK', async () => {
    const t = await tenantWithSettings('rl-grant');
    const update = (data: Record<string, number>) =>
      h.ops.provisioningTx(async (tx) => {
        await tx.enterTenant(t.id);
        await tx.client.tenantSettings.update({ where: { tenantId: t.id }, data });
      });
    await expect(update({ biometricRetentionGraceDays: 5 })).rejects.toThrow(/permission denied/i);
    await expect(update({ rateLimitTenantPerMin: 0 })).rejects.toThrow(/check|violat/i);
    await expect(update({ rateLimitTokenPerMin: 100_001 })).rejects.toThrow(/check|violat/i);
    await expect(update({ rateLimitTokenPerMin: 100_000 })).resolves.toBeUndefined();
  });

  it('pontocerto_ops no contexto de A não altera a linha de B (RLS; QA TEST-003)', async () => {
    const tA = await tenantWithSettings('rl-xt-a');
    const tB = await tenantWithSettings('rl-xt-b');
    const before = await h.migrator.tenantSettings.findUniqueOrThrow({
      where: { tenantId: tB.id },
    });
    await expect(
      h.ops.provisioningTx(async (tx) => {
        await tx.enterTenant(tA.id);
        await tx.client.tenantSettings.update({
          where: { tenantId: tB.id },
          data: { rateLimitTenantPerMin: 7, rateLimitTokenPerMin: 7 },
        });
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
    const rows = await h.ops.provisioningTx(async (tx) => {
      await tx.enterTenant(tA.id);
      return tx.client
        .$executeRaw`UPDATE app.tenant_settings SET rate_limit_token_per_min = 7 WHERE tenant_id = ${tB.id}::uuid`;
    });
    expect(rows).toBe(0);
    await expect(
      h.migrator.tenantSettings.findUniqueOrThrow({ where: { tenantId: tB.id } }),
    ).resolves.toEqual(before);
  });

  it('CLI: faixa inválida e --operator ausente => 2; tenant inexistente => 1 (nada gravado)', async () => {
    await expect(
      cli(['--tenant', a.slug, '--operator', 'ops.ana', '--tenant-per-min', '0']),
    ).resolves.toBe(EXIT_USAGE);
    await expect(cli(['--tenant', a.slug, '--tenant-per-min', '10'])).resolves.toBe(EXIT_USAGE);
    await expect(
      cli(['--tenant', 'nao-existe', '--operator', 'ops.ana', '--tenant-per-min', '10']),
    ).resolves.toBe(EXIT_FAILURE);
    await expect(
      h.migrator.tenantSettings.findUniqueOrThrow({ where: { tenantId: a.id } }),
    ).resolves.toMatchObject({ rateLimitTenantPerMin: null, rateLimitTokenPerMin: null });
  });
});

describe('AC3 — limite só por ambiente: outro valor muda o comportamento', () => {
  it('RATE_LIMIT_TOKEN_PER_MIN=1 => a 2ª chamada é recusada', async () => {
    const app = await bootIsolationApp(h, jwks, { env: { RATE_LIMIT_TOKEN_PER_MIN: '1' } });
    try {
      const tenantId = (await h.createTenant('rl-env')).id;
      const token = await issueAccessToken(app, await createIntegrationClient(h, tenantId));
      await probe(app, token).expect(200);
      expectRateLimited(await probe(app, token), 1);
    } finally {
      await app.close();
    }
  });
});

describe('Valkey indisponível (T5): seguro em memória e rate_limit.store_unavailable', () => {
  let app: NestExpressApplication;
  let client: IntegrationClient;

  beforeAll(async () => {
    app = await bootIsolationApp(h, jwks, {
      valkeyUrl: CLOSED_VALKEY_URL,
      env: {
        RATE_LIMIT_TOKEN_PER_MIN: '2',
        RATE_LIMIT_TENANT_PER_MIN: '1000',
        RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN: '3',
      },
    });
    client = await createIntegrationClient(h, (await h.createTenant('rl-down')).id);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('/v1 e /oauth/token seguem servidos e limitados pelo seguro em memória; o evento é emitido com throttle', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const token = await issueAccessToken(app, client); // 1ª emissão (IP: 1/3)
    await probe(app, token).expect(200);
    await probe(app, token).expect(200);
    expectRateLimited(await probe(app, token), 2);

    await requestToken(app, client).expect(200); // 2/3
    await requestToken(app, client).expect(200); // 3/3
    const refused = await requestToken(app, client);
    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'rate limit exceeded',
    });

    const unavailable = warn.mock.calls
      .filter((call) => call[1] === 'rate_limit.store_unavailable')
      .map((call) => call[0] as { limiter: string; errorName: string });
    const limiters = unavailable.map((event) => event.limiter);
    expect(limiters).toContain('api_token');
    expect(limiters).toContain('oauth_ip');
    // Throttle: no máximo um por limiter na janela de 10 s do teste.
    expect(limiters.filter((l) => l === 'api_token')).toHaveLength(1);
    expect(limiters.filter((l) => l === 'oauth_ip')).toHaveLength(1);
    expect(JSON.stringify(unavailable)).not.toMatch(/127\.0\.0\.1|redis:|kci_/);
  });
});
