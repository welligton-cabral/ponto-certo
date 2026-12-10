import { Inject, Injectable } from '@nestjs/common';

import { unitExternalIdConflict } from '#modules/units/units.errors.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { uniqueViolationOf } from '#platform/database/unique-violation.js';
import type { TenantTransactionClient } from '#platform/database/tenant-prisma.service.js';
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

/** Fonte de "agora" lida **depois** do lock da linha (QA REL-001 da 1.6). */
export type Now = () => Date;

/**
 * Lock da linha antes de ler o relógio e escrever (QA REL-001 da 1.6; @architect): toda escrita
 * em linha existente é "lock, depois relógio, depois escrita" num único `tenantTx`. O
 * `FOR NO KEY UPDATE` serializa as escritas concorrentes da mesma unidade (o `updatedAt` nunca
 * anda para trás e fica >= `inactivatedAt`) sem bloquear inserções que a referenciem por FK
 * (colaborador da unidade, 1.7), que só pedem `FOR KEY SHARE`. A RLS vale para o SQL cru
 * (`set_config` do `tenantTx`): linha de outro tenant não é vista nem travada. `false` ⇒
 * ausente (404). O privilégio exigido é o `UPDATE` por coluna que `pontocerto_app` já tem.
 */
export async function lockUnitRow(tx: TenantTransactionClient, id: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM app.units WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  return rows.length > 0;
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
   * `PATCH` numa única transação (ADR-013, C4; REL-001): trava a linha (ausente ⇒ `null`), lê a
   * linha atual e o relógio, calcula a diferença com `diff` e só escreve se houver diferença (só
   * os campos alterados mais `updatedAt`). Sem diferença ⇒ devolve a linha atual, sem escrita.
   * Não depende de `P2025`.
   */
  async update(
    id: string,
    diff: (current: UnitRow, now: Date) => UnitChanges | undefined,
    now: Now,
  ): Promise<UnitRow | null> {
    return this.translateConflict(() =>
      this.prisma.tenantTx(async (tx) => {
        if (!(await lockUnitRow(tx, id))) return null;
        const current = await tx.unit.findFirst({ where: { id }, select: UNIT_SELECT });
        if (current === null) return null;
        const changes = diff(current, now());
        if (changes === undefined) return current;
        return tx.unit.update({ where: { id }, data: changes, select: UNIT_SELECT });
      }),
    );
  }

  /**
   * Inativação idempotente (ADR-013, C5; REL-001): trava a linha (ausente ⇒ `null`), lê o
   * relógio e faz o `updateMany` condicionado a `status = 'active'` (a condição continua), e
   * depois `findFirst`. Já inativa ⇒ linha inalterada (sem escrita). Em corrida, a segunda
   * inativação espera o lock e não altera nada; as duas leem o mesmo `inactivatedAt`.
   */
  inactivate(id: string, now: Now): Promise<UnitRow | null> {
    return this.prisma.tenantTx(async (tx) => {
      if (!(await lockUnitRow(tx, id))) return null;
      const at = now();
      await tx.unit.updateMany({
        where: { id, status: 'active' },
        data: { status: 'inactive', inactivatedAt: at, updatedAt: at },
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
