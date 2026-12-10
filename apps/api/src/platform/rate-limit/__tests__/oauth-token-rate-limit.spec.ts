import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { describe, expect, it, vi } from 'vitest';

import type { AppConfig } from '#platform/config/app-config.js';
import {
  basicClientBucket,
  ipBucket,
  isTokenEndpointRequest,
  OAuthTokenRateLimiter,
} from '#platform/rate-limit/oauth-token-rate-limit.js';
import type { RateLimiterName } from '#platform/rate-limit/rate-limit.constants.js';
import type {
  RateLimitEvents,
  RateLimitExceededFields,
} from '#platform/rate-limit/rate-limit.events.js';
import type {
  RateLimitDecision,
  RateLimiterService,
} from '#platform/rate-limit/rate-limiter.service.js';

/** Limite de `POST /oauth/token` sem I/O (Story 1.5 Task 4.7; ADR-003 Adendo A, T1–T4). */

const basic = (raw: string): string => `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Base64 não canônico: mesmo conteúdo, com os bits finais não usados do último caractere
 * alterados (o `isValidBase64` do oidc-provider 9.15.0 aceita e o `Buffer` decodifica igual).
 */
const nonCanonical = (raw: string): string => {
  const canonical = Buffer.from(raw, 'utf8').toString('base64');
  if (!canonical.endsWith('=')) throw new Error('use um tamanho que não seja múltiplo de 3');
  const body = canonical.replace(/=+$/, '');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const last = alphabet[alphabet.indexOf(body.at(-1) ?? 'A') + 1] ?? 'A';
  const encoded = `${body.slice(0, -1)}${last}${canonical.slice(body.length)}`;
  expect(encoded).not.toBe(canonical);
  expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(raw);
  return `Basic ${encoded}`;
};
const hashed = (id: string): string =>
  `sha256:${createHash('sha256').update(id).digest('base64url')}`;

describe('basicClientBucket (T3; mesma leitura do oidc-provider — QA SEC-001)', () => {
  it.each([
    ['client_id Ponto Certo', basic('kci_AbC-12_x:kcs_segredo'), 'kci_AbC-12_x'],
    [
      'esquema sem diferenciar maiúsculas e vários espaços',
      `bAsIc   ${Buffer.from('a.b~c:s').toString('base64')}`,
      'a.b~c',
    ],
    ['segredo vazio e com dois-pontos', basic('cid::x:y'), 'cid'],
    ['percent-encoding (x-www-form-urlencoded)', basic('kci%5Fabc:s'), 'kci_abc'],
    ['sem padding', `Basic ${Buffer.from('ab:c').toString('base64').replace(/=+$/, '')}`, 'ab'],
    ['64 caracteres', basic(`${'a'.repeat(64)}:s`), 'a'.repeat(64)],
    // QA SEC-001: variantes que o provider autentica (e leva ao scrypt) contam no balde do id.
    ['base64 não canônico', nonCanonical('kci_AbC-12_x:kcs_s1'), 'kci_AbC-12_x'],
    [
      '1 100 espaços entre esquema e credencial',
      `Basic${' '.repeat(1100)}${Buffer.from('kci_a:s').toString('base64')}`,
      'kci_a',
    ],
    [
      'cabeçalho longo (id percent-encoded)',
      basic(`${'%6B'.repeat(1)}ci_a:${'s'.repeat(4000)}`),
      'kci_a',
    ],
  ])('%s => balde do próprio client_id', (_label, header, expected) => {
    expect(basicClientBucket(header)).toEqual({ key: expected, clientId: expected });
  });

  it.each([
    ['id vazio', basic(':segredo'), ''],
    ['espaço no id', basic('kci abc:s'), 'kci abc'],
    ['espaço codificado com +', basic('kci+abc:s'), 'kci abc'],
    ['acima de 64 caracteres', basic(`${'a'.repeat(65)}:s`), 'a'.repeat(65)],
    ['UTF-8 fora do padrão', basic('cliênte:s'), 'cliênte'],
    ['id enorme', basic(`${'b'.repeat(9000)}:s`), 'b'.repeat(9000)],
  ])('%s (fora da forma) => balde por hash, nunca só IP', (_label, header, id) => {
    const bucket = basicClientBucket(header);
    expect(bucket).toEqual({ key: hashed(id) });
    expect(bucket?.key).toMatch(/^sha256:[A-Za-z0-9_-]{43}$/);
  });

  it.each([
    ['ausente', undefined],
    ['vazio', ''],
    ['repetido (array)', ['Basic YTpi', 'Basic YTpi']],
    ['outro esquema', 'Bearer abc.def'],
    ['só o esquema', 'Basic'],
    ['três partes (espaço no fim)', `${basic('kci_a:s')} `],
    ['três partes (espaço no início)', ` ${basic('kci_a:s')}`],
    ['tab como separador', `Basic\t${Buffer.from('kci_a:s').toString('base64')}`],
    ['base64 inválido', 'Basic !!!='],
    ['base64 com resto 1', 'Basic YWJjZ'],
    ['padding incoerente', 'Basic YWI=='],
    ['só padding', 'Basic =='],
    ['sem dois-pontos', basic('somente-id')],
    ['percent-encoding inválido', basic('kci%ZZ:s')],
  ])('%s => sem balde por client_id (o provider recusa antes do scrypt)', (_label, header) => {
    expect(basicClientBucket(header)).toBeUndefined();
  });
});

describe('isTokenEndpointRequest (T3)', () => {
  it.each([
    ['POST', '/token'],
    ['post', '/token'],
    ['POST', '/TOKEN'],
    ['POST', '/token/'],
    ['POST', '/token//'],
    ['POST', '/token?x=1'],
    ['POST', '/%74oken'],
  ])('%s %s casa', (method, url) => {
    expect(isTokenEndpointRequest(method, url)).toBe(true);
  });

  it.each([
    ['GET', '/token'],
    [undefined, '/token'],
    ['POST', '/jwks'],
    ['POST', '/token/x'],
    ['POST', '/tokens'],
    ['POST', undefined],
    ['POST', '/%E0%A4%A'],
  ])('%s %s não casa', (method, url) => {
    expect(isTokenEndpointRequest(method, url)).toBe(false);
  });
});

describe('ipBucket (T4)', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:0:1:aaaa:bbbb:cccc:dddd', '2001:0db8:0000:0001::/64'],
    ['2001:DB8:0:1::5', '2001:0db8:0000:0001::/64'],
    ['2001:db8::1', '2001:0db8:0000:0000::/64'],
    ['::1', '0000:0000:0000:0000::/64'],
    ['fe80::1%eth0', 'fe80:0000:0000:0000::/64'],
    ['64:ff9b::192.0.2.33', '0064:ff9b:0000:0000::/64'],
    [undefined, 'unknown'],
    ['', 'unknown'],
    ['não é ip', 'unknown'],
  ])('%s => %s', (raw, bucket) => {
    expect(ipBucket(raw)).toBe(bucket);
  });
});

interface Captured {
  status?: number;
  headers: Record<string, string>;
  body?: string;
}

function setup(decisions: Partial<Record<RateLimiterName, RateLimitDecision>> = {}) {
  const consumed: { limiter: RateLimiterName; key: string; limit: number }[] = [];
  const exceeded: RateLimitExceededFields[] = [];
  const limiter = {
    consume: vi.fn(async (limiterName: RateLimiterName, key: string, limit: number) => {
      consumed.push({ limiter: limiterName, key, limit });
      return decisions[limiterName] ?? { allowed: true };
    }),
  } as unknown as RateLimiterService;
  const config = {
    rateLimits: {
      tenantPerMin: 600,
      tokenPerMin: 120,
      oauthTokenClientPerMin: 20,
      oauthTokenIpPerMin: 60,
    },
  } as AppConfig;
  const events = {
    exceeded: (fields: RateLimitExceededFields) => exceeded.push(fields),
  } as unknown as RateLimitEvents;
  const middleware = new OAuthTokenRateLimiter(limiter, config, events).middleware();

  const run = (request: Partial<IncomingMessage> & { ip?: string }) =>
    new Promise<{ next: boolean; nextError?: unknown; captured: Captured }>((resolve) => {
      const captured: Captured = { headers: {} };
      const response = {
        set statusCode(value: number) {
          captured.status = value;
        },
        setHeader: (name: string, value: string) => {
          captured.headers[name.toLowerCase()] = value;
        },
        end: (body: string) => {
          captured.body = body;
          resolve({ next: false, captured });
        },
      } as unknown as ServerResponse;
      middleware(
        { method: 'POST', url: '/token', headers: {}, ...request } as IncomingMessage & {
          ip?: string;
        },
        response,
        (error?: unknown) => resolve({ next: true, nextError: error, captured }),
      );
    });
  return { run, consumed, exceeded, limiter };
}

const refusal = (limit: number, confirmed = true): RateLimitDecision => ({
  allowed: false,
  limit,
  retryAfterSeconds: 9,
  confirmed,
});

describe('OAuthTokenRateLimiter (T1–T5)', () => {
  it('outros caminhos de /oauth passam sem consumir', async () => {
    const { run, consumed } = setup();
    await expect(
      run({ method: 'GET', url: '/.well-known/openid-configuration' }),
    ).resolves.toMatchObject({
      next: true,
    });
    expect(consumed).toEqual([]);
  });

  it('client_id fora da forma: balde por hash; recusa sem clientId no log (QA SEC-001)', async () => {
    const { run, consumed, exceeded } = setup({
      oauth_client: { allowed: false, limit: 20, retryAfterSeconds: 3, confirmed: true },
    });
    const { captured } = await run({
      ip: '198.51.100.4',
      headers: { authorization: basic('kci abc:s') },
    });
    expect(captured.status).toBe(429);
    expect(consumed[1]).toEqual({
      limiter: 'oauth_client',
      key: `otk:cid:${hashed('kci abc')}`,
      limit: 20,
    });
    expect(exceeded).toHaveLength(1);
    expect(exceeded[0]).not.toHaveProperty('clientId');
  });

  it('dentro dos limites: IP e depois client_id; segue para o provider', async () => {
    const { run, consumed } = setup();
    const result = await run({
      ip: '::ffff:198.51.100.4',
      headers: { authorization: basic('kci_a:s') },
    });
    expect(result).toMatchObject({ next: true, nextError: undefined });
    expect(consumed).toEqual([
      { limiter: 'oauth_ip', key: 'otk:ip:198.51.100.4', limit: 60 },
      { limiter: 'oauth_client', key: 'otk:cid:kci_a', limit: 20 },
    ]);
  });

  it('Authorization malformado => só o limite por IP; X-Forwarded-For ignorado', async () => {
    const { run, consumed } = setup();
    await run({
      ip: '198.51.100.4',
      headers: { authorization: 'Basic ???', 'x-forwarded-for': '203.0.113.99' },
    });
    expect(consumed).toEqual([{ limiter: 'oauth_ip', key: 'otk:ip:198.51.100.4', limit: 60 }]);
  });

  it('recusa por IP: 429 OAuth, no-store, X-Request-Id novo, cabeçalhos; client_id não consumido', async () => {
    const { run, consumed, exceeded } = setup({ oauth_ip: refusal(60) });
    const { next, captured } = await run({
      ip: '198.51.100.4',
      headers: { authorization: basic('kci_a:kcs_segredo'), 'x-request-id': 'do-cliente' },
    });
    expect(next).toBe(false);
    expect(captured.status).toBe(429);
    expect(JSON.parse(captured.body ?? '')).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'rate limit exceeded',
    });
    expect(captured.headers).toMatchObject({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': '9',
      'ratelimit-limit': '60',
      'ratelimit-remaining': '0',
      'ratelimit-reset': '9',
    });
    expect(captured.headers['x-request-id']).toMatch(UUID);
    expect(consumed.map((c) => c.limiter)).toEqual(['oauth_ip']);
    expect(exceeded).toEqual([
      {
        requestId: captured.headers['x-request-id'],
        limiter: 'oauth_ip',
        route: '/oauth/token',
        clientId: 'kci_a',
      },
    ]);
    // Nunca IP, segredo nem Authorization no log.
    expect(JSON.stringify(exceeded)).not.toMatch(/198\.51|kcs_|Basic/);
  });

  it('recusa por client_id: limite do client_id nos cabeçalhos', async () => {
    const { run, exceeded } = setup({ oauth_client: refusal(20) });
    const { next, captured } = await run({
      ip: '198.51.100.4',
      headers: { authorization: basic('kci_a:s') },
    });
    expect(next).toBe(false);
    expect(captured.headers['ratelimit-limit']).toBe('20');
    expect(exceeded.map((e) => e.limiter)).toEqual(['oauth_client']);
  });

  it('recusa não confirmada (bloqueio em memória) não loga; sem client_id não há campo clientId', async () => {
    const { run, exceeded } = setup({ oauth_ip: refusal(60, false) });
    const { captured } = await run({});
    expect(captured.status).toBe(429);
    expect(exceeded).toEqual([]);

    const confirmed = setup({ oauth_ip: refusal(60) });
    await confirmed.run({});
    expect(confirmed.exceeded[0]).not.toHaveProperty('clientId');
  });

  it('falha inesperada do limitador vai para o next(error) do Express', async () => {
    const { run, limiter } = setup();
    vi.mocked(limiter.consume).mockRejectedValueOnce(new TypeError('bug'));
    const result = await run({});
    expect(result.next).toBe(true);
    expect(result.nextError).toBeInstanceOf(TypeError);
  });
});
