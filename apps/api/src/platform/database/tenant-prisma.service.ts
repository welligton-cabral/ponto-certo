import type { ITXClientDenyList } from '@prisma/client/runtime/client';

import { type DatabaseRoleAttributes, readCurrentRole } from '#platform/database/database-role.js';
import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';
import {
  type TenantScopedClient,
  withTenantScope,
} from '#platform/database/tenant-prisma.extension.js';
import { readModelScalarFields } from '#platform/database/tenant-models.js';
import { TenantTxClientMisuseError } from '#platform/database/tenant-scope.errors.js';
import type { RequestContext } from '#platform/request-context/request-context.js';

/** Client dentro de `tenantTx()` (mesma extensão, ligada à transação interativa). */
export type TenantTransactionClient = Omit<TenantScopedClient, ITXClientDenyList>;

/** Delegates de model do client (`tenantSettings`, ...) e SQL cru com template tag. */
const GUARDED_CLIENT_MEMBERS: ReadonlySet<string> = new Set([
  ...Object.keys(readModelScalarFields()).map((m) => m.charAt(0).toLowerCase() + m.slice(1)),
  '$queryRaw',
  '$executeRaw',
]);

/**
 * Envolve o client raiz (QA MNT-001): dentro de `tenantTx()`, acessar um model ou SQL
 * cru por ele (e não pelo `tx`) rodaria fora da transação, sem `set_config`, e falharia
 * com um erro confuso. Aqui falha cedo com `TenantTxClientMisuseError`. Métodos são
 * ligados ao client real, para que `$transaction` derive o `tx` dele e não do proxy.
 */
function guardOutsideTenantTx(client: TenantScopedClient, ctx: RequestContext): TenantScopedClient {
  return new Proxy(client, {
    get(target, member) {
      if (typeof member === 'string' && GUARDED_CLIENT_MEMBERS.has(member) && ctx.inTenantTx()) {
        throw new TenantTxClientMisuseError(member);
      }
      const value: unknown = Reflect.get(target, member, target);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * Único client Prisma injetável no código de domínio (regra [BLOQUEANTE]): repositórios
 * usam `client` (operações escopadas ao tenant do contexto) e `tenantTx()` para fluxos
 * com mais de uma operação/tabela.
 */
export class TenantPrismaService {
  readonly client: TenantScopedClient;

  constructor(
    private readonly base: BasePrismaClient,
    private readonly ctx: RequestContext,
  ) {
    this.client = guardOutsideTenantTx(withTenantScope(base, ctx), ctx);
  }

  /**
   * Transação interativa no tenant do contexto: roda `set_config('app.tenant_id', ...)`
   * no início e executa `fn` com o client da transação. Dentro de um `tenantTx()` já
   * aberto, reutiliza a mesma transação (sem aninhar).
   */
  async tenantTx<T>(fn: (tx: TenantTransactionClient) => Promise<T>): Promise<T> {
    const tenantId = this.ctx.tenantIdOrThrow();
    const active = this.ctx.currentTenantTx<TenantTransactionClient>();
    if (active !== undefined) return fn(active);

    return this.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return this.ctx.withinTenantTx(tx, () => fn(tx));
    });
  }

  /** Atributos do papel da conexão (guarda de inicialização, QA SEC-001). */
  currentRole(): Promise<DatabaseRoleAttributes> {
    return readCurrentRole(this.base);
  }

  /** Encerra o pool do client base. */
  async disconnect(): Promise<void> {
    await this.base.$disconnect();
  }
}
