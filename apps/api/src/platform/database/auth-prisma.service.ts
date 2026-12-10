import { type DatabaseRoleAttributes, readCurrentRole } from '#platform/database/database-role.js';
import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';

/**
 * Client Prisma do papel `pontocerto_auth` (`DATABASE_URL_AUTH`): schema `auth` (contas, clientes
 * OAuth, armazenamento do `oidc-provider`) e `SELECT` em `app.tenants`. Injetável **só** em
 * `src/modules/auth` (regra [BLOQUEANTE], imposta por lint). Não é o client estendido de
 * tenant: o servidor de autorização busca o cliente por `client_id` antes de conhecer o
 * tenant (ADR-002 Adendo A, D3).
 */
export class AuthPrismaService {
  constructor(readonly client: BasePrismaClient) {}

  /** Atributos do papel da conexão (guarda de inicialização). */
  currentRole(): Promise<DatabaseRoleAttributes> {
    return readCurrentRole(this.client);
  }

  async disconnect(): Promise<void> {
    await this.client.$disconnect();
  }
}
