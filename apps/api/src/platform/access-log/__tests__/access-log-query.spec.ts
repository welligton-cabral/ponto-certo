import { describe, expect, it } from 'vitest';

import {
  type AccessLogRow,
  buildAccessLogFindArgs,
  decodeAccessLogCursor,
  DEFAULT_ACCESS_LOG_LIMIT,
  encodeAccessLogCursor,
  MAX_ACCESS_LOG_LIMIT,
  parseAccessLogQuery,
  parseIsoInstant,
  toAccessLogItem,
  toAccessLogPage,
  toInternalAccessLogItem,
} from '#platform/access-log/access-log-query.js';
import { AccessLogQueryInvalidError } from '#platform/access-log/access-log.errors.js';

/** Filtros, paginação e cursor (Story 1.4 Task 3.3; ADR-007 Adendo A, L7). */

const ID = '0195f3a0-0000-7000-8000-00000000000a';
const ID2 = '0195f3a0-0000-7000-8000-00000000000b';

const problemsOf = (raw: Record<string, unknown>): { field: string; code: string }[] => {
  try {
    parseAccessLogQuery(raw);
  } catch (error) {
    if (error instanceof AccessLogQueryInvalidError) {
      expect(error.message).toMatch(/^consulta inválida: /);
      return error.problems.map(({ field, code }) => ({ field, code }));
    }
    throw error;
  }
  return [];
};

describe('parseAccessLogQuery', () => {
  it('sem parâmetros => limit padrão 50 e nenhum filtro', () => {
    expect(parseAccessLogQuery({})).toEqual({ limit: DEFAULT_ACCESS_LOG_LIMIT });
  });

  it('todos os filtros válidos', () => {
    const cursor = encodeAccessLogCursor({
      occurredAt: new Date('2026-11-17T10:00:00.123Z'),
      id: ID,
    });
    expect(
      parseAccessLogQuery({
        from: '2026-11-01T00:00:00Z',
        to: '2026-11-17T12:30:00.500-03:00',
        actorId: 'kci_abc',
        resourceType: 'access-logs',
        resourceId: ID.toUpperCase(),
        limit: '200',
        cursor,
      }),
    ).toEqual({
      from: new Date('2026-11-01T00:00:00Z'),
      to: new Date('2026-11-17T15:30:00.500Z'),
      actorId: 'kci_abc',
      resourceType: 'access-logs',
      resourceId: ID,
      limit: 200,
      cursor: { occurredAt: new Date('2026-11-17T10:00:00.123Z'), id: ID },
    });
  });

  it('valores undefined (campos do DTO) são ignorados', () => {
    expect(parseAccessLogQuery({ from: undefined, tenantId: undefined, limit: '1' })).toEqual({
      limit: 1,
    });
  });

  it.each([
    [{ from: '2026-11-01' }, 'from', 'isoDateTime'],
    [{ from: '2026-11-01T00:00:00' }, 'from', 'isoDateTime'],
    [{ to: 'ontem' }, 'to', 'isoDateTime'],
    [{ to: '2026-13-45T99:99:00Z' }, 'to', 'isoDateTime'],
    [{ from: '2026-11-02T00:00:00Z', to: '2026-11-01T00:00:00Z' }, 'to', 'range'],
    [{ from: '2026-11-01T00:00:00Z', to: '2026-11-01T00:00:00Z' }, 'to', 'range'],
    [{ actorId: '' }, 'actorId', 'length'],
    [{ actorId: 'x'.repeat(129) }, 'actorId', 'length'],
    [{ resourceType: 'Employees' }, 'resourceType', 'pattern'],
    [{ resourceType: '1abc' }, 'resourceType', 'pattern'],
    [{ resourceId: 'abc' }, 'resourceId', 'uuid'],
    [{ limit: '0' }, 'limit', 'range'],
    [{ limit: String(MAX_ACCESS_LOG_LIMIT + 1) }, 'limit', 'range'],
    [{ limit: '1.5' }, 'limit', 'range'],
    [{ limit: '-1' }, 'limit', 'range'],
    [{ limit: 'abc' }, 'limit', 'range'],
    [{ cursor: 'não-base64url!' }, 'cursor', 'invalidCursor'],
    [{ tenantId: ID }, 'tenantId', 'unknownParameter'],
    [{ limit: ['1', '2'] }, 'limit', 'notString'],
    [{ actorId: 42 }, 'actorId', 'notString'],
  ])('%j => %s/%s', (raw, field, code) => {
    expect(problemsOf(raw)).toEqual([{ field, code }]);
  });

  it('reúne todos os problemas de uma vez', () => {
    expect(problemsOf({ from: 'x', limit: '0', resourceId: 'y' }).map((p) => p.field)).toEqual([
      'from',
      'resourceId',
      'limit',
    ]);
  });
});

describe('datas de calendário impossíveis (QA REQ-003 da 1.4)', () => {
  it.each([
    ['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.000Z'],
    ['2026-04-30T23:59:59.999Z', '2026-04-30T23:59:59.999Z'],
    ['2026-03-01T01:30-03:00', '2026-03-01T04:30:00.000Z'],
    ['2026-02-28T23:00:00+05:30', '2026-02-28T17:30:00.000Z'],
    ['2026-12-31T23:59:59-12:00', '2027-01-01T11:59:59.000Z'],
    ['0001-01-01T00:00:00Z', '0001-01-01T00:00:00.000Z'],
    ['9999-12-31T23:59:59.999Z', '9999-12-31T23:59:59.999Z'],
  ])('%s é válido', (value, iso) => {
    expect(parseIsoInstant(value)?.toISOString()).toBe(iso);
  });

  it.each([
    '2026-02-30T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T23:60:00Z',
    '2026-01-01T23:59:60Z',
    '2026-02-30T00:00:00-03:00',
    '2026-01-01T00:00:00+24:00',
    '2026-01-01T00:00:00',
    // Fora de 0001–9999 (o PostgreSQL recusa; seria 500): ADR-013 Adendo B, P5.
    '0000-01-01T00:00:00Z',
    '0000-12-31T23:59:59.999Z',
    '0001-01-01T00:00:00+01:00',
    '9999-12-31T23:00:00-05:00',
  ])('%s é recusado', (value) => {
    expect(parseIsoInstant(value)).toBeUndefined();
  });

  it('ano 0000 em from, to e no cursor => 422 isoDateTime / invalidCursor (P5)', () => {
    const cursor = Buffer.from(
      JSON.stringify({ v: 1, t: '0000-01-01T00:00:00.000Z', i: ID }),
    ).toString('base64url');
    expect(
      problemsOf({ from: '0000-01-01T00:00:00Z', to: '0000-06-01T00:00:00Z', cursor }),
    ).toEqual([
      { field: 'from', code: 'isoDateTime' },
      { field: 'to', code: 'isoDateTime' },
      { field: 'cursor', code: 'invalidCursor' },
    ]);
  });

  it('from/to impossíveis => 422 isoDateTime (rota e CLI usam a mesma função)', () => {
    expect(problemsOf({ from: '2026-02-30T00:00:00Z', to: '2026-04-31T00:00:00Z' })).toEqual([
      { field: 'from', code: 'isoDateTime' },
      { field: 'to', code: 'isoDateTime' },
    ]);
    expect(parseAccessLogQuery({ from: '2028-02-29T00:00:00Z' }).from?.toISOString()).toBe(
      '2028-02-29T00:00:00.000Z',
    );
  });
});

describe('cursor opaco (base64url de {v,t,i})', () => {
  it('ida e volta preserva milissegundos e id', () => {
    const position = { occurredAt: new Date('2026-11-17T10:00:00.007Z'), id: ID };
    const cursor = encodeAccessLogCursor(position);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toEqual({
      v: 1,
      t: '2026-11-17T10:00:00.007Z',
      i: ID,
    });
    expect(decodeAccessLogCursor(cursor)).toEqual(position);
  });

  const encode = (value: unknown): string =>
    Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

  it.each([
    ['vazio', ''],
    ['longo demais', 'a'.repeat(513)],
    ['não JSON', encode('{oops')],
    ['array', encode([1, 2])],
    ['null', encode(null)],
    ['versão errada', encode({ v: 2, t: '2026-11-17T10:00:00.000Z', i: ID })],
    ['id não UUID', encode({ v: 1, t: '2026-11-17T10:00:00.000Z', i: 'x' })],
    ['data sem fuso', encode({ v: 1, t: '2026-11-17T10:00:00', i: ID })],
    ['data inválida', encode({ v: 1, t: '2026-99-99T10:00:00Z', i: ID })],
    ['data impossível (REQ-003)', encode({ v: 1, t: '2026-02-30T10:00:00.000Z', i: ID })],
    ['t não texto', encode({ v: 1, t: 1, i: ID })],
  ])('%s => undefined', (_label, raw) => {
    expect(decodeAccessLogCursor(raw)).toBeUndefined();
  });
});

describe('buildAccessLogFindArgs', () => {
  it('sem filtro: where vazio, ordem occurredAt DESC, id DESC, limit + 1', () => {
    expect(buildAccessLogFindArgs({ limit: 50 })).toEqual({
      where: {},
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: 51,
    });
  });

  it('filtros combinados por AND e keyset do cursor', () => {
    const from = new Date('2026-11-01T00:00:00Z');
    const to = new Date('2026-12-01T00:00:00Z');
    const at = new Date('2026-11-10T00:00:00Z');
    expect(
      buildAccessLogFindArgs({
        from,
        to,
        actorId: 'a',
        resourceType: 'employees',
        resourceId: ID,
        limit: 10,
        cursor: { occurredAt: at, id: ID2 },
      }).where,
    ).toEqual({
      AND: [
        { occurredAt: { gte: from } },
        { occurredAt: { lt: to } },
        { actorId: 'a' },
        { resourceType: 'employees' },
        { resourceId: ID },
        { occurredAt: { lte: at } },
        { OR: [{ occurredAt: { lt: at } }, { occurredAt: at, id: { lt: ID2 } }] },
      ],
    });
  });

  it('cursor: limite de faixa occurredAt <= t junto do keyset (poda de partições)', () => {
    const at = new Date('2026-11-10T00:00:00Z');
    expect(buildAccessLogFindArgs({ limit: 5, cursor: { occurredAt: at, id: ID2 } })).toEqual({
      where: {
        AND: [
          { occurredAt: { lte: at } },
          { OR: [{ occurredAt: { lt: at } }, { occurredAt: at, id: { lt: ID2 } }] },
        ],
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: 6,
    });
  });
});

describe('itens e página', () => {
  const row = (n: number): AccessLogRow => ({
    id: `0195f3a0-0000-7000-8000-00000000000${String(n)}`,
    occurredAt: new Date(Date.UTC(2026, 10, 17, 10, 0, n)),
    requestId: `req-${String(n)}`,
    actorType: 'client',
    actorId: 'kci_a',
    clientId: 'kci_a',
    method: 'GET',
    route: '/v1/access-logs',
    resourceType: 'access-logs',
    resourceId: null,
    action: 'read',
    statusCode: 200,
    ip: '127.0.0.1',
    userAgent: 'curl/8',
  });

  it('item da API não tem ip, userAgent nem tenantId (OQ-29); o interno tem ip/userAgent', () => {
    const item = toAccessLogItem(row(1));
    expect(Object.keys(item).sort()).toEqual(
      [
        'action',
        'actorId',
        'actorType',
        'clientId',
        'id',
        'method',
        'occurredAt',
        'requestId',
        'resourceId',
        'resourceType',
        'route',
        'statusCode',
      ].sort(),
    );
    expect(item.occurredAt).toBe('2026-11-17T10:00:01.000Z');
    expect(toInternalAccessLogItem(row(1))).toMatchObject({ ip: '127.0.0.1', userAgent: 'curl/8' });
    const withoutPii: AccessLogRow = { ...row(2), ip: undefined, userAgent: undefined };
    expect(toInternalAccessLogItem(withoutPii)).toMatchObject({ ip: null, userAgent: null });
  });

  it('página cheia => nextCursor aponta para a última entregue', () => {
    const page = toAccessLogPage([row(3), row(2), row(1)], 2, toAccessLogItem);
    expect(page.data.map((i) => i.id)).toEqual([row(3).id, row(2).id]);
    expect(decodeAccessLogCursor(page.nextCursor ?? '')).toEqual({
      occurredAt: row(2).occurredAt,
      id: row(2).id,
    });
  });

  it('última página (ou vazia) => nextCursor null', () => {
    expect(toAccessLogPage([row(1)], 2, toAccessLogItem).nextCursor).toBeNull();
    expect(toAccessLogPage([], 2, toAccessLogItem)).toEqual({ data: [], nextCursor: null });
  });
});
