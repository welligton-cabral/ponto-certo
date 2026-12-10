import { describe, expect, it, vi } from 'vitest';

import type { AppConfig } from '#platform/config/app-config.js';
import type { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { TENANT_LIMITS_CACHE_TTL_MS } from '#platform/rate-limit/rate-limit.constants.js';
import type { RateLimitEvents } from '#platform/rate-limit/rate-limit.events.js';
import { TenantRateLimits } from '#platform/rate-limit/tenant-rate-limits.js';
import type { RequestContext } from '#platform/request-context/request-context.js';

/**
 * Limites por tenant sem I/O (Story 1.5 Task 3.1; ADR-003 Adendo A, T7): cache de 60 s pelo
 * `Clock`, uma leitura em voo por tenant e defaults do ambiente em `NULL` ou falha. A leitura
 * real do banco (RLS, override de A não vale para B) é coberta na suíte de isolamento.
 */

type Row = { rateLimitTenantPerMin: number | null; rateLimitTokenPerMin: number | null } | null;

function setup(read: () => Promise<Row>) {
  let now = 5_000_000;
  const findFirst = vi.fn(read);
  const failures: string[] = [];
  const service = new TenantRateLimits(
    { client: { tenantSettings: { findFirst } } } as unknown as TenantPrismaService,
    { rateLimits: { tenantPerMin: 600, tokenPerMin: 120 } } as AppConfig,
    { now: () => new Date(now) },
    { requestId: () => 'req-9' } as unknown as RequestContext,
    {
      settingsUnavailable: (requestId: string, tenantId: string) =>
        failures.push(`${requestId}:${tenantId}`),
    } as unknown as RateLimitEvents,
  );
  return {
    service,
    findFirst,
    failures,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('TenantRateLimits (T7)', () => {
  it('override da coluna; NULL => default do ambiente', async () => {
    const { service } = setup(async () => ({
      rateLimitTenantPerMin: 50,
      rateLimitTokenPerMin: null,
    }));
    await expect(service.forTenant('t-a')).resolves.toEqual({ tenantPerMin: 50, tokenPerMin: 120 });
  });

  it('sem linha de tenant_settings => defaults', async () => {
    const { service } = setup(async () => null);
    await expect(service.forTenant('t-a')).resolves.toEqual({
      tenantPerMin: 600,
      tokenPerMin: 120,
    });
  });

  it('cache de 60 s por tenant medido pelo Clock; depois relê', async () => {
    let value = 10;
    const { service, findFirst, advance } = setup(async () => ({
      rateLimitTenantPerMin: value,
      rateLimitTokenPerMin: 5,
    }));
    await expect(service.forTenant('t-a')).resolves.toMatchObject({ tenantPerMin: 10 });
    value = 20;
    advance(TENANT_LIMITS_CACHE_TTL_MS - 1);
    await expect(service.forTenant('t-a')).resolves.toMatchObject({ tenantPerMin: 10 });
    advance(1);
    await expect(service.forTenant('t-a')).resolves.toMatchObject({ tenantPerMin: 20 });
    // Outro tenant tem a própria entrada.
    await service.forTenant('t-b');
    expect(findFirst).toHaveBeenCalledTimes(3);
  });

  it('uma leitura em voo por tenant', async () => {
    let release: (row: Row) => void = () => undefined;
    const { service, findFirst } = setup(() => new Promise<Row>((resolve) => (release = resolve)));
    const first = service.forTenant('t-a');
    const second = service.forTenant('t-a');
    release({ rateLimitTenantPerMin: 7, rateLimitTokenPerMin: 3 });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { tenantPerMin: 7, tokenPerMin: 3 },
      { tenantPerMin: 7, tokenPerMin: 3 },
    ]);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('falha na leitura => defaults naquela requisição, evento, nada em cache', async () => {
    let fail = true;
    const { service, findFirst, failures } = setup(async () => {
      if (fail) throw new Error('db down');
      return { rateLimitTenantPerMin: 9, rateLimitTokenPerMin: 9 };
    });
    await expect(service.forTenant('t-a')).resolves.toEqual({
      tenantPerMin: 600,
      tokenPerMin: 120,
    });
    expect(failures).toEqual(['req-9:t-a']);
    fail = false;
    await expect(service.forTenant('t-a')).resolves.toEqual({ tenantPerMin: 9, tokenPerMin: 9 });
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it('cache grande descarta as entradas vencidas', async () => {
    const { service, findFirst, advance } = setup(async () => null);
    for (let i = 0; i < 10_000; i += 1) await service.forTenant(`t-${String(i)}`);
    advance(TENANT_LIMITS_CACHE_TTL_MS);
    await service.forTenant('t-novo');
    // t-0 venceu e foi descartado: relê.
    await service.forTenant('t-0');
    expect(findFirst).toHaveBeenCalledTimes(10_002);
  });
});
