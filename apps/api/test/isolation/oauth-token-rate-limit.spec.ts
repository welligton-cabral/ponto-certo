import { createHash } from 'node:crypto';

import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIsolationHarness, type IsolationHarness } from '../setup/isolation-harness.js';
import {
  bootIsolationApp,
  createIntegrationClient,
  type IntegrationClient,
  requestToken,
} from '../setup/token-factory.js';
import { AuthServer } from '#modules/auth/auth-server.js';

/**
 * Limite de `POST /oauth/token` contra Valkey e PostgreSQL reais (Story 1.5 AC5; ADR-003
 * Adendo A, T1–T4; origem: QA SEC-001 da 1.3a): middleware Express antes do `oidc-provider`,
 * por `client_id` (do `Authorization: Basic`) e por IP (`req.ip`, `X-Forwarded-For` ignorado).
 * A recusa sai no formato OAuth e **não** chega à verificação do segredo (`scrypt`): o espião
 * em `compareClientSecret` (ponto de extensão de D1) não é chamado depois do estouro.
 */

let h: IsolationHarness;
let valkey: Redis;

const OAUTH_429_BODY = {
  error: 'temporarily_unavailable',
  error_description: 'rate limit exceeded',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Espião na verificação do segredo (scrypt; D1), chamando a implementação real. */
const spyOnSecretCheck = (app: NestExpressApplication) =>
  vi.spyOn(
    app.get(AuthServer).provider.Client.prototype as unknown as {
      compareClientSecret: (secret: string) => Promise<boolean>;
    },
    'compareClientSecret',
  );

function expectOAuthRateLimited(response: request.Response, limit: number): void {
  expect(response.status).toBe(429);
  expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual(OAUTH_429_BODY);
  expect(response.headers['x-request-id']).toMatch(UUID);
  const retryAfter = Number(response.headers['retry-after']);
  expect(retryAfter).toBeGreaterThanOrEqual(1);
  expect(retryAfter).toBeLessThanOrEqual(60);
  expect(response.headers['ratelimit-limit']).toBe(String(limit));
  expect(response.headers['ratelimit-remaining']).toBe('0');
  expect(response.headers['ratelimit-reset']).toBe(response.headers['retry-after']);
}

const basic = (clientId: string, secret = 'kcs_qualquer'): string =>
  `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`;

/** Cada caractere como `%XX` (o provider decodifica id e segredo como x-www-form-urlencoded). */
const percentEncodeAll = (value: string): string =>
  [...Buffer.from(value, 'utf8')]
    .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`)
    .join('');

/**
 * `Basic` com base64 não canônico (bits finais não usados alterados) das credenciais reais. Se o
 * tamanho for múltiplo de 3 (sem bits sobrando), percent-encoda o 1º caractere do id, que o
 * provider decodifica de volta (QA SEC-001).
 */
function nonCanonicalBasic(clientId: string, secret: string): string {
  let raw = `${clientId}:${secret}`;
  if (raw.length % 3 === 0) raw = `${percentEncodeAll(clientId.slice(0, 1))}${raw.slice(1)}`;
  const canonical = Buffer.from(raw, 'utf8').toString('base64');
  const body = canonical.replace(/=+$/, '');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const last = alphabet[alphabet.indexOf(body.at(-1) ?? 'A') + 1] ?? 'A';
  const encoded = `${body.slice(0, -1)}${last}${canonical.slice(body.length)}`;
  expect(encoded).not.toBe(canonical);
  expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(raw);
  return `Basic ${encoded}`;
}

const tokenRequest = (
  app: NestExpressApplication,
  authorization?: string,
  path = '/oauth/token',
) => {
  const req = request(app.getHttpServer()).post(path).type('form');
  if (authorization !== undefined) req.set('Authorization', authorization);
  return req.send({ grant_type: 'client_credentials' });
};

beforeAll(async () => {
  h = await createIsolationHarness();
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

describe('AC5 — por client_id (RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN=3, IP alto)', () => {
  let app: NestExpressApplication;
  let tenantId: string;

  beforeAll(async () => {
    app = await bootIsolationApp(h, undefined, {
      env: {
        RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN: '3',
        RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN: '1000',
      },
    });
    tenantId = (await h.createTenant('otk-cid')).id;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('4ª emissão do mesmo client_id => 429 OAuth sem chamar a verificação do segredo; outro client_id segue', async () => {
    const client = await createIntegrationClient(h, tenantId);
    const other = await createIntegrationClient(h, tenantId);
    const secretCheck = spyOnSecretCheck(app);
    const info = vi.spyOn(Logger.prototype, 'log');

    for (let i = 0; i < 3; i += 1) {
      const ok = await requestToken(app, client).expect(200);
      expect(ok.headers).not.toHaveProperty('ratelimit-limit');
      expect(ok.headers).not.toHaveProperty('retry-after');
    }
    expect(secretCheck).toHaveBeenCalledTimes(3);

    const refused = await requestToken(app, client);
    expectOAuthRateLimited(refused, 3);
    // Caminho com maiúsculas e barra final casa o mesmo endpoint (T3).
    expectOAuthRateLimited(
      await tokenRequest(app, basic(client.clientId, client.clientSecret), '/oauth/TOKEN/'),
      3,
    );
    // Segredo errado também é recusado antes do scrypt.
    expectOAuthRateLimited(await tokenRequest(app, basic(client.clientId, 'kcs_errado')), 3);
    expect(secretCheck).toHaveBeenCalledTimes(3);

    // Balde por client_id: outro cliente do mesmo IP segue emitindo.
    await requestToken(app, other).expect(200);
    expect(secretCheck).toHaveBeenCalledTimes(4);

    const exceeded = info.mock.calls.filter((call) => call[1] === 'rate_limit.exceeded');
    expect(exceeded).toHaveLength(1);
    expect(exceeded[0]?.[0]).toMatchObject({
      event: 'rate_limit.exceeded',
      limiter: 'oauth_client',
      clientId: client.clientId,
      route: '/oauth/token',
      requestId: refused.headers['x-request-id'],
    });
    expect(JSON.stringify(exceeded)).not.toMatch(/127\.0\.0\.1|kcs_|Basic/);
  });

  it('X-Request-Id do cliente nunca é reaproveitado; 429 não gera registro de acesso', async () => {
    const client = await createIntegrationClient(h, tenantId);
    for (let i = 0; i < 3; i += 1) await requestToken(app, client).expect(200);
    const logsBefore = await h.migrator.accessLog.count();
    const refused = await requestToken(app, client).set('X-Request-Id', 'fornecido-pelo-cliente');
    expectOAuthRateLimited(refused, 3);
    expect(refused.headers['x-request-id']).not.toBe('fornecido-pelo-cliente');
    await expect(h.migrator.accessLog.count()).resolves.toBe(logsBefore);
  });

  it('chaves no Valkey (T3): rl:otk:ip:{ip} e rl:otk:cid:{client_id}; nada do segredo', async () => {
    const client = await createIntegrationClient(h, tenantId);
    await requestToken(app, client).expect(200);
    const keys = (await valkey.keys('rl:*')).sort();
    expect(keys).toEqual([`rl:otk:cid:${client.clientId}`, 'rl:otk:ip:127.0.0.1'].sort());
    expect(keys.join(' ')).not.toContain(client.clientSecret);
  });

  it('Authorization que o provider recusa antes do scrypt (ausente, outro esquema, base64 inválido) => só IP', async () => {
    const secretCheck = spyOnSecretCheck(app);
    for (const authorization of [undefined, 'Basic !!!', 'Bearer x']) {
      for (let i = 0; i < 4; i += 1) {
        const response = await tokenRequest(app, authorization);
        expect(response.status).toBe(400);
      }
    }
    expect(secretCheck).not.toHaveBeenCalled();
    expect(await valkey.keys('rl:otk:cid:*')).toEqual([]);
    await expect(valkey.get('rl:otk:ip:127.0.0.1')).resolves.toBe('12');
  });

  it('client_id fora da forma que o provider aceita => balde por hash (nunca só IP)', async () => {
    for (let i = 0; i < 3; i += 1) {
      expect((await tokenRequest(app, basic('kci invalido'))).status).toBe(401);
    }
    expectOAuthRateLimited(await tokenRequest(app, basic('kci invalido')), 3);
    expect(await valkey.keys('rl:otk:cid:*')).toEqual([
      `rl:otk:cid:sha256:${createHash('sha256').update('kci invalido').digest('base64url')}`,
    ]);
  });

  it('client_secret no corpo (client_secret_post não habilitado) não chega ao scrypt', async () => {
    const client = await createIntegrationClient(h, tenantId);
    const secretCheck = spyOnSecretCheck(app);
    const response = await request(app.getHttpServer()).post('/oauth/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.clientId,
      client_secret: client.clientSecret,
    });
    expect(response.status).toBe(401);
    expect(secretCheck).not.toHaveBeenCalled();
  });

  /**
   * QA SEC-001: variantes do cabeçalho que o oidc-provider 9.15.0 autentica com credenciais
   * válidas. Cada uma precisa contar no balde do client_id: 3 × 200 com 3 scrypt, a 4ª 429 e
   * nenhuma chamada a mais à verificação do segredo, inclusive para a forma canônica depois.
   */
  it.each<[string, (client: IntegrationClient) => string]>([
    ['base64 não canônico', (c) => nonCanonicalBasic(c.clientId, c.clientSecret)],
    [
      'espaços extras entre esquema e credencial',
      (c) => basic(c.clientId, c.clientSecret).replace('Basic ', `Basic${' '.repeat(50)}`),
    ],
    [
      'cabeçalho acima de 1 024 caracteres (1 100 espaços)',
      (c) => basic(c.clientId, c.clientSecret).replace('Basic ', `Basic${' '.repeat(1100)}`),
    ],
    [
      'credenciais inteiramente percent-encoded',
      (c) =>
        `Basic ${Buffer.from(`${percentEncodeAll(c.clientId)}:${percentEncodeAll(c.clientSecret)}`).toString('base64')}`,
    ],
  ])('%s com credenciais reais => 429 na 4ª e zero scrypt depois', async (_label, header) => {
    const client = await createIntegrationClient(h, tenantId);
    const authorization = header(client);
    const secretCheck = spyOnSecretCheck(app);
    for (let i = 0; i < 3; i += 1) {
      const ok = await tokenRequest(app, authorization);
      expect(ok.status).toBe(200);
      expect(ok.body).toHaveProperty('access_token');
    }
    expect(secretCheck).toHaveBeenCalledTimes(3);
    expectOAuthRateLimited(await tokenRequest(app, authorization), 3);
    expectOAuthRateLimited(await requestToken(app, client), 3);
    expect(secretCheck).toHaveBeenCalledTimes(3);
    await expect(valkey.get(`rl:otk:cid:${client.clientId}`)).resolves.toBe('4');
  });
});

describe('AC5 — por IP (RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN=4, client_id alto)', () => {
  let app: NestExpressApplication;
  let clients: IntegrationClient[];

  beforeAll(async () => {
    app = await bootIsolationApp(h, undefined, {
      env: {
        RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN: '1000',
        RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN: '4',
      },
    });
    const tenantId = (await h.createTenant('otk-ip')).id;
    clients = [
      await createIntegrationClient(h, tenantId),
      await createIntegrationClient(h, tenantId),
    ];
  });

  afterAll(async () => {
    await app?.close();
  });

  it('vários client_id (inclusive inexistente e malformado) do mesmo IP => 429 na 5ª; X-Forwarded-For forjado não muda o balde', async () => {
    const [c1, c2] = clients as [IntegrationClient, IntegrationClient];
    const secretCheck = spyOnSecretCheck(app);
    await requestToken(app, c1).set('X-Forwarded-For', '198.51.100.1').expect(200);
    await requestToken(app, c2).set('X-Forwarded-For', '198.51.100.2').expect(200);
    // client_id inexistente com forma válida consome balde (T3) e responde invalid_client.
    const unknown = await tokenRequest(app, basic('kci_nao_existe_000000000')).set(
      'Forwarded',
      'for=203.0.113.9',
    );
    expect(unknown.status).toBe(401);
    const malformed = await tokenRequest(app, 'Basic %%%');
    expect(malformed.status).not.toBe(429);
    expect(secretCheck).toHaveBeenCalledTimes(2);

    const refused = await requestToken(app, c1).set('X-Forwarded-For', '198.51.100.3');
    expectOAuthRateLimited(refused, 4);
    expect(secretCheck).toHaveBeenCalledTimes(2);
    // Recusa por IP não tocou o balde do client_id (T3): c1 contou só a 1ª emissão.
    await expect(valkey.get(`rl:otk:cid:${c1.clientId}`)).resolves.toBe('1');
    expect(await valkey.keys('rl:otk:ip:*')).toEqual(['rl:otk:ip:127.0.0.1']);
  });

  it('outros caminhos de /oauth não são limitados (discovery, JWKS)', async () => {
    for (let i = 0; i < 6; i += 1) {
      await request(app.getHttpServer()).get('/oauth/.well-known/openid-configuration').expect(200);
    }
    expect(await valkey.keys('rl:*')).toEqual([]);
  });
});
