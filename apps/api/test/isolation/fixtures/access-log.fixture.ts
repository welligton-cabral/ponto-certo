import { randomUUID } from 'node:crypto';

import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';
import type { TenantScopedClient } from '#platform/database/tenant-prisma.extension.js';
import type { TenantTransactionClient } from '#platform/database/tenant-prisma.service.js';

import type { ModelDelegate, ModelFixture, TenantRow } from './registry.js';

/** Campos obrigatórios de um registro (sem `tenantId`, que vem do contexto). */
const entry = (): Record<string, unknown> => ({
  requestId: randomUUID(),
  actorType: 'client',
  actorId: 'kci_fixture',
  clientId: 'kci_fixture',
  method: 'GET',
  route: '/v1/test-probe',
  resourceType: 'test-probe',
  action: 'read',
  statusCode: 200,
  ip: '127.0.0.1',
  userAgent: 'vitest',
});

/**
 * `app.access_logs` (Story 1.4; ADR-007 Adendo A, L9): append-only e particionada, PK
 * composta `(occurredAt, id)`. Na matriz, toda mutação (do próprio tenant e mirando B)
 * deve falhar em todas as variantes — privilégio para `pontocerto_app`, trigger para o dono.
 */
export const accessLogFixture: ModelFixture = {
  model: 'AccessLog',
  table: 'app.access_logs',
  appendOnly: true,
  delegate: (
    client: TenantScopedClient | TenantTransactionClient | BasePrismaClient,
  ): ModelDelegate => client.accessLog as unknown as ModelDelegate,
  uniqueWhere: (row: TenantRow) => ({
    occurredAt_id: { occurredAt: (row as TenantRow & { occurredAt: Date }).occurredAt, id: row.id },
  }),
  seed: (client: TenantScopedClient): Promise<TenantRow> =>
    client.accessLog.create({ data: entry() as never }),
  createData: entry,
  updateData: () => ({ statusCode: 500 }),
};
