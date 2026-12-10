import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';
import type { TenantScopedClient } from '#platform/database/tenant-prisma.extension.js';
import type { TenantTransactionClient } from '#platform/database/tenant-prisma.service.js';

import type { ModelDelegate, ModelFixture, TenantRow } from './registry.js';

/** `app.tenant_settings` (1:1 com o tenant). */
export const tenantSettingsFixture: ModelFixture = {
  model: 'TenantSettings',
  table: 'app.tenant_settings',
  delegate: (
    client: TenantScopedClient | TenantTransactionClient | BasePrismaClient,
  ): ModelDelegate => client.tenantSettings as unknown as ModelDelegate,
  seed: (client: TenantScopedClient): Promise<TenantRow> =>
    client.tenantSettings.create({ data: { biometricRetentionGraceDays: 3 } }),
  createData: () => ({ biometricRetentionGraceDays: 1 }),
  updateData: () => ({ biometricRetentionGraceDays: 30 }),
};
