import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createIsolationHarness, type IsolationHarness } from '../setup/isolation-harness.js';
import {
  CLIENT_MODEL,
  createPrismaAdapterFactory,
  ReadOnlyClientStoreError,
} from '#modules/auth/prisma-oidc.adapter.js';

/**
 * Adapter Prisma do `oidc-provider` contra PostgreSQL real como `pontocerto_auth` (Story 1.3a
 * Task 5.1; ADR-002 Adendo A, D7/D11). O armazenamento genérico (`auth.oidc_payloads`) só
 * é usado de fato a partir da 1.3b; aqui fica provado o contrato.
 */

let h: IsolationHarness;
let now = new Date('2026-11-17T12:00:00.000Z');
const clock = { now: () => now };

beforeAll(async () => {
  h = await createIsolationHarness();
});

afterAll(async () => {
  await h.migrator.oidcPayload.deleteMany({ where: { kind: { startsWith: 'Test' } } });
  await h?.close();
});

describe('adapter de Client (somente leitura)', () => {
  it('cliente inexistente => undefined; escrita => ReadOnlyClientStoreError', async () => {
    const adapter = createPrismaAdapterFactory(h.authPrisma, clock)(CLIENT_MODEL);
    await expect(adapter.find('kci_nao_existe')).resolves.toBeUndefined();
    await expect(adapter.findByUid('x')).resolves.toBeUndefined();
    await expect(adapter.findByUserCode('x')).resolves.toBeUndefined();
    for (const write of [
      () => adapter.upsert('x', {}, 1),
      () => adapter.consume('x'),
      () => adapter.destroy('x'),
      () => adapter.revokeByGrantId('x'),
    ]) {
      await expect(write()).rejects.toThrow(ReadOnlyClientStoreError);
    }
  });
});

describe('armazenamento genérico em auth.oidc_payloads', () => {
  it('upsert/find/findByUid/findByUserCode/consume/destroy/revokeByGrantId', async () => {
    const adapter = createPrismaAdapterFactory(h.authPrisma, clock)('TestInteraction');
    const other = createPrismaAdapterFactory(h.authPrisma, clock)('TestSession');

    await adapter.upsert('i1', { uid: 'u1', userCode: 'UC-1', grantId: 'g1', jti: 'i1' }, 60);
    await other.upsert('i1', { jti: 'other' });
    await expect(adapter.find('i1')).resolves.toMatchObject({ uid: 'u1', jti: 'i1' });
    await expect(other.find('i1')).resolves.toMatchObject({ jti: 'other' });
    await expect(adapter.findByUid('u1')).resolves.toMatchObject({ jti: 'i1' });
    await expect(adapter.findByUserCode('UC-1')).resolves.toMatchObject({ jti: 'i1' });

    await adapter.consume('i1');
    await expect(adapter.find('i1')).resolves.toMatchObject({
      consumed: Math.floor(now.getTime() / 1000),
    });

    // upsert de novo zera o consumo; expiração respeita o Clock.
    await adapter.upsert('i1', { jti: 'i1', grantId: 'g1' }, 60);
    await expect(adapter.find('i1')).resolves.not.toHaveProperty('consumed');
    now = new Date(now.getTime() + 61_000);
    await expect(adapter.find('i1')).resolves.toBeUndefined();

    await adapter.upsert('i2', { jti: 'i2', grantId: 'g2' }, 60);
    await adapter.revokeByGrantId('g2');
    await expect(adapter.find('i2')).resolves.toBeUndefined();

    await adapter.destroy('i1');
    await expect(
      h.migrator.oidcPayload.count({ where: { kind: 'TestInteraction' } }),
    ).resolves.toBe(0);
    await expect(other.find('i1')).resolves.toMatchObject({ jti: 'other' });
  });
});
