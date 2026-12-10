import { generateKeyPairSync, randomBytes } from 'node:crypto';

import { importJWK, type JWTPayload, SignJWT } from 'jose';

import type { OAuthJwks, OAuthPrivateJwk } from '#platform/config/oauth-jwks.js';

/**
 * Chaves de teste geradas em memória a cada execução (ADR-002 Adendo A, D2: nenhuma chave
 * versionada, nem em fixture). `kid` com prefixo `test-`.
 */
export function generateTestJwk(kid = `test-${randomBytes(3).toString('hex')}`): OAuthPrivateJwk {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error('JWK EC sem x/y/d');
  return { kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig', kid, x: jwk.x, y: jwk.y, d: jwk.d };
}

export function generateTestJwks(count = 1): OAuthJwks {
  return { keys: Array.from({ length: count }, () => generateTestJwk()) };
}

/** Assina um JWT com uma chave do conjunto (para casos de token inválido/forjado). */
export async function signTestToken(
  key: OAuthPrivateJwk,
  payload: JWTPayload,
  header: { readonly typ?: string; readonly kid?: string } = {},
): Promise<string> {
  const privateKey = await importJWK({ ...key }, 'ES256');
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'ES256', typ: header.typ ?? 'at+jwt', kid: header.kid ?? key.kid })
    .sign(privateKey);
}

/** `alg: none` (não assinado). */
export function unsignedToken(payload: JWTPayload): string {
  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'at+jwt' })}.${encode(payload)}.`;
}

/** Decodifica header e payload de um JWT (sem verificar; só para asserções). */
export function decodeJwt(token: string): { header: Record<string, unknown>; payload: JWTPayload } {
  const [header, payload] = token.split('.');
  const parse = (part: string | undefined): Record<string, unknown> =>
    JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
  return { header: parse(header), payload: parse(payload) as JWTPayload };
}
