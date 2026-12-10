import { SetMetadata } from '@nestjs/common';

import type { Scope } from '#platform/auth-guard/scopes.js';

export const IS_PUBLIC_KEY = 'pontocerto:isPublic';
export const REQUIRED_SCOPES_KEY = 'pontocerto:requiredScopes';

/**
 * Rota sem autenticação (ex.: `GET /v1/health`). Toda rota tem `@Public()` ou
 * `@RequireScopes()` explícito; um teste e2e falha se faltar (coding-standards.md).
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);

/** Scopes exigidos pela rota (todos); token sem algum deles => 403 `INSUFFICIENT_SCOPE`. */
export const RequireScopes = (...scopes: [Scope, ...Scope[]]): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRED_SCOPES_KEY, scopes);
