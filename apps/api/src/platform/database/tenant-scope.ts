import { TENANT_ID_FIELD, type TenantScopeKind } from '#platform/database/tenant-models.js';
import { TenantScopeViolationError } from '#platform/database/tenant-scope.errors.js';

type Args = Record<string, unknown>;

/** Operações de leitura: só recebem o filtro do tenant em `where`. */
const READ_OPERATIONS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);

/** Exclusões: filtro em `where`. */
const DELETE_OPERATIONS = new Set(['delete', 'deleteMany']);

/** Atualizações: filtro em `where` + `data` sem `tenantId` alheio. */
const UPDATE_OPERATIONS = new Set(['update', 'updateMany', 'updateManyAndReturn']);

/** Criações: `data` recebe o `tenantId` do contexto (alheio => erro). */
const CREATE_OPERATIONS = new Set(['create', 'createMany', 'createManyAndReturn']);

const isRecord = (value: unknown): value is Args =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const toArray = (value: unknown): unknown[] => {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
};

/**
 * Combina o filtro do tenant com o `where` do chamador por `AND` (preserva os campos
 * únicos no topo, então vale também para `WhereUniqueInput`). Um `tenantId` alheio no
 * `where` do chamador não lança: o `AND` resulta em vazio/0 linhas (Adendo A2).
 */
export function withTenantWhere(where: unknown, field: string, tenantId: string): Args {
  const base: Args = isRecord(where) ? where : {};
  return { ...base, AND: [...toArray(base.AND), { [field]: tenantId }] };
}

/** Valor escalar atribuído em `data` (`v` ou `{ set: v }`). */
const assignedValue = (value: unknown): unknown =>
  isRecord(value) && 'set' in value ? value.set : value;

interface ScopeTarget {
  readonly model: string;
  readonly operation: string;
  readonly tenantId: string;
}

/**
 * Valida o `data` de uma escrita: `tenantId` explícito só se igual ao do contexto e a
 * relação `tenant` só com `connect` ao próprio tenant. Devolve `true` se o `data`
 * já vincula o tenant pela relação (então `tenantId` não deve ser injetado).
 */
function assertDataInScope(data: unknown, target: ScopeTarget): boolean {
  if (!isRecord(data)) return false;
  const violation = (reason: string): TenantScopeViolationError =>
    new TenantScopeViolationError(target.model, target.operation, reason);

  if (data[TENANT_ID_FIELD] !== undefined) {
    if (assignedValue(data[TENANT_ID_FIELD]) !== target.tenantId) {
      throw violation('tenantId diferente do tenant do contexto');
    }
  }

  const relation = data.tenant;
  if (relation === undefined) return false;
  const connect = isRecord(relation) ? relation.connect : undefined;
  const onlyConnect = isRecord(relation) && Object.keys(relation).length === 1;
  if (!onlyConnect || !isRecord(connect) || connect.id !== target.tenantId) {
    throw violation('relação tenant só aceita connect ao tenant do contexto');
  }
  return true;
}

function withTenantData(data: unknown, target: ScopeTarget): unknown {
  if (!isRecord(data)) return data;
  const linkedByRelation = assertDataInScope(data, target);
  return linkedByRelation ? data : { ...data, [TENANT_ID_FIELD]: target.tenantId };
}

/**
 * Aplica o escopo do tenant aos argumentos de uma operação Prisma (função pura).
 *
 * - leituras, `update*`, `delete*`, `upsert`: `where` AND `tenantId` do contexto;
 * - `create*` e `upsert.create`: `tenantId` do contexto em `data`;
 * - escrita com `tenantId`/relação `tenant` alheios: `TenantScopeViolationError`;
 * - model raiz (`Tenant`): filtro em `id`; qualquer escrita é rejeitada (é da CLI);
 * - operação desconhecida: rejeitada (falha fechada).
 */
export function injectTenantFilter(
  kind: TenantScopeKind,
  model: string,
  operation: string,
  args: unknown,
  tenantId: string,
): Args {
  const input: Args = isRecord(args) ? args : {};
  const target: ScopeTarget = { model, operation, tenantId };
  const field = kind === 'root' ? 'id' : TENANT_ID_FIELD;

  if (READ_OPERATIONS.has(operation)) {
    return { ...input, where: withTenantWhere(input.where, field, tenantId) };
  }

  if (kind === 'root') {
    throw new TenantScopeViolationError(model, operation, 'escrita de tenant não é permitida');
  }

  if (DELETE_OPERATIONS.has(operation)) {
    return { ...input, where: withTenantWhere(input.where, field, tenantId) };
  }

  if (UPDATE_OPERATIONS.has(operation)) {
    assertDataInScope(input.data, target);
    return { ...input, where: withTenantWhere(input.where, field, tenantId) };
  }

  if (CREATE_OPERATIONS.has(operation)) {
    const data = Array.isArray(input.data)
      ? input.data.map((item) => withTenantData(item, target))
      : withTenantData(input.data, target);
    return { ...input, data };
  }

  if (operation === 'upsert') {
    assertDataInScope(input.update, target);
    return {
      ...input,
      where: withTenantWhere(input.where, field, tenantId),
      create: withTenantData(input.create, target),
    };
  }

  throw new TenantScopeViolationError(model, operation, 'operação sem escopo de tenant definido');
}
