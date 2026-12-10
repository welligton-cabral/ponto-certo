import { Global, Inject, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';

import { AppConfig } from '#platform/config/app-config.js';
import { AuthPrismaService } from '#platform/database/auth-prisma.service.js';
import { DatabaseRoleGuard } from '#platform/database/database-role.guard.js';
import { createPrismaClient } from '#platform/database/prisma-client.factory.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/** Fecha os pools dos clients da API no shutdown da aplicação. */
@Injectable()
class DatabaseLifecycle implements OnModuleDestroy {
  constructor(
    @Inject(TenantPrismaService) private readonly tenantPrisma: TenantPrismaService,
    @Inject(AuthPrismaService) private readonly authPrisma: AuthPrismaService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.tenantPrisma.disconnect(), this.authPrisma.disconnect()]);
  }
}

/**
 * Clients Prisma da API por papel (ADR-001; ADR-002 Adendo A, D4):
 * - `TenantPrismaService` sobre `pontocerto_app` (`DATABASE_URL_APP`): o único do domínio;
 * - `AuthPrismaService` sobre `pontocerto_auth` (`DATABASE_URL_AUTH`): só `modules/auth` (lint).
 * As conexões abrem no bootstrap, quando `DatabaseRoleGuard` recusa subir se algum papel
 * ignora a RLS. `OpsPrismaService` (CLI) fica em `OpsDatabaseModule`; a API não o carrega.
 */
@Global()
@Module({
  providers: [
    {
      provide: TenantPrismaService,
      inject: [AppConfig, RequestContext],
      useFactory: (config: AppConfig, ctx: RequestContext): TenantPrismaService =>
        new TenantPrismaService(
          createPrismaClient({ connectionString: config.databaseUrlApp }),
          ctx,
        ),
    },
    {
      provide: AuthPrismaService,
      inject: [AppConfig],
      useFactory: (config: AppConfig): AuthPrismaService =>
        new AuthPrismaService(
          createPrismaClient({ connectionString: config.databaseUrlAuth, maxConnections: 5 }),
        ),
    },
    DatabaseLifecycle,
    DatabaseRoleGuard,
  ],
  exports: [TenantPrismaService, AuthPrismaService],
})
export class DatabaseModule {}
