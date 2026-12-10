import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';

import { AuthPrismaService } from '#platform/database/auth-prisma.service.js';
import {
  assertRoleEnforcesRls,
  type DatabaseRoleAttributes,
} from '#platform/database/database-role.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';

/** Algo que sabe dizer com que papel está conectado. */
export interface RoleAware {
  currentRole(): Promise<DatabaseRoleAttributes>;
}

/** Recusa subir se algum dos clients conecta com papel que ignora a RLS. */
export async function assertClientsEnforceRls(
  clients: readonly { readonly variable: string; readonly client: RoleAware }[],
): Promise<void> {
  for (const { variable, client } of clients) {
    assertRoleEnforcesRls(await client.currentRole(), variable);
  }
}

/**
 * Guarda de inicialização da API (QA SEC-001; ADR-002 Adendo A, D4): no bootstrap abre as
 * conexões do `TenantPrismaService` (`pontocerto_app`) e do `AuthPrismaService` (`pontocerto_auth`) e
 * recusa subir se algum papel ignora a RLS (superuser/BYPASSRLS).
 */
@Injectable()
export class DatabaseRoleGuard implements OnApplicationBootstrap {
  constructor(
    @Inject(TenantPrismaService) private readonly tenantPrisma: TenantPrismaService,
    @Inject(AuthPrismaService) private readonly authPrisma: AuthPrismaService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await assertClientsEnforceRls([
      { variable: 'DATABASE_URL_APP', client: this.tenantPrisma },
      { variable: 'DATABASE_URL_AUTH', client: this.authPrisma },
    ]);
  }
}
