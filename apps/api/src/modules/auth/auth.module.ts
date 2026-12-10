import { Module } from '@nestjs/common';

import { AuthServer } from '#modules/auth/auth-server.js';
import { Clock } from '#platform/clock/clock.js';

/**
 * Servidor de autorização (`oidc-provider` em `/oauth`; ADR-002 + Adendo A). Único módulo
 * que injeta `AuthPrismaService` (lint). O handler é montado no Express por
 * `configureHttpApp` antes dos body parsers do Nest (o provider lê o corpo por conta própria).
 */
@Module({
  providers: [AuthServer, Clock],
  exports: [AuthServer],
})
export class AuthModule {}
