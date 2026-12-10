import { describe, expect, it } from 'vitest';

import { MODEL_FIXTURES } from './fixtures/registry.js';
import {
  readModelScalarFields,
  TENANT_ID_FIELD,
  tenantScopeOf,
} from '#platform/database/tenant-models.js';

/**
 * Meta-teste de cobertura de models (Story 1.2 AC3): todo model Prisma com `tenantId`
 * (lido do data model do client gerado, derivado do DMMF no `prisma generate`) tem
 * fixture registrada na matriz de isolamento — e a extensão o trata como tenant-scoped.
 */
describe('cobertura de models da matriz de isolamento', () => {
  const models = readModelScalarFields();
  const tenantModels = Object.entries(models)
    .filter(([, fields]) => TENANT_ID_FIELD in fields)
    .map(([model]) => model)
    .sort();

  it('há ao menos um model tenant-scoped', () => {
    expect(tenantModels.length).toBeGreaterThan(0);
  });

  it('todo model com tenantId tem fixture registrada', () => {
    const registered = new Set(MODEL_FIXTURES.map((fixture) => fixture.model));
    expect(tenantModels.filter((model) => !registered.has(model))).toEqual([]);
  });

  it('toda fixture aponta para um model com tenantId (sem fixture órfã)', () => {
    expect(
      MODEL_FIXTURES.map((fixture) => fixture.model).filter((m) => !tenantModels.includes(m)),
    ).toEqual([]);
  });

  it('a extensão escopa todo model com tenantId', () => {
    expect(tenantModels.filter((model) => tenantScopeOf(model) !== 'tenant')).toEqual([]);
  });
});
