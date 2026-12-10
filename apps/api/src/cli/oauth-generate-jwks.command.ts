import { randomBytes } from 'node:crypto';

import { exportJWK, generateKeyPair } from 'jose';

import { CliOutput } from './cli-output.js';
import { LOCAL_KID_PREFIX, type OAuthJwks } from '#platform/config/oauth-jwks.js';

/** `local-<AAAAMMDD>-<6 hex>` (D2); o prefixo `local-` é recusado em staging/produção. */
export function localKid(now: Date): string {
  const date = now.toISOString().slice(0, 10).replaceAll('-', '');
  return `${LOCAL_KID_PREFIX}${date}-${randomBytes(3).toString('hex')}`;
}

/** Gera um JWKS privado ES256 com uma chave (`jose`; extraível para exportar). */
export async function generateLocalJwks(now: Date): Promise<OAuthJwks> {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(privateKey);
  if (jwk.x === undefined || jwk.y === undefined || jwk.d === undefined) {
    throw new Error('chave EC exportada sem x/y/d');
  }
  return {
    keys: [
      {
        kty: 'EC',
        crv: 'P-256',
        alg: 'ES256',
        use: 'sig',
        kid: localKid(now),
        x: jwk.x,
        y: jwk.y,
        d: jwk.d,
      },
    ],
  };
}

/**
 * `oauth:generate-jwks` (D2): imprime um `OAUTH_JWKS` local para colar no `.env`. Nenhuma
 * chave é gravada em disco nem versionada. Recusado em staging/produção (D9).
 */
export async function runOAuthGenerateJwks(output: CliOutput, now: Date): Promise<OAuthJwks> {
  const jwks = await generateLocalJwks(now);
  output.line(JSON.stringify(jwks));
  return jwks;
}
