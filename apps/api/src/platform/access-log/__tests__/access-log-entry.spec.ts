import { describe, expect, it } from 'vitest';

import {
  AccessLogDerivationError,
  actionFor,
  normalizeIp,
  resourceIdOf,
  resourceTypeOf,
  sanitizeUserAgent,
  USER_AGENT_MAX_LENGTH,
} from '#platform/access-log/access-log-entry.js';

/** Derivação dos campos do registro (Story 1.4 Task 2.7; ADR-007 Adendo A, L4/L5). */

const UUID = '0195f3a0-0000-7000-8000-00000000000a';

describe('actionFor (método → ação; @AccessLogAction sobrescreve)', () => {
  it.each([
    ['GET', 'read'],
    ['get', 'read'],
    ['HEAD', 'read'],
    ['POST', 'create'],
    ['PUT', 'update'],
    ['PATCH', 'update'],
    ['DELETE', 'delete'],
  ])('%s => %s', (method, action) => {
    expect(actionFor(method)).toBe(action);
  });

  it('override tem precedência (rota de ação)', () => {
    expect(actionFor('POST', 'export')).toBe('export');
    expect(actionFor('POST', 'update')).toBe('update');
  });

  it('método sem ação conhecida falha fechado', () => {
    expect(() => actionFor('OPTIONS')).toThrow(AccessLogDerivationError);
  });
});

describe('resourceTypeOf (primeiro segmento estático depois de /v1)', () => {
  it.each([
    ['/v1/access-logs', 'access-logs'],
    ['/v1/employees/:id', 'employees'],
    ['/v1/employees/:id/biometric-template', 'employees'],
    ['/v1/employees/:id/legal-bases', 'employees'],
    ['/v12/webhook-endpoints/:id/deliveries', 'webhook-endpoints'],
    ['/test-probe', 'test-probe'],
  ])('%s => %s', (route, type) => {
    expect(resourceTypeOf(route)).toBe(type);
  });

  it.each(['/v1', '/v1/:id', '/', '', '/v1/*path'])('%s => undefined', (route) => {
    expect(resourceTypeOf(route)).toBeUndefined();
  });
});

describe('resourceIdOf (parâmetro id só se UUID)', () => {
  it('UUID => id em minúsculas', () => {
    expect(resourceIdOf({ id: UUID.toUpperCase() })).toBe(UUID);
  });

  it.each([
    [{ id: '123' }],
    [{ id: 'abc' }],
    [{ id: ['x'] }],
    [{ employeeId: UUID }],
    [{}],
    [undefined],
  ])('%j => null', (params) => {
    expect(resourceIdOf(params as Record<string, unknown> | undefined)).toBeNull();
  });
});

describe('normalizeIp (endereço do socket; L5)', () => {
  it.each([
    ['127.0.0.1', '127.0.0.1'],
    ['::ffff:10.0.0.5', '10.0.0.5'],
    ['::FFFF:192.168.1.10', '192.168.1.10'],
    ['::1', '::1'],
    ['2001:db8::1', '2001:db8::1'],
  ])('%s => %s', (raw, ip) => {
    expect(normalizeIp(raw)).toBe(ip);
  });

  it.each([undefined, '', 'not-an-ip', '999.1.1.1', '::ffff:not-ip'])('%s => null', (raw) => {
    expect(normalizeIp(raw)).toBeNull();
  });
});

describe('sanitizeUserAgent (≤ 256, sem controle; L5)', () => {
  it('mantém o valor comum', () => {
    expect(sanitizeUserAgent('curl/8.5.0')).toBe('curl/8.5.0');
  });

  it('remove caracteres de controle (inclui CR/LF e DEL)', () => {
    expect(sanitizeUserAgent('a\r\nb\tc\u0000d\u007fe\u0085f')).toBe('abcdef');
  });

  it('trunca em 256 caracteres (pontos de código)', () => {
    const long = 'é'.repeat(300);
    const result = sanitizeUserAgent(long);
    expect([...(result ?? '')]).toHaveLength(USER_AGENT_MAX_LENGTH);
    const emoji = sanitizeUserAgent('😀'.repeat(300)) ?? '';
    expect([...emoji]).toHaveLength(USER_AGENT_MAX_LENGTH);
  });

  it.each([undefined, '', '   ', '\u0001\u0002', ['a', 'b']])('%j => null', (raw) => {
    expect(sanitizeUserAgent(raw as string | string[] | undefined)).toBeNull();
  });
});
