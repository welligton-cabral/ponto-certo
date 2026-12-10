import { randomUUID } from 'node:crypto';

import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';
import type { TenantScopedClient } from '#platform/database/tenant-prisma.extension.js';
import type { TenantTransactionClient } from '#platform/database/tenant-prisma.service.js';

import type { ModelDelegate, ModelFixture, TenantRow } from './registry.js';

/** Campos de criação (sem `tenantId`, que vem do contexto); `externalId` único por linha. */
const unitData = (): Record<string, unknown> => ({
  name: 'Unidade da matriz',
  externalId: `fx-${randomUUID()}`,
});

/**
 * `app.units` (Story 1.6; ADR-013, C7): sem exclusão física. `pontocerto_app` tem `SELECT, INSERT` e
 * `UPDATE` só em `name, external_id, status, inactivated_at, updated_at`; por isso
 * `updateData()` usa só coluna concedida e a matriz, com `noDelete`, exige que `delete*` falhe
 * para `pontocerto_app` (do próprio tenant e mirando B), mantendo os controles positivos de update.
 */
export const unitFixture: ModelFixture = {
  model: 'Unit',
  table: 'app.units',
  noDelete: true,
  delegate: (
    client: TenantScopedClient | TenantTransactionClient | BasePrismaClient,
  ): ModelDelegate => client.unit as unknown as ModelDelegate,
  seed: (client: TenantScopedClient): Promise<TenantRow> =>
    client.unit.create({ data: unitData() as never }),
  createData: unitData,
  updateData: () => ({ name: 'Unidade renomeada pela matriz' }),
};
