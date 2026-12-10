import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { IS_PUBLIC_KEY, REQUIRED_SCOPES_KEY } from '#platform/auth-guard/auth.decorators.js';
import type { Scope } from '#platform/auth-guard/scopes.js';
import { InsufficientScopeError } from '#platform/errors/domain-error.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/**
 * Guard global depois do `JwtAuthGuard`: a rota exige todos os scopes de
 * `@RequireScopes()`; faltando algum => `InsufficientScopeError` (403). Rota protegida sem
 * `@RequireScopes()` nem `@Public()` falha fechada (403) — e o teste e2e "toda rota tem
 * scope ou `@Public()`" impede que ela chegue à `main`.
 */
@Injectable()
export class ScopesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly ctx: RequestContext,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, targets) === true) {
      return true;
    }
    const required =
      this.reflector.getAllAndOverride<readonly Scope[] | undefined>(
        REQUIRED_SCOPES_KEY,
        targets,
      ) ?? [];
    if (required.length === 0) throw new InsufficientScopeError([]);

    const granted = new Set(this.ctx.scopes());
    if (!required.every((scope) => granted.has(scope))) {
      throw new InsufficientScopeError(required);
    }
    return true;
  }
}
