import { Inject, Injectable } from '@nestjs/common';

import type { CreateUnitDto } from '#modules/units/dto/create-unit.dto.js';
import {
  LIST_UNITS_QUERY_FIELDS,
  type ListUnitsQueryDto,
  UNIT_STATUSES,
} from '#modules/units/dto/list-units.query.dto.js';
import type {
  Unit,
  UnitPageResponse,
  UnitResponse,
  UnitStatus,
} from '#modules/units/dto/unit.response.js';
import type { UpdateUnitDto } from '#modules/units/dto/update-unit.dto.js';
import { emptyUnitPatch, invalidUnitsQuery, unitNotFound } from '#modules/units/units.errors.js';
import {
  type UnitChanges,
  type UnitListQuery,
  type UnitRow,
  UnitsRepository,
} from '#modules/units/units.repository.js';
import { Clock } from '#platform/clock/clock.js';
import type { FieldError } from '#platform/errors/domain-error.js';
import {
  encodeCursor,
  parseCursor,
  parseLimit,
  queryText,
  rawQueryParams,
  toPage,
  unknownQueryKeys,
} from '#platform/pagination/pagination.js';

/** Consulta validada de `GET /v1/units`. */
export interface ListUnitsQuery {
  readonly status?: UnitStatus;
  readonly limit: number;
  readonly afterId?: string;
}

const isUnitStatus = (value: string): value is UnitStatus =>
  (UNIT_STATUSES as readonly string[]).includes(value);

/**
 * Valida a query de `GET /v1/units` (ADR-013, C1): chaves cruas de `req.originalUrl` contra a
 * allowlist (`unknownParameter`, `notString`), `status` (`enum`), `limit` (`range`) e
 * `cursor` (`invalidCursor`). Todos os problemas saem num único 422.
 */
export function parseListUnitsQuery(input: ListUnitsQueryDto, originalUrl: string): ListUnitsQuery {
  const problems: FieldError[] = unknownQueryKeys(
    rawQueryParams(originalUrl),
    LIST_UNITS_QUERY_FIELDS,
  );
  const rawStatus = queryText(input.status, 'status', problems);
  let status: UnitStatus | undefined;
  if (rawStatus !== undefined) {
    if (isUnitStatus(rawStatus)) {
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
  if (problems.length > 0) throw invalidUnitsQuery(problems);
  return {
    limit,
    ...(status === undefined ? {} : { status }),
    ...(afterId === undefined ? {} : { afterId }),
  };
}

/**
 * Status lido do banco ⇒ união do contrato (ADR-013, C8). Valor inesperado é bug ou dado
 * corrompido: erro ⇒ 500 (falha fechada), nunca um status inventado.
 */
export function toUnitStatus(value: string): UnitStatus {
  if (isUnitStatus(value)) return value;
  throw new Error('status de unidade inesperado no banco');
}

/** Linha ⇒ contrato `Unit`: datas em ISO 8601 UTC, sem `tenantId` (C8). */
export function toUnit(row: UnitRow): UnitResponse {
  return {
    id: row.id,
    name: row.name,
    externalId: row.externalId,
    status: toUnitStatus(row.status),
    inactivatedAt: row.inactivatedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Diferença efetiva de um `PATCH` (ADR-013, C4): só os campos enviados que mudam o valor
 * atual, mais `updatedAt`; nenhuma mudança ⇒ `undefined` (sem escrita, `updatedAt` intacto).
 * Reenviar o mesmo `externalId` não é mudança (e, portanto, não gera 409).
 */
export function unitChanges(
  current: UnitRow,
  input: UpdateUnitDto,
  now: Date,
): UnitChanges | undefined {
  const name = input.name !== undefined && input.name !== current.name ? input.name : undefined;
  const externalIdChanged =
    input.externalId !== undefined && input.externalId !== current.externalId;
  if (name === undefined && !externalIdChanged) return undefined;
  return {
    ...(name === undefined ? {} : { name }),
    ...(externalIdChanged ? { externalId: input.externalId ?? null } : {}),
    updatedAt: now,
  };
}

/**
 * Unidades do tenant do token (Story 1.6; OQ-08: criar, listar, consultar, atualizar e
 * inativar, sem exclusão física). O tenant nunca é parâmetro. "Agora" só pelo `Clock` (C8).
 * `findById` é a **única** entrada pública para outros módulos (1.7; C12).
 */
@Injectable()
export class UnitsService {
  constructor(
    @Inject(UnitsRepository) private readonly repository: UnitsRepository,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  /**
   * Unidade do tenant do contexto (ativa ou inativa), ou `null` se inexistente ou de outro
   * tenant (C12). Lê na transação do chamador quando há um `tenantTx` aberto (Adendo A, E5).
   */
  async findById(id: string): Promise<Unit | null> {
    const row = await this.repository.findById(id);
    return row === null ? null : toUnit(row);
  }

  /** Consulta por id; ausente ou de outro tenant ⇒ 404 (C2). */
  async get(id: string): Promise<UnitResponse> {
    const unit = await this.findById(id);
    if (unit === null) throw unitNotFound();
    return unit;
  }

  /** Cria no tenant do contexto; `createdAt` = `updatedAt` = um único instante do `Clock`. */
  async create(input: CreateUnitDto): Promise<UnitResponse> {
    const now = this.clock.now();
    const row = await this.repository.create({
      name: input.name,
      externalId: input.externalId ?? null,
      createdAt: now,
      updatedAt: now,
    });
    return toUnit(row);
  }

  /** Página em ordem `id ASC` (C1); sem `status`, ativas e inativas (OQ-40). */
  async list(input: ListUnitsQueryDto, originalUrl: string): Promise<UnitPageResponse> {
    const query = parseListUnitsQuery(input, originalUrl);
    const listQuery: UnitListQuery = {
      take: query.limit + 1,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
    };
    const rows = await this.repository.list(listQuery);
    return toPage(rows, query.limit, (row) => encodeCursor(row.id), toUnit);
  }

  /** `PATCH` (C4): `{}` ⇒ 422; ausente ⇒ 404; sem diferença ⇒ 200 sem escrita. */
  async update(id: string, input: UpdateUnitDto): Promise<UnitResponse> {
    if (input.name === undefined && input.externalId === undefined) throw emptyUnitPatch();
    // "Agora" é lido pelo repositório depois do lock da linha (REL-001).
    const row = await this.repository.update(
      id,
      (current, now) => unitChanges(current, input, now),
      () => this.clock.now(),
    );
    if (row === null) throw unitNotFound();
    return toUnit(row);
  }

  /** Inativação idempotente (C5; OQ-41, OQ-43): já inativa ⇒ 200 inalterada; ausente ⇒ 404. */
  async inactivate(id: string): Promise<UnitResponse> {
    const row = await this.repository.inactivate(id, () => this.clock.now());
    if (row === null) throw unitNotFound();
    return toUnit(row);
  }
}
