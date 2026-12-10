import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { AccessTokenVerifier } from '#platform/auth-guard/access-token-verifier.js';
import { JwtAuthGuard } from '#platform/auth-guard/jwt-auth.guard.js';
import { ScopesGuard } from '#platform/auth-guard/scopes.guard.js';
import { RateLimitGuard } from '#platform/rate-limit/rate-limit.guard.js';
import { RateLimitModule } from '#platform/rate-limit/rate-limit.module.js';

/**
 * Resource server (ADR-002, decisão B): guards globais na ordem
 * `JwtAuthGuard` -> `RateLimitGuard` (Story 1.5; ADR-003) -> `ScopesGuard`. A ordem dos
 * `APP_GUARD` é a ordem de registro abaixo; o `RateLimitGuard` vem de `RateLimitModule`.
 */
@Module({
  imports: [RateLimitModule],
  providers: [
    AccessTokenVerifier,
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useExisting: RateLimitGuard },
    { provide: APP_GUARD, useClass: ScopesGuard },
  ],
})
export class AuthGuardModule {}
