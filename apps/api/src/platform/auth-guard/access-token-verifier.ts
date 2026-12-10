import { Injectable } from '@nestjs/common';
import { createLocalJWKSet, type JWTPayload, jwtVerify } from 'jose';

import { AppConfig } from '#platform/config/app-config.js';
import type { ActorType, Principal } from '#platform/request-context/request-context.js';

/** Claims de um access token aceito (ADR-002 Adendo A, D6). */
export interface VerifiedAccessToken extends Principal {
  readonly tenantId: string;
  readonly jti: string;
}

/** Token rejeitado (assinatura, `alg`, `typ`, `iss`, `aud`, `exp` ou claims). */
export class InvalidAccessTokenError extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(`access token inválido: ${reason}`, options);
    this.name = 'InvalidAccessTokenError';
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTOR_TYPES: readonly ActorType[] = ['client', 'user'];
const REQUIRED_CLAIMS = ['exp', 'iat', 'jti', 'sub', 'client_id', 'tid', 'scope'];
/** Tolerância de relógio na validação (D6). */
export const CLOCK_TOLERANCE_SECONDS = 30;

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

/** Converte o payload verificado em principal + tenant; rejeita claims fora do contrato. */
export function toVerifiedAccessToken(payload: JWTPayload): VerifiedAccessToken {
  const { tid, scope, client_id: clientId, actor_type: actorType, sub, jti } = payload;
  if (!nonEmptyString(tid) || !UUID_PATTERN.test(tid)) {
    throw new InvalidAccessTokenError('tid não é UUID');
  }
  if (!nonEmptyString(actorType) || !(ACTOR_TYPES as readonly string[]).includes(actorType)) {
    throw new InvalidAccessTokenError('actor_type desconhecido');
  }
  if (!nonEmptyString(clientId) || !nonEmptyString(sub) || !nonEmptyString(jti)) {
    throw new InvalidAccessTokenError('client_id/sub/jti inválidos');
  }
  if (typeof scope !== 'string') throw new InvalidAccessTokenError('scope inválido');
  return {
    tenantId: tid.toLowerCase(),
    jti,
    actor: { type: actorType as ActorType, subject: sub, clientId },
    scopes: scope.split(' ').filter(Boolean),
  };
}

/**
 * Validação do access token no resource server com `jose` (D6). JWKS **em processo**: a
 * parte pública do mesmo `OAUTH_JWKS` (sem HTTP para si mesma e sem importar o
 * `oidc-provider` aqui; a fronteira da decisão B da ADR-002 se mantém). Se o servidor de
 * autorização for separado no futuro, troca-se por `createRemoteJWKSet` sem tocar rotas.
 */
@Injectable()
export class AccessTokenVerifier {
  private readonly keys: ReturnType<typeof createLocalJWKSet>;
  private readonly issuer: string;
  private readonly audience: string;

  constructor(config: AppConfig) {
    this.keys = createLocalJWKSet({ keys: config.oauthPublicJwks.keys.map((key) => ({ ...key })) });
    this.issuer = config.oauthIssuer;
    this.audience = config.oauthAudience;
  }

  async verify(token: string): Promise<VerifiedAccessToken> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, {
        algorithms: ['ES256'],
        typ: 'at+jwt',
        issuer: this.issuer,
        audience: this.audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: REQUIRED_CLAIMS,
      }));
    } catch (error) {
      throw new InvalidAccessTokenError('falha na verificação', { cause: error });
    }
    return toVerifiedAccessToken(payload);
  }
}
