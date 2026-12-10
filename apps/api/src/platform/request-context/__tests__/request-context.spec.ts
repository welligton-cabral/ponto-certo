import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { CLS_ID, ClsService } from 'nestjs-cls';
import { describe, expect, it } from 'vitest';

import { RequestContext } from '#platform/request-context/request-context.js';
import {
  InvalidTenantIdError,
  RequestContextAlreadyBoundError,
  RequestContextInactiveError,
  TenantContextMissingError,
} from '#platform/request-context/tenant-context.errors.js';

const A = '0195f3a0-0000-7000-8000-00000000000a';
const B = '0195f3a0-0000-7000-8000-00000000000b';

const newContext = (): RequestContext =>
  new RequestContext(new ClsService(new AsyncLocalStorage()));

describe('RequestContext', () => {
  it('sem contexto: tenantIdOrThrow lança TenantContextMissingError', () => {
    const ctx = newContext();
    expect(ctx.tenantId()).toBeUndefined();
    expect(() => ctx.tenantIdOrThrow()).toThrow(TenantContextMissingError);
    expect(ctx.inTenantTx()).toBe(false);
  });

  it('com tenant: devolve o id (normalizado em minúsculas)', async () => {
    const ctx = newContext();
    await expect(ctx.runInTenant(A.toUpperCase(), async () => ctx.tenantIdOrThrow())).resolves.toBe(
      A,
    );
  });

  it('o contexto termina com fn', async () => {
    const ctx = newContext();
    await ctx.runInTenant(A, async () => undefined);
    expect(() => ctx.tenantIdOrThrow()).toThrow(TenantContextMissingError);
  });

  it.each(['', 'abc', `${A}x`, '0195f3a0000070008000000000000000a'])(
    'rejeita tenantId que não é UUID (%j) sem executar fn',
    async (value) => {
      const ctx = newContext();
      let ran = false;
      await expect(
        ctx.runInTenant(value, async () => {
          ran = true;
        }),
      ).rejects.toThrow(InvalidTenantIdError);
      expect(ran).toBe(false);
    },
  );

  it('contextos concorrentes não vazam entre si', async () => {
    const ctx = newContext();
    const observe = (tenant: string, delays: number[]) =>
      ctx.runInTenant(tenant, async () => {
        const seen: string[] = [];
        for (const delay of delays) {
          await sleep(delay);
          seen.push(ctx.tenantIdOrThrow());
        }
        return seen;
      });
    const [seenA, seenB] = await Promise.all([observe(A, [5, 1, 5]), observe(B, [1, 5, 1])]);
    expect(seenA).toEqual([A, A, A]);
    expect(seenB).toEqual([B, B, B]);
  });

  it('runInTenant aninhado abre contexto isolado e restaura o externo', async () => {
    const ctx = newContext();
    await ctx.runInTenant(A, async () => {
      await ctx.withinTenantTx('tx-a', async () => {
        await ctx.runInTenant(B, async () => {
          expect(ctx.tenantIdOrThrow()).toBe(B);
          expect(ctx.inTenantTx()).toBe(false);
        });
        expect(ctx.tenantIdOrThrow()).toBe(A);
      });
    });
  });

  it('withinTenantTx marca a transação só no contexto filho', async () => {
    const ctx = newContext();
    await ctx.runInTenant(A, async () => {
      const tx = { id: 'tx' };
      await ctx.withinTenantTx(tx, async () => {
        expect(ctx.inTenantTx()).toBe(true);
        expect(ctx.currentTenantTx()).toBe(tx);
        expect(ctx.tenantIdOrThrow()).toBe(A);
      });
      expect(ctx.inTenantTx()).toBe(false);
    });
  });

  it('withinTenantTx sem tenant lança TenantContextMissingError', () => {
    const ctx = newContext();
    expect(() => ctx.withinTenantTx({}, async () => undefined)).toThrow(TenantContextMissingError);
  });
});

describe('RequestContext.bindTenant / bindPrincipal (1.3a; Adendo A1)', () => {
  const principal = {
    actor: { type: 'client' as const, subject: 'kci_a', clientId: 'kci_a' },
    scopes: ['units:read'],
  };
  /** Simula o contexto aberto pelo middleware do CLS para uma requisição HTTP. */
  const inRequest = <T>(cls: ClsService, fn: () => T): T =>
    cls.run(() => {
      cls.set(CLS_ID, 'req-1');
      return fn();
    });

  it('grava o tenant (normalizado) e o principal no contexto da requisição', () => {
    const cls = new ClsService(new AsyncLocalStorage());
    const ctx = new RequestContext(cls);
    inRequest(cls, () => {
      ctx.bindTenant(A.toUpperCase());
      ctx.bindPrincipal(principal);
      expect(ctx.tenantIdOrThrow()).toBe(A);
      expect(ctx.actor()).toEqual(principal.actor);
      expect(ctx.scopes()).toEqual(['units:read']);
      expect(ctx.requestId()).toBe('req-1');
      expect(Object.isFrozen(ctx.scopes())).toBe(true);
    });
  });

  it('é imutável por requisição: segunda chamada lança', () => {
    const cls = new ClsService(new AsyncLocalStorage());
    const ctx = new RequestContext(cls);
    inRequest(cls, () => {
      ctx.bindTenant(A);
      expect(() => ctx.bindTenant(B)).toThrow(RequestContextAlreadyBoundError);
      expect(() => ctx.bindTenant(A)).toThrow(RequestContextAlreadyBoundError);
      ctx.bindPrincipal(principal);
      expect(() => ctx.bindPrincipal(principal)).toThrow(RequestContextAlreadyBoundError);
      expect(ctx.tenantIdOrThrow()).toBe(A);
    });
  });

  it('valida UUID e exige contexto ativo', () => {
    const cls = new ClsService(new AsyncLocalStorage());
    const ctx = new RequestContext(cls);
    expect(() => ctx.bindTenant(A)).toThrow(RequestContextInactiveError);
    expect(() => ctx.bindPrincipal(principal)).toThrow(RequestContextInactiveError);
    inRequest(cls, () => {
      expect(() => ctx.bindTenant('tenant-a')).toThrow(InvalidTenantIdError);
      expect(ctx.tenantId()).toBeUndefined();
    });
  });

  it('fora de requisição: sem ator, sem scopes, sem requestId', () => {
    const ctx = newContext();
    expect(ctx.actor()).toBeUndefined();
    expect(ctx.scopes()).toEqual([]);
    expect(ctx.requestId()).toBeUndefined();
  });

  it('não vaza entre requisições concorrentes', async () => {
    const cls = new ClsService(new AsyncLocalStorage());
    const ctx = new RequestContext(cls);
    const request = (tenant: string, delays: number[]) =>
      cls.run(async () => {
        ctx.bindTenant(tenant);
        const seen: string[] = [];
        for (const delay of delays) {
          await sleep(delay);
          seen.push(ctx.tenantIdOrThrow());
        }
        return seen;
      });
    const [seenA, seenB] = await Promise.all([request(A, [5, 1, 5]), request(B, [1, 5, 1])]);
    expect(seenA).toEqual([A, A, A]);
    expect(seenB).toEqual([B, B, B]);
  });

  it('runInTenant continua intacto dentro de uma requisição (contexto isolado)', async () => {
    const cls = new ClsService(new AsyncLocalStorage());
    const ctx = new RequestContext(cls);
    await cls.run(async () => {
      ctx.bindTenant(A);
      await ctx.runInTenant(B, async () => {
        expect(ctx.tenantIdOrThrow()).toBe(B);
        expect(ctx.actor()).toBeUndefined();
      });
      expect(ctx.tenantIdOrThrow()).toBe(A);
    });
  });
});

describe('RequestContext com promises preguiçosas (PrismaPromise)', () => {
  it('runInTenant executa o then de uma promise preguiçosa dentro do contexto', async () => {
    const ctx = newContext();
    const lazy = {
      then<R>(resolve: (value: string | undefined) => R): R {
        return resolve(ctx.tenantId());
      },
    };
    await expect(ctx.runInTenant(A, () => lazy as unknown as Promise<string>)).resolves.toBe(A);
  });
});
