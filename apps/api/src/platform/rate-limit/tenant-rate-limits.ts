import { Inject, Injectable } from '@nestjs/common';

import { Clock } from '#platform/clock/clock.js';
import { AppConfig } from '#platform/config/app-config.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { TENANT_LIMITS_CACHE_TTL_MS } from '#platform/rate-limit/rate-limit.constants.js';
import { RateLimitEvents } from '#platform/rate-limit/rate-limit.events.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/** Limites efetivos do `/v1` para um tenant (por janela de 60 s). */
export interface TenantLimits {
  readonly tenantPerMin: number;
  readonly tokenPerMin: number;
}

interface CacheEntry {
  readonly limits: TenantLimits;
  readonly expiresAt: number;
}

/** Acima disso o cache descarta as entradas vencidas (tenants são provisionados pela CLI). */
const CACHE_PRUNE_THRESHOLD = 10_000;

/**
 * Limites do `/v1` por tenant (ADR-003 Adendo A, T7; OQ-07, OQ-34): coluna de
 * `app.tenant_settings` (`rate_limit_tenant_per_min`/`rate_limit_token_per_min`) ou, se
 * `NULL`, o default do ambiente. Leitura via `TenantPrismaService` no contexto do tenant (o
 * `RateLimitGuard` roda depois do `JwtAuthGuard`), com cache por processo de 60 s por
 * `tenantId` medido pelo `Clock` e uma leitura em voo por tenant. Falha na leitura ⇒ defaults
 * do ambiente naquela requisição, log `rate_limit.settings_unavailable`, nada em cache.
 */
@Injectable()
export class TenantRateLimits {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<TenantLimits>>();

  constructor(
    @Inject(TenantPrismaService) private readonly prisma: TenantPrismaService,
    @Inject(AppConfig) private readonly config: AppConfig,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(RequestContext) private readonly ctx: RequestContext,
    @Inject(RateLimitEvents) private readonly events: RateLimitEvents,
  ) {}

  /** Limites do tenant do contexto atual (`tenantId` = o mesmo do contexto). */
  forTenant(tenantId: string): Promise<TenantLimits> {
    const cached = this.cache.get(tenantId);
    if (cached !== undefined && cached.expiresAt > this.clock.now().getTime()) {
      return Promise.resolve(cached.limits);
    }
    let pending = this.inFlight.get(tenantId);
    if (pending === undefined) {
      pending = this.load(tenantId).finally(() => this.inFlight.delete(tenantId));
      this.inFlight.set(tenantId, pending);
    }
    return pending;
  }

  private async load(tenantId: string): Promise<TenantLimits> {
    const defaults: TenantLimits = {
      tenantPerMin: this.config.rateLimits.tenantPerMin,
      tokenPerMin: this.config.rateLimits.tokenPerMin,
    };
    let row: { rateLimitTenantPerMin: number | null; rateLimitTokenPerMin: number | null } | null;
    try {
      // Extensão de tenant + RLS: só a linha do tenant do contexto.
      row = await this.prisma.client.tenantSettings.findFirst({
        select: { rateLimitTenantPerMin: true, rateLimitTokenPerMin: true },
      });
    } catch (error) {
      this.events.settingsUnavailable(this.ctx.requestId(), tenantId, error);
      return defaults;
    }
    const limits: TenantLimits = {
      tenantPerMin: row?.rateLimitTenantPerMin ?? defaults.tenantPerMin,
      tokenPerMin: row?.rateLimitTokenPerMin ?? defaults.tokenPerMin,
    };
    this.remember(tenantId, limits);
    return limits;
  }

  private remember(tenantId: string, limits: TenantLimits): void {
    const now = this.clock.now().getTime();
    if (this.cache.size >= CACHE_PRUNE_THRESHOLD) {
      for (const [id, entry] of this.cache) if (entry.expiresAt <= now) this.cache.delete(id);
    }
    this.cache.set(tenantId, { limits, expiresAt: now + TENANT_LIMITS_CACHE_TTL_MS });
  }
}
