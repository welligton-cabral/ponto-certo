import type { RedisOptions } from 'ioredis';

/**
 * Constantes do limitador (ADR-003 Adendo A). Os **limites** são de produto e vêm da
 * configuração (`AppConfig.rateLimits`, T2) ou do override por tenant (T7); aqui ficam só a
 * janela e as constantes operacionais, a revisar com o baseline (OQ-20).
 */

/** Janela fixa de todos os limitadores, em segundos (T2, T8). */
export const RATE_LIMIT_WINDOW_SECONDS = 60;

/** Prefixo das chaves no Valkey; a biblioteca acrescenta `:` (T3). */
export const RATE_LIMIT_KEY_PREFIX = 'rl';

/** Intervalo mínimo entre dois `rate_limit.store_unavailable` do mesmo `limiter` (T5). */
export const STORE_UNAVAILABLE_LOG_INTERVAL_MS = 10_000;

/** Validade do cache por processo dos limites do tenant (T7). */
export const TENANT_LIMITS_CACHE_TTL_MS = 60_000;

/** Espera máxima entre tentativas de reconexão ao Valkey (T5). */
export const VALKEY_MAX_RECONNECT_DELAY_MS = 2_000;
const VALKEY_RECONNECT_STEP_MS = 100;

/**
 * Cliente `ioredis` de falha rápida, que nunca enfileira (T5): sem fila offline, comando
 * com timeout de 250 ms, conexão em até 2 s, 1 nova tentativa por comando e reconexão
 * contínua com espera crescente até 2 s. O boot não espera a conexão.
 */
export const VALKEY_CLIENT_OPTIONS: Readonly<RedisOptions> = Object.freeze({
  enableOfflineQueue: false,
  commandTimeout: 250,
  connectTimeout: 2_000,
  maxRetriesPerRequest: 1,
  retryStrategy: (attempt: number): number =>
    Math.min(attempt * VALKEY_RECONNECT_STEP_MS, VALKEY_MAX_RECONNECT_DELAY_MS),
});

/** Limitadores (campo `limiter` dos eventos `rate_limit.*`; T5). */
export const RATE_LIMITERS = ['api_token', 'api_tenant', 'oauth_client', 'oauth_ip'] as const;
export type RateLimiterName = (typeof RATE_LIMITERS)[number];

/** Origem de uma falha do Valkey: um limitador ou o evento `error` da conexão (T5). */
export type StoreFailureSource = RateLimiterName | 'connection';
