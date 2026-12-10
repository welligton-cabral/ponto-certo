import { Inject, Injectable } from '@nestjs/common';

import { unitExternalIdConflict } from '#modules/units/units.errors.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { uniqueViolationOf } from '#platform/database/unique-violation.js';
import type { Prisma } from '#generated/prisma/client.js';

/**
 * Constraint de `externalId` único por tenant (migração 20261125130000_units; `map:` no schema
 * Prisma). A segunda forma é a do adapter quando o PostgreSQL não informa o nome (C2).
 */
export const UNIT_EXTERNAL_ID_UNIQUE: ReadonlySet<string> = new Set([
  'units_tenant_id_external_id_key',
  'tenant_id,external_id',
]);

/** Colunas lidas: os campos do contrato, sem `tenantId` (ADR-013, C8). */
export const UNIT_SELECT = {
  id: true,
  name: true,
  externalId: true,
  status: true,
  inactivatedAt: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.UnitSelect;

/** Linha de `app.units` como lida pelo repositório. */
export interface UnitRow {
  readonly id: string;
  readonly name: string;
  readonly externalId: string | null;
  readonly status: string;
  readonly inactivatedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Dados de criação (o tenant vem do contexto; as datas, do `Clock`). */
export interface NewUnit {
  readonly name: string;
  readonly externalId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Alteração efetiva de um `PATCH` (só os campos que mudam, mais `updatedAt`). */
export interface UnitChanges {
  readonly name?: string;
  readonly externalId?: string | null;
  readonly updatedAt: Date;
}

/** Filtro e posição de uma página (`id ASC`, keyset `id > afterId`, `take = limit + 1`). */
export interface UnitListQuery {
  readonly status?: 'active' | 'inactive';
  readonly afterId?: string;
  readonly take: number;
}

/**
 * Único ponto do módulo que toca o `TenantPrismaService` (ADR-013 Adendo A, E5): **todo método
 * executa por `tenantTx(fn)`, nunca pelo `client`**. Dentro de um `tenantTx` já aberto (ex.:
 * escrita de colaborador da 1.7 chamando `UnitsService.findById`), `tenantTx` reutiliza a
 * transação ativa, enquanto o `client` seria barrado por `TenantTxClientMisuseError`; chamado
 * sozinho, abre a própria transação (mesmo custo do `client`). O tenant nunca é parâmetro:
 * extensão + RLS.
 *
 * O `409` de `externalId` é traduzido **depois** que o `tenantTx` rejeita (o `P2002` aborta a
 * transação; nunca capturar e continuar dentro dela), só para a constraint conhecida; qualquer
 * outro erro é relançado (500, falha fechada). A constraint do banco é a fonte de verdade: não
 * há pré-checagem (C2).
 */
@Injectable()
export class UnitsRepository {
  constructor(@Inject(TenantPrismaService) private readonly prisma: TenantPrismaService) {}

  /** Unidade do tenant do contexto, ou `null` (inexistente ou de outro tenant). */
  findById(id: string): Promise<UnitRow | null> {
    return this.prisma.tenantTx((tx) => tx.unit.findFirst({ where: { id }, select: UNIT_SELECT }));
  }

  /** Até `take` unidades em ordem `id ASC`, depois de `afterId` (C1). */
  list(query: UnitListQuery): Promise<UnitRow[]> {
    return this.prisma.tenantTx((tx) =>
      tx.unit.findMany({
        where: {
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.afterId === undefined ? {} : { id: { gt: query.afterId } }),
        },
        orderBy: { id: 'asc' },
        take: query.take,
        select: UNIT_SELECT,
      }),
    );
  }

  /** Cria a unidade; `externalId` repetido no tenant ⇒ `409 CONFLICT`. */
  async create(data: NewUnit): Promise<UnitRow> {
    return this.translateConflict(() =>
      this.prisma.tenantTx((tx) => tx.unit.create({ data, select: UNIT_SELECT })),
    );
  }

  /**
   * `PATCH` numa única transação (ADR-013, C4): lê por id (ausente ⇒ `null`), calcula a
   * diferença com `diff` e só escreve se houver diferença (só os campos alterados mais
   * `updatedAt`). Sem diferença ⇒ devolve a linha atual, sem escrita. Não depende de `P2025`.
   */
  async update(
    id: string,
    diff: (current: UnitRow) => UnitChanges | undefined,
  ): Promise<UnitRow | null> {
    return this.translateConflict(() =>
      this.prisma.tenantTx(async (tx) => {
        const current = await tx.unit.findFirst({ where: { id }, select: UNIT_SELECT });
        if (current === null) return null;
        const changes = diff(current);
        if (changes === undefined) return current;
        return tx.unit.update({ where: { id }, data: changes, select: UNIT_SELECT });
      }),
    );
  }

  /**
   * Inativação idempotente (ADR-013, C5): `updateMany` condicionado a `status = 'active'` e
   * depois `findFirst`. Já inativa ⇒ linha inalterada (sem escrita); ausente ⇒ `null`. Em
   * corrida, a segunda inativação não altera nada (READ COMMITTED reavalia o `WHERE`), e as
   * duas leem o mesmo `inactivatedAt`.
   */
  inactivate(id: string, now: Date): Promise<UnitRow | null> {
    return this.prisma.tenantTx(async (tx) => {
      await tx.unit.updateMany({
        where: { id, status: 'active' },
        data: { status: 'inactive', inactivatedAt: now, updatedAt: now },
      });
      return tx.unit.findFirst({ where: { id }, select: UNIT_SELECT });
    });
  }

  private async translateConflict<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const constraint = uniqueViolationOf(error);
      if (constraint !== undefined && UNIT_EXTERNAL_ID_UNIQUE.has(constraint)) {
        throw unitExternalIdConflict();
      }
      throw error;
    }
  }
}
