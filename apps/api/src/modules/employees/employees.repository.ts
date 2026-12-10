import { Inject, Injectable } from '@nestjs/common';

import { employeeExternalIdConflict } from '#modules/employees/employees.errors.js';
import {
  TenantPrismaService,
  type TenantTransactionClient,
} from '#platform/database/tenant-prisma.service.js';
import { uniqueViolationOf } from '#platform/database/unique-violation.js';
import { RequestContext } from '#platform/request-context/request-context.js';
import type { Prisma } from '#generated/prisma/client.js';

/**
 * Constraint de `externalId` único por tenant (migração 20261125140000_employees; `map:` no
 * schema Prisma). A segunda forma é a do adapter quando o PostgreSQL não informa o nome (C2).
 */
export const EMPLOYEE_EXTERNAL_ID_UNIQUE: ReadonlySet<string> = new Set([
  'employees_tenant_id_external_id_key',
  'tenant_id,external_id',
]);

/**
 * Colunas lidas: os campos do contrato, sem `tenantId` (C8) e sem `terminationRecordedAt`
 * (coluna interna, escrita e nunca lida pela 1.7; E9).
 */
export const EMPLOYEE_SELECT = {
  id: true,
  unitId: true,
  fullName: true,
  externalId: true,
  admissionDate: true,
  terminationDate: true,
  status: true,
  inactivatedAt: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.EmployeeSelect;

/** Linha de `app.employees` como lida pelo repositório (datas `date` à meia-noite UTC; E2). */
export interface EmployeeRow {
  readonly id: string;
  readonly unitId: string;
  readonly fullName: string;
  readonly externalId: string | null;
  readonly admissionDate: Date | null;
  readonly terminationDate: Date | null;
  readonly status: string;
  readonly inactivatedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Dados de criação (o tenant vem do contexto; os instantes, do `Clock`). */
export interface NewEmployee {
  readonly unitId: string;
  readonly fullName: string;
  readonly externalId: string | null;
  readonly admissionDate: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Alteração efetiva de um `PATCH` (só os campos que mudam, mais `updatedAt`). */
export interface EmployeeChanges {
  readonly unitId?: string;
  readonly fullName?: string;
  readonly externalId?: string | null;
  readonly admissionDate?: Date | null;
  readonly updatedAt: Date;
}

/** Filtro e posição de uma página (`id ASC`, keyset `id > afterId`, `take = limit + 1`). */
export interface EmployeeListQuery {
  readonly unitId?: string;
  readonly status?: 'active' | 'inactive';
  readonly afterId?: string;
  readonly take: number;
}

/** Fonte de "agora" lida **depois** do lock da linha (QA REL-001 da 1.6). */
export type Now = () => Date;

/**
 * Lock da linha antes de ler o relógio e escrever (QA REL-001 da 1.6; @architect): toda escrita
 * em colaborador existente é "lock, depois relógio, depois escrita" num único `tenantTx`. O
 * `FOR NO KEY UPDATE` serializa `PATCH`, `inactivate` e `PUT`/`DELETE termination` do mesmo
 * colaborador (o `updatedAt` nunca anda para trás; as regras de ordem das datas valem sobre a
 * linha já travada) sem bloquear inserções que o referenciem por FK (marcações, bases legais e
 * templates das 1.8, 1.11 e 1.12 só pedem `FOR KEY SHARE`). A RLS vale para o SQL cru
 * (`set_config` do `tenantTx`): linha de outro tenant não é vista nem travada. `false` ⇒ ausente
 * (404). O privilégio exigido é o `UPDATE` por coluna que `pontocerto_app` já tem.
 */
export async function lockEmployeeRow(tx: TenantTransactionClient, id: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM app.employees WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  return rows.length > 0;
}

/** Erro de programação: escrita condicional sem efeito numa linha travada (falha fechada, 500). */
export class EmployeeConditionalWriteError extends Error {
  constructor() {
    super('escrita condicional de colaborador sem efeito com a linha travada');
    this.name = 'EmployeeConditionalWriteError';
  }
}

/**
 * Único ponto do módulo que toca o `TenantPrismaService` (ADR-013 Adendo A, E5): **todo método
 * executa por `tenantTx(fn)`, nunca pelo `client`**. Dentro de um `tenantTx` já aberto,
 * `tenantTx` reutiliza a transação ativa; chamado sozinho, abre a própria. O tenant nunca é
 * parâmetro: extensão + RLS. Nenhum método registra entidade, corpo ou parâmetro em log (E8).
 *
 * O `409` de `externalId` é traduzido **depois** que o `tenantTx` rejeita (o `P2002` aborta a
 * transação), só para a constraint conhecida; qualquer outro erro é relançado (500). As
 * decisões de domínio (diferença do `PATCH`, unidade válida, ordem das datas) chegam como
 * funções do serviço e rodam **dentro** da transação, sobre a linha travada.
 */
@Injectable()
export class EmployeesRepository {
  constructor(
    @Inject(TenantPrismaService) private readonly prisma: TenantPrismaService,
    @Inject(RequestContext) private readonly ctx: RequestContext,
  ) {}

  /** Colaborador do tenant do contexto, ou `null` (inexistente ou de outro tenant). */
  findById(id: string): Promise<EmployeeRow | null> {
    return this.prisma.tenantTx((tx) =>
      tx.employee.findFirst({ where: { id }, select: EMPLOYEE_SELECT }),
    );
  }

  /**
   * Trava e lê o colaborador **dentro de um `tenantTx` já aberto** pelo chamador (entrada da
   * 1.11 via `EmployeesService.findByIdForUpdate`); mesmo lock das escritas desta história.
   * Fora de transação o lock não teria efeito (seria liberado no `COMMIT` imediato): erro.
   */
  async findByIdForUpdate(id: string): Promise<EmployeeRow | null> {
    if (!this.ctx.inTenantTx()) {
      throw new Error('findByIdForUpdate exige um tenantTx aberto pelo chamador');
    }
    return this.prisma.tenantTx(async (tx) => {
      if (!(await lockEmployeeRow(tx, id))) return null;
      return tx.employee.findFirst({ where: { id }, select: EMPLOYEE_SELECT });
    });
  }

  /** Até `take` colaboradores em ordem `id ASC`, depois de `afterId` (C1). */
  list(query: EmployeeListQuery): Promise<EmployeeRow[]> {
    return this.prisma.tenantTx((tx) =>
      tx.employee.findMany({
        where: {
          ...(query.unitId === undefined ? {} : { unitId: query.unitId }),
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.afterId === undefined ? {} : { id: { gt: query.afterId } }),
        },
        orderBy: { id: 'asc' },
        take: query.take,
        select: EMPLOYEE_SELECT,
      }),
    );
  }

  /**
   * Cria o colaborador: `beforeInsert` (checagem da unidade pelo `UnitsService.findById`, C12)
   * roda na **mesma** transação do `INSERT` (E5). `externalId` repetido ⇒ `409 CONFLICT`.
   */
  async create(data: NewEmployee, beforeInsert: () => Promise<void>): Promise<EmployeeRow> {
    return this.translateConflict(() =>
      this.prisma.tenantTx(async (tx) => {
        await beforeInsert();
        return tx.employee.create({ data, select: EMPLOYEE_SELECT });
      }),
    );
  }

  /**
   * `PATCH` numa única transação (C4; REL-001): trava a linha (ausente ⇒ `null`), lê a linha e o
   * relógio e pede ao serviço a diferença (`decide`, que valida a unidade quando muda e a ordem
   * das datas e lança 422). Sem diferença ⇒ linha atual, sem escrita. **Escrita condicional
   * (E3):** quando `admissionDate` muda para uma data, `updateMany` com
   * `termination_date IS NULL OR termination_date >= :admissionDate`; zero linhas ⇒ relê e
   * decide de novo pelo estado atual (404 ou 422). O `employees_dates_order_check` é a última
   * barreira (violação = bug ⇒ 500).
   */
  async update(
    id: string,
    decide: (current: EmployeeRow, now: Date) => Promise<EmployeeChanges | undefined>,
    now: Now,
  ): Promise<EmployeeRow | null> {
    return this.translateConflict(() =>
      this.prisma.tenantTx(async (tx) => {
        if (!(await lockEmployeeRow(tx, id))) return null;
        const current = await tx.employee.findFirst({ where: { id }, select: EMPLOYEE_SELECT });
        if (current === null) return null;
        const at = now();
        const changes = await decide(current, at);
        if (changes === undefined) return current;
        const admissionDate = changes.admissionDate;
        if (!(admissionDate instanceof Date)) {
          return tx.employee.update({ where: { id }, data: changes, select: EMPLOYEE_SELECT });
        }
        const { count } = await tx.employee.updateMany({
          where: {
            id,
            OR: [{ terminationDate: null }, { terminationDate: { gte: admissionDate } }],
          },
          data: changes,
        });
        const after = await tx.employee.findFirst({ where: { id }, select: EMPLOYEE_SELECT });
        if (count === 0 && after !== null && (await decide(after, at)) !== undefined) {
          throw new EmployeeConditionalWriteError();
        }
        return after;
      }),
    );
  }

  /**
   * Inativação idempotente (C5; REL-001): trava a linha (ausente ⇒ `null`), lê o relógio e faz
   * o `updateMany` condicionado a `status = 'active'`, depois `findFirst`. Já inativo ⇒ linha
   * inalterada (sem escrita). Não toca `terminationDate` (OQ-53).
   */
  inactivate(id: string, now: Now): Promise<EmployeeRow | null> {
    return this.prisma.tenantTx(async (tx) => {
      if (!(await lockEmployeeRow(tx, id))) return null;
      const at = now();
      await tx.employee.updateMany({
        where: { id, status: 'active' },
        data: { status: 'inactive', inactivatedAt: at, updatedAt: at },
      });
      return tx.employee.findFirst({ where: { id }, select: EMPLOYEE_SELECT });
    });
  }

  /**
   * `PUT termination` (E3, E9; REL-001): trava a linha (ausente ⇒ `null`); `decide` (serviço)
   * devolve `false` para a mesma data (sem escrita) e lança `422 beforeAdmission`. Escrita
   * efetiva grava `termination_date`, `termination_recorded_at` e `updated_at` (instantes do
   * `Clock`, lidos depois do lock), condicionada a `admission_date IS NULL OR admission_date <=
   * :data`; zero linhas ⇒ relê e decide pelo estado atual. Não toca `status` (OQ-53).
   */
  setTermination(
    id: string,
    terminationDate: Date,
    decide: (current: EmployeeRow) => boolean,
    now: Now,
  ): Promise<EmployeeRow | null> {
    return this.prisma.tenantTx(async (tx) => {
      if (!(await lockEmployeeRow(tx, id))) return null;
      const current = await tx.employee.findFirst({ where: { id }, select: EMPLOYEE_SELECT });
      if (current === null) return null;
      if (!decide(current)) return current;
      const at = now();
      const { count } = await tx.employee.updateMany({
        where: {
          id,
          OR: [{ admissionDate: null }, { admissionDate: { lte: terminationDate } }],
        },
        data: { terminationDate, terminationRecordedAt: at, updatedAt: at },
      });
      const after = await tx.employee.findFirst({ where: { id }, select: EMPLOYEE_SELECT });
      if (count === 0 && after !== null && decide(after)) {
        throw new EmployeeConditionalWriteError();
      }
      return after;
    });
  }

  /**
   * `DELETE termination` (E3, E9; REL-001): trava a linha (ausente ⇒ `null`); sem desligamento
   * ⇒ linha atual, sem escrita; senão grava `NULL` em `termination_date` e
   * `termination_recorded_at` e `updated_at` do `Clock`. Não reativa (OQ-56).
   */
  clearTermination(id: string, now: Now): Promise<EmployeeRow | null> {
    return this.prisma.tenantTx(async (tx) => {
      if (!(await lockEmployeeRow(tx, id))) return null;
      const current = await tx.employee.findFirst({ where: { id }, select: EMPLOYEE_SELECT });
      if (current === null || current.terminationDate === null) return current;
      return tx.employee.update({
        where: { id },
        data: { terminationDate: null, terminationRecordedAt: null, updatedAt: now() },
        select: EMPLOYEE_SELECT,
      });
    });
  }

  private async translateConflict<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const constraint = uniqueViolationOf(error);
      if (constraint !== undefined && EMPLOYEE_EXTERNAL_ID_UNIQUE.has(constraint)) {
        throw employeeExternalIdConflict();
      }
      throw error;
    }
  }
}
