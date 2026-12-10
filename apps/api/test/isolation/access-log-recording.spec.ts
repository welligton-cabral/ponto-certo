import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createIsolationHarness, type IsolationHarness } from '../setup/isolation-harness.js';
import {
  bootIsolationApp,
  signTenantAdminToken,
  TEST_ADMIN_CLIENT_ID,
} from '../setup/token-factory.js';
import { AccessLogProbeModule } from '../support/access-log-probe.controller.js';
import { generateTestJwks, signTestToken } from '../support/jwks.js';
import { TEST_BASE_URL } from '../support/test-app.js';
import type { OAuthJwks } from '#platform/config/oauth-jwks.js';

/**
 * Registro de acesso por requisição (Story 1.4 AC1; ADR-007 Adendo A, L1/L3/L4/L5) contra
 * PostgreSQL real (sem mock de Prisma): um registro por resposta a requisição autenticada a
 * rota `/v1` — sucesso, 403 de guard, 404 do handler, 422 do pipe, 5xx — com o status final;
 * nada para 401, rota inexistente, `@Public()` e 429; nunca corpo nem query string. Falha de
 * gravação => 500 (OQ-31). Rotas das sondas só de teste (`test/support`).
 */

let h: IsolationHarness;
let app: NestExpressApplication;
let jwks: OAuthJwks;
let tenantId: string;
let admin: { token: string; subject: string };

const UUID = '0195f3a0-0000-7000-8000-0000000000aa';
const http = () => request(app.getHttpServer());
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Registros gravados para um `X-Request-Id` (leitura privilegiada, fora da RLS). */
const recordsOf = (requestId: string) =>
  h.migrator.accessLog.findMany({ where: { requestId }, orderBy: { occurredAt: 'asc' } });

const clientToken = async (scope = 'units:read'): Promise<string> => {
  const key = jwks.keys[0];
  if (key === undefined) throw new Error('sem chave');
  const iat = Math.floor(Date.now() / 1000);
  return signTestToken(key, {
    iss: `${TEST_BASE_URL}/oauth`,
    aud: `${TEST_BASE_URL}/v1`,
    sub: 'kci_recording',
    client_id: 'kci_recording',
    jti: randomUUID(),
    tid: tenantId,
    actor_type: 'client',
    scope,
    iat,
    exp: iat + 300,
  });
};

beforeAll(async () => {
  h = await createIsolationHarness();
  jwks = generateTestJwks();
  app = await bootIsolationApp(h, jwks, { extraModules: [AccessLogProbeModule] });
  tenantId = (await h.createTenant('rec')).id;
  admin = await signTenantAdminToken(jwks, tenantId, { scopes: ['units:read'] });
});

afterAll(async () => {
  await app?.close();
  await h?.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sucesso (AccessLogInterceptor)', () => {
  it('GET com :id UUID => 1 registro com todos os campos (AC1)', async () => {
    const response = await http()
      .get(`/v1/test-records/${UUID.toUpperCase()}?cpf=12345678900&q=segredo`)
      .set(auth(admin.token))
      .set('User-Agent', 'pontocerto-test/1.0\tinjected')
      .expect(200);
    const requestId = response.headers['x-request-id'] as string;
    const [record, ...others] = await recordsOf(requestId);
    expect(others).toEqual([]);
    expect(record).toMatchObject({
      tenantId,
      requestId,
      actorType: 'user',
      actorId: admin.subject,
      clientId: TEST_ADMIN_CLIENT_ID,
      method: 'GET',
      route: '/v1/test-records/:id',
      resourceType: 'test-records',
      resourceId: UUID,
      action: 'read',
      statusCode: 200,
      userAgent: 'pontocerto-test/1.0injected', // tab removido (sem caracteres de controle)
    });
    expect(record?.ip).toMatch(/^(127\.0\.0\.1|::1)$/);
    expect(record?.occurredAt).toBeInstanceOf(Date);
    // Nunca query string, corpo ou URL crua no registro.
    expect(JSON.stringify(record)).not.toMatch(/cpf|12345678900|segredo|\?/);
  });

  it('token de integração (client) => actor_type client, actor_id = client_id', async () => {
    const response = await http()
      .get('/v1/test-records/abc')
      .set(auth(await clientToken()))
      .expect(200);
    const [record] = await recordsOf(response.headers['x-request-id'] as string);
    expect(record).toMatchObject({
      actorType: 'client',
      actorId: 'kci_recording',
      clientId: 'kci_recording',
      resourceId: null, // `:id` não UUID
    });
  });

  it.each([
    ['post', '/v1/test-records', { name: 'x' }, 201, 'create', '/v1/test-records', null],
    ['patch', `/v1/test-records/${UUID}`, {}, 200, 'update', '/v1/test-records/:id', UUID],
    ['delete', `/v1/test-records/${UUID}`, undefined, 200, 'delete', '/v1/test-records/:id', UUID],
    [
      'post',
      `/v1/test-records/${UUID}/export`,
      {},
      201,
      'export',
      '/v1/test-records/:id/export',
      UUID,
    ],
  ] as const)(
    '%s %s => ação %s (método ou @AccessLogAction)',
    async (method, url, body, status, action, route, resourceId) => {
      let call = http()[method](url).set(auth(admin.token));
      if (body !== undefined) call = call.send(body);
      const response = await call.expect(status);
      const [record] = await recordsOf(response.headers['x-request-id'] as string);
      expect(record).toMatchObject({ action, route, resourceId, statusCode: status });
      expect(JSON.stringify(record)).not.toContain('"name"');
    },
  );
});

describe('erros (ProblemDetailsFilter): registra com o status final', () => {
  it('403 do ScopesGuard (antes do interceptor) é registrado', async () => {
    const response = await http()
      .get('/v1/test-records/x')
      .set(auth(await clientToken('employees:read')))
      .expect(403);
    expect(response.body.code).toBe('INSUFFICIENT_SCOPE');
    const records = await recordsOf(response.headers['x-request-id'] as string);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ statusCode: 403, route: '/v1/test-records/:id' });
  });

  it('404 do handler é registrado', async () => {
    const response = await http()
      .get('/v1/test-records/missing')
      .set(auth(admin.token))
      .expect(404);
    expect(await recordsOf(response.headers['x-request-id'] as string)).toMatchObject([
      { statusCode: 404, action: 'read' },
    ]);
  });

  it('422 do ValidationPipe é registrado (sem o corpo)', async () => {
    const response = await http()
      .post('/v1/test-records')
      .set(auth(admin.token))
      .send({ name: 42, extra: 'cpf 12345678900' })
      .expect(422);
    expect(response.body.code).toBe('VALIDATION_FAILED');
    const [record] = await recordsOf(response.headers['x-request-id'] as string);
    expect(record).toMatchObject({ statusCode: 422, action: 'create' });
    expect(JSON.stringify(record)).not.toMatch(/12345678900|extra/);
  });

  it('500 do handler é registrado', async () => {
    const response = await http()
      .get(`/v1/test-records/${UUID}/boom`)
      .set(auth(admin.token))
      .expect(500);
    expect(await recordsOf(response.headers['x-request-id'] as string)).toMatchObject([
      { statusCode: 500, resourceId: UUID },
    ]);
  });
});

describe('não registrados (L1/L3/L4)', () => {
  it.each([
    ['401 sem token', () => http().get('/v1/test-records/x'), 401],
    ['401 token inválido', () => http().get('/v1/test-records/x').set(auth('x.y.z')), 401],
    ['rota inexistente', () => http().get('/v1/nao-existe'), 404],
    ['rota @Public()', () => http().get('/v1/test-records/x/public'), 200],
    ['health (@Public + @SkipAccessLog)', () => http().get('/v1/health'), 200],
  ])('%s => nenhum registro', async (_label, call, status) => {
    const response = await call().expect(status);
    await expect(recordsOf(response.headers['x-request-id'] as string)).resolves.toEqual([]);
  });

  it('rota inexistente com token válido => nenhum registro', async () => {
    const response = await http().get('/v1/nao-existe').set(auth(admin.token)).expect(404);
    await expect(recordsOf(response.headers['x-request-id'] as string)).resolves.toEqual([]);
  });

  it('429 => nenhum registro (log técnico/métrica da 1.5)', async () => {
    const response = await http()
      .get('/v1/test-records/x/limited')
      .set(auth(admin.token))
      .expect(429);
    await expect(recordsOf(response.headers['x-request-id'] as string)).resolves.toEqual([]);
  });
});

describe('falha fechada (L3; OQ-31)', () => {
  let failing: NestExpressApplication;

  beforeAll(async () => {
    // Relógio num mês sem partição: o INSERT do registro falha (sem partição DEFAULT).
    failing = await bootIsolationApp(h, jwks, {
      extraModules: [AccessLogProbeModule],
      clock: { now: () => new Date('2099-01-15T00:00:00.000Z') },
    });
  });

  afterAll(async () => {
    await failing?.close();
  });

  it('sucesso cuja gravação falha => 500 INTERNAL_ERROR, dado não entregue, access_log.write_failed', async () => {
    const errorLog = vi.spyOn(Logger.prototype, 'error');
    const response = await request(failing.getHttpServer())
      .get(`/v1/test-records/${UUID}`)
      .set(auth(admin.token))
      .expect(500);
    expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR', status: 500 });
    // O dado lido pelo handler ({ id }) não é entregue; só o problem+json.
    expect(response.body).not.toHaveProperty('id');
    const requestId = response.headers['x-request-id'] as string;
    await expect(recordsOf(requestId)).resolves.toEqual([]);
    // TEST-002 (QA 1.4): exatamente um evento por requisição (um log duplicado falharia aqui).
    const events = errorLog.mock.calls.filter((call) => call[1] === 'access_log.write_failed');
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.[0]).toMatchObject({
      event: 'access_log.write_failed',
      requestId,
      tenantId,
      route: '/v1/test-records/:id',
      method: 'GET',
      statusCode: 200,
    });
    // Só ids: nada da linha (ip, user agent) nem mensagem do banco no log.
    expect(JSON.stringify(event?.[0])).not.toMatch(/127\.0\.0\.1|partition|user/i);
  });

  it('erro (403) cuja gravação falha => 500 INTERNAL_ERROR', async () => {
    const response = await request(failing.getHttpServer())
      .get('/v1/test-records/x')
      .set(auth(await clientToken('employees:read')))
      .expect(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
  });

  it('401 continua 401 (sem gravação, nada a falhar)', async () => {
    await request(failing.getHttpServer()).get('/v1/test-records/x').expect(401);
  });
});
