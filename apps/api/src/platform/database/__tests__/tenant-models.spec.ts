import { describe, expect, it } from 'vitest';

import {
  buildTenantScopes,
  isTenantModel,
  listTenantModels,
  readModelScalarFields,
  tenantScopeOf,
} from '#platform/database/tenant-models.js';

describe('tenant-models', () => {
  it('classifica models pelo campo tenantId e o model raiz Tenant', () => {
    const scopes = buildTenantScopes({
      Tenant: { id: 'id' },
      Unit: { id: 'id', tenantId: 'tenantId' },
      Global: { id: 'id' },
    });
    expect([...scopes.entries()]).toEqual([
      ['Tenant', 'root'],
      ['Unit', 'tenant'],
    ]);
  });

  it('lê os models do client gerado', () => {
    expect(tenantScopeOf('Tenant')).toBe('root');
    expect(tenantScopeOf('TenantSettings')).toBe('tenant');
    expect(tenantScopeOf('Inexistente')).toBeUndefined();
    expect(isTenantModel('TenantSettings')).toBe(true);
    expect(isTenantModel('Tenant')).toBe(false);
    expect(listTenantModels()).toContain('TenantSettings');
  });

  it('falha se um model não tiver ScalarFieldEnum', () => {
    expect(() => readModelScalarFields({ ModelName: { X: 'X' } })).toThrow(/X/);
  });
});
