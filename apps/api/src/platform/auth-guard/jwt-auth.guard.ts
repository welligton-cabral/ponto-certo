import type { IncomingMessage } from 'node:http';

import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { AccessTokenVerifier } from '#platform/auth-guard/access-token-verifier.js';
import { IS_PUBLIC_KEY } from '#platform/auth-guard/auth.decorators.js';
import { UnauthenticatedError } from '#platform/errors/domain-error.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/** `Authorization: Bearer <token>` (esquema sem diferenciar caixa; RFC 6750 §2.1). */
const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

/** Extrai o token Bearer do header; `undefined` se ausente; `null` se malformado. */
export function extractBearerToken(
  header: string | string[] | undefined,
): string | null | undefined {
  if (header === undefined || header === '') return undefined;
  if (Array.isArray(header)) return null;
  const match = BEARER.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * Guard global (exceto `@Public()`): valida o access token (`AccessTokenVerifier`) e grava
 * o contexto da requisição — `bindTenant(tid)` e `bindPrincipal(actor, scopes)`. O `tid` é
 * a **única** fonte do tenant: header, path, query ou body nunca o definem (AC2). Token
 * ausente, malformado ou inválido => `UnauthenticatedError` (401). Sem consulta ao banco por
 * requisição: o token emitido vale até expirar (≤ 15 min; D7, OQ-28).
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly verifier: AccessTokenVerifier,
    private readonly ctx: RequestContext,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) return true;

    const request = context.switchToHttp().getRequest<IncomingMessage>();
    const token = extractBearerToken(request.headers.authorization);
    if (token === undefined) throw new UnauthenticatedError(false);
    if (token === null) throw new UnauthenticatedError(true);

    let verified;
    try {
      verified = await this.verifier.verify(token);
    } catch {
      throw new UnauthenticatedError(true);
    }

    this.ctx.bindTenant(verified.tenantId);
    this.ctx.bindPrincipal({ actor: verified.actor, scopes: verified.scopes });
    return true;
  }
}
