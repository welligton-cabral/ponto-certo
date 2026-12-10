import {
  AccessLogQueryInvalidError,
  type AccessLogQueryProblem,
} from '#platform/access-log/access-log.errors.js';
import type {
  AccessLogAction,
  AccessLogActorType,
  AccessLogItem,
  AccessLogPage,
  InternalAccessLogItem,
} from '#platform/access-log/access-log.types.js';
import {
  UNKNOWN_PARAMETER_CODE,
  UNKNOWN_PARAMETER_MESSAGE,
} from '#platform/pagination/pagination.js';
import type { Prisma } from '#generated/prisma/client.js';

/**
 * Filtros, paginação e cursor da consulta de registros de acesso (ADR-007 Adendo A, L7).
 * Funções puras compartilhadas pela rota `GET /v1/access-logs` (`TenantPrismaService`) e
 * pela CLI `access-logs:query` (`OpsPrismaService`), que não importa `modules/access-logs`
 * (L6). O tenant nunca é filtro: vem do contexto (extensão + RLS).
 */

/** Parâmetros aceitos (camelCase, como na query HTTP). */
export const ACCESS_LOG_QUERY_FIELDS = [
  'from',
  'to',
  'actorId',
  'resourceType',
  'resourceId',
  'limit',
  'cursor',
] as const;

export type AccessLogQueryField = (typeof ACCESS_LOG_QUERY_FIELDS)[number];

export const DEFAULT_ACCESS_LOG_LIMIT = 50;
export const MAX_ACCESS_LOG_LIMIT = 200;
const MAX_ACTOR_ID_LENGTH = 128;
const MAX_CURSOR_LENGTH = 512;
const CURSOR_VERSION = 1;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const LIMIT_PATTERN = /^[0-9]{1,4}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
/** ISO 8601 com data, hora e fuso obrigatório (`Z` ou `±hh:mm`). */
const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const MS_PER_MINUTE = 60_000;
/** Anos aceitos (PostgreSQL recusa o ano 0000 do ISO e anos de 5 dígitos; ADR-013 Adendo B, P5). */
const MIN_YEAR = 1;
const MAX_YEAR = 9999;

/**
 * Data/hora ISO 8601 com fuso, recusando instantes de calendário impossíveis (QA REQ-003 da
 * 1.4): o `Date` do JS rola `2026-02-30` para `2026-03-02` (e `24:00` para o dia seguinte),
 * então o instante lido precisa reproduzir, no fuso informado, o ano, mês, dia, hora, minuto
 * e segundo da entrada. O ano (da entrada e do instante em UTC) fica entre 0001 e 9999: o
 * `Date` aceita `0000` e o ano 10000, mas o PostgreSQL não, e a consulta viraria 500 em vez de
 * 422. `undefined` se a forma, o calendário ou o ano for inválido.
 */
export function parseIsoInstant(value: string): Date | undefined {
  const match = ISO_WITH_OFFSET.exec(value);
  if (match === null) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const [, year, month, day, hour, minute, second, sign, offsetHour, offsetMinute] = match;
  if (Number(offsetHour ?? '0') > 23 || Number(offsetMinute ?? '0') > 59) return undefined;
  const offset =
    sign === undefined
      ? 0
      : (sign === '-' ? -1 : 1) * (Number(offsetHour) * 60 + Number(offsetMinute));
  const local = new Date(date.getTime() + offset * MS_PER_MINUTE);
  const utcYear = date.getUTCFullYear();
  if (Number(year) < MIN_YEAR || utcYear < MIN_YEAR || utcYear > MAX_YEAR) return undefined;
  const sameCalendar =
    local.getUTCFullYear() === Number(year) &&
    local.getUTCMonth() + 1 === Number(month) &&
    local.getUTCDate() === Number(day) &&
    local.getUTCHours() === Number(hour) &&
    local.getUTCMinutes() === Number(minute) &&
    local.getUTCSeconds() === Number(second ?? '0');
  return sameCalendar ? date : undefined;
}

/** Posição do cursor (keyset `(occurred_at, id) < (t, i)`). */
export interface AccessLogCursor {
  readonly occurredAt: Date;
  readonly id: string;
}

/** Consulta validada. */
export interface AccessLogQuery {
  readonly from?: Date;
  readonly to?: Date;
  readonly actorId?: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly limit: number;
  readonly cursor?: AccessLogCursor;
}

/** Cursor opaco: base64url de `{"v":1,"t":"<occurredAt ISO>","i":"<id>"}` (L7). */
export function encodeAccessLogCursor(position: AccessLogCursor): string {
  return Buffer.from(
    JSON.stringify({ v: CURSOR_VERSION, t: position.occurredAt.toISOString(), i: position.id }),
  ).toString('base64url');
}

/** Decodifica o cursor; `undefined` se inválido ou adulterado (não é assinado). */
export function decodeAccessLogCursor(raw: string): AccessLogCursor | undefined {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH || !BASE64URL_PATTERN.test(raw)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const { v, t, i } = parsed as Record<string, unknown>;
  if (v !== CURSOR_VERSION || typeof t !== 'string' || typeof i !== 'string') return undefined;
  if (!UUID_PATTERN.test(i)) return undefined;
  const occurredAt = parseIsoInstant(t);
  if (occurredAt === undefined) return undefined;
  return { occurredAt, id: i.toLowerCase() };
}

/**
 * Valida a consulta (L7). Todo problema é reunido e lançado de uma vez como
 * `AccessLogQueryInvalidError`: data/hora sem fuso, `from >= to`, `limit` fora de 1–200,
 * `actorId` vazio ou acima de 128, `resourceType`/`resourceId` malformados, cursor
 * inválido e parâmetro desconhecido (inclui `tenantId`). Valores repetidos (array) e não
 * texto são recusados.
 */
export function parseAccessLogQuery(raw: Readonly<Record<string, unknown>>): AccessLogQuery {
  const problems: AccessLogQueryProblem[] = [];
  const problem = (field: string, code: string, message: string): void => {
    problems.push({ field, code, message });
  };

  for (const key of Object.keys(raw)) {
    if (raw[key] !== undefined && !(ACCESS_LOG_QUERY_FIELDS as readonly string[]).includes(key)) {
      problem(key, UNKNOWN_PARAMETER_CODE, UNKNOWN_PARAMETER_MESSAGE);
    }
  }

  const text = (field: AccessLogQueryField): string | undefined => {
    const value = raw[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      problem(field, 'notString', `${field} deve ser um único valor de texto`);
      return undefined;
    }
    return value;
  };

  const instant = (field: 'from' | 'to'): Date | undefined => {
    const value = text(field);
    if (value === undefined) return undefined;
    const date = parseIsoInstant(value);
    if (date === undefined) {
      problem(field, 'isoDateTime', `${field} deve ser data/hora ISO 8601 com fuso (ex.: Z)`);
    }
    return date;
  };

  const from = instant('from');
  const to = instant('to');
  if (from !== undefined && to !== undefined && from.getTime() >= to.getTime()) {
    problem('to', 'range', 'to deve ser posterior a from (from inclusivo, to exclusivo)');
  }

  const actorId = text('actorId');
  if (actorId !== undefined && (actorId.length === 0 || actorId.length > MAX_ACTOR_ID_LENGTH)) {
    problem(
      'actorId',
      'length',
      `actorId deve ter de 1 a ${String(MAX_ACTOR_ID_LENGTH)} caracteres`,
    );
  }

  const resourceType = text('resourceType');
  if (resourceType !== undefined && !RESOURCE_TYPE_PATTERN.test(resourceType)) {
    problem('resourceType', 'pattern', 'resourceType deve casar ^[a-z][a-z0-9-]{0,63}$');
  }

  const resourceId = text('resourceId');
  if (resourceId !== undefined && !UUID_PATTERN.test(resourceId)) {
    problem('resourceId', 'uuid', 'resourceId deve ser um UUID');
  }

  let limit = DEFAULT_ACCESS_LOG_LIMIT;
  const rawLimit = text('limit');
  if (rawLimit !== undefined) {
    const value = LIMIT_PATTERN.test(rawLimit) ? Number(rawLimit) : Number.NaN;
    if (!Number.isInteger(value) || value < 1 || value > MAX_ACCESS_LOG_LIMIT) {
      problem('limit', 'range', `limit deve ser inteiro de 1 a ${String(MAX_ACCESS_LOG_LIMIT)}`);
    } else {
      limit = value;
    }
  }

  const rawCursor = text('cursor');
  const cursor = rawCursor === undefined ? undefined : decodeAccessLogCursor(rawCursor);
  if (rawCursor !== undefined && cursor === undefined) {
    problem('cursor', 'invalidCursor', 'cursor inválido');
  }

  if (problems.length > 0) throw new AccessLogQueryInvalidError(problems);
  return {
    limit,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(actorId === undefined ? {} : { actorId }),
    ...(resourceType === undefined ? {} : { resourceType }),
    ...(resourceId === undefined ? {} : { resourceId: resourceId.toLowerCase() }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** Argumentos de `accessLog.findMany` para a consulta (uma linha a mais: há próxima página?). */
export function buildAccessLogFindArgs(query: AccessLogQuery): {
  where: Prisma.AccessLogWhereInput;
  orderBy: Prisma.AccessLogOrderByWithRelationInput[];
  take: number;
} {
  const and: Prisma.AccessLogWhereInput[] = [];
  if (query.from !== undefined) and.push({ occurredAt: { gte: query.from } });
  if (query.to !== undefined) and.push({ occurredAt: { lt: query.to } });
  if (query.actorId !== undefined) and.push({ actorId: query.actorId });
  if (query.resourceType !== undefined) and.push({ resourceType: query.resourceType });
  if (query.resourceId !== undefined) and.push({ resourceId: query.resourceId });
  if (query.cursor !== undefined) {
    const { occurredAt, id } = query.cursor;
    // `occurredAt <= t` é redundante com o OR, mas é o limite de faixa que o planner usa
    // para varrer o índice e podar as partições mais novas que o cursor.
    and.push({ occurredAt: { lte: occurredAt } });
    and.push({ OR: [{ occurredAt: { lt: occurredAt } }, { occurredAt, id: { lt: id } }] });
  }
  return {
    where: and.length === 0 ? {} : { AND: and },
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
  };
}

/** Colunas lidas pela consulta (inclui `ip`/`userAgent` só para a CLI interna). */
export interface AccessLogRow {
  readonly id: string;
  readonly occurredAt: Date;
  readonly requestId: string;
  readonly actorType: string;
  readonly actorId: string;
  readonly clientId: string | null;
  readonly method: string;
  readonly route: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly action: string;
  readonly statusCode: number;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
}

/** `select` da rota HTTP: sem `tenantId`, `ip` e `userAgent` (L7; OQ-29). */
export const ACCESS_LOG_ITEM_SELECT = {
  id: true,
  occurredAt: true,
  requestId: true,
  actorType: true,
  actorId: true,
  clientId: true,
  method: true,
  route: true,
  resourceType: true,
  resourceId: true,
  action: true,
  statusCode: true,
} as const satisfies Prisma.AccessLogSelect;

/** `select` da CLI interna: o da rota mais `ip` e `userAgent` (L6). */
export const INTERNAL_ACCESS_LOG_ITEM_SELECT = {
  ...ACCESS_LOG_ITEM_SELECT,
  ip: true,
  userAgent: true,
} as const satisfies Prisma.AccessLogSelect;

/** Item da API (L7): exatamente os campos do contrato inicial, sem `ip`/`userAgent`. */
export function toAccessLogItem(row: AccessLogRow): AccessLogItem {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    requestId: row.requestId,
    actorType: row.actorType as AccessLogActorType,
    actorId: row.actorId,
    clientId: row.clientId,
    method: row.method,
    route: row.route,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    action: row.action as AccessLogAction,
    statusCode: row.statusCode,
  };
}

/** Item da CLI interna (L6): o da API mais `ip` e `userAgent`. */
export function toInternalAccessLogItem(row: AccessLogRow): InternalAccessLogItem {
  return { ...toAccessLogItem(row), ip: row.ip ?? null, userAgent: row.userAgent ?? null };
}

/** Monta a página a partir de `limit + 1` linhas ordenadas (`nextCursor` = última entregue). */
export function toAccessLogPage<T extends AccessLogItem>(
  rows: readonly AccessLogRow[],
  limit: number,
  map: (row: AccessLogRow) => T,
): AccessLogPage<T> {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    data: page.map(map),
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeAccessLogCursor({ occurredAt: last.occurredAt, id: last.id })
        : null,
  };
}
