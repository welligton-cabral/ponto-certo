import { type DynamicModule, Module } from '@nestjs/common';

import { AccessLogsQueryCommand } from './access-logs-query.command.js';
import { ClientCreateCommand } from './client-create.command.js';
import { CliOutput } from './cli-output.js';
import { TenantCreateCommand } from './tenant-create.command.js';
import { TenantSetRateLimitCommand } from './tenant-set-rate-limit.command.js';
import { Clock } from '#platform/clock/clock.js';
import { CliConfig } from '#platform/config/app-config.js';
import { OpsDatabaseModule } from '#platform/database/ops-database.module.js';

/**
 * Contexto Nest da CLI (sem HTTP; ADR-002 Adendo A, D9). Único consumidor de
 * `OpsPrismaService` (`pontocerto_ops`). Não carrega a `AppConfig` da API nem `DATABASE_URL_APP`.
 * Global para que `OpsDatabaseModule` enxergue a `CliConfig`.
 */
@Module({})
export class CliModule {
  static register(config: CliConfig, output: CliOutput): DynamicModule {
    return {
      module: CliModule,
      global: true,
      imports: [OpsDatabaseModule],
      providers: [
        { provide: CliConfig, useValue: config },
        { provide: CliOutput, useValue: output },
        Clock,
        TenantCreateCommand,
        ClientCreateCommand,
        AccessLogsQueryCommand,
        TenantSetRateLimitCommand,
      ],
      exports: [CliConfig, CliOutput],
    };
  }
}
