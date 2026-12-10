import {
  Inject,
  Injectable,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';

import { CliConfig } from '#platform/config/app-config.js';
import { assertClientsEnforceRls } from '#platform/database/database-role.guard.js';
import { OpsPrismaService } from '#platform/database/ops-prisma.service.js';
import { createPrismaClient } from '#platform/database/prisma-client.factory.js';

/** Guarda de papel (D4: também vale para `pontocerto_ops`) e fechamento do pool. */
@Injectable()
class OpsDatabaseLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(@Inject(OpsPrismaService) private readonly ops: OpsPrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    await assertClientsEnforceRls([{ variable: 'DATABASE_URL_OPS', client: this.ops }]);
  }

  async onModuleDestroy(): Promise<void> {
    await this.ops.disconnect();
  }
}

/**
 * Client da CLI de provisionamento (`pontocerto_ops`, `DATABASE_URL_OPS`). Importado só pelo
 * `CliModule`; a API não carrega este módulo nem lê a variável (ADR-002 Adendo A, D4).
 */
@Module({
  providers: [
    {
      provide: OpsPrismaService,
      inject: [CliConfig],
      useFactory: (config: CliConfig): OpsPrismaService =>
        new OpsPrismaService(
          createPrismaClient({ connectionString: config.databaseUrlOps, maxConnections: 2 }),
        ),
    },
    OpsDatabaseLifecycle,
  ],
  exports: [OpsPrismaService],
})
export class OpsDatabaseModule {}
