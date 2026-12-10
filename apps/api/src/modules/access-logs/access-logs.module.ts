import { Module } from '@nestjs/common';

import { AccessLogsController } from '#modules/access-logs/access-logs.controller.js';
import { AccessLogsRepository } from '#modules/access-logs/access-logs.repository.js';
import { AccessLogsService } from '#modules/access-logs/access-logs.service.js';

/**
 * Consulta `/v1/access-logs` (Story 1.4; components.md). A CLI interna `access-logs:query`
 * fica em `src/cli` (único consumidor de `OpsPrismaService`) e reaproveita as funções de
 * `platform/access-log`, sem importar este módulo.
 */
@Module({
  controllers: [AccessLogsController],
  providers: [AccessLogsService, AccessLogsRepository],
})
export class AccessLogsModule {}
