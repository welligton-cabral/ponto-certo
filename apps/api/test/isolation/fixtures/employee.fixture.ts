import { randomUUID } from 'node:crypto';

import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';
import type { TenantScopedClient } from '#platform/database/tenant-prisma.extension.js';
import type { TenantTransactionClient } from '#platform/database/tenant-prisma.service.js';

import type { ModelDelegate, ModelFixture, TenantRow } from './registry.js';

/**
 * Campos de criação (sem `tenantId`, que vem do contexto); `externalId` único por linha. O
 * `unitId` só importa quando a linha chega ao banco (FK composta): o `createData()` da matriz é
 * usado nas escritas com `tenantId` forjado, barradas pela extensão antes do banco.
 */
const employeeData = (unitId: string = randomUUID()): Record<string, unknown> => ({
  unitId,
  fullName: 'Colaborador da matriz',
  externalId: `fx-${randomUUID()}`,
});

/**
 * `app.employees` (Story 1.7; ADR-013, C7; Adendo A, E1): sem exclusão física. `pontocerto_app` tem
 * `SELECT, INSERT` e `UPDATE` só nas colunas de E1; `updateData()` usa só coluna concedida e a
 * matriz, com `noDelete`, exige que `delete*` falhe para `pontocerto_app`. O `seed` cria antes uma
 * unidade do **mesmo** tenant, porque a FK composta `(tenant_id, unit_id)` exige.
 */
export const employeeFixture: ModelFixture = {
  model: 'Employee',
  table: 'app.employees',
  noDelete: true,
  delegate: (
    client: TenantScopedClient | TenantTransactionClient | BasePrismaClient,
  ): ModelDelegate => client.employee as unknown as ModelDelegate,
  seed: async (client: TenantScopedClient): Promise<TenantRow> => {
    const unit = await client.unit.create({
      data: { name: 'Unidade do colaborador', externalId: `fx-${randomUUID()}` },
    });
    return client.employee.create({ data: employeeData(unit.id) as never });
  },
  createData: () => employeeData(),
  updateData: () => ({ fullName: 'Colaborador renomeado pela matriz' }),
};
