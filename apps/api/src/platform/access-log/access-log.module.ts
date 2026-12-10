import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core';

import { AccessLogRouteRegistry } from '#platform/access-log/access-log-routes.js';
import { AccessLogInterceptor } from '#platform/access-log/access-log.interceptor.js';
import { AccessLogRecorder } from '#platform/access-log/access-log.recorder.js';
import { Clock } from '#platform/clock/clock.js';

/**
 * Log de acesso transversal (ADR-007 + Adendo A): registro de rotas, gravador único e o
 * `AccessLogInterceptor` global. Exporta o gravador para o `ProblemDetailsFilter`
 * (`ErrorsModule`), que grava o registro das respostas de erro. Depende de
 * `platform/database` (`TenantPrismaService`, global) e `platform/request-context`.
 */
@Module({
  imports: [DiscoveryModule],
  providers: [
    AccessLogRouteRegistry,
    AccessLogRecorder,
    Clock,
    { provide: APP_INTERCEPTOR, useClass: AccessLogInterceptor },
  ],
  exports: [AccessLogRecorder, AccessLogRouteRegistry],
})
export class AccessLogModule {}
