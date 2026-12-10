import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';

import { AppConfig } from '#platform/config/app-config.js';
import { HealthController } from '#platform/observability/health.controller.js';
import { buildLoggerOptions } from '#platform/observability/logger.options.js';

@Module({
  imports: [
    LoggerModule.forRootAsync({
      inject: [AppConfig],
      useFactory: buildLoggerOptions,
    }),
  ],
  controllers: [HealthController],
})
export class ObservabilityModule {}
