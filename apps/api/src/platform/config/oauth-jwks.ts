/**
 * Chaves de assinatura do servidor de autorização (ADR-002, Adendo A, D2): `OAUTH_JWKS` é
 * um JWKS privado (`{"keys":[...]}`) com chaves EC P-256 `ES256`, `use: "sig"` e `kid`
 * obrigatório e único. Localmente vem de `cli oauth:generate-jwks`; em AWS o ECS injeta
 * a mesma variável a partir do Secrets Manager. O `oidc-provider` assina com a **primeira**
 * chave e publica a parte pública de todas.
 */

/** Chave privada EC P-256 (JWK) aceita em `OAUTH_JWKS`. */
export interface OAuthPrivateJwk {
  readonly kty: 'EC';
  readonly crv: 'P-256';
  readonly alg: 'ES256';
  readonly use: 'sig';
  readonly kid: string;
  readonly x: string;
  readonly y: string;
  readonly d: string;
}

/** Parte pública de uma chave (o que vai para `/oauth/jwks` e para o resource server). */
export type OAuthPublicJwk = Omit<OAuthPrivateJwk, 'd'>;

export interface OAuthJwks {
  readonly keys: readonly OAuthPrivateJwk[];
}

export interface OAuthPublicJwks {
  readonly keys: readonly OAuthPublicJwk[];
}

/** Prefixo do `kid` das chaves geradas localmente (recusadas em staging/produção). */
export const LOCAL_KID_PREFIX = 'local-';

const BASE64URL = /^[A-Za-z0-9_-]+$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isBase64Url = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && BASE64URL.test(value);

/**
 * Valida o texto de `OAUTH_JWKS`. Devolve o conjunto normalizado (só os campos acima) ou
 * a lista de problemas. Nunca inclui material de chave nas mensagens.
 */
export function parseOAuthJwks(
  raw: string,
  options: { readonly rejectLocalKeys: boolean },
): { readonly jwks?: OAuthJwks; readonly problems: readonly string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { problems: ['OAUTH_JWKS inválida: JSON malformado'] };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.keys)) {
    return { problems: ['OAUTH_JWKS inválida: esperado {"keys":[...]}'] };
  }
  if (parsed.keys.length === 0) {
    return { problems: ['OAUTH_JWKS inválida: conjunto de chaves vazio'] };
  }

  const problems: string[] = [];
  const keys: OAuthPrivateJwk[] = [];
  const seenKids = new Set<string>();

  parsed.keys.forEach((key: unknown, index) => {
    const label = `OAUTH_JWKS.keys[${String(index)}]`;
    if (!isRecord(key)) {
      problems.push(`${label}: não é um objeto JWK`);
      return;
    }
    const before = problems.length;
    const kid = typeof key.kid === 'string' ? key.kid.trim() : '';
    if (kid === '') problems.push(`${label}: kid ausente`);
    else if (seenKids.has(kid)) problems.push(`${label}: kid repetido (${kid})`);
    else if (options.rejectLocalKeys && kid.startsWith(LOCAL_KID_PREFIX)) {
      problems.push(`${label}: chave local (kid ${kid}) não é aceita em staging/produção`);
    }
    if (key.kty !== 'EC' || key.crv !== 'P-256')
      problems.push(`${label}: esperado kty EC, crv P-256`);
    if (key.alg !== 'ES256') problems.push(`${label}: alg deve ser ES256`);
    if (key.use !== 'sig') problems.push(`${label}: use deve ser "sig"`);
    if (!isBase64Url(key.x) || !isBase64Url(key.y)) problems.push(`${label}: x/y ausentes`);
    if (!isBase64Url(key.d)) problems.push(`${label}: chave sem parte privada (d)`);
    if (kid !== '') seenKids.add(kid);
    if (problems.length === before) {
      keys.push(
        Object.freeze({
          kty: 'EC',
          crv: 'P-256',
          alg: 'ES256',
          use: 'sig',
          kid,
          x: key.x as string,
          y: key.y as string,
          d: key.d as string,
        }),
      );
    }
  });

  if (problems.length > 0) return { problems };
  return { jwks: Object.freeze({ keys: Object.freeze(keys) }), problems: [] };
}

/** Parte pública do conjunto (remove `d`). */
export function toPublicJwks(jwks: OAuthJwks): OAuthPublicJwks {
  return {
    keys: jwks.keys.map(({ kty, crv, alg, use, kid, x, y }) => ({ kty, crv, alg, use, kid, x, y })),
  };
}
