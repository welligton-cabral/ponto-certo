import { describe, expect, it } from 'vitest';

import { parseAccessLogQuery } from '#platform/access-log/access-log-query.js';
import { AccessLogQueryInvalidError } from '#platform/access-log/access-log.errors.js';
import { type FieldError, ValidationFailedError } from '#platform/errors/domain-error.js';
import { createValidationPipe } from '#platform/errors/validation.pipe.js';
import {
  decodeCursor,
  DEFAULT_PAGE_LIMIT,
  encodeCursor,
  MAX_CURSOR_LENGTH,
  MAX_PAGE_LIMIT,
  parseCursor,
  parseLimit,
  queryText,
  rawQueryKeys,
  rawQueryParams,
  toPage,
  UNKNOWN_PARAMETER_CODE,
  UNKNOWN_PARAMETER_MESSAGE,
  unknownQueryKeys,
} from '#platform/pagination/pagination.js';

/** `platform/pagination` (Story 1.6 Task 2.5; ADR-013, C1): funções puras. */

const ID = '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0b';
const b64 = (value: unknown): string =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

describe('limites', () => {
  it('padrão 50 e máximo 200', () => {
    expect(DEFAULT_PAGE_LIMIT).toBe(50);
    expect(MAX_PAGE_LIMIT).toBe(200);
  });
});

describe('rawQueryKeys / rawQueryParams', () => {
  it('lê as chaves cruas do originalUrl, sem repetição, inclusive __proto__ e a[b]', () => {
    expect(rawQueryKeys('/v1/units')).toEqual([]);
    expect(rawQueryKeys('/v1/units?')).toEqual([]);
    expect(rawQueryKeys('/v1/units?status=active&limit=2&status=x')).toEqual(['status', 'limit']);
    expect(rawQueryKeys('/v1/units?__proto__=x&constructor=y&a[b]=1')).toEqual([
      '__proto__',
      'constructor',
      'a[b]',
    ]);
    expect(rawQueryParams('/v1/units?a=1&a=2').getAll('a')).toEqual(['1', '2']);
  });
});

describe('unknownQueryKeys', () => {
  const allowed = ['status', 'limit', 'cursor'];

  it('allowlist aceita; desconhecida => unknownParameter; repetida => notString', () => {
    expect(unknownQueryKeys(rawQueryParams('/x?status=a&limit=1&cursor=c'), allowed)).toEqual([]);
    expect(
      unknownQueryKeys(
        rawQueryParams('/x?tenantId=b&__proto__=x&a[b]=1&status=a&status=b'),
        allowed,
      ),
    ).toEqual([
      { field: 'tenantId', code: 'unknownParameter', message: 'parâmetro desconhecido' },
      { field: '__proto__', code: 'unknownParameter', message: 'parâmetro desconhecido' },
      { field: 'a[b]', code: 'unknownParameter', message: 'parâmetro desconhecido' },
      { field: 'status', code: 'notString', message: 'status deve ser um único valor de texto' },
    ]);
  });
});

describe('UNKNOWN_PARAMETER_MESSAGE (QA MNT-001 da 1.6)', () => {
  class EmptyQueryDto {}

  it('as três origens de unknownParameter dão o mesmo código e a mesma mensagem; a chave só em field', async () => {
    expect(UNKNOWN_PARAMETER_CODE).toBe('unknownParameter');
    expect(UNKNOWN_PARAMETER_MESSAGE).toBe('parâmetro desconhecido');

    const [raw] = unknownQueryKeys(rawQueryParams('/x?segredo=1'), ['status']);

    const pipeError = await createValidationPipe()
      .transform({ segredo: '1' }, { type: 'query', metatype: EmptyQueryDto })
      .catch((e: unknown) => e);
    expect(pipeError).toBeInstanceOf(ValidationFailedError);
    const [visible] = (pipeError as ValidationFailedError).errors;

    let accessLog: FieldError | undefined;
    try {
      parseAccessLogQuery({ segredo: '1' });
    } catch (error) {
      [accessLog] = (error as AccessLogQueryInvalidError).problems;
    }

    const expected = {
      field: 'segredo',
      code: UNKNOWN_PARAMETER_CODE,
      message: UNKNOWN_PARAMETER_MESSAGE,
    };
    expect(raw).toEqual(expected);
    expect(visible).toEqual(expected);
    expect(accessLog).toEqual(expected);
    for (const problem of [raw, visible, accessLog]) {
      expect(problem?.message).not.toContain('segredo');
    }
  });
});

describe('queryText', () => {
  it('ausente => undefined; texto => texto; array/objeto => notString uma única vez', () => {
    const problems: FieldError[] = [];
    expect(queryText(undefined, 'status', problems)).toBeUndefined();
    expect(queryText('active', 'status', problems)).toBe('active');
    expect(problems).toEqual([]);
    expect(queryText(['a', 'b'], 'status', problems)).toBeUndefined();
    expect(queryText({ x: '1' }, 'status', problems)).toBeUndefined();
    expect(problems).toEqual([
      { field: 'status', code: 'notString', message: 'status deve ser um único valor de texto' },
    ]);
  });
});

describe('parseLimit', () => {
  it.each([
    [undefined, 50],
    ['1', 1],
    ['200', 200],
    ['050', 50],
  ])('%j => %i', (raw, expected) => {
    const problems: FieldError[] = [];
    expect(parseLimit(raw, problems)).toBe(expected);
    expect(problems).toEqual([]);
  });

  it.each(['0', '201', '9999', '10000', '-1', '1.5', '1e2', ' 1', '', 'abc'])(
    '%j => range (sem truncar)',
    (raw) => {
      const problems: FieldError[] = [];
      expect(parseLimit(raw, problems)).toBe(DEFAULT_PAGE_LIMIT);
      expect(problems).toEqual([
        { field: 'limit', code: 'range', message: 'limit deve ser inteiro de 1 a 200' },
      ]);
    },
  );
});

describe('cursor', () => {
  it('ida e volta, id em minúsculas', () => {
    const cursor = encodeCursor(ID.toUpperCase());
    expect(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toEqual({ v: 1, i: ID });
    expect(decodeCursor(cursor)).toBe(ID);
    expect(decodeCursor(b64({ v: 1, i: ID.toUpperCase() }))).toBe(ID);
  });

  it.each([
    ['vazio', ''],
    ['fora do alfabeto', 'abc+/='],
    ['longo demais', 'A'.repeat(MAX_CURSOR_LENGTH + 1)],
    ['JSON inválido', b64('{nao json')],
    ['não objeto', b64('[1,2]')],
    ['null', b64('null')],
    ['versão desconhecida', b64({ v: 2, i: ID })],
    ['v texto', b64({ v: '1', i: ID })],
    ['sem i', b64({ v: 1 })],
    ['i não UUID', b64({ v: 1, i: 'x' })],
    ['i número', b64({ v: 1, i: 7 })],
    ['chave a mais', b64({ v: 1, i: ID, t: 'x' })],
    ['chaves trocadas', b64({ v: 1, id: ID })],
  ])('inválido (%s) => undefined', (_label, raw) => {
    expect(decodeCursor(raw)).toBeUndefined();
  });

  it('parseCursor: ausente, válido e inválido (invalidCursor)', () => {
    const problems: FieldError[] = [];
    expect(parseCursor(undefined, problems)).toBeUndefined();
    expect(parseCursor(encodeCursor(ID), problems)).toBe(ID);
    expect(problems).toEqual([]);
    expect(parseCursor('adulterado!', problems)).toBeUndefined();
    expect(problems).toEqual([
      { field: 'cursor', code: 'invalidCursor', message: 'cursor inválido' },
    ]);
  });
});

describe('toPage', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const cursorOf = (row: { id: string }): string => `cur-${row.id}`;
  const map = (row: { id: string }): string => row.id.toUpperCase();

  it('limit + 1 linhas => página cheia com nextCursor da última entregue', () => {
    expect(toPage(rows, 2, cursorOf, map)).toEqual({ data: ['A', 'B'], nextCursor: 'cur-b' });
  });

  it('última página (sem a linha a mais) => nextCursor null', () => {
    expect(toPage(rows, 3, cursorOf, map)).toEqual({ data: ['A', 'B', 'C'], nextCursor: null });
    expect(toPage(rows.slice(0, 1), 2, cursorOf, map)).toEqual({ data: ['A'], nextCursor: null });
  });

  it('página vazia => { data: [], nextCursor: null }', () => {
    expect(toPage([], 50, cursorOf, map)).toEqual({ data: [], nextCursor: null });
  });
});
