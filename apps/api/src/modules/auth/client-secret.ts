import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Segredo de cliente OAuth (ADR-002 Adendo A, D1): gerado pela CLI, exibido uma única vez
 * e persistido **só** como hash scrypt autodescritivo. Sem dependência nova (`node:crypto`).
 */

/** Prefixo do segredo (detecção por varredura de segredos e triagem de incidentes). */
export const CLIENT_SECRET_PREFIX = 'kcs_';
/** Prefixo do `client_id` (não sequencial, independente do id da linha). */
export const CLIENT_ID_PREFIX = 'kci_';

const SECRET_BYTES = 32;
const CLIENT_ID_BYTES = 16;
const SALT_BYTES = 16;
const KEY_LENGTH = 32;

/** Parâmetros atuais: N = 2^14, r = 8, p = 1 (16 MiB, dentro do `maxmem` padrão do Node). */
export const SCRYPT_PARAMS = { ln: 14, r: 8, p: 1 } as const;
/** Tetos aceitos ao ler um hash (evitam custo arbitrário a partir de dado gravado). */
const MIN_LN = 10;
const MAX_LN = 16;
const MAX_R = 16;
const MAX_P = 4;

const HASH_PATTERN =
  /^scrypt\$v=1\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

interface ScryptParams {
  readonly ln: number;
  readonly r: number;
  readonly p: number;
}

function deriveKey(secret: string, salt: Buffer, params: ScryptParams, keyLength: number) {
  const N = 2 ** params.ln;
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      secret,
      salt,
      keyLength,
      { N, r: params.r, p: params.p, maxmem: 128 * N * params.r * 2 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

/** `kci_` + 16 bytes aleatórios em base64url. */
export function generateClientId(): string {
  return `${CLIENT_ID_PREFIX}${randomBytes(CLIENT_ID_BYTES).toString('base64url')}`;
}

/** `kcs_` + 32 bytes aleatórios (256 bits) em base64url. */
export function generateClientSecret(): string {
  return `${CLIENT_SECRET_PREFIX}${randomBytes(SECRET_BYTES).toString('base64url')}`;
}

/** `scrypt$v=1$ln=14,r=8,p=1$<sal b64url>$<hash b64url>` com sal aleatório de 16 bytes. */
export async function hashClientSecret(secret: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(secret, salt, SCRYPT_PARAMS, KEY_LENGTH);
  const { ln, r, p } = SCRYPT_PARAMS;
  return `scrypt$v=1$ln=${ln},r=${r},p=${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/**
 * Compara um segredo apresentado com o hash gravado, em tempo constante
 * (`timingSafeEqual`). Hash malformado, segredo vazio ou parâmetros fora do aceito => `false`
 * (nunca lança para o chamador: o `oidc-provider` responde `invalid_client`).
 */
export async function verifyClientSecret(
  presented: unknown,
  storedHash: unknown,
): Promise<boolean> {
  if (typeof presented !== 'string' || presented.length === 0) return false;
  if (typeof storedHash !== 'string') return false;
  const match = HASH_PATTERN.exec(storedHash);
  if (match === null) return false;
  const [, ln, r, p, salt, hash] = match;
  const params = { ln: Number(ln), r: Number(r), p: Number(p) };
  const withinBounds =
    params.ln >= MIN_LN &&
    params.ln <= MAX_LN &&
    params.r >= 1 &&
    params.r <= MAX_R &&
    params.p >= 1 &&
    params.p <= MAX_P;
  if (!withinBounds) return false;
  const expected = Buffer.from(hash as string, 'base64url');
  if (expected.length !== KEY_LENGTH) return false;
  try {
    const actual = await deriveKey(
      presented,
      Buffer.from(salt as string, 'base64url'),
      params,
      expected.length,
    );
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
