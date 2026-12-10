import type { ITXClientDenyList } from '@prisma/client/runtime/client';

import { type DatabaseRoleAttributes, readCurrentRole } from '#platform/database/database-role.js';
import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';
import { InvalidTenantIdError } from '#platform/request-context/tenant-context.errors.js';

/** Client da transação de provisionamento (client base, sem extensão de tenant). */
export type ProvisioningClient = Omit<BasePrismaClient, ITXClientDenyList>;

/** Transação aberta por `OpsPrismaService.provisioningTx`. */
export interface ProvisioningTx {
  readonly client: ProvisioningClient;
  /**
   * `set_config('app.tenant_id', id, true)` na transação: a partir daqui as políticas
   * `TO pontocerto_ops` de tabelas tenant-scoped (`tenant_settings`) conferem este tenant.
   */
  enterTenant(tenantId: string): Promise<void>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Client Prisma do papel `pontocerto_ops` (`DATABASE_URL_OPS`), usado **só** pela CLI de
 * provisionamento em `src/cli` (regra [BLOQUEANTE], imposta por lint). Sem `BYPASSRLS`:
 * `pontocerto_ops` só tem `SELECT, INSERT` em `app.tenants`, `app.tenant_settings`,
 * `auth.user_accounts` e `auth.oauth_clients`, com políticas `TO pontocerto_ops` (ADR-002
 * Adendo A, D4). `platform/database` continua o único lugar com `set_config`.
 */
export class OpsPrismaService {
  constructor(private readonly base: BasePrismaClient) {}

  /**
   * Uma transação interativa para todo o provisionamento: falha em qualquer passo => nada
   * persiste. O `tenantId` passado a `enterTenant` vem de dado gerado pela própria CLI
   * (fonte confiável), nunca de entrada HTTP.
   */
  provisioningTx<T>(fn: (tx: ProvisioningTx) => Promise<T>): Promise<T> {
    return this.base.$transaction(async (client) =>
      fn({
        client,
        async enterTenant(tenantId: string): Promise<void> {
          if (!UUID_PATTERN.test(tenantId)) throw new InvalidTenantIdError();
          await client.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId.toLowerCase()}, true)`;
        },
      }),
    );
  }

  currentRole(): Promise<DatabaseRoleAttributes> {
    return readCurrentRole(this.base);
  }

  async disconnect(): Promise<void> {
    await this.base.$disconnect();
  }
}
