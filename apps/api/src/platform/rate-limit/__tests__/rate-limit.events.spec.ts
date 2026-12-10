import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RateLimitEvents } from '#platform/rate-limit/rate-limit.events.js';
import { createValkeyClient } from '#platform/rate-limit/valkey-client.js';
import {
  STORE_UNAVAILABLE_LOG_INTERVAL_MS,
  VALKEY_CLIENT_OPTIONS,
  VALKEY_MAX_RECONNECT_DELAY_MS,
} from '#platform/rate-limit/rate-limit.constants.js';

/** Eventos `rate_limit.*` (Story 1.5 Task 2.7; ADR-003 Adendo A, T5): só ids, com *throttle*. */

let now = 0;
const clock = { now: () => new Date(now) };
let warn: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  now = 1_000_000;
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const warnedEvents = (): Record<string, unknown>[] =>
  warn.mock.calls.map((call: unknown[]) => call[0] as Record<string, unknown>);

describe('rate_limit.store_unavailable (T5)', () => {
  it('no máximo um por limiter a cada 10 s, com suppressed; só o nome do erro', () => {
    const events = new RateLimitEvents(clock);
    const error = new Error('connect ECONNREFUSED 10.0.0.9:6379 senha=xyz');
    events.storeUnavailable('api_token', error);
    events.storeUnavailable('api_token', error);
    events.storeUnavailable('api_token', error);
    events.storeUnavailable('oauth_ip', error);
    now += STORE_UNAVAILABLE_LOG_INTERVAL_MS - 1;
    events.storeUnavailable('api_token', error);
    now += 1;
    events.storeUnavailable('api_token', 'texto');

    expect(warnedEvents()).toEqual([
      {
        event: 'rate_limit.store_unavailable',
        limiter: 'api_token',
        errorName: 'Error',
        suppressed: 0,
      },
      {
        event: 'rate_limit.store_unavailable',
        limiter: 'oauth_ip',
        errorName: 'Error',
        suppressed: 0,
      },
      {
        event: 'rate_limit.store_unavailable',
        limiter: 'api_token',
        errorName: 'string',
        suppressed: 3,
      },
    ]);
    expect(
      warn.mock.calls.every((call: unknown[]) => call[1] === 'rate_limit.store_unavailable'),
    ).toBe(true);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/ECONNREFUSED|10\.0\.0\.9|senha/);
  });

  it('settings_unavailable leva requestId, tenantId e o nome do erro', () => {
    new RateLimitEvents(clock).settingsUnavailable('req-1', 't-1', new TypeError('db down'));
    expect(warnedEvents()).toEqual([
      {
        event: 'rate_limit.settings_unavailable',
        requestId: 'req-1',
        tenantId: 't-1',
        errorName: 'TypeError',
      },
    ]);
  });
});

describe('rate_limit.exceeded (T5)', () => {
  it('info com os campos recebidos', () => {
    new RateLimitEvents(clock).exceeded({
      requestId: 'req-2',
      limiter: 'api_tenant',
      tenantId: 't-1',
      clientId: 'kci_a',
      route: '/v1/x',
    });
    expect(log).toHaveBeenCalledWith(
      {
        event: 'rate_limit.exceeded',
        requestId: 'req-2',
        limiter: 'api_tenant',
        tenantId: 't-1',
        clientId: 'kci_a',
        route: '/v1/x',
      },
      'rate_limit.exceeded',
    );
  });
});

describe('cliente Valkey (T5)', () => {
  it('falha rápida, sem fila offline; reconexão crescente até 2 s', () => {
    expect(VALKEY_CLIENT_OPTIONS).toMatchObject({
      enableOfflineQueue: false,
      commandTimeout: 250,
      connectTimeout: 2_000,
      maxRetriesPerRequest: 1,
    });
    const retry = VALKEY_CLIENT_OPTIONS.retryStrategy as (attempt: number) => number;
    expect(retry(1)).toBe(100);
    expect(retry(5)).toBe(500);
    expect(retry(1_000)).toBe(VALKEY_MAX_RECONNECT_DELAY_MS);
  });

  it('a fábrica liga o evento error ao callback (sem ouvinte o ioredis imprimiria o erro)', () => {
    const onError = vi.fn();
    const client = createValkeyClient('redis://127.0.0.1:1', onError);
    try {
      client.emit('error', new Error('x'));
      expect(onError).toHaveBeenCalledTimes(1);
      expect(client.options).toMatchObject({ enableOfflineQueue: false, commandTimeout: 250 });
    } finally {
      client.disconnect();
    }
  });
});
