import { Prisma } from '#generated/prisma/client.js';

/** Campo de tenant dos models tenant-scoped (coluna `tenant_id`). */
export const TENANT_ID_FIELD = 'tenantId';

/** Model raiz do isolamento (`app.tenants`): escopo pelo próprio `id`. */
export const TENANT_ROOT_MODEL = 'Tenant';

/**
 * Como a extensão escopa um model:
 * - `tenant`: model com `tenantId` (filtro em `tenantId`, injeção em `data`);
 * - `root`: `Tenant` (filtro em `id`; escrita proibida pelo client de tenant);
 * - `undefined`: model sem escopo de tenant.
 */
export type TenantScopeKind = 'tenant' | 'root';

type ModelFieldMap = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * Lê os campos escalares de cada model do client gerado (`Prisma.ModelName` e
 * `Prisma.<Model>ScalarFieldEnum`, ambos derivados do DMMF no `prisma generate`).
 */
export function readModelScalarFields(
  prismaNamespace: Readonly<Record<string, unknown>> = Prisma as unknown as Readonly<
    Record<string, unknown>
  >,
): ModelFieldMap {
  const modelNames = Object.values(prismaNamespace.ModelName as Record<string, string>);
  const result: Record<string, Readonly<Record<string, string>>> = {};
  for (const model of modelNames) {
    const fields = prismaNamespace[`${model}ScalarFieldEnum`];
    if (typeof fields !== 'object' || fields === null) {
      throw new Error(`ScalarFieldEnum ausente para o model ${model}`);
    }
    result[model] = fields as Record<string, string>;
  }
  return result;
}

/** Calcula o escopo de cada model a partir do mapa de campos. */
export function buildTenantScopes(models: ModelFieldMap): ReadonlyMap<string, TenantScopeKind> {
  const scopes = new Map<string, TenantScopeKind>();
  for (const [model, fields] of Object.entries(models)) {
    if (model === TENANT_ROOT_MODEL) {
      scopes.set(model, 'root');
    } else if (TENANT_ID_FIELD in fields) {
      scopes.set(model, 'tenant');
    }
  }
  return scopes;
}

const TENANT_SCOPES = buildTenantScopes(readModelScalarFields());

/** Escopo de tenant do model (ver `TenantScopeKind`). */
export function tenantScopeOf(model: string): TenantScopeKind | undefined {
  return TENANT_SCOPES.get(model);
}

/** Model com `tenantId` obrigatório (dados de cliente). */
export function isTenantModel(model: string): boolean {
  return TENANT_SCOPES.get(model) === 'tenant';
}

/** Models com `tenantId`, em ordem alfabética (usado pelo meta-teste de cobertura). */
export function listTenantModels(): readonly string[] {
  return [...TENANT_SCOPES.entries()]
    .filter(([, kind]) => kind === 'tenant')
    .map(([model]) => model)
    .sort();
}
