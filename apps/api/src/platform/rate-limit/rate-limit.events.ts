import { Inject, Injectable, Logger } from '@nestjs/common';

import { Clock } from '#platform/clock/clock.js';
import {
  type RateLimiterName,
  STORE_UNAVAILABLE_LOG_INTERVAL_MS,
  type StoreFailureSource,
} from '#platform/rate-limit/rate-limit.constants.js';

/** Campos do `rate_limit.exceeded` (T5): só ids; nunca IP, token ou `Authorization`. */
export interface RateLimitExceededFields {
  readonly requestId: string | undefined;
  readonly limiter: RateLimiterName;
  /** Só no `/v1` (tenant do token validado). */
  readonly tenantId?: string;
  /** Quando houver (`/v1`: do token; `/oauth/token`: do `Authorization: Basic` bem formado). */
  readonly clientId?: string;
  /** Template da rota (`/v1/access-logs`), nunca a URL crua. */
  readonly route: string | undefined;
}

interface ThrottleState {
  lastLoggedAt: number;
  suppressed: number;
}

const errorNameOf = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;

/**
 * Log técnico do limitador (ADR-003 Adendo A, T5; "log técnico/métrica" de ADR-007 L3).
 *
 * - `rate_limit.exceeded` (`info`): recusa confirmada pelo contador.
 * - `rate_limit.store_unavailable` (`warn`): falha do Valkey, no máximo um por `limiter` a cada
 *   10 s por processo, com `suppressed` = falhas omitidas desde o anterior. O alarme da 1.15
 *   é um *metric filter* sobre esse nome. Nunca chave, IP, `client_id` nem `VALKEY_URL`
 *   (só o nome do erro: a mensagem do `ioredis` pode conter host e porta).
 * - `rate_limit.settings_unavailable` (`warn`): falha ao ler o override do tenant.
 */
@Injectable()
export class RateLimitEvents {
  private readonly logger = new Logger('RateLimit');
  private readonly throttle = new Map<StoreFailureSource, ThrottleState>();

  constructor(@Inject(Clock) private readonly clock: Clock) {}

  exceeded(fields: RateLimitExceededFields): void {
    this.logger.log({ event: 'rate_limit.exceeded', ...fields }, 'rate_limit.exceeded');
  }

  storeUnavailable(limiter: StoreFailureSource, error: unknown): void {
    const now = this.clock.now().getTime();
    const state = this.throttle.get(limiter);
    if (state !== undefined && now - state.lastLoggedAt < STORE_UNAVAILABLE_LOG_INTERVAL_MS) {
      state.suppressed += 1;
      return;
    }
    this.logger.warn(
      {
        event: 'rate_limit.store_unavailable',
        limiter,
        errorName: errorNameOf(error),
        suppressed: state?.suppressed ?? 0,
      },
      'rate_limit.store_unavailable',
    );
    this.throttle.set(limiter, { lastLoggedAt: now, suppressed: 0 });
  }

  settingsUnavailable(requestId: string | undefined, tenantId: string, error: unknown): void {
    this.logger.warn(
      {
        event: 'rate_limit.settings_unavailable',
        requestId,
        tenantId,
        errorName: errorNameOf(error),
      },
      'rate_limit.settings_unavailable',
    );
  }
}
