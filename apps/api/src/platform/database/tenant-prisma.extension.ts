import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';
import { tenantScopeOf } from '#platform/database/tenant-models.js';
import { injectTenantFilter } from '#platform/database/tenant-scope.js';
import type { RequestContext } from '#platform/request-context/request-context.js';

/**
 * Client estendido de tenant (ADR-001, decisão C, item 2). Para todo model com escopo
 * de tenant:
 * (a) sem tenant no contexto => `TenantContextMissingError`;
 * (b) injeta o tenant em `where` (leituras/updates/deletes) e em `data` (creates);
 *     `tenantId` alheio em escrita => `TenantScopeViolationError` (Adendo A2);
 * (c) executa a operação numa transação que antes roda
 *     `set_config('app.tenant_id', $1, true)` (escopo de transação, seguro com pool),
 *     para que a RLS (segunda barreira) avalie o mesmo tenant. Dentro de `tenantTx()`
 *     a operação já corre na transação interativa com o `set_config` feito.
 */
export function withTenantScope(base: BasePrismaClient, ctx: RequestContext) {
  return base.$extends({
    name: 'pontocerto-tenant-scope',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const kind = tenantScopeOf(model);
          if (kind === undefined) return query(args);

          const tenantId = ctx.tenantIdOrThrow();
          const scoped = injectTenantFilter(kind, model, operation, args, tenantId) as typeof args;
          if (ctx.inTenantTx()) return query(scoped);

          const [, result] = await base.$transaction([
            base.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`,
            query(scoped),
          ]);
          return result;
        },
      },
    },
  });
}

/** Tipo do client estendido de tenant. */
export type TenantScopedClient = ReturnType<typeof withTenantScope>;
