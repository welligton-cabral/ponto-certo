import { describe, expect, it } from 'vitest';

import { UnitsRepository } from '#modules/units/units.repository.js';
import type { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { ConflictError } from '#platform/errors/domain-error.js';
import { Prisma } from '#generated/prisma/client.js';

/**
 * Tradução do `P2002` no repositório (Story 1.6 Task 3.2; ADR-013, C2), sem banco: o
 * `tenantTx` falso só rejeita com o erro preparado, como o real rejeita depois do `ROLLBACK`.
 * O caminho real (constraint do PostgreSQL, corrida 201/409) está na suíte de isolamento.
 */

const p2002 = (constraint: unknown): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: '7.10.1',
    meta: { driverAdapterError: { cause: { kind: 'UniqueConstraintViolation', constraint } } },
  });

const rejecting = (error: unknown): UnitsRepository =>
  new UnitsRepository({
    tenantTx: async () => {
      throw error;
    },
  } as unknown as TenantPrismaService);

const NEW_UNIT = { name: 'x', externalId: 'A1', createdAt: new Date(), updatedAt: new Date() };

describe('UnitsRepository — tradução de unicidade', () => {
  it.each([
    [{ index: 'units_tenant_id_external_id_key' }],
    [{ fields: ['tenant_id', 'external_id'] }],
  ])('constraint de externalId (%j) => ConflictError(externalId)', async (constraint) => {
    await expect(rejecting(p2002(constraint)).create(NEW_UNIT)).rejects.toEqual(
      new ConflictError('externalId'),
    );
    await expect(
      rejecting(p2002(constraint)).update(
        'id',
        () => undefined,
        () => new Date(),
      ),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('outra constraint, forma desconhecida ou outro erro => relançado intacto (500)', async () => {
    for (const error of [
      p2002({ index: 'units_pkey' }),
      p2002({ fields: ['id'] }),
      p2002(undefined),
      new Error('conexão perdida'),
    ]) {
      await expect(rejecting(error).create(NEW_UNIT)).rejects.toBe(error);
    }
  });
});
