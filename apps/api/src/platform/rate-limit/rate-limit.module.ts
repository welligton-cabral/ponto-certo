import { Inject, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import type { Redis } from 'ioredis';

import { Clock } from '#platform/clock/clock.js';
import { AppConfig } from '#platform/config/app-config.js';
import { OAuthTokenRateLimiter } from '#platform/rate-limit/oauth-token-rate-limit.js';
import { RateLimitEvents } from '#platform/rate-limit/rate-limit.events.js';
import { RateLimitGuard } from '#platform/rate-limit/rate-limit.guard.js';
import { RateLimiterService, VALKEY_CLIENT } from '#platform/rate-limit/rate-limiter.service.js';
import { TenantRateLimits } from '#platform/rate-limit/tenant-rate-limits.js';
import { createValkeyClient } from '#platform/rate-limit/valkey-client.js';

/** Encerra o cliente Valkey no shutdown (para a reconexão contínua; T5). */
@Injectable()
class ValkeyLifecycle implements OnModuleDestroy {
  constructor(@Inject(VALKEY_CLIENT) private readonly client: Redis) {}

  onModuleDestroy(): void {
    this.client.disconnect();
  }
}

/**
 * Rate limit (ADR-003 + Adendo A, T1–T11): cliente Valkey (fábrica única), serviço do
 * limitador com seguro em memória, limites por tenant com cache, o `RateLimitGuard` do `/v1`
 * (registrado como `APP_GUARD` por `AuthGuardModule`, entre `JwtAuthGuard` e `ScopesGuard`)
 * e o middleware de `POST /oauth/token` (montado por `configureHttpApp` antes do provider).
 * Depende de `platform/config`, `platform/database` (`TenantPrismaService`, global) e
 * `platform/request-context`.
 */
@Module({
  providers: [
    Clock,
    RateLimitEvents,
    {
      provide: VALKEY_CLIENT,
      inject: [AppConfig, RateLimitEvents],
      useFactory: (config: AppConfig, events: RateLimitEvents): Redis =>
        createValkeyClient(config.valkeyUrl, (error) =>
          events.storeUnavailable('connection', error),
        ),
    },
    ValkeyLifecycle,
    RateLimiterService,
    TenantRateLimits,
    RateLimitGuard,
    OAuthTokenRateLimiter,
  ],
  exports: [RateLimitGuard, OAuthTokenRateLimiter],
})
export class RateLimitModule {}
