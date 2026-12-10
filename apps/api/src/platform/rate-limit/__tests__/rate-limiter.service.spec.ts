import type { Redis } from 'ioredis';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RATE_LIMIT_WINDOW_SECONDS,
  type StoreFailureSource,
} from '#platform/rate-limit/rate-limit.constants.js';
import type { RateLimitEvents } from '#platform/rate-limit/rate-limit.events.js';
import {
  type RateLimitDecision,
  RateLimiterService,
  retryAfterSeconds,
} from '#platform/rate-limit/rate-limiter.service.js';

/**
 * Serviço do limitador sem I/O (Story 1.5 Task 2.7; ADR-003 Adendo A, T5/T8): um cliente
 * Valkey falso que imita o script Lua do `RateLimiterRedis` (`SET NX EX` → `INCRBY` →
 * `PTTL`) e pode falhar sob comando. O Valkey real é exercitado na suíte de isolamento.
 */

interface FakeValkey {
  readonly client: Redis;
  readonly counters: Map<string, number>;
  readonly calls: string[];
  failWith?: Error;
  ttlMs: number;
}

function fakeValkey(): FakeValkey {
  const fake: FakeValkey = {
    counters: new Map(),
    calls: [],
    ttlMs: 42_500,
    client: undefined as unknown as Redis,
  };
  const client = {
    status: 'ready',
    defineCommand: () => undefined,
    rlflxIncr: async (args: string[]): Promise<[number, number]> => {
      const [key = '', points = '1'] = args;
      fake.calls.push(key);
      if (fake.failWith !== undefined) throw fake.failWith;
      const consumed = (fake.counters.get(key) ?? 0) + Number(points);
      fake.counters.set(key, consumed);
      return [consumed, fake.ttlMs];
    },
  };
  return Object.assign(fake, { client: client as unknown as Redis });
}

function eventsSpy(): RateLimitEvents & { failures: StoreFailureSource[] } {
  const failures: StoreFailureSource[] = [];
  return {
    failures,
    storeUnavailable: (limiter: StoreFailureSource) => failures.push(limiter),
    exceeded: () => undefined,
    settingsUnavailable: () => undefined,
  } as unknown as RateLimitEvents & { failures: StoreFailureSource[] };
}

const consumeTimes = async (
  service: RateLimiterService,
  times: number,
  key = 'tok:c:kci_a',
  limit = 3,
): Promise<RateLimitDecision[]> => {
  const out: RateLimitDecision[] = [];
  for (let i = 0; i < times; i += 1) out.push(await service.consume('api_token', key, limit));
  return out;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('retryAfterSeconds (T8)', () => {
  it.each([
    [0, 1],
    [-5, 1],
    [Number.NaN, 1],
    [1, 1],
    [999, 1],
    [1001, 2],
    [59_001, 60],
    [120_000, RATE_LIMIT_WINDOW_SECONDS],
  ])('%d ms => %d s', (ms, seconds) => {
    expect(retryAfterSeconds(ms)).toBe(seconds);
  });
});

describe('RateLimiterService — Valkey disponível (T3/T8)', () => {
  it('dentro do limite => allowed; chave com prefixo rl:', async () => {
    const valkey = fakeValkey();
    const service = new RateLimiterService(valkey.client, eventsSpy());
    const decisions = await consumeTimes(service, 3);
    expect(decisions.every((d) => d.allowed)).toBe(true);
    expect(valkey.calls).toEqual(['rl:tok:c:kci_a', 'rl:tok:c:kci_a', 'rl:tok:c:kci_a']);
  });

  it('primeira recusa da janela vai ao Valkey e é confirmada; as seguintes vêm do bloqueio em memória', async () => {
    const valkey = fakeValkey();
    const service = new RateLimiterService(valkey.client, eventsSpy());
    const decisions = await consumeTimes(service, 6);
    expect(decisions.slice(0, 3).every((d) => d.allowed)).toBe(true);
    expect(decisions[3]).toEqual({
      allowed: false,
      limit: 3,
      retryAfterSeconds: 43,
      confirmed: true,
    });
    expect(decisions[4]).toMatchObject({ allowed: false, limit: 3, confirmed: false });
    expect(decisions[5]).toMatchObject({ allowed: false, confirmed: false });
    // 3 aceitas + 1 recusa confirmada; as duas últimas não chegaram ao Valkey.
    expect(valkey.calls).toHaveLength(4);
  });

  it('uma instância por limite: chaves diferentes e limites diferentes não se misturam', async () => {
    const valkey = fakeValkey();
    const service = new RateLimiterService(valkey.client, eventsSpy());
    await consumeTimes(service, 2, 'ten:a', 2);
    await expect(service.consume('api_tenant', 'ten:a', 2)).resolves.toMatchObject({
      allowed: false,
    });
    // Mesmo contador (mesma chave) com limite maior: o contador da janela é preservado (T7).
    await expect(service.consume('api_tenant', 'ten:a', 5)).resolves.toEqual({ allowed: true });
    expect(valkey.counters.get('rl:ten:a')).toBe(4);
    await expect(service.consume('api_tenant', 'ten:b', 2)).resolves.toEqual({ allowed: true });
  });
});

describe('RateLimiterService — Valkey indisponível (T5)', () => {
  it('erro do store => evento store_unavailable e seguro em memória com o mesmo limite', async () => {
    const valkey = fakeValkey();
    valkey.failWith = Object.assign(new Error('Command timed out'), { name: 'Error' });
    const events = eventsSpy();
    const service = new RateLimiterService(valkey.client, events);
    const decisions = await consumeTimes(service, 5);
    expect(decisions.slice(0, 3).every((d) => d.allowed)).toBe(true);
    expect(decisions[3]).toMatchObject({ allowed: false, limit: 3, confirmed: true });
    // Só a primeira recusa da janela é confirmada no seguro (volume de log igual ao normal).
    expect(decisions[4]).toMatchObject({ allowed: false, limit: 3, confirmed: false });
    const refused = decisions[3];
    expect(refused?.allowed === false && refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(events.failures).toEqual([
      'api_token',
      'api_token',
      'api_token',
      'api_token',
      'api_token',
    ]);
  });

  it('conexão não pronta (rejectIfRedisNotReady) => seguro, sem chamar o Valkey', async () => {
    const valkey = fakeValkey();
    (valkey.client as unknown as { status: string }).status = 'reconnecting';
    const events = eventsSpy();
    const service = new RateLimiterService(valkey.client, events);
    await expect(service.consume('oauth_ip', 'otk:ip:unknown', 1)).resolves.toEqual({
      allowed: true,
    });
    expect(valkey.calls).toEqual([]);
    expect(events.failures).toEqual(['oauth_ip']);
  });

  it('falha inesperada do seguro em memória é propagada', async () => {
    const valkey = fakeValkey();
    valkey.failWith = new Error('down');
    vi.spyOn(RateLimiterMemory.prototype, 'consume').mockRejectedValue(new TypeError('bug'));
    const service = new RateLimiterService(valkey.client, eventsSpy());
    await expect(service.consume('api_token', 'tok:c:x', 3)).rejects.toThrow(TypeError);
  });
});
