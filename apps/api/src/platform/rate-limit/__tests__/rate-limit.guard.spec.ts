import type { ExecutionContext } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { DomainError } from '#platform/errors/domain-error.js';
import type { RateLimiterName } from '#platform/rate-limit/rate-limit.constants.js';
import { RateLimitedError, rateLimitHeaders } from '#platform/rate-limit/rate-limit.errors.js';
import type {
  RateLimitEvents,
  RateLimitExceededFields,
} from '#platform/rate-limit/rate-limit.events.js';
import { RateLimitGuard, tenantKeyOf, tokenKeyOf } from '#platform/rate-limit/rate-limit.guard.js';
import type {
  RateLimitDecision,
  RateLimiterService,
} from '#platform/rate-limit/rate-limiter.service.js';
import type { TenantRateLimits } from '#platform/rate-limit/tenant-rate-limits.js';
import type { Actor, RequestContext } from '#platform/request-context/request-context.js';

/** `RateLimitGuard` sem I/O (Story 1.5 Task 2.7; ADR-003 Adendo A, T1/T3/T6/T10). */

const TENANT = '0195f3a0-0000-7000-8000-0000000000aa';
const CLIENT: Actor = { type: 'client', subject: 'kci_a', clientId: 'kci_a' };
const USER: Actor = {
  type: 'user',
  subject: '0195f3a0-0000-7000-8000-0000000000bb',
  clientId: 'kci_web',
};

interface Consumed {
  readonly limiter: RateLimiterName;
  readonly key: string;
  readonly limit: number;
}

function setup(options: {
  readonly actor?: Actor;
  readonly tenantId?: string;
  readonly decisions?: Partial<Record<RateLimiterName, RateLimitDecision>>;
  readonly route?: unknown;
}) {
  const consumed: Consumed[] = [];
  const exceeded: RateLimitExceededFields[] = [];
  const ctx = {
    actor: () => options.actor,
    tenantId: () => options.tenantId,
    requestId: () => 'req-1',
  } as unknown as RequestContext;
  const limiter = {
    consume: vi.fn(async (name: RateLimiterName, key: string, limit: number) => {
      consumed.push({ limiter: name, key, limit });
      return options.decisions?.[name] ?? { allowed: true };
    }),
  } as unknown as RateLimiterService;
  const tenantLimits = {
    forTenant: vi.fn(async () => ({ tenantPerMin: 600, tokenPerMin: 120 })),
  } as unknown as TenantRateLimits;
  const events = {
    exceeded: (fields: RateLimitExceededFields) => exceeded.push(fields),
  } as unknown as RateLimitEvents;
  const context = {
    switchToHttp: () => ({ getRequest: () => ({ route: { path: options.route } }) }),
  } as unknown as ExecutionContext;
  const guard = new RateLimitGuard(ctx, limiter, tenantLimits, events);
  return { guard, context, consumed, exceeded, tenantLimits };
}

const refusal = (limit: number, confirmed = true): RateLimitDecision => ({
  allowed: false,
  limit,
  retryAfterSeconds: 17,
  confirmed,
});

describe('chaves (T3)', () => {
  it('client => rl:tok:c:{client_id}; user => rl:tok:u:{sub}:{client_id}; tenant => rl:ten:{id}', () => {
    expect(tokenKeyOf(CLIENT)).toBe('tok:c:kci_a');
    expect(tokenKeyOf(USER)).toBe(`tok:u:${USER.subject}:kci_web`);
    // `:` no sub/client_id não torna a chave ambígua (componentes percent-encoded).
    const a = tokenKeyOf({ type: 'user', subject: 'a:b', clientId: 'c' });
    const b = tokenKeyOf({ type: 'user', subject: 'a', clientId: 'b:c' });
    expect(a).toBe('tok:u:a%3Ab:c');
    expect(b).toBe('tok:u:a:b%3Ac');
    expect(a).not.toBe(b);
    expect(tenantKeyOf(TENANT)).toBe(`ten:${TENANT}`);
  });
});

describe('RateLimitGuard', () => {
  it('sem principal (rota @Public) não age (T6)', async () => {
    const { guard, context, consumed, tenantLimits } = setup({});
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(consumed).toEqual([]);
    expect(tenantLimits.forTenant).not.toHaveBeenCalled();
  });

  it('principal sem tenant (fora do fluxo do JwtAuthGuard) não age', async () => {
    const { guard, context, consumed } = setup({ actor: CLIENT });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(consumed).toEqual([]);
  });

  it('dentro dos limites: consome token e depois tenant, com os limites do tenant', async () => {
    const { guard, context, consumed } = setup({ actor: USER, tenantId: TENANT });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(consumed).toEqual([
      { limiter: 'api_token', key: `tok:u:${USER.subject}:kci_web`, limit: 120 },
      { limiter: 'api_tenant', key: `ten:${TENANT}`, limit: 600 },
    ]);
  });

  it('recusa no token não consome o tenant; 429 RATE_LIMITED com cabeçalhos; evento confirmado', async () => {
    const { guard, context, consumed, exceeded } = setup({
      actor: CLIENT,
      tenantId: TENANT,
      decisions: { api_token: refusal(120) },
      route: '/v1/test-probe',
    });
    const error = await guard.canActivate(context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      headers: {
        'Retry-After': '17',
        'RateLimit-Limit': '120',
        'RateLimit-Remaining': '0',
        'RateLimit-Reset': '17',
      },
    });
    expect(consumed.map((c) => c.limiter)).toEqual(['api_token']);
    expect(exceeded).toEqual([
      {
        requestId: 'req-1',
        limiter: 'api_token',
        tenantId: TENANT,
        clientId: 'kci_a',
        route: '/v1/test-probe',
      },
    ]);
  });

  it('recusa no tenant: limite do tenant nos cabeçalhos; recusa não confirmada não loga', async () => {
    const { guard, context, exceeded } = setup({
      actor: CLIENT,
      tenantId: TENANT,
      decisions: { api_tenant: refusal(600, false) },
    });
    const error = await guard.canActivate(context).catch((e: unknown) => e);
    expect(error).toMatchObject({ headers: { 'RateLimit-Limit': '600' } });
    expect(exceeded).toEqual([]);
  });

  it('recusa confirmada no tenant sem template de rota => route undefined', async () => {
    const { guard, context, exceeded } = setup({
      actor: CLIENT,
      tenantId: TENANT,
      decisions: { api_tenant: refusal(600) },
      route: 42,
    });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(RateLimitedError);
    expect(exceeded).toEqual([
      {
        requestId: 'req-1',
        limiter: 'api_tenant',
        tenantId: TENANT,
        clientId: 'kci_a',
        route: undefined,
      },
    ]);
  });

  it('rateLimitHeaders: RateLimit-Reset = Retry-After, Remaining 0', () => {
    expect(
      rateLimitHeaders({ allowed: false, limit: 5, retryAfterSeconds: 60, confirmed: false }),
    ).toEqual({
      'Retry-After': '60',
      'RateLimit-Limit': '5',
      'RateLimit-Remaining': '0',
      'RateLimit-Reset': '60',
    });
  });
});
