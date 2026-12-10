import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';
import type { TenantScopedClient } from '#platform/database/tenant-prisma.extension.js';
import type { TenantTransactionClient } from '#platform/database/tenant-prisma.service.js';

import { accessLogFixture } from './access-log.fixture.js';
import { employeeFixture } from './employee.fixture.js';
import { tenantSettingsFixture } from './tenant-settings.fixture.js';
import { unitFixture } from './unit.fixture.js';

/** Linha mínima de um model tenant-scoped. */
export interface TenantRow {
  readonly id: string;
  readonly tenantId: string;
}

/**
 * Delegate genérico de um model (subconjunto usado pela matriz). Os argumentos são
 * os mesmos da API do Prisma; a tipagem é aberta porque a matriz é genérica por model.
 */
export interface ModelDelegate {
  findMany(args?: object): Promise<TenantRow[]>;
  findFirst(args?: object): Promise<TenantRow | null>;
  findUnique(args: object): Promise<TenantRow | null>;
  findUniqueOrThrow(args: object): Promise<TenantRow>;
  count(args?: object): Promise<number>;
  aggregate(args: object): Promise<{ _count: { _all: number } }>;
  groupBy(args: object): Promise<{ tenantId: string; _count: { _all: number } }[]>;
  create(args: object): Promise<TenantRow>;
  createMany(args: object): Promise<{ count: number }>;
  update(args: object): Promise<TenantRow>;
  updateMany(args: object): Promise<{ count: number }>;
  delete(args: object): Promise<TenantRow>;
  deleteMany(args?: object): Promise<{ count: number }>;
}

/**
 * Fixture de um model tenant-scoped para a matriz de isolamento. Toda história que
 * cria tabela com `tenant_id` (1.6+) registra a sua aqui (o meta-teste de cobertura
 * falha se faltar). Dados são criados pelo client estendido, no contexto do tenant.
 */
export interface ModelFixture {
  /** Nome do model Prisma (ex.: `TenantSettings`). */
  readonly model: string;
  /** Tabela física, para verificação por SQL. */
  readonly table: string;
  /**
   * Tabela de auditoria imutável (append-only; Story 1.4, ADR-007 Adendo A, L9): toda
   * mutação (`update*`/`delete*`, do próprio tenant e mirando B) deve **falhar**; os
   * controles positivos de mutação da matriz não se aplicam.
   */
  readonly appendOnly?: true;
  /**
   * Tabela de domínio sem exclusão física (Story 1.6; ADR-013, C7): `pontocerto_app` não tem
   * `DELETE`, então `delete`/`deleteMany` (do próprio tenant e mirando B) devem **falhar** na
   * variante `pontocerto_app` e B fica intacto; os controles positivos de `update` continuam. Na
   * variante "ORM sem RLS" (`pontocerto_migrator`, dono da tabela) o privilégio não se aplica: lá a
   * matriz prova só o filtro do ORM (0 linhas em B), como nas tabelas comuns.
   */
  readonly noDelete?: true;
  /** `where` único de uma linha (padrão `{ id }`; PK composta declara o seu). */
  uniqueWhere?(row: TenantRow): Record<string, unknown>;
  /** Delegate do model no client estendido (ou no client base, para verificação). */
  delegate(client: TenantScopedClient | TenantTransactionClient | BasePrismaClient): ModelDelegate;
  /** Cria uma linha no tenant do contexto atual, sem declarar `tenantId`. */
  seed(client: TenantScopedClient): Promise<TenantRow>;
  /** `data` válido para `create` (sem `tenantId`). */
  createData(): Record<string, unknown>;
  /** `data` válido para `update`/`updateMany`. */
  updateData(): Record<string, unknown>;
}

/** Registro único de fixtures (ordem alfabética por model). */
export const MODEL_FIXTURES: readonly ModelFixture[] = [
  accessLogFixture,
  employeeFixture,
  tenantSettingsFixture,
  unitFixture,
];

/** `where` único da linha pela fixture (padrão `{ id }`). */
export const uniqueWhereOf = (fixture: ModelFixture, row: TenantRow): Record<string, unknown> =>
  fixture.uniqueWhere?.(row) ?? { id: row.id };
