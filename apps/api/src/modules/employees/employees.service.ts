import { Inject, Injectable } from '@nestjs/common';

import type { CreateEmployeeDto } from '#modules/employees/dto/create-employee.dto.js';
import type {
  Employee,
  EmployeePageResponse,
  EmployeeResponse,
  EmployeeStatus,
} from '#modules/employees/dto/employee.response.js';
import {
  EMPLOYEE_STATUSES,
  LIST_EMPLOYEES_QUERY_FIELDS,
  type ListEmployeesQueryDto,
} from '#modules/employees/dto/list-employees.query.dto.js';
import type { SetTerminationDto } from '#modules/employees/dto/set-termination.dto.js';
import type { UpdateEmployeeDto } from '#modules/employees/dto/update-employee.dto.js';
import {
  admissionAfterTermination,
  emptyEmployeePatch,
  employeeNotFound,
  employeeUnitInvalid,
  invalidEmployeesQuery,
  terminationBeforeAdmission,
} from '#modules/employees/employees.errors.js';
import {
  type EmployeeChanges,
  type EmployeeListQuery,
  type EmployeeRow,
  EmployeesRepository,
} from '#modules/employees/employees.repository.js';
import { UnitsService } from '#modules/units/units.service.js';
import { Clock } from '#platform/clock/clock.js';
import type { FieldError } from '#platform/errors/domain-error.js';
import { dateToIsoDate, isoDateToDate } from '#platform/errors/iso-date.validator.js';
import { isUuid } from '#platform/errors/resource-id.pipe.js';
import {
  encodeCursor,
  parseCursor,
  parseLimit,
  queryText,
  rawQueryParams,
  toPage,
  unknownQueryKeys,
} from '#platform/pagination/pagination.js';

/** Consulta validada de `GET /v1/employees`. */
export interface ListEmployeesQuery {
  readonly unitId?: string;
  readonly status?: EmployeeStatus;
  readonly limit: number;
  readonly afterId?: string;
}

const isEmployeeStatus = (value: string): value is EmployeeStatus =>
  (EMPLOYEE_STATUSES as readonly string[]).includes(value);

/**
 * Valida a query de `GET /v1/employees` (ADR-013, C1, C13): chaves cruas de `req.originalUrl`
 * contra a allowlist (`unknownParameter`, `notString`), `unitId` (`uuid`), `status` (`enum`),
 * `limit` (`range`) e `cursor` (`invalidCursor`). Todos os problemas de valor num único 422.
 */
export function parseListEmployeesQuery(
  input: ListEmployeesQueryDto,
  originalUrl: string,
): ListEmployeesQuery {
  const problems: FieldError[] = unknownQueryKeys(
    rawQueryParams(originalUrl),
    LIST_EMPLOYEES_QUERY_FIELDS,
  );
  const rawUnitId = queryText(input.unitId, 'unitId', problems);
  let unitId: string | undefined;
  if (rawUnitId !== undefined) {
    if (isUuid(rawUnitId)) {
      unitId = rawUnitId.toLowerCase();
    } else {
      problems.push({ field: 'unitId', code: 'uuid', message: 'unitId deve ser um UUID' });
    }
  }
  const rawStatus = queryText(input.status, 'status', problems);
  let status: EmployeeStatus | undefined;
  if (rawStatus !== undefined) {
    if (isEmployeeStatus(rawStatus)) {
      status = rawStatus;
    } else {
      problems.push({
        field: 'status',
        code: 'enum',
        message: 'status deve ser active ou inactive',
      });
    }
  }
  const limit = parseLimit(queryText(input.limit, 'limit', problems), problems);
  const afterId = parseCursor(queryText(input.cursor, 'cursor', problems), problems);
  if (problems.length > 0) throw invalidEmployeesQuery(problems);
  return {
    limit,
    ...(unitId === undefined ? {} : { unitId }),
    ...(status === undefined ? {} : { status }),
    ...(afterId === undefined ? {} : { afterId }),
  };
}

/**
 * Status lido do banco ⇒ união do contrato (C8). Valor inesperado é bug ou dado corrompido:
 * erro ⇒ 500 (falha fechada), nunca um status inventado.
 */
export function toEmployeeStatus(value: string): EmployeeStatus {
  if (isEmployeeStatus(value)) return value;
  throw new Error('status de colaborador inesperado no banco');
}

/** Linha ⇒ contrato `Employee`: instantes ISO 8601 UTC, datas `YYYY-MM-DD` em UTC (E2). */
export function toEmployee(row: EmployeeRow): EmployeeResponse {
  return {
    id: row.id,
    unitId: row.unitId,
    fullName: row.fullName,
    externalId: row.externalId,
    admissionDate: row.admissionDate === null ? null : dateToIsoDate(row.admissionDate),
    terminationDate: row.terminationDate === null ? null : dateToIsoDate(row.terminationDate),
    status: toEmployeeStatus(row.status),
    inactivatedAt: row.inactivatedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const sameDate = (a: Date | null, b: Date | null): boolean =>
  a === null || b === null ? a === b : a.getTime() === b.getTime();

/**
 * Diferença efetiva de um `PATCH` (C4): só os campos enviados que mudam o valor atual, mais
 * `updatedAt`; nenhuma mudança ⇒ `undefined` (sem escrita, `updatedAt` intacto). Reenviar o
 * mesmo `externalId` não é mudança (e não gera 409).
 */
export function employeeChanges(
  current: EmployeeRow,
  input: UpdateEmployeeDto,
  now: Date,
): EmployeeChanges | undefined {
  const unitId =
    input.unitId !== undefined && input.unitId !== current.unitId ? input.unitId : undefined;
  const fullName =
    input.fullName !== undefined && input.fullName !== current.fullName
      ? input.fullName
      : undefined;
  const externalIdChanged =
    input.externalId !== undefined && input.externalId !== current.externalId;
  const admissionDate =
    input.admissionDate === undefined
      ? undefined
      : input.admissionDate === null
        ? null
        : isoDateToDate(input.admissionDate);
  const admissionChanged =
    admissionDate !== undefined && !sameDate(admissionDate, current.admissionDate);
  if (unitId === undefined && fullName === undefined && !externalIdChanged && !admissionChanged) {
    return undefined;
  }
  return {
    ...(unitId === undefined ? {} : { unitId }),
    ...(fullName === undefined ? {} : { fullName }),
    ...(externalIdChanged ? { externalId: input.externalId ?? null } : {}),
    ...(admissionChanged ? { admissionDate } : {}),
    updatedAt: now,
  };
}

/** `true` se a admissão é posterior ao desligamento (ordem inválida; OQ-54). */
export function admissionAfter(admission: Date | null, termination: Date | null): boolean {
  return admission !== null && termination !== null && admission.getTime() > termination.getTime();
}

/**
 * Decisão do `PUT termination` sobre a linha travada (E3, OQ-54): mesma data ⇒ `false` (200
 * sem escrita); data anterior à admissão ⇒ `422 beforeAdmission`; senão `true` (grava e renova
 * `termination_recorded_at`, E9).
 */
export function terminationWrite(current: EmployeeRow, terminationDate: Date): boolean {
  if (sameDate(current.terminationDate, terminationDate)) return false;
  if (admissionAfter(current.admissionDate, terminationDate)) throw terminationBeforeAdmission();
  return true;
}

/**
 * Colaboradores do tenant do token (Story 1.7; OQ-08: criar, listar, consultar, atualizar,
 * inativar e registrar/reverter desligamento, sem exclusão física). O tenant nunca é
 * parâmetro. "Agora" só pelo `Clock` (C8), lido depois do lock da linha nas escritas em linha
 * existente (REL-001). Nada aqui registra entidade, corpo ou parâmetro em log (E8).
 * `findById` (e `findByIdForUpdate`) são as entradas públicas para outros módulos (E7).
 */
@Injectable()
export class EmployeesService {
  constructor(
    @Inject(EmployeesRepository) private readonly repository: EmployeesRepository,
    @Inject(UnitsService) private readonly units: UnitsService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  /**
   * Colaborador do tenant do contexto (ativo, inativo ou desligado), ou `null` se inexistente
   * ou de outro tenant (E7). Lê na transação do chamador quando há um `tenantTx` aberto (E5).
   * Quem consome não registra o resultado em log (E8).
   */
  async findById(id: string): Promise<Employee | null> {
    const row = await this.repository.findById(id);
    return row === null ? null : toEmployee(row);
  }

  /**
   * Como `findById`, mas trava a linha (`FOR NO KEY UPDATE`, o mesmo lock das escritas desta
   * história) na transação **já aberta** pelo chamador (entrada para a 1.11). Fora de
   * `tenantTx` ⇒ erro (500).
   */
  async findByIdForUpdate(id: string): Promise<Employee | null> {
    const row = await this.repository.findByIdForUpdate(id);
    return row === null ? null : toEmployee(row);
  }

  /** Consulta por id; ausente ou de outro tenant ⇒ 404 (C2). */
  async get(id: string): Promise<EmployeeResponse> {
    const employee = await this.findById(id);
    if (employee === null) throw employeeNotFound();
    return employee;
  }

  /**
   * Cria no tenant do contexto (status `active`, sem desligamento); `createdAt` = `updatedAt` =
   * um instante do `Clock`. A unidade é conferida na mesma transação do `INSERT` (C12, E5).
   */
  async create(input: CreateEmployeeDto): Promise<EmployeeResponse> {
    const now = this.clock.now();
    const row = await this.repository.create(
      {
        unitId: input.unitId,
        fullName: input.fullName,
        externalId: input.externalId ?? null,
        admissionDate:
          input.admissionDate === undefined || input.admissionDate === null
            ? null
            : isoDateToDate(input.admissionDate),
        createdAt: now,
        updatedAt: now,
      },
      () => this.assertActiveUnit(input.unitId),
    );
    return toEmployee(row);
  }

  /** Página em ordem `id ASC` (C1); sem `status`, ativos e inativos (OQ-40). */
  async list(input: ListEmployeesQueryDto, originalUrl: string): Promise<EmployeePageResponse> {
    const query = parseListEmployeesQuery(input, originalUrl);
    const listQuery: EmployeeListQuery = {
      take: query.limit + 1,
      ...(query.unitId === undefined ? {} : { unitId: query.unitId }),
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
    };
    const rows = await this.repository.list(listQuery);
    return toPage(rows, query.limit, (row) => encodeCursor(row.id), toEmployee);
  }

  /**
   * `PATCH` (C4; E3, E5): `{}` ⇒ 422; ausente ⇒ 404; sem diferença ⇒ 200 sem escrita; `unitId`
   * só é validado quando muda (OQ-57); admissão depois do desligamento gravado ⇒ 422
   * `afterTermination` (OQ-54). Colaborador inativo pode ser editado (OQ-56).
   */
  async update(id: string, input: UpdateEmployeeDto): Promise<EmployeeResponse> {
    if (
      input.unitId === undefined &&
      input.fullName === undefined &&
      input.externalId === undefined &&
      input.admissionDate === undefined
    ) {
      throw emptyEmployeePatch();
    }
    const row = await this.repository.update(
      id,
      async (current, now) => {
        const changes = employeeChanges(current, input, now);
        if (changes === undefined) return undefined;
        if (changes.unitId !== undefined) await this.assertActiveUnit(changes.unitId);
        if (
          changes.admissionDate !== undefined &&
          admissionAfter(changes.admissionDate, current.terminationDate)
        ) {
          throw admissionAfterTermination();
        }
        return changes;
      },
      () => this.clock.now(),
    );
    if (row === null) throw employeeNotFound();
    return toEmployee(row);
  }

  /** Inativação idempotente (C5): já inativo ⇒ 200 inalterado; ausente ⇒ 404. */
  async inactivate(id: string): Promise<EmployeeResponse> {
    const row = await this.repository.inactivate(id, () => this.clock.now());
    if (row === null) throw employeeNotFound();
    return toEmployee(row);
  }

  /** Registra ou substitui o desligamento (E3, E9); mesma data ⇒ 200 sem escrita. */
  async setTermination(id: string, input: SetTerminationDto): Promise<EmployeeResponse> {
    const terminationDate = isoDateToDate(input.terminationDate);
    const row = await this.repository.setTermination(
      id,
      terminationDate,
      (current) => terminationWrite(current, terminationDate),
      () => this.clock.now(),
    );
    if (row === null) throw employeeNotFound();
    return toEmployee(row);
  }

  /** Reverte o desligamento (E3, E9); sem desligamento ⇒ 200 sem escrita. */
  async clearTermination(id: string): Promise<EmployeeResponse> {
    const row = await this.repository.clearTermination(id, () => this.clock.now());
    if (row === null) throw employeeNotFound();
    return toEmployee(row);
  }

  /**
   * Unidade ausente, inativa ou de outro tenant ⇒ `EMPLOYEE_UNIT_INVALID` (C12, E5): uma única
   * leitura por id (sob RLS, `null` para outro tenant) na transação do chamador.
   */
  private async assertActiveUnit(unitId: string): Promise<void> {
    const unit = await this.units.findById(unitId);
    if (unit?.status !== 'active') throw employeeUnitInvalid();
  }
}
