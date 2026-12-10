import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';

import { RateLimitedError } from '#platform/rate-limit/rate-limit.errors.js';
import { RateLimitEvents } from '#platform/rate-limit/rate-limit.events.js';
import { RateLimiterService } from '#platform/rate-limit/rate-limiter.service.js';
import { TenantRateLimits } from '#platform/rate-limit/tenant-rate-limits.js';
import { type Actor, RequestContext } from '#platform/request-context/request-context.js';

/**
 * Chave "por token" (ADR-003 Adendo A, T3), sem o prefixo `rl:`: `tok:c:{client_id}` para
 * `actor_type=client` e `tok:u:{sub}:{client_id}` para `actor_type=user` (1.3b). O `jti`
 * nunca entra: renovar o token não muda o balde. Os componentes vão percent-encoded, para que
 * um `:` no `sub` ou no `client_id` não torne a chave ambígua (ids Ponto Certo não mudam).
 */
export function tokenKeyOf(actor: Actor): string {
  const clientId = encodeURIComponent(actor.clientId);
  return actor.type === 'client'
    ? `tok:c:${clientId}`
    : `tok:u:${encodeURIComponent(actor.subject)}:${clientId}`;
}

/** Chave agregada por tenant (T3), sem o prefixo `rl:`. */
export const tenantKeyOf = (tenantId: string): string => `ten:${tenantId}`;

/**
 * Guard global do `/v1` (ADR-003; Adendo A, T1/T3/T5/T6/T7): roda **depois** do
 * `JwtAuthGuard` e **antes** do `ScopesGuard` (ordem de registro em `AuthGuardModule`), para
 * que requisição acima do limite receba 429 mesmo sem o scope (e o 403 registrado no log de
 * acesso fique sob o mesmo teto).
 *
 * Tenant e principal só do `RequestContext` (token validado), nunca de DTO, query, header ou
 * path. Sem principal (rota `@Public()`, ex.: `GET /v1/health`) não age (T6). Consumo
 * sequencial: por token, depois por tenant; recusa no token não consome o balde do tenant.
 * Estouro ⇒ `RateLimitedError` (429 `RATE_LIMITED` com `Retry-After`/`RateLimit-*`), que
 * não gera registro de acesso (ADR-007 Adendo A, L3).
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(RequestContext) private readonly ctx: RequestContext,
    @Inject(RateLimiterService) private readonly limiter: RateLimiterService,
    @Inject(TenantRateLimits) private readonly tenantLimits: TenantRateLimits,
    @Inject(RateLimitEvents) private readonly events: RateLimitEvents,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const actor = this.ctx.actor();
    const tenantId = this.ctx.tenantId();
    if (actor === undefined || tenantId === undefined) return true;

    const limits = await this.tenantLimits.forTenant(tenantId);
    const byToken = await this.limiter.consume('api_token', tokenKeyOf(actor), limits.tokenPerMin);
    if (!byToken.allowed) {
      if (byToken.confirmed) this.logExceeded(context, 'api_token', actor, tenantId);
      throw new RateLimitedError(byToken);
    }
    const byTenant = await this.limiter.consume(
      'api_tenant',
      tenantKeyOf(tenantId),
      limits.tenantPerMin,
    );
    if (!byTenant.allowed) {
      if (byTenant.confirmed) this.logExceeded(context, 'api_tenant', actor, tenantId);
      throw new RateLimitedError(byTenant);
    }
    return true;
  }

  private logExceeded(
    context: ExecutionContext,
    limiter: 'api_token' | 'api_tenant',
    actor: Actor,
    tenantId: string,
  ): void {
    const route = context.switchToHttp().getRequest<{ route?: { path?: unknown } }>().route?.path;
    this.events.exceeded({
      requestId: this.ctx.requestId(),
      limiter,
      tenantId,
      clientId: actor.clientId,
      route: typeof route === 'string' ? route : undefined,
    });
  }
}
