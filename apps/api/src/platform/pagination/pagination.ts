import type { FieldError } from '#platform/errors/domain-error.js';

/**
 * Listagem de recursos de domínio `/v1` (ADR-013, C1): `limit`, cursor opaco versionado,
 * chaves cruas da query e montagem da página. Funções puras (sem I/O, Prisma ou Nest); os
 * problemas saem como `FieldError` e quem chama os reúne num único 422. `platform/access-log`
 * mantém o próprio cursor (L7) até uma consolidação opcional.
 */

/** Tamanho de página padrão e máximo (`?limit=`; api-specification.md). */
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

/** Versão atual do envelope do cursor (`{"v":1,"i":"<id>"}`). */
export const CURSOR_VERSION = 1;
export const MAX_CURSOR_LENGTH = 512;

const LIMIT_PATTERN = /^[0-9]{1,4}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Código e mensagem **únicos** de parâmetro de query desconhecido (ADR-013, C1; QA MNT-001 da
 * 1.6): usados pelas duas etapas da recusa (`PontoCertoValidationPipe` para chave visível ao parser
 * do Express e `unknownQueryKeys` para a chave crua) e pela consulta de `access-logs`. A chave
 * vai só em `field`; a mensagem é fixa e não ecoa nada recebido.
 */
export const UNKNOWN_PARAMETER_CODE = 'unknownParameter';
export const UNKNOWN_PARAMETER_MESSAGE = 'parâmetro desconhecido';

/** Página de recurso de domínio: `nextCursor: null` na última (C1). */
export interface Page<T> {
  readonly data: T[];
  readonly nextCursor: string | null;
}

/**
 * Chaves da query string crua, na ordem e sem repetição (QA REQ-002 da 1.4; ADR-013, C1):
 * lidas de `req.originalUrl` com `URLSearchParams`, e não do `req.query` já interpretado pelo
 * parser do Express, que pode descartar `__proto__`/`constructor` ou aninhar `a[b]`. Uma
 * chave como `a[b]` continua sendo a chave `a[b]`.
 */
export function rawQueryKeys(url: string): string[] {
  return [...new Set(rawQueryParams(url).keys())];
}

/** `URLSearchParams` da parte depois do `?` (vazio sem query string). */
export function rawQueryParams(url: string): URLSearchParams {
  const index = url.indexOf('?');
  return new URLSearchParams(index < 0 ? '' : url.slice(index + 1));
}

/**
 * Chave crua fora da allowlist do recurso ⇒ `unknownParameter`; chave repetida (valor em
 * array) ⇒ `notString` (C1). Recebe a query crua (`rawQueryParams`), não o `req.query`.
 */
export function unknownQueryKeys(raw: URLSearchParams, allowed: readonly string[]): FieldError[] {
  const problems: FieldError[] = [];
  for (const key of new Set(raw.keys())) {
    if (!allowed.includes(key)) {
      problems.push({
        field: key,
        code: UNKNOWN_PARAMETER_CODE,
        message: UNKNOWN_PARAMETER_MESSAGE,
      });
    } else if (raw.getAll(key).length > 1) {
      problems.push({
        field: key,
        code: 'notString',
        message: `${key} deve ser um único valor de texto`,
      });
    }
  }
  return problems;
}

/**
 * Valor de texto de um parâmetro já interpretado (`req.query`/DTO): `undefined` se ausente;
 * array ou objeto (`?a=1&a=2`, `?a[b]=1`) ⇒ `notString` em `problems`.
 */
export function queryText(
  value: unknown,
  field: string,
  problems: FieldError[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    if (!problems.some((p) => p.field === field && p.code === 'notString')) {
      problems.push({
        field,
        code: 'notString',
        message: `${field} deve ser um único valor de texto`,
      });
    }
    return undefined;
  }
  return value;
}

/**
 * `limit` (C1): texto `^[0-9]{1,4}$`, inteiro de 1 a 200, padrão 50. Fora disso ⇒ `range`
 * em `problems` (sem truncar) e o padrão é devolvido.
 */
export function parseLimit(raw: string | undefined, problems: FieldError[]): number {
  if (raw === undefined) return DEFAULT_PAGE_LIMIT;
  const value = LIMIT_PATTERN.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PAGE_LIMIT) {
    problems.push({
      field: 'limit',
      code: 'range',
      message: `limit deve ser inteiro de 1 a ${String(MAX_PAGE_LIMIT)}`,
    });
    return DEFAULT_PAGE_LIMIT;
  }
  return value;
}

/** Cursor opaco de ordem `id ASC`: base64url de `{"v":1,"i":"<id em minúsculas>"}` (C1). */
export function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, i: id.toLowerCase() })).toString(
    'base64url',
  );
}

/**
 * Id do cursor, ou `undefined` se inválido (C1): até 512 caracteres do alfabeto base64url,
 * objeto JSON com exatamente as chaves `v` e `i`, `v` conhecido e `i` UUID. O cursor não é
 * assinado: só posiciona dentro das linhas que filtro + RLS já permitem.
 */
export function decodeCursor(raw: string): string | undefined {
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
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 2 || keys[0] !== 'i' || keys[1] !== 'v') return undefined;
  const { v, i } = parsed as Record<string, unknown>;
  if (v !== CURSOR_VERSION || typeof i !== 'string' || !UUID_PATTERN.test(i)) return undefined;
  return i.toLowerCase();
}

/** Cursor da query (C1): `undefined` se ausente; inválido ⇒ `invalidCursor` em `problems`. */
export function parseCursor(raw: string | undefined, problems: FieldError[]): string | undefined {
  if (raw === undefined) return undefined;
  const id = decodeCursor(raw);
  if (id === undefined) {
    problems.push({ field: 'cursor', code: 'invalidCursor', message: 'cursor inválido' });
  }
  return id;
}

/**
 * Página a partir de até `limit + 1` linhas já ordenadas (C1): a linha a mais só indica que
 * há próxima página; `nextCursor` aponta a última entregue. Página vazia ⇒
 * `{ data: [], nextCursor: null }`.
 */
export function toPage<Row, Item>(
  rows: readonly Row[],
  limit: number,
  cursorOf: (row: Row) => string,
  map: (row: Row) => Item,
): Page<Item> {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    data: page.map(map),
    nextCursor: rows.length > limit && last !== undefined ? cursorOf(last) : null,
  };
}
