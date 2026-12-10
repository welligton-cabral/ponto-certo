import { describe, expect, it, vi } from 'vitest';

import {
  EmployeeConditionalWriteError,
  EmployeesRepository,
} from '#modules/employees/employees.repository.js';
import type { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { ConflictError } from '#platform/errors/domain-error.js';
import type { RequestContext } from '#platform/request-context/request-context.js';
import { Prisma } from '#generated/prisma/client.js';

/**
 * Repositório de colaboradores sem banco (Story 1.7 Task 3.10): tradução do `P2002` (C2), a
 * guarda de `findByIdForUpdate` e o erro de escrita condicional. O caminho real (lock, RLS,
 * `WHERE` condicional, corrida 201/409) está na suíte de isolamento.
 */

const p2002 = (constraint: unknown): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: '7.10.1',
    meta: { driverAdapterError: { cause: { kind: 'UniqueConstraintViolation', constraint } } },
  });

const ctx = (inTenantTx: boolean): RequestContext =>
  ({ inTenantTx: () => inTenantTx }) as unknown as RequestContext;

const rejecting = (error: unknown): EmployeesRepository =>
  new EmployeesRepository(
    {
      tenantTx: async () => {
        throw error;
      },
    } as unknown as TenantPrismaService,
    ctx(false),
  );

const NEW_EMPLOYEE = {
  unitId: '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a01',
  fullName: 'x',
  externalId: 'A1',
  admissionDate: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('EmployeesRepository — tradução de unicidade', () => {
  it.each([
    [{ index: 'employees_tenant_id_external_id_key' }],
    [{ fields: ['tenant_id', 'external_id'] }],
  ])('constraint de externalId (%j) => ConflictError(externalId)', async (constraint) => {
    await expect(
      rejecting(p2002(constraint)).create(NEW_EMPLOYEE, async () => undefined),
    ).rejects.toEqual(new ConflictError('externalId'));
    await expect(
      rejecting(p2002(constraint)).update(
        'id',
        async () => undefined,
        () => new Date(),
      ),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('outra constraint, forma desconhecida ou outro erro => relançado intacto (500)', async () => {
    for (const error of [
      p2002({ index: 'employees_pkey' }),
      p2002({ index: 'units_tenant_id_external_id_key' }),
      p2002(undefined),
      new Error('conexão perdida'),
    ]) {
      await expect(rejecting(error).create(NEW_EMPLOYEE, async () => undefined)).rejects.toBe(
        error,
      );
    }
  });
});

describe('EmployeesRepository.findByIdForUpdate', () => {
  it('fora de um tenantTx aberto => erro, sem abrir transação', async () => {
    const tenantTx = vi.fn();
    const repository = new EmployeesRepository(
      { tenantTx } as unknown as TenantPrismaService,
      ctx(false),
    );
    await expect(repository.findByIdForUpdate('id')).rejects.toThrow(/tenantTx aberto/);
    expect(tenantTx).not.toHaveBeenCalled();
  });
});

describe('EmployeeConditionalWriteError', () => {
  it('é um Error comum (500, falha fechada), sem dado da linha na mensagem', () => {
    const error = new EmployeeConditionalWriteError();
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('EmployeeConditionalWriteError');
  });
});
