import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { parseOAuthJwks, toPublicJwks } from '#platform/config/oauth-jwks.js';

const key = (kid: string, overrides: Record<string, unknown> = {}) => {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    format: 'jwk',
  });
  return {
    kty: 'EC',
    crv: 'P-256',
    alg: 'ES256',
    use: 'sig',
    kid,
    x: jwk.x,
    y: jwk.y,
    d: jwk.d,
    ...overrides,
  };
};

const parse = (value: unknown, rejectLocalKeys = false) =>
  parseOAuthJwks(typeof value === 'string' ? value : JSON.stringify(value), { rejectLocalKeys });

describe('parseOAuthJwks (D2)', () => {
  it('aceita várias chaves, preserva a ordem e descarta campos extras', () => {
    const first = key('k1', { ext: true, key_ops: ['sign'] });
    const second = key('k2');
    const { jwks, problems } = parse({ keys: [first, second] });
    expect(problems).toEqual([]);
    expect(jwks?.keys.map((k) => k.kid)).toEqual(['k1', 'k2']);
    expect(jwks?.keys[0]).not.toHaveProperty('ext');
    expect(Object.isFrozen(jwks?.keys)).toBe(true);
  });

  it.each([
    ['JSON malformado', '{', /JSON malformado/],
    ['sem keys', { foo: [] }, /esperado \{"keys"/],
    ['keys não é lista', { keys: {} }, /esperado \{"keys"/],
    ['conjunto vazio', { keys: [] }, /vazio/],
    ['item não objeto', { keys: ['x'] }, /não é um objeto JWK/],
    ['sem kid', { keys: [key('')] }, /kid ausente/],
    ['kid repetido', { keys: [key('a'), key('a')] }, /kid repetido/],
    ['kty/crv errados', { keys: [key('a', { kty: 'RSA' })] }, /kty EC, crv P-256/],
    ['alg diferente de ES256', { keys: [key('a', { alg: 'HS256' })] }, /alg deve ser ES256/],
    ['use diferente de sig', { keys: [key('a', { use: 'enc' })] }, /use deve ser "sig"/],
    ['sem x/y', { keys: [key('a', { x: undefined })] }, /x\/y ausentes/],
    ['sem parte privada', { keys: [key('a', { d: undefined })] }, /sem parte privada/],
  ])('%s => problema', (_label, value, message) => {
    const { jwks, problems } = parse(value);
    expect(jwks).toBeUndefined();
    expect(problems.join(';')).toMatch(message);
  });

  it('nunca inclui material de chave nas mensagens', () => {
    const bad = key('a', { alg: 'RS256' });
    const { problems } = parse({ keys: [bad] });
    expect(problems.join(';')).not.toContain(String(bad.d));
  });

  it('recusa kid local- quando pedido (staging/produção)', () => {
    expect(parse({ keys: [key('local-20261117-abcdef')] }, true).problems.join()).toMatch(
      /chave local/,
    );
    expect(parse({ keys: [key('local-20261117-abcdef')] }, false).problems).toEqual([]);
  });

  it('toPublicJwks remove d', () => {
    const { jwks } = parse({ keys: [key('k1')] });
    if (jwks === undefined) throw new Error('jwks');
    expect(toPublicJwks(jwks).keys[0]).not.toHaveProperty('d');
    expect(toPublicJwks(jwks).keys[0]).toMatchObject({ kid: 'k1', kty: 'EC' });
  });
});
