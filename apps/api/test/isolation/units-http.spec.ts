import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { UnitResponse } from '../../src/modules/units/dto/unit.response.js';
import { UnitsService } from '../../src/modules/units/units.service.js';
import {
  createIsolationHarness,
  type IsolationHarness,
  type SeededTenant,
} from '../setup/isolation-harness.js';
import {
  bootIsolationApp,
  createIntegrationClient,
  issueAccessToken,
  signTenantAdminToken,
} from '../setup/token-factory.js';
import { generateTestJwks } from '../support/jwks.js';
import type { Scope } from '#platform/auth-guard/scopes.js';
import type { Clock } from '#platform/clock/clock.js';
import type { OAuthJwks } from '#platform/config/oauth-jwks.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { encodeCursor } from '#platform/pagination/pagination.js';
import { RequestContext } from '#platform/request-context/request-context.js';
import type { Prisma } from '#generated/prisma/client.js';

/**
 * `/v1/units` contra PostgreSQL e Valkey reais (Story 1.6 AC1–AC4; ADR-013 C1–C12; ADR-001
 * Adendo A, A7). Primeiro CRUD de domínio e primeira rota por id: operações, validação (422 com
 * `errors[]`), 409 pela constraint (inclusive em corrida), 404 idêntico para inexistente e outro
 * tenant, scopes independentes, 1 registro de acesso por chamada, rate limit e privilégios de
 * `pontocerto_app`. Tokens de integração emitidos pelo `oidc-provider` real (`client:create`); token
 * de admin assinado pelo JWKS de teste. `Clock` controlado: datas do recurso vêm dele (C8).
 */

const UNIT_KEYS = [
  'createdAt',
  'externalId',
  'id',
  'inactivatedAt',
  'name',
  'status',
  'updatedAt',
].sort();

interface Page {
  data: UnitResponse[];
  nextCursor: string | null;
}

interface Problem {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance: string;
  code: string;
  requestId: string;
  errors?: { field: string; code: string; message: string }[];
}

let h: IsolationHarness;
let app: NestExpressApplication;
let jwks: OAuthJwks;
/** Relógio controlado (perto do instante real, dentro das partições do log de acesso). */
let nowMs = Date.now();
const clock: Clock = { now: () => new Date(nowMs) };
const tick = (ms = 1000): Date => {
  nowMs += ms;
  return new Date(nowMs);
};

let a: SeededTenant;
let b: SeededTenant;
let tokenA: string;
let tokenB: string;

const server = () => app.getHttpServer();
const auth = (test: request.Test, token: string): request.Test =>
  test.set('Authorization', `Bearer ${token}`);
const post = (token: string, body?: unknown): request.Test => {
  const test = auth(request(server()).post('/v1/units'), token);
  return body === undefined ? test : test.send(body as object);
};
const getOne = (token: string, id: string): request.Test =>
  auth(request(server()).get(`/v1/units/${id}`), token);
const list = (token: string, query: Record<string, string> = {}): request.Test =>
  auth(request(server()).get('/v1/units').query(query), token);
const patch = (token: string, id: string, body: unknown): request.Test =>
  auth(request(server()).patch(`/v1/units/${id}`), token).send(body as object);
const inactivate = (token: string, id: string, body?: unknown): request.Test => {
  const test = auth(request(server()).post(`/v1/units/${id}/inactivate`), token);
  return body === undefined ? test : test.send(body as object);
};

const recordsOf = (requestId: string) => h.migrator.accessLog.findMany({ where: { requestId } });
const rowOf = (id: string) => h.migrator.unit.findUnique({ where: { id } });

/** Token emitido pelo `oidc-provider` para um cliente novo do tenant com os scopes dados. */
async function integrationToken(tenantId: string, scopes: readonly Scope[]): Promise<string> {
  const client = await createIntegrationClient(h, tenantId, scopes);
  return issueAccessToken(app, client);
}

async function createUnit(
  token: string,
  body: Record<string, unknown> = { name: 'Unidade' },
): Promise<UnitResponse> {
  return (await post(token, body).expect(201)).body as UnitResponse;
}

function expectProblem(response: request.Response, status: number, code: string): Problem {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  const body = response.body as Problem;
  expect(body).toMatchObject({ status, code, requestId: response.headers['x-request-id'] });
  return body;
}

const fieldCodes = (problem: Problem): string[] =>
  (problem.errors ?? []).map((e) => `${e.field}:${e.code}`);

beforeAll(async () => {
  h = await createIsolationHarness();
  jwks = generateTestJwks();
  app = await bootIsolationApp(h, jwks, { clock });
  a = await h.createTenant('units-a');
  b = await h.createTenant('units-b');
  tokenA = await integrationToken(a.id, ['units:read', 'units:write']);
  tokenB = (await signTenantAdminToken(jwks, b.id, { scopes: ['units:read', 'units:write'] }))
    .token;
});

afterAll(async () => {
  await app?.close();
  await h?.close();
});

describe('AC1 — operações de OQ-08', () => {
  it('POST cria com e sem externalId: 201, Location, contrato exato e datas do Clock', async () => {
    const at = tick();
    const response = await post(tokenA, { name: '  Matriz  ', externalId: ' MTZ-1 ' }).expect(201);
    const unit = response.body as UnitResponse;
    expect(Object.keys(unit).sort()).toEqual(UNIT_KEYS);
    expect(unit).toMatchObject({
      name: 'Matriz',
      externalId: 'MTZ-1',
      status: 'active',
      inactivatedAt: null,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    });
    expect(unit.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(response.headers.location).toBe(`/v1/units/${unit.id}`);
    expect(response.headers['content-type']).toMatch(/^application\/json/);

    const plain = await createUnit(tokenA, { name: 'Filial sem código' });
    expect(plain.externalId).toBeNull();

    const stored = await rowOf(unit.id);
    expect(stored).toMatchObject({ tenantId: a.id, name: 'Matriz', externalId: 'MTZ-1' });
    expect(stored?.createdAt.toISOString()).toBe(at.toISOString());
  });

  it('GET por id devolve o recurso (id em maiúsculas é normalizado)', async () => {
    const created = await createUnit(tokenA, { name: 'Consulta' });
    await expect(getOne(tokenA, created.id).expect(200)).resolves.toMatchObject({
      body: created,
    });
    const upper = await getOne(tokenA, created.id.toUpperCase()).expect(200);
    expect(upper.body).toEqual(created);
  });

  it('PATCH atualiza name e externalId, limpa externalId com null, e persiste', async () => {
    const created = await createUnit(tokenA, { name: 'Antes', externalId: `P-${randomUUID()}` });
    const at = tick();
    const updated = (
      await patch(tokenA, created.id, { name: ' Depois ', externalId: 'NOVO-1' }).expect(200)
    ).body as UnitResponse;
    expect(updated).toMatchObject({
      name: 'Depois',
      externalId: 'NOVO-1',
      createdAt: created.createdAt,
      updatedAt: at.toISOString(),
    });
    const cleared = (await patch(tokenA, created.id, { externalId: null }).expect(200))
      .body as UnitResponse;
    expect(cleared.externalId).toBeNull();
    expect((await getOne(tokenA, created.id).expect(200)).body).toEqual(cleared);
  });

  it('PATCH idêntico ao estado atual => 200 sem escrita (updatedAt intacto, sem 409)', async () => {
    const externalId = `SAME-${randomUUID()}`;
    const created = await createUnit(tokenA, { name: 'Igual', externalId });
    tick();
    const same = await patch(tokenA, created.id, { name: 'Igual', externalId }).expect(200);
    expect(same.body).toEqual(created);
    expect((await rowOf(created.id))?.updatedAt.toISOString()).toBe(created.updatedAt);
  });

  it('inactivate: status, inactivatedAt e updatedAt do Clock; repetida => 200 inalterada', async () => {
    const created = await createUnit(tokenA, { name: 'Inativar' });
    const at = tick();
    const first = (await inactivate(tokenA, created.id).expect(200)).body as UnitResponse;
    expect(first).toMatchObject({
      status: 'inactive',
      inactivatedAt: at.toISOString(),
      updatedAt: at.toISOString(),
      createdAt: created.createdAt,
    });
    expect((await getOne(tokenA, created.id).expect(200)).body).toEqual(first);
    tick();
    const second = await inactivate(tokenA, created.id).expect(200);
    expect(second.body).toEqual(first);
    // OQ-47: unidade inativa pode ser editada (status continua inactive).
    const edited = (await patch(tokenA, created.id, { name: 'Inativa editada' }).expect(200))
      .body as UnitResponse;
    expect(edited).toMatchObject({ status: 'inactive', inactivatedAt: first.inactivatedAt });
    // Nenhuma rota apaga a linha.
    await expect(rowOf(created.id)).resolves.not.toBeNull();
  });

  it('duas inativações concorrentes => ambas 200 com o mesmo inactivatedAt', async () => {
    const created = await createUnit(tokenA, { name: 'Concorrente' });
    tick();
    const [x, y] = await Promise.all([
      inactivate(tokenA, created.id),
      inactivate(tokenA, created.id),
    ]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect((x.body as UnitResponse).inactivatedAt).not.toBeNull();
    expect((x.body as UnitResponse).inactivatedAt).toBe((y.body as UnitResponse).inactivatedAt);
  });

  it('inactivate sem corpo e sem Content-Type => 200', async () => {
    const created = await createUnit(tokenA, { name: 'Sem corpo' });
    await auth(request(server()).post(`/v1/units/${created.id}/inactivate`), tokenA).expect(200);
  });
});

describe('AC1 — listagem e paginação (C1)', () => {
  let tenant: SeededTenant;
  let token: string;
  let ids: string[];
  let inactiveIds: string[];

  beforeAll(async () => {
    tenant = await h.createTenant('units-list');
    token = (await signTenantAdminToken(jwks, tenant.id, { scopes: ['units:read', 'units:write'] }))
      .token;
    ids = [];
    for (let i = 0; i < 7; i += 1)
      ids.push((await createUnit(token, { name: `U${String(i)}` })).id);
    inactiveIds = [ids[1] ?? '', ids[4] ?? ''];
    for (const id of inactiveIds) await inactivate(token, id).expect(200);
  });

  it('sem status traz ativas e inativas em ordem id ASC; página vazia de tenant sem unidades', async () => {
    const page = (await list(token).expect(200)).body as Page;
    expect(page.data.map((u) => u.id)).toEqual([...ids].sort());
    expect(page.nextCursor).toBeNull();
    for (const unit of page.data) expect(Object.keys(unit).sort()).toEqual(UNIT_KEYS);
    const empty = await h.createTenant('units-empty');
    const emptyToken = (await signTenantAdminToken(jwks, empty.id, { scopes: ['units:read'] }))
      .token;
    expect((await list(emptyToken).expect(200)).body).toEqual({ data: [], nextCursor: null });
  });

  it('percorre todas as páginas com limit baixo, sem repetir nem perder', async () => {
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    do {
      const query: Record<string, string> = { limit: '3' };
      if (cursor !== null) query.cursor = cursor;
      const page = (await list(token, query).expect(200)).body as Page;
      sizes.push(page.data.length);
      seen.push(...page.data.map((u) => u.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(sizes).toEqual([3, 3, 1]);
    expect(seen).toEqual([...ids].sort());
  });

  it('filtro status=active / status=inactive', async () => {
    const active = (await list(token, { status: 'active' }).expect(200)).body as Page;
    expect(active.data.map((u) => u.id)).toEqual(
      ids.filter((id) => !inactiveIds.includes(id)).sort(),
    );
    const inactive = (await list(token, { status: 'inactive', limit: '1' }).expect(200))
      .body as Page;
    expect(inactive.data.map((u) => u.id)).toEqual([[...inactiveIds].sort()[0]]);
    const rest = (
      await list(token, { status: 'inactive', cursor: inactive.nextCursor ?? '' }).expect(200)
    ).body as Page;
    expect(rest).toEqual({
      data: [expect.objectContaining({ status: 'inactive' })],
      nextCursor: null,
    });
  });

  it('limit padrão 50 e máximo 200 aceitos', async () => {
    await list(token, { limit: '200' }).expect(200);
    await list(token, { limit: '1' }).expect(200);
  });
});

describe('AC3 — entradas inválidas', () => {
  let unit: UnitResponse;

  beforeAll(async () => {
    unit = await createUnit(tokenA, { name: 'Alvo de validação' });
  });

  it.each([
    [{}, ['name:required']],
    [{ name: null }, ['name:required']],
    [{ name: '   ' }, ['name:length']],
    [{ name: 'x'.repeat(201) }, ['name:length']],
    [{ name: 'a\u0000b' }, ['name:controlCharacters']],
    [{ name: 'a\u0085b' }, ['name:controlCharacters']],
    [{ name: 'a\ud800b' }, ['name:wellFormed']],
    [{ name: 42 }, ['name:string']],
    [{ name: 'ok', externalId: '  ' }, ['externalId:length']],
    [{ name: 'ok', externalId: 'x'.repeat(101) }, ['externalId:length']],
    [{ name: 'ok', externalId: 'a\tb' }, ['externalId:controlCharacters']],
    [{ name: 'ok', externalId: 7 }, ['externalId:string']],
    [{ name: 'ok', tenantId: randomUUID() }, ['tenantId:whitelistValidation']],
    [{ name: 'ok', id: randomUUID() }, ['id:whitelistValidation']],
    [{ name: 'ok', status: 'inactive' }, ['status:whitelistValidation']],
    [{ name: 'ok', inactivatedAt: null }, ['inactivatedAt:whitelistValidation']],
  ])('POST %j => 422 %j', async (body, expected) => {
    const problem = expectProblem(await post(tokenA, body), 422, 'VALIDATION_FAILED');
    expect(fieldCodes(problem)).toEqual(expected);
    for (const error of problem.errors ?? []) {
      expect(error.message).not.toContain('xxxxxxxxxx');
      expect(error.message.length).toBeGreaterThan(0);
    }
  });

  it.each([
    [{}, ['body:minProperties']],
    [{ name: null }, ['name:required']],
    [{ name: '' }, ['name:length']],
    [{ externalId: '' }, ['externalId:length']],
    [{ status: 'inactive' }, ['status:whitelistValidation']],
    [{ tenantId: randomUUID() }, ['tenantId:whitelistValidation']],
    [{ createdAt: '2020-01-01T00:00:00Z' }, ['createdAt:whitelistValidation']],
    [{ updatedAt: '2020-01-01T00:00:00Z' }, ['updatedAt:whitelistValidation']],
    [{ id: randomUUID() }, ['id:whitelistValidation']],
  ])('PATCH %j => 422 %j', async (body, expected) => {
    const problem = expectProblem(await patch(tokenA, unit.id, body), 422, 'VALIDATION_FAILED');
    expect(fieldCodes(problem)).toEqual(expected);
  });

  it('PATCH sem corpo JSON (Content-Type texto) => 422 minProperties', async () => {
    const response = await auth(request(server()).patch(`/v1/units/${unit.id}`), tokenA)
      .set('Content-Type', 'text/plain')
      .send('name=x');
    expect(fieldCodes(expectProblem(response, 422, 'VALIDATION_FAILED'))).toEqual([
      'body:minProperties',
    ]);
  });

  it('inactivate com corpo não vazio => 422', async () => {
    const problem = expectProblem(
      await inactivate(tokenA, unit.id, { reason: 'x' }),
      422,
      'VALIDATION_FAILED',
    );
    expect(fieldCodes(problem)).toEqual(['reason:whitelistValidation']);
    expect((await getOne(tokenA, unit.id).expect(200)).body).toMatchObject({ status: 'active' });
  });

  it('JSON malformado => 400 BAD_REQUEST', async () => {
    const response = await auth(request(server()).post('/v1/units'), tokenA)
      .set('Content-Type', 'application/json')
      .send('{"name": ');
    // O body-parser do Express recusa antes do middleware de requestId/CLS e dos guards
    // (comportamento da plataforma desde a 1.3a): sem identidade, sem requestId e sem registro.
    expect(response.status).toBe(400);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.body).toMatchObject({ status: 400, code: 'BAD_REQUEST' });
    expect(JSON.stringify(response.body)).not.toContain('"name": ');
  });

  it.each([
    ['get', (id: string) => getOne(tokenA, id)],
    ['patch', (id: string) => patch(tokenA, id, { name: 'x' })],
    ['inactivate', (id: string) => inactivate(tokenA, id)],
  ])(':id não UUID (%s) => 422 uuid, registrado com resource_id NULL', async (_label, call) => {
    const response = await call('nao-uuid');
    const problem = expectProblem(response, 422, 'VALIDATION_FAILED');
    expect(problem.errors).toEqual([{ field: 'id', code: 'uuid', message: 'id deve ser um UUID' }]);
    const records = await recordsOf(response.headers['x-request-id'] as string);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ statusCode: 422, resourceId: null, resourceType: 'units' });
  });

  it.each([
    ['/v1/units?status=deleted', ['status:enum']],
    ['/v1/units?status=active&status=inactive', ['status:notString']],
    ['/v1/units?limit=0', ['limit:range']],
    ['/v1/units?limit=201', ['limit:range']],
    ['/v1/units?limit=abc', ['limit:range']],
    ['/v1/units?cursor=adulterado', ['cursor:invalidCursor']],
    ['/v1/units?__proto__=x', ['__proto__:unknownParameter']],
    ['/v1/units?constructor=x', ['constructor:unknownParameter']],
    [
      '/v1/units?status=deleted&limit=0&cursor=x',
      ['status:enum', 'limit:range', 'cursor:invalidCursor'],
    ],
  ])('%s => 422 %j (um único 422)', async (url, expected) => {
    const response = await auth(request(server()).get(url), tokenA);
    expect(fieldCodes(expectProblem(response, 422, 'VALIDATION_FAILED'))).toEqual(expected);
  });

  it.each([
    ['/v1/units?tenantId=x', ['tenantId']],
    ['/v1/units?foo=1', ['foo']],
    // `a[b]`: o parser de query do Express pode aninhar (campo `a`) ou não (`a[b]`).
    ['/v1/units?a[b]=1', ['a', 'a[b]']],
  ])(
    '%s (chave desconhecida visível) => 422 unknownParameter (pipe normalizado; ADR-013, C1)',
    async (url, fields) => {
      const response = await auth(request(server()).get(url), tokenA);
      const problem = expectProblem(response, 422, 'VALIDATION_FAILED');
      expect(problem.errors?.length).toBe(1);
      const [error] = problem.errors ?? [];
      expect(fields).toContain(error?.field);
      expect(error).toMatchObject({ code: 'unknownParameter', message: 'parâmetro desconhecido' });
    },
  );

  it('externalId repetido no tenant => 409 CONFLICT com errors[externalId/unique], sem ecoar', async () => {
    const externalId = `DUP-${randomUUID()}`;
    await createUnit(tokenA, { name: 'Primeira', externalId });
    const problem = expectProblem(
      await post(tokenA, { name: 'Segunda', externalId: ` ${externalId} ` }),
      409,
      'CONFLICT',
    );
    expect(problem.errors).toEqual([
      {
        field: 'externalId',
        code: 'unique',
        message: 'o valor de externalId já está em uso neste tenant',
      },
    ]);
    expect(JSON.stringify(problem)).not.toContain(externalId);
    // PATCH para um externalId em uso => 409 (traduzido depois da transação).
    const other = await createUnit(tokenA, { name: 'Outra' });
    expectProblem(await patch(tokenA, other.id, { externalId }), 409, 'CONFLICT');
    // Inativa continua reservando o externalId (OQ-42).
    const reserved = await createUnit(tokenA, { name: 'Reserva', externalId: `R-${externalId}` });
    await inactivate(tokenA, reserved.id).expect(200);
    expectProblem(
      await post(tokenA, { name: 'x', externalId: `R-${externalId}` }),
      409,
      'CONFLICT',
    );
  });

  it('externalId é sensível a maiúsculas e o mesmo externalId é aceito em outro tenant', async () => {
    const externalId = `CASE-${randomUUID()}`;
    await createUnit(tokenA, { name: 'A', externalId });
    await createUnit(tokenA, { name: 'a', externalId: externalId.toLowerCase() });
    await createUnit(tokenB, { name: 'B', externalId });
  });

  it('corrida: duas criações simultâneas com o mesmo externalId => um 201 e um 409 (sem 500)', async () => {
    for (let round = 0; round < 3; round += 1) {
      const externalId = `RACE-${randomUUID()}`;
      const responses = await Promise.all([
        post(tokenA, { name: 'R1', externalId }),
        post(tokenA, { name: 'R2', externalId }),
      ]);
      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    }
  });

  it('header X-Tenant-Id é ignorado: o tenant vem só do token', async () => {
    const response = await post(tokenA, { name: 'Header' }).set('X-Tenant-Id', b.id).expect(201);
    const stored = await rowOf((response.body as UnitResponse).id);
    expect(stored?.tenantId).toBe(a.id);
  });
});

describe('AC4 — isolamento HTTP entre tenants (ADR-001 A7)', () => {
  let unitA: UnitResponse;
  let unitB: UnitResponse;

  beforeAll(async () => {
    unitA = await createUnit(tokenA, { name: 'Só de A', externalId: `ISO-${randomUUID()}` });
    unitB = await createUnit(tokenB, { name: 'Só de B', externalId: `ISO-${randomUUID()}` });
  });

  const allIds = async (token: string): Promise<string[]> => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const query: Record<string, string> = { limit: '200' };
      if (cursor !== null) query.cursor = cursor;
      const page = (await list(token, query).expect(200)).body as Page;
      ids.push(...page.data.map((u) => u.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    return ids;
  };

  it('a listagem de A nunca contém unidade de B, e vice-versa', async () => {
    const idsA = await allIds(tokenA);
    const idsB = await allIds(tokenB);
    expect(idsA).toContain(unitA.id);
    expect(idsA).not.toContain(unitB.id);
    expect(idsB).toContain(unitB.id);
    expect(idsB).not.toContain(unitA.id);
  });

  it('GET, PATCH e inactivate de B com token de A => 404 idêntico ao inexistente; B intacto', async () => {
    const before = await rowOf(unitB.id);
    const missing = randomUUID();
    const calls: [string, (id: string) => request.Test][] = [
      ['get', (id) => getOne(tokenA, id)],
      ['patch', (id) => patch(tokenA, id, { name: 'invadido', externalId: null })],
      ['inactivate', (id) => inactivate(tokenA, id)],
    ];
    for (const [label, call] of calls) {
      const foreign = expectProblem(await call(unitB.id), 404, 'RESOURCE_NOT_FOUND');
      const absent = expectProblem(await call(missing), 404, 'RESOURCE_NOT_FOUND');
      const strip = ({ requestId: _r, instance: _i, ...rest }: Problem) => rest;
      expect(strip(foreign), label).toEqual(strip(absent));
      expect(foreign.detail).toBe('recurso não encontrado');
      expect(JSON.stringify(foreign)).not.toContain('Só de B');
    }
    await expect(rowOf(unitB.id)).resolves.toEqual(before);
  });

  it('cursor fabricado com id de B não revela B', async () => {
    const page = (await list(tokenA, { cursor: encodeCursor(unitB.id) }).expect(200)).body as Page;
    expect(page.data.map((u) => u.id)).not.toContain(unitB.id);
    expect(page.data.every((u) => u.id > unitB.id)).toBe(true);
  });

  it('externalId de B não gera 409 em A (sem oráculo de existência)', async () => {
    await post(tokenA, { name: 'Mesmo código de B', externalId: unitB.externalId }).expect(201);
  });
});

describe('AC2 — autenticação e scopes (C9)', () => {
  let readOnly: string;
  let writeOnly: string;
  let unit: UnitResponse;

  beforeAll(async () => {
    readOnly = await integrationToken(a.id, ['units:read']);
    writeOnly = await integrationToken(a.id, ['units:write']);
    unit = await createUnit(tokenA, { name: 'Scopes' });
  });

  it('sem token => 401 em todas as rotas', async () => {
    const id = unit.id;
    for (const test of [
      request(server()).post('/v1/units').send({ name: 'x' }),
      request(server()).get('/v1/units'),
      request(server()).get(`/v1/units/${id}`),
      request(server()).patch(`/v1/units/${id}`).send({ name: 'x' }),
      request(server()).post(`/v1/units/${id}/inactivate`),
    ]) {
      expectProblem(await test, 401, 'UNAUTHENTICATED');
    }
  });

  it('units:read em rota de escrita => 403 INSUFFICIENT_SCOPE, registrado', async () => {
    for (const test of [
      post(readOnly, { name: 'x' }),
      patch(readOnly, unit.id, { name: 'x' }),
      inactivate(readOnly, unit.id),
    ]) {
      const response = await test;
      expectProblem(response, 403, 'INSUFFICIENT_SCOPE');
      const records = await recordsOf(response.headers['x-request-id'] as string);
      expect(records.map((r) => r.statusCode)).toEqual([403]);
    }
    expect((await getOne(tokenA, unit.id).expect(200)).body).toMatchObject({ status: 'active' });
  });

  it('units:write em GET => 403 (sem implicação entre scopes)', async () => {
    expectProblem(await list(writeOnly), 403, 'INSUFFICIENT_SCOPE');
    expectProblem(await getOne(writeOnly, unit.id), 403, 'INSUFFICIENT_SCOPE');
  });

  it('só units:write recebe o recurso no corpo de POST, PATCH e inactivate', async () => {
    const created = (await post(writeOnly, { name: 'Escrita' }).expect(201)).body as UnitResponse;
    expect(created.name).toBe('Escrita');
    const updated = (await patch(writeOnly, created.id, { name: 'Escrita 2' }).expect(200))
      .body as UnitResponse;
    expect(updated.name).toBe('Escrita 2');
    const inactive = (await inactivate(writeOnly, created.id).expect(200)).body as UnitResponse;
    expect(inactive.status).toBe('inactive');
  });
});

describe('AC2 — log de acesso: 1 registro por chamada (ADR-007 Adendo A, L4)', () => {
  it('cada rota gera exatamente um registro com resource_type, resource_id, action e status reais', async () => {
    const created = await post(tokenA, {
      name: 'Logada',
      externalId: `LOG-${randomUUID()}`,
    }).expect(201);
    const id = (created.body as UnitResponse).id;
    const calls: [request.Response, Record<string, unknown>][] = [
      [
        created,
        { method: 'POST', route: '/v1/units', action: 'create', resourceId: null, statusCode: 201 },
      ],
      [
        await list(tokenA, { status: 'active', limit: '5' }).expect(200),
        { method: 'GET', route: '/v1/units', action: 'read', resourceId: null, statusCode: 200 },
      ],
      [
        await getOne(tokenA, id).expect(200),
        { method: 'GET', route: '/v1/units/:id', action: 'read', resourceId: id, statusCode: 200 },
      ],
      [
        await patch(tokenA, id, { name: 'Logada 2' }).expect(200),
        {
          method: 'PATCH',
          route: '/v1/units/:id',
          action: 'update',
          resourceId: id,
          statusCode: 200,
        },
      ],
      [
        await inactivate(tokenA, id).expect(200),
        {
          method: 'POST',
          route: '/v1/units/:id/inactivate',
          action: 'update',
          resourceId: id,
          statusCode: 200,
        },
      ],
      [
        await getOne(tokenA, randomUUID()).expect(404),
        { route: '/v1/units/:id', action: 'read', statusCode: 404 },
      ],
      [
        await post(tokenA, { name: '' }).expect(422),
        { route: '/v1/units', action: 'create', resourceId: null, statusCode: 422 },
      ],
    ];
    for (const [response, expected] of calls) {
      const records = await recordsOf(response.headers['x-request-id'] as string);
      expect(records, JSON.stringify(expected)).toHaveLength(1);
      const [record] = records;
      expect(record).toMatchObject({ tenantId: a.id, resourceType: 'units', ...expected });
      // Nem query string nem corpo no registro.
      expect(record?.route).not.toContain('?');
      expect(JSON.stringify(record)).not.toContain('Logada');
    }
  });
});

describe('Task 3.1 — UnitsService.findById dentro de um tenantTx aberto (ADR-013 Adendo A, E5)', () => {
  it('lê na transação do chamador, sem TenantTxClientMisuseError, inclusive linha ainda não confirmada', async () => {
    const service = app.get(UnitsService);
    const tenantPrisma = app.get(TenantPrismaService);
    const ctx = app.get(RequestContext);
    const existing = await createUnit(tokenA, { name: 'Lida na transação' });
    const foreign = await createUnit(tokenB, { name: 'De B' });

    const result = await ctx.runInTenant(a.id, () =>
      tenantPrisma.tenantTx(async (tx) => {
        const found = await service.findById(existing.id);
        // Linha criada nesta transação: só é visível a quem lê nela (ainda sem COMMIT).
        const fresh = await tx.unit.create({
          data: { name: 'Criada na transação', createdAt: new Date(), updatedAt: new Date() },
          select: { id: true },
        });
        const sameTx = await service.findById(fresh.id);
        const otherTenant = await service.findById(foreign.id);
        return { found, sameTx, otherTenant };
      }),
    );
    expect(result.found).toEqual(existing);
    expect(result.sameTx).toMatchObject({ name: 'Criada na transação', status: 'active' });
    expect(result.otherTenant).toBeNull();
    // Fora de transação, abre a própria.
    await expect(ctx.runInTenant(a.id, () => service.findById(existing.id))).resolves.toEqual(
      existing,
    );
  });
});

describe('Task 5.5 — banco: privilégios de pontocerto_app em app.units (C7)', () => {
  let unitA: UnitResponse;
  let unitB: UnitResponse;

  beforeAll(async () => {
    unitA = await createUnit(tokenA, { name: 'Privilégios A' });
    unitB = await createUnit(tokenB, { name: 'Privilégios B' });
  });

  /** SQL cru como pontocerto_app no contexto de A (transação com set_config). */
  const asAppInA = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    h.app.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${a.id}, true)`;
      return fn(tx);
    });

  type Statement = (tx: Prisma.TransactionClient) => Promise<number>;
  it.each<[string, Statement]>([
    ['DELETE', (tx) => tx.$executeRaw`DELETE FROM app.units`],
    ['TRUNCATE', (tx) => tx.$executeRaw`TRUNCATE app.units`],
    ['UPDATE id', (tx) => tx.$executeRaw`UPDATE app.units SET id = gen_random_uuid()`],
    ['UPDATE tenant_id', (tx) => tx.$executeRaw`UPDATE app.units SET tenant_id = tenant_id`],
    ['UPDATE created_at', (tx) => tx.$executeRaw`UPDATE app.units SET created_at = now()`],
  ])('%s => permission denied', async (_label, statement) => {
    await expect(asAppInA(statement)).rejects.toThrow(/permission denied/i);
    await expect(rowOf(unitA.id)).resolves.not.toBeNull();
  });

  it('no contexto de A, SQL cru não lê nem altera linha de B', async () => {
    const seen = await asAppInA(
      (tx) =>
        tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.units WHERE id = ${unitB.id}::uuid`,
    );
    expect(seen).toEqual([]);
    const changed = await asAppInA(
      (tx) => tx.$executeRaw`UPDATE app.units SET name = 'invadido' WHERE id = ${unitB.id}::uuid`,
    );
    expect(changed).toBe(0);
    await expect(rowOf(unitB.id)).resolves.toMatchObject({ name: 'Privilégios B' });
    const own = await asAppInA(
      (tx) => tx.$executeRaw`UPDATE app.units SET name = 'renomeada' WHERE id = ${unitA.id}::uuid`,
    );
    expect(own).toBe(1);
  });
});

describe('AC2 — rate limit nas rotas de unidades (Story 1.5)', () => {
  let limited: NestExpressApplication;

  beforeAll(async () => {
    limited = await bootIsolationApp(h, jwks, {
      clock,
      env: { RATE_LIMIT_TOKEN_PER_MIN: '3', RATE_LIMIT_TENANT_PER_MIN: '1000' },
    });
  });

  afterAll(async () => {
    await limited?.close();
  });

  beforeEach(async () => {
    await h.flushValkey();
  });

  const listOn = (token: string): request.Test =>
    request(limited.getHttpServer()).get('/v1/units').set('Authorization', `Bearer ${token}`);

  it('exceder o limite por token em GET /v1/units => 429 com Retry-After, sem registro de acesso', async () => {
    const tenant = await h.createTenant('units-rl');
    const client = await createIntegrationClient(h, tenant.id, ['units:read']);
    const token = await issueAccessToken(limited, client);
    for (let i = 0; i < 3; i += 1) await listOn(token).expect(200);
    const refused = await listOn(token);
    expectProblem(refused, 429, 'RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    await expect(recordsOf(refused.headers['x-request-id'] as string)).resolves.toEqual([]);
  });

  it('ordem dos guards: token sem units:read estoura com 429, não 403 (ScopesGuard não consumido)', async () => {
    const tenant = await h.createTenant('units-rl-order');
    const client = await createIntegrationClient(h, tenant.id, ['units:write']);
    const token = await issueAccessToken(limited, client);
    for (let i = 0; i < 3; i += 1) expectProblem(await listOn(token), 403, 'INSUFFICIENT_SCOPE');
    const refused = await listOn(token);
    expectProblem(refused, 429, 'RATE_LIMITED');
    await expect(recordsOf(refused.headers['x-request-id'] as string)).resolves.toEqual([]);
  });
});

describe('QA REL-001 da 1.6 — lock, depois relógio, depois escrita (Story 1.7)', () => {
  let racing: NestExpressApplication;
  /** Relógio que avança 1 ms a cada leitura: sem o lock, a corrida faria o updatedAt recuar. */
  let autoMs = Date.now();
  const autoClock: Clock = {
    now: () => {
      autoMs += 1;
      return new Date(autoMs);
    },
  };

  beforeAll(async () => {
    racing = await bootIsolationApp(h, jwks, { clock: autoClock });
  });

  afterAll(async () => {
    await racing?.close();
  });

  const on = (test: (srv: ReturnType<NestExpressApplication['getHttpServer']>) => request.Test) =>
    auth(test(racing.getHttpServer()), tokenA);

  it('PATCH × inactivate em paralelo (20 rodadas): updatedAt final >= inactivatedAt e GETs nunca veem updatedAt recuar', async () => {
    for (let round = 0; round < 20; round += 1) {
      const created = (
        await on((srv) => request(srv).post('/v1/units'))
          .send({ name: `Rodada ${String(round)}` })
          .expect(201)
      ).body as UnitResponse;
      let done = false;
      const observed: number[] = [];
      const poll = (async () => {
        while (!done) {
          const response = await on((srv) => request(srv).get(`/v1/units/${created.id}`)).expect(
            200,
          );
          observed.push(Date.parse((response.body as UnitResponse).updatedAt));
        }
      })();
      const [patched, inactivated] = await Promise.all([
        on((srv) => request(srv).patch(`/v1/units/${created.id}`)).send({
          name: `Rodada ${String(round)} editada`,
        }),
        on((srv) => request(srv).post(`/v1/units/${created.id}/inactivate`)),
      ]);
      done = true;
      await poll;
      expect([patched.status, inactivated.status]).toEqual([200, 200]);
      const final = (await on((srv) => request(srv).get(`/v1/units/${created.id}`)).expect(200))
        .body as UnitResponse;
      expect(final.status).toBe('inactive');
      expect(Date.parse(final.updatedAt)).toBeGreaterThanOrEqual(
        Date.parse(final.inactivatedAt ?? ''),
      );
      observed.push(Date.parse(final.updatedAt));
      for (let i = 1; i < observed.length; i += 1) {
        expect(observed[i]).toBeGreaterThanOrEqual(observed[i - 1] ?? 0);
      }
    }
  });
});

describe('QA SEC-002 da 1.6 — chaves proibidas no corpo (Story 1.7)', () => {
  it('{"__proto__":{}}, {"constructor":1} e aninhado => 422 whitelistValidation e nada gravado', async () => {
    const before = await h.migrator.unit.count({ where: { tenantId: a.id } });
    for (const [raw, field] of [
      ['{"name":"ok","__proto__":{}}', '__proto__'],
      ['{"name":"ok","constructor":1}', 'constructor'],
      ['{"name":"ok","x":{"__proto__":{"polluted":true}}}', 'x.__proto__'],
    ] as const) {
      const response = await auth(request(server()).post('/v1/units'), tokenA)
        .set('Content-Type', 'application/json')
        .send(raw);
      const problem = expectProblem(response, 422, 'VALIDATION_FAILED');
      expect(problem.errors).toEqual([
        { field, code: 'whitelistValidation', message: 'propriedade não permitida no corpo' },
      ]);
    }
    await expect(h.migrator.unit.count({ where: { tenantId: a.id } })).resolves.toBe(before);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('nome só com caractere invisível ou com controle bidirecional => 422 safeText (QA C3)', async () => {
    const zeroWidth = String.fromCodePoint(0x200b);
    const override = String.fromCodePoint(0x202e);
    for (const name of [zeroWidth, `Ana${override}evil`]) {
      const problem = expectProblem(await post(tokenA, { name }), 422, 'VALIDATION_FAILED');
      expect(fieldCodes(problem)).toEqual(['name:safeText']);
    }
  });
});
