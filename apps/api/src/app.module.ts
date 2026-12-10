import { Module } from '@nestjs/common';

import { AccessLogsModule } from '#modules/access-logs/access-logs.module.js';
import { AuthModule } from '#modules/auth/auth.module.js';
import { EmployeesModule } from '#modules/employees/employees.module.js';
import { UnitsModule } from '#modules/units/units.module.js';
import { AccessLogModule } from '#platform/access-log/access-log.module.js';
import { AuthGuardModule } from '#platform/auth-guard/auth-guard.module.js';
import { ConfigModule } from '#platform/config/config.module.js';
import { DatabaseModule } from '#platform/database/database.module.js';
import { ErrorsModule } from '#platform/errors/errors.module.js';
import { ObservabilityModule } from '#platform/observability/observability.module.js';
import { RequestContextModule } from '#platform/request-context/request-context.module.js';

/**
 * API HTTP. Ordem global (backend-architecture.md): middleware de `requestId`/CLS
 * (`RequestContextModule`) -> `JwtAuthGuard` -> `RateLimitGuard` -> `ScopesGuard`
 * (`AuthGuardModule`, que importa `RateLimitModule`) ->
 * `AccessLogInterceptor` (`AccessLogModule`), que envolve `ValidationPipe` e controller ->
 * `ProblemDetailsFilter` (`ErrorsModule`), que também grava o registro de acesso das
 * respostas de erro (ADR-007 Adendo A, L1). `/oauth` é servido pelo `oidc-provider`
 * (`AuthModule`), montado em `configureHttpApp` depois do limite de `POST /oauth/token`.
 */
@Module({
  imports: [
    ConfigModule,
    ObservabilityModule,
    RequestContextModule,
    DatabaseModule,
    AccessLogModule,
    ErrorsModule,
    AuthGuardModule,
    AuthModule,
    AccessLogsModule,
    UnitsModule,
    EmployeesModule,
  ],
})
export class AppModule {}
