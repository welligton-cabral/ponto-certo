import { describe, expect, it } from 'vitest';

import {
  generateClientId,
  generateClientSecret,
  hashClientSecret,
  verifyClientSecret,
} from '#modules/auth/client-secret.js';

/** Segredo de cliente: geração, hash scrypt e verificação (ADR-002 Adendo A, D1). */
describe('client-secret (D1)', () => {
  it('client_id kci_ + 16 bytes e segredo kcs_ + 32 bytes em base64url, aleatórios', () => {
    const id = generateClientId();
    const secret = generateClientSecret();
    expect(id).toMatch(/^kci_[A-Za-z0-9_-]{22}$/);
    expect(secret).toMatch(/^kcs_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(secret.slice(4), 'base64url')).toHaveLength(32);
    expect(generateClientSecret()).not.toBe(secret);
    expect(generateClientId()).not.toBe(id);
  });

  it('hash autodescritivo scrypt v1 (ln=14, r=8, p=1), sal aleatório', async () => {
    const secret = generateClientSecret();
    const [first, second] = await Promise.all([hashClientSecret(secret), hashClientSecret(secret)]);
    expect(first).toMatch(/^scrypt\$v=1\$ln=14,r=8,p=1\$[\w-]{22}\$[\w-]{43}$/);
    expect(first).not.toBe(second);
    expect(first).not.toContain(secret.slice(4));
  });

  it('verifica o segredo correto e recusa os demais', async () => {
    const secret = generateClientSecret();
    const hash = await hashClientSecret(secret);
    await expect(verifyClientSecret(secret, hash)).resolves.toBe(true);
    await expect(verifyClientSecret(`${secret}x`, hash)).resolves.toBe(false);
    await expect(verifyClientSecret(generateClientSecret(), hash)).resolves.toBe(false);
    await expect(verifyClientSecret(hash, hash)).resolves.toBe(false);
  });

  it.each([
    ['segredo vazio', '', 'ok'],
    ['segredo não string', 42, 'ok'],
    ['hash não string', 'x', null],
    ['hash malformado', 'x', 'bcrypt$abc'],
    ['ln fora do aceito', 'x', 'scrypt$v=1$ln=30,r=8,p=1$c2FsdA$aGFzaA'],
    ['ln baixo demais', 'x', 'scrypt$v=1$ln=4,r=8,p=1$c2FsdA$aGFzaA'],
    ['hash com tamanho errado', 'x', 'scrypt$v=1$ln=14,r=8,p=1$c2FsdA$aGFzaA'],
    ['p zero', 'x', `scrypt$v=1$ln=14,r=8,p=0$c2FsdA$${'A'.repeat(43)}`],
    ['r acima do teto', 'x', `scrypt$v=1$ln=14,r=99,p=1$c2FsdA$${'A'.repeat(43)}`],
    ['p acima do teto', 'x', `scrypt$v=1$ln=14,r=8,p=9$c2FsdA$${'A'.repeat(43)}`],
  ])('%s => false (nunca lança)', async (_label, presented, stored) => {
    await expect(
      verifyClientSecret(presented, stored === 'ok' ? 'scrypt$x' : stored),
    ).resolves.toBe(false);
  });
});
