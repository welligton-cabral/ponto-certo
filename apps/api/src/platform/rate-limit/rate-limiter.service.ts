import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RateLimiterMemory, RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';

import {
  RATE_LIMIT_KEY_PREFIX,
  RATE_LIMIT_WINDOW_SECONDS,
  type RateLimiterName,
} from '#platform/rate-limit/rate-limit.constants.js';
import { RateLimitEvents } from '#platform/rate-limit/rate-limit.events.js';

/** Token de injeção do cliente `ioredis` (fábrica única em `valkey-client.ts`; T11). */
export const VALKEY_CLIENT = Symbol('pontocerto.valkeyClient');

/** Requisição dentro do limite. */
export interface RateLimitAllowed {
  readonly allowed: true;
}

/** Requisição recusada (429). */
export interface RateLimitRefused {
  readonly allowed: false;
  /** Limite da janela do limitador que recusou (`RateLimit-Limit`). */
  readonly limit: number;
  /** `ceil(msBeforeNext / 1000)`, de 1 à janela (`Retry-After`, `RateLimit-Reset`; T8). */
  readonly retryAfterSeconds: number;
  /**
   * Recusa confirmada pelo contador (T5): gera `rate_limit.exceeded`. Recusas servidas pelo
   * bloqueio em memória (T8) não são confirmadas e não logam.
   */
  readonly confirmed: boolean;
}

export type RateLimitDecision = RateLimitAllowed | RateLimitRefused;

const ALLOWED: RateLimitAllowed = Object.freeze({ allowed: true });

/** `Retry-After` em segundos inteiros: no mínimo 1, no máximo a janela (T8). */
export function retryAfterSeconds(msBeforeNext: number): number {
  const seconds = Math.ceil(msBeforeNext / 1000);
  if (!Number.isFinite(seconds) || seconds < 1) return 1;
  return Math.min(seconds, RATE_LIMIT_WINDOW_SECONDS);
}

const refused = (limit: number, res: RateLimiterRes, confirmed: boolean): RateLimitRefused => ({
  allowed: false,
  limit,
  retryAfterSeconds: retryAfterSeconds(res.msBeforeNext),
  confirmed,
});

/**
 * Serviço único do limitador (ADR-003 + Adendo A, T5/T7/T8), usado pelo `RateLimitGuard`
 * (`/v1`) e pelo middleware de `POST /oauth/token`.
 *
 * - **Janela fixa de 60 s por chave** (`RateLimiterRedis`, script Lua `SET NX EX` → `INCRBY`
 *   → `PTTL`), `points` = limite, sem `blockDuration` e sem `execEvenly` (T8).
 * - `points` é fixo por instância: uma instância por valor de limite distinto (mapa pequeno;
 *   T7). Mudar o limite de um tenant preserva o contador da janela corrente (mesma chave).
 * - Bloqueio em memória: `inMemoryBlockOnConsumed` = limite + 1. Assim a **primeira** recusa
 *   da janela chega ao Valkey e é confirmada pelo contador (`consumedPoints > limite`; um
 *   `rate_limit.exceeded` por chave, janela e processo), e as seguintes são servidas pelo
 *   processo sem ida ao Valkey e sem log. Com o valor literal "= limite" a biblioteca
 *   bloquearia já na última requisição aceita e nenhuma recusa seria confirmada
 *   (`RateLimiterStoreAbstract._afterConsume` 11.4.1); desvio registrado na história.
 * - **Falha do Valkey** (T5): sem a opção `insuranceLimiter` (que troca em silêncio). Erro que
 *   não seja a recusa (`RateLimiterRes`) ⇒ `rate_limit.store_unavailable` (com *throttle*) e
 *   consumo de um `RateLimiterMemory` por processo com os **mesmos** limites (teto até N×
 *   com N tarefas; OQ-38). No seguro, só a primeira recusa da janela (`consumedPoints` =
 *   limite + 1) é confirmada, para o volume de log ser o mesmo do caminho normal.
 */
@Injectable()
export class RateLimiterService {
  private readonly stores = new Map<number, RateLimiterRedis>();
  private readonly fallbacks = new Map<number, RateLimiterMemory>();

  constructor(
    @Inject(VALKEY_CLIENT) private readonly client: Redis,
    @Inject(RateLimitEvents) private readonly events: RateLimitEvents,
  ) {}

  /**
   * Consome 1 ponto de `key` (sem o prefixo `rl:`) no limitador de `limit` pontos por janela.
   * Nunca lança por falha do Valkey (fail-open no seguro em memória).
   */
  async consume(limiter: RateLimiterName, key: string, limit: number): Promise<RateLimitDecision> {
    try {
      await this.store(limit).consume(key);
      return ALLOWED;
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        return refused(limit, error, error.consumedPoints > limit);
      }
      this.events.storeUnavailable(limiter, error);
    }
    try {
      await this.fallback(limit).consume(key);
      return ALLOWED;
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        return refused(limit, error, error.consumedPoints === limit + 1);
      }
      throw error;
    }
  }

  private store(limit: number): RateLimiterRedis {
    let store = this.stores.get(limit);
    if (store === undefined) {
      store = new RateLimiterRedis({
        storeClient: this.client,
        useRedisPackage: false,
        rejectIfRedisNotReady: true,
        keyPrefix: RATE_LIMIT_KEY_PREFIX,
        points: limit,
        duration: RATE_LIMIT_WINDOW_SECONDS,
        inMemoryBlockOnConsumed: limit + 1,
      });
      this.stores.set(limit, store);
    }
    return store;
  }

  private fallback(limit: number): RateLimiterMemory {
    let fallback = this.fallbacks.get(limit);
    if (fallback === undefined) {
      fallback = new RateLimiterMemory({
        keyPrefix: RATE_LIMIT_KEY_PREFIX,
        points: limit,
        duration: RATE_LIMIT_WINDOW_SECONDS,
      });
      this.fallbacks.set(limit, fallback);
    }
    return fallback;
  }
}
