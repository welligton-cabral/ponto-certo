import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmployeeResponse } from '../../src/modules/employees/dto/employee.response.js';
import { EmployeesRepository } from '../../src/modules/employees/employees.repository.js';
import { EmployeesService } from '../../src/modules/employees/employees.service.js';
import type { UnitResponse } from '../../src/modules/units/dto/unit.response.js';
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
 * `/v1/employees` contra PostgreSQL e Valkey reais (Story 1.7 AC1–AC4; ADR-013 C1–C13 e Adendo
 * A, E1–E9; ADR-001 Adendo A, A7). Operações, desligamento (com as colunas que a 1.13 lê),
 * validação, 409 pela constraint, `EMPLOYEE_UNIT_INVALID` idêntico, 404 idêntico entre tenants,
 * scopes, 1 registro de acesso por chamada, rate limit, dado pessoal fora do log técnico,
 * privilégios e CHECKs de `pontocerto_app`, e o lock das escritas (QA REL-001 da 1.6). Tokens de
 * integração emitidos pelo `oidc-provider` real; token de admin assinado pelo JWKS de teste.
 * `Clock` controlado: os instantes do recurso vêm dele (C8).
 */

const EMPLOYEE_KEYS = [
  'admissionDate',
  'createdAt',
  'externalId',
  'fullName',
  'id',
  'inactivatedAt',
  'status',
  'terminationDate',
  'unitId',
  'updatedAt',
].sort();

const ALL_SCOPES: readonly Scope[] = [
  'employees:read',
  'employees:write',
  'units:read',
  'units:write',
];

interface Page {
  data: EmployeeResponse[];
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
let unitA: string;
let unitB: string;

const server = () => app.getHttpServer();
const auth = (test: request.Test, token: string): request.Test =>
  test.set('Authorization', `Bearer ${token}`);
const post = (token: string, body?: unknown, on = server()): request.Test => {
  const test = auth(request(on).post('/v1/employees'), token);
  return body === undefined ? test : test.send(body as object);
};
const getOne = (token: string, id: string, on = server()): request.Test =>
  auth(request(on).get(`/v1/employees/${id}`), token);
const list = (token: string, query: Record<string, string> = {}): request.Test =>
  auth(request(server()).get('/v1/employees').query(query), token);
const patch = (token: string, id: string, body: unknown, on = server()): request.Test =>
  auth(request(on).patch(`/v1/employees/${id}`), token).send(body as object);
const inactivate = (token: string, id: string, body?: unknown, on = server()): request.Test => {
  const test = auth(request(on).post(`/v1/employees/${id}/inactivate`), token);
  return body === undefined ? test : test.send(body as object);
};
const putTermination = (token: string, id: string, body: unknown, on = server()): request.Test =>
  auth(request(on).put(`/v1/employees/${id}/termination`), token).send(body as object);
const deleteTermination = (token: string, id: string, on = server()): request.Test =>
  auth(request(on).delete(`/v1/employees/${id}/termination`), token);

const recordsOf = (requestId: string) => h.migrator.accessLog.findMany({ where: { requestId } });
const rowOf = (id: string) => h.migrator.employee.findUnique({ where: { id } });

/** Token emitido pelo `oidc-provider` para um cliente novo do tenant com os scopes dados. */
async function integrationToken(tenantId: string, scopes: readonly Scope[]): Promise<string> {
  const client = await createIntegrationClient(h, tenantId, scopes);
  return issueAccessToken(app, client);
}

async function createUnit(token: string, name = 'Unidade'): Promise<string> {
  const response = await auth(request(server()).post('/v1/units'), token)
    .send({ name })
    .expect(201);
  return (response.body as UnitResponse).id;
}

async function createEmployee(
  token: string,
  body: Record<string, unknown>,
): Promise<EmployeeResponse> {
  return (await post(token, body).expect(201)).body as EmployeeResponse;
}

function expectProblem(response: request.Response, status: number, code: string): Problem {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  const body = response.body as Problem;
  expect(body).toMatchObject({ status, code, requestId: response.headers['x-request-id'] });
  return body;
}

const fieldCodes = (problem: Problem): string[] =>
  (problem.errors ?? []).map((e) => `${e.field}:${e.code}`);

const stripVolatile = ({ requestId: _r, instance: _i, ...rest }: Problem) => rest;

beforeAll(async () => {
  h = await createIsolationHarness();
  jwks = generateTestJwks();
  app = await bootIsolationApp(h, jwks, { clock });
  a = await h.createTenant('employees-a');
  b = await h.createTenant('employees-b');
  tokenA = await integrationToken(a.id, ALL_SCOPES);
  tokenB = (await signTenantAdminToken(jwks, b.id, { scopes: [...ALL_SCOPES] })).token;
  unitA = await createUnit(tokenA, 'Matriz A');
  unitB = await createUnit(tokenB, 'Matriz B');
});

afterAll(async () => {
  await app?.close();
  await h?.close();
});

describe('AC1 — operações de OQ-08', () => {
  it('POST cria com e sem opcionais: 201, Location, contrato exato e instantes do Clock', async () => {
    const at = tick();
    const response = await post(tokenA, {
      unitId: unitA.toUpperCase(),
      fullName: '  Ana Souza  ',
      externalId: ' MAT-1 ',
      admissionDate: '2026-03-01',
    }).expect(201);
    const employee = response.body as EmployeeResponse;
    expect(Object.keys(employee).sort()).toEqual(EMPLOYEE_KEYS);
    expect(employee).toMatchObject({
      unitId: unitA,
      fullName: 'Ana Souza',
      externalId: 'MAT-1',
      admissionDate: '2026-03-01',
      terminationDate: null,
      status: 'active',
      inactivatedAt: null,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    });
    expect(employee.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(response.headers.location).toBe(`/v1/employees/${employee.id}`);

    const stored = await rowOf(employee.id);
    expect(stored).toMatchObject({
      tenantId: a.id,
      unitId: unitA,
      terminationDate: null,
      terminationRecordedAt: null,
    });
    // Ida e volta da data (E2): gravada à meia-noite UTC, lida igual.
    expect(stored?.admissionDate?.toISOString()).toBe('2026-03-01T00:00:00.000Z');

    const plain = await createEmployee(tokenA, { unitId: unitA, fullName: 'Sem opcionais' });
    expect(plain).toMatchObject({ externalId: null, admissionDate: null });
    // null em opcional do POST equivale a ausente (C4, nota da 1.6).
    const nulls = await createEmployee(tokenA, {
      unitId: unitA,
      fullName: 'Com nulos',
      externalId: null,
      admissionDate: null,
    });
    expect(nulls).toMatchObject({ externalId: null, admissionDate: null });
  });

  it('GET por id devolve o recurso (id em maiúsculas é normalizado)', async () => {
    const created = await createEmployee(tokenA, { unitId: unitA, fullName: 'Consulta' });
    expect((await getOne(tokenA, created.id).expect(200)).body).toEqual(created);
    expect((await getOne(tokenA, created.id.toUpperCase()).expect(200)).body).toEqual(created);
  });

  it('PATCH atualiza, limpa externalId/admissionDate com null, transfere de unidade e persiste', async () => {
    const other = await createUnit(tokenA, 'Filial');
    const created = await createEmployee(tokenA, {
      unitId: unitA,
      fullName: 'Antes',
      externalId: `P-${randomUUID()}`,
      admissionDate: '2025-01-02',
    });
    const at = tick();
    const updated = (
      await patch(tokenA, created.id, {
        fullName: ' Depois ',
        externalId: 'NOVO-1',
        unitId: other,
      }).expect(200)
    ).body as EmployeeResponse;
    expect(updated).toMatchObject({
      fullName: 'Depois',
      externalId: 'NOVO-1',
      unitId: other,
      createdAt: created.createdAt,
      updatedAt: at.toISOString(),
    });
    const cleared = (
      await patch(tokenA, created.id, { externalId: null, admissionDate: null }).expect(200)
    ).body as EmployeeResponse;
    expect(cleared).toMatchObject({ externalId: null, admissionDate: null });
    expect((await getOne(tokenA, created.id).expect(200)).body).toEqual(cleared);
  });

  it('PATCH idêntico ao estado atual => 200 sem escrita (updatedAt intacto, sem 409)', async () => {
    const externalId = `SAME-${randomUUID()}`;
    const created = await createEmployee(tokenA, {
      unitId: unitA,
      fullName: 'Igual',
      externalId,
      admissionDate: '2026-01-01',
    });
    tick();
    const same = await patch(tokenA, created.id, {
      unitId: unitA,
      fullName: 'Igual',
      externalId,
      admissionDate: '2026-01-01',
    }).expect(200);
    expect(same.body).toEqual(created);
    expect((await rowOf(created.id))?.updatedAt.toISOString()).toBe(created.updatedAt);
  });

  it('inactivate: status, inactivatedAt e updatedAt do Clock; repetida => 200 inalterada; inativo editável', async () => {
    const created = await createEmployee(tokenA, { unitId: unitA, fullName: 'Inativar' });
    const at = tick();
    const first = (await inactivate(tokenA, created.id).expect(200)).body as EmployeeResponse;
    expect(first).toMatchObject({
      status: 'inactive',
      inactivatedAt: at.toISOString(),
      updatedAt: at.toISOString(),
      terminationDate: null,
    });
    tick();
    expect((await inactivate(tokenA, created.id).expect(200)).body).toEqual(first);
    const edited = (await patch(tokenA, created.id, { fullName: 'Inativo editado' }).expect(200))
      .body as EmployeeResponse;
    expect(edited).toMatchObject({ status: 'inactive', inactivatedAt: first.inactivatedAt });
    // Sem rota de reativação nem de exclusão (OQ-56, OQ-08): a linha continua.
    expectProblem(
      await auth(request(server()).post(`/v1/employees/${created.id}/reactivate`), tokenA),
      404,
      'RESOURCE_NOT_FOUND',
    );
    expectProblem(
      await auth(request(server()).delete(`/v1/employees/${created.id}`), tokenA),
      404,
      'RESOURCE_NOT_FOUND',
    );
    await expect(rowOf(created.id)).resolves.toMatchObject({ status: 'inactive' });
  });

  it('duas inativações concorrentes => ambas 200 com o mesmo inactivatedAt', async () => {
    const created = await createEmployee(tokenA, { unitId: unitA, fullName: 'Concorrente' });
    tick();
    const [x, y] = await Promise.all([
      inactivate(tokenA, created.id),
      inactivate(tokenA, created.id),
    ]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect((x.body as EmployeeResponse).inactivatedAt).not.toBeNull();
    expect((x.body as EmployeeResponse).inactivatedAt).toBe(
      (y.body as EmployeeResponse).inactivatedAt,
    );
  });

  it('homônimos são aceitos (OQ-58)', async () => {
    const x = await createEmployee(tokenA, { unitId: unitA, fullName: 'Maria Silva' });
    const y = await createEmployee(tokenA, { unitId: unitA, fullName: 'Maria Silva' });
    expect(x.id).not.toBe(y.id);
  });
});

describe('AC1 — listagem, filtros e paginação (C1)', () => {
  let tenant: SeededTenant;
  let token: string;
  let ids: string[];
  let inactiveIds: string[];
  let unitX: string;
  let unitY: string;

  beforeAll(async () => {
    tenant = await h.createTenant('employees-list');
    token = (await signTenantAdminToken(jwks, tenant.id, { scopes: [...ALL_SCOPES] })).token;
    unitX = await createUnit(token, 'X');
    unitY = await createUnit(token, 'Y');
    ids = [];
    for (let i = 0; i < 7; i += 1) {
      const unitId = i % 2 === 0 ? unitX : unitY;
      ids.push((await createEmployee(token, { unitId, fullName: `E${String(i)}` })).id);
    }
    inactiveIds = [ids[1] ?? '', ids[4] ?? ''];
    for (const id of inactiveIds) await inactivate(token, id).expect(200);
  });

  it('sem status traz ativos e inativos em ordem id ASC; contrato exato em cada item', async () => {
    const page = (await list(token).expect(200)).body as Page;
    expect(page.data.map((e) => e.id)).toEqual([...ids].sort());
    expect(page.nextCursor).toBeNull();
    for (const employee of page.data) expect(Object.keys(employee).sort()).toEqual(EMPLOYEE_KEYS);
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
      seen.push(...page.data.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(sizes).toEqual([3, 3, 1]);
    expect(seen).toEqual([...ids].sort());
  });

  it('filtros status e unitId (combinados); unitId inexistente ou de outro tenant => página vazia', async () => {
    const active = (await list(token, { status: 'active' }).expect(200)).body as Page;
    expect(active.data.map((e) => e.id)).toEqual(
      ids.filter((id) => !inactiveIds.includes(id)).sort(),
    );
    const inX = (await list(token, { unitId: unitX }).expect(200)).body as Page;
    expect(inX.data.map((e) => e.id)).toEqual(ids.filter((_id, i) => i % 2 === 0).sort());
    const inactiveInY = (
      await list(token, { unitId: unitY.toUpperCase(), status: 'inactive' }).expect(200)
    ).body as Page;
    expect(inactiveInY.data.map((e) => e.id)).toEqual([...inactiveIds].sort());
    expect((await list(token, { unitId: randomUUID() }).expect(200)).body).toEqual({
      data: [],
      nextCursor: null,
    });
    expect((await list(token, { unitId: unitB }).expect(200)).body).toEqual({
      data: [],
      nextCursor: null,
    });
  });
});

describe('AC2 — desligamento (PUT/DELETE termination; E3, E9)', () => {
  /** `termination_date` e `termination_recorded_at` como a 1.13 lê (consulta direta). */
  const terminationColumns = async (id: string) => {
    const stored = await rowOf(id);
    return {
      terminationDate: stored?.terminationDate?.toISOString().slice(0, 10) ?? null,
      terminationRecordedAt: stored?.terminationRecordedAt?.toISOString() ?? null,
      updatedAt: stored?.updatedAt.toISOString(),
      status: stored?.status,
    };
  };

  it('PUT registra (persistido no banco com termination_recorded_at do Clock); mesma data => sem escrita; nova data substitui e renova', async () => {
    const created = await createEmployee(tokenA, {
      unitId: unitA,
      fullName: 'Desligar',
      admissionDate: '2024-05-10',
    });
    const at = tick();
    const set = (
      await putTermination(tokenA, created.id, { terminationDate: '2026-06-30' }).expect(200)
    ).body as EmployeeResponse;
    expect(Object.keys(set).sort()).toEqual(EMPLOYEE_KEYS);
    expect(set).toMatchObject({
      terminationDate: '2026-06-30',
      status: 'active',
      updatedAt: at.toISOString(),
    });
    expect((await getOne(tokenA, created.id).expect(200)).body).toEqual(set);
    await expect(terminationColumns(created.id)).resolves.toEqual({
      terminationDate: '2026-06-30',
      terminationRecordedAt: at.toISOString(),
      updatedAt: at.toISOString(),
      status: 'active',
    });

    tick();
    expect(
      (await putTermination(tokenA, created.id, { terminationDate: '2026-06-30' }).expect(200))
        .body,
    ).toEqual(set);
    await expect(terminationColumns(created.id)).resolves.toMatchObject({
      terminationRecordedAt: at.toISOString(),
      updatedAt: at.toISOString(),
    });

    const renewed = tick();
    // Data passada (retroativa) aceita; substitui e renova termination_recorded_at (E9).
    await putTermination(tokenA, created.id, { terminationDate: '2025-01-15' }).expect(200);
    await expect(terminationColumns(created.id)).resolves.toEqual({
      terminationDate: '2025-01-15',
      terminationRecordedAt: renewed.toISOString(),
      updatedAt: renewed.toISOString(),
      status: 'active',
    });
    // Data futura aceita (OQ-54).
    await putTermination(tokenA, created.id, { terminationDate: '2030-12-31' }).expect(200);
  });

  it('ordem das datas: PUT antes da admissão => 422 beforeAdmission; PATCH de admissão depois do desligamento => 422 afterTermination', async () => {
    const created = await createEmployee(tokenA, {
      unitId: unitA,
      fullName: 'Datas',
      admissionDate: '2026-02-01',
    });
    const before = expectProblem(
      await putTermination(tokenA, created.id, { terminationDate: '2026-01-31' }),
      422,
      'VALIDATION_FAILED',
    );
    expect(fieldCodes(before)).toEqual(['terminationDate:beforeAdmission']);
    await expect(terminationColumns(created.id)).resolves.toMatchObject({
      terminationDate: null,
      terminationRecordedAt: null,
    });
    // Mesma data da admissão é aceita.
    await putTermination(tokenA, created.id, { terminationDate: '2026-02-01' }).expect(200);
    const after = expectProblem(
      await patch(tokenA, created.id, { admissionDate: '2026-02-02' }),
      422,
      'VALIDATION_FAILED',
    );
    expect(fieldCodes(after)).toEqual(['admissionDate:afterTermination']);
    await patch(tokenA, created.id, { admissionDate: '2026-01-15' }).expect(200);
  });

  it('corrida PUT termination × PATCH admissionDate incompatíveis: no máximo uma grava, a outra 422, a linha respeita a ordem (E3)', async () => {
    for (let round = 0; round < 10; round += 1) {
      const created = await createEmployee(tokenA, {
        unitId: unitA,
        fullName: `Corrida ${String(round)}`,
        admissionDate: '2026-01-10',
      });
      const [put, patched] = await Promise.all([
        putTermination(tokenA, created.id, { terminationDate: '2026-03-01' }),
        patch(tokenA, created.id, { admissionDate: '2026-04-01' }),
      ]);
      const statuses = [put.status, patched.status].sort();
      expect(statuses).toEqual([200, 422]);
      const stored = await rowOf(created.id);
      const admission = stored?.admissionDate?.getTime() ?? 0;
      const termination = stored?.terminationDate?.getTime() ?? Number.POSITIVE_INFINITY;
      expect(termination).toBeGreaterThanOrEqual(admission);
    }
  });

  it.each([
    [{ terminationDate: '2026-02-30' }, ['terminationDate:date']],
    [{ terminationDate: '2026-11-25T00:00:00Z' }, ['terminationDate:date']],
    [{ terminationDate: null }, ['terminationDate:date']],
    [{}, ['terminationDate:date']],
    [{ terminationDate: '0000-01-01' }, ['terminationDate:date']],
    [{ terminationDate: '2026-01-01', reason: 'x' }, ['reason:whitelistValidation']],
  ])('PUT %j => 422 %j', async (body, expected) => {
    const created = await createEmployee(tokenA, { unitId: unitA, fullName: 'Inválida' });
    const problem = expectProblem(
      await putTermination(tokenA, created.id, body),
      422,
      'VALIDATION_FAILED',
    );
    expect(fieldCodes(problem)).toEqual(expected);
  });

  it('desligamento não muda status e inativação não muda terminationDate (OQ-53); desligado continua listável e editável', async () => {
    const created = await createEmployee(tokenA, { unitId: unitA, fullName: 'Independente' });
    await putTermination(tokenA, created.id, { terminationDate: '2026-05-01' }).expect(200);
    const inactive = (await inactivate(tokenA, created.id).expect(200)).body as EmployeeResponse;
    expect(inactive).toMatchObject({ status: 'inactive', terminationDate: '2026-05-01' });
    // PUT em colaborador inativo funciona e não reativa.
    const moved = (
      await putTermination(tokenA, created.id, { terminationDate: '2026-05-02' }).expect(200)
    ).body as EmployeeResponse;
    expect(moved).toMatchObject({ status: 'inactive', terminationDate: '2026-05-02' });
    await patch(tokenA, created.id, { fullName: 'Desligado editado' }).expect(200);
    const page = (await list(tokenA, { status: 'inactive', limit: '200' }).expect(200))
      .body as Page;
    expect(page.data.map((e) => e.id)).toContain(created.id);
  });

  it('DELETE remove (colunas NULL no banco); segundo DELETE => 200 sem escrita; não reativa', async () => {
    const created = await createEmployee(tokenA, { unitId: unitA, fullName: 'Reverter' });
    await putTermination(tokenA, created.id, { terminationDate: '2026-05-01' }).expect(200);
    await inactivate(tokenA, created.id).expect(200);
    const at = tick();
    const cleared = (await deleteTermination(tokenA, created.id).expect(200))
      .body as EmployeeResponse;
    expect(Object.keys(cleared).sort()).toEqual(EMPLOYEE_KEYS);
    expect(cleared).toMatchObject({
      terminationDate: null,
      status: 'inactive',
      updatedAt: at.toISOString(),
    });
    await expect(terminationColumns(created.id)).resolves.toMatchObject({
      terminationDate: null,
      terminationRecordedAt: null,
    });
    tick();
    expect((await deleteTermination(tokenA, created.id).expect(200)).body).toEqual(cleared);
    expect((await rowOf(created.id))?.updatedAt.toISOString()).toBe(at.toISOString());
  });

  it('terminationDate, status, inactivatedAt e terminationRecordedAt em POST/PATCH => 422 (E4)', async () => {
    const created = await createEmployee(tokenA, { unitId: unitA, fullName: 'Proibidos' });
    for (const field of ['terminationDate', 'status', 'inactivatedAt', 'terminationRecordedAt']) {
      const value = field === 'status' ? 'inactive' : '2026-01-01';
      const onPost = expectProblem(
        await post(tokenA, { unitId: unitA, fullName: 'x', [field]: value }),
        422,
        'VALIDATION_FAILED',
      );
      expect(fieldCodes(onPost)).toEqual([`${field}:whitelistValidation`]);
      const onPatch = expectProblem(
        await patch(tokenA, created.id, { [field]: value }),
        422,
        'VALIDATION_FAILED',
      );
      expect(fieldCodes(onPatch)).toEqual([`${field}:whitelistValidation`]);
    }
    await expect(rowOf(created.id)).resolves.toMatchObject({
      terminationDate: null,
      status: 'active',
    });
  });

  it('contrato com a 1.13: consulta de retenção devolve só o desligado vencido e fora do resfriamento', async () => {
    const tenant = await h.createTenant('employees-retention');
    const token = (await signTenantAdminToken(jwks, tenant.id, { scopes: [...ALL_SCOPES] })).token;
    const unit = await createUnit(token, 'Retenção');
    const recordedAt = tick();
    const terminated = await createEmployee(token, { unitId: unit, fullName: 'Desligado' });
    await putTermination(token, terminated.id, { terminationDate: '2026-01-31' }).expect(200);
    const active = await createEmployee(token, { unitId: unit, fullName: 'Ativo' });
    const reverted = await createEmployee(token, { unitId: unit, fullName: 'Revertido' });
    await putTermination(token, reverted.id, { terminationDate: '2026-01-31' }).expect(200);
    await deleteTermination(token, reverted.id).expect(200);
    const recent = await createEmployee(token, { unitId: unit, fullName: 'Recente' });
    const recentAt = tick(72 * 3600 * 1000);
    await putTermination(token, recent.id, { terminationDate: '2026-01-31' }).expect(200);

    /** Formato da consulta do job (carência 0; resfriamento 72 h; OQ-55), como pontocerto_app. */
    const due = (jobNow: Date, today: string): Promise<{ id: string }[]> =>
      h.app.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenant.id}, true)`;
        return tx.$queryRaw<{ id: string }[]>`
          SELECT id::text FROM app.employees
           WHERE tenant_id = app.current_tenant_id()
             AND termination_date IS NOT NULL
             AND termination_date + 0 <= ${today}::date
             AND termination_recorded_at <= ${new Date(jobNow.getTime() - 72 * 3600 * 1000)}
           ORDER BY id`;
      });
    const jobNow = new Date(recentAt.getTime() + 3600 * 1000);
    expect(jobNow.getTime() - recordedAt.getTime()).toBeGreaterThan(72 * 3600 * 1000);
    const rows = await due(jobNow, '2026-11-25');
    expect(rows.map((r) => r.id)).toEqual([terminated.id]);
    expect(rows.map((r) => r.id)).not.toContain(active.id);
    expect(rows.map((r) => r.id)).not.toContain(reverted.id);
    expect(rows.map((r) => r.id)).not.toContain(recent.id);
    // Antes da data de desligamento nada vence.
    await expect(due(jobNow, '2026-01-30')).resolves.toEqual([]);
    nowMs = Date.now();
  });
});

describe('AC3 — entradas inválidas', () => {
  let employee: EmployeeResponse;

  beforeAll(async () => {
    employee = await createEmployee(tokenA, { unitId: unitA, fullName: 'Alvo de validação' });
  });

  const valid = (): Record<string, unknown> => ({ unitId: unitA, fullName: 'ok' });

  it.each([
    [{ unitId: undefined, fullName: undefined }, ['unitId:uuid', 'fullName:required']],
    [{ unitId: undefined }, ['unitId:uuid']],
    [{ unitId: 'nao-uuid', fullName: 'ok' }, ['unitId:uuid']],
    [{ unitId: null, fullName: 'ok' }, ['unitId:uuid']],
    [{ fullName: null }, ['fullName:required']],
    [{ fullName: undefined }, ['fullName:required']],
    [{ fullName: '   ' }, ['fullName:length']],
    [{ fullName: 'x'.repeat(201) }, ['fullName:length']],
    [{ fullName: 'a\u0000b' }, ['fullName:controlCharacters']],
    [{ fullName: 'a\ud800b' }, ['fullName:wellFormed']],
    [{ fullName: '\u200b' }, ['fullName:safeText']],
    [{ fullName: 'Ana\u202eevil' }, ['fullName:safeText']],
    [{ fullName: 42 }, ['fullName:string']],
    [{ externalId: '  ' }, ['externalId:length']],
    [{ externalId: 'x'.repeat(101) }, ['externalId:length']],
    [{ externalId: 'a\tb' }, ['externalId:controlCharacters']],
    [{ externalId: 7 }, ['externalId:string']],
    [{ admissionDate: '2026-02-30' }, ['admissionDate:date']],
    [{ admissionDate: '2026-11-25T00:00:00Z' }, ['admissionDate:date']],
    [{ admissionDate: 20260101 }, ['admissionDate:date']],
    [{ tenantId: randomUUID() }, ['tenantId:whitelistValidation']],
    [{ id: randomUUID() }, ['id:whitelistValidation']],
    [{ cpf: '12345678900' }, ['cpf:whitelistValidation']],
    [{ pis: '1' }, ['pis:whitelistValidation']],
    [{ email: 'a@b.c' }, ['email:whitelistValidation']],
  ])('POST %j (sobre um corpo válido) => 422 %j', async (override, expected) => {
    // `undefined` some no JSON: é o campo ausente.
    const body: Record<string, unknown> = { ...valid(), ...override };
    const problem = expectProblem(await post(tokenA, body), 422, 'VALIDATION_FAILED');
    expect(fieldCodes(problem)).toEqual(expected);
    for (const error of problem.errors ?? []) {
      expect(error.message).not.toContain('xxxxxxxxxx');
      expect(error.message).not.toContain('evil');
      expect(error.message.length).toBeGreaterThan(0);
    }
  });

  it.each([
    [{}, ['body:minProperties']],
    [{ fullName: null }, ['fullName:required']],
    [{ unitId: null }, ['unitId:uuid']],
    [{ fullName: '' }, ['fullName:length']],
    [{ externalId: '' }, ['externalId:length']],
    [{ admissionDate: '2026-1-1' }, ['admissionDate:date']],
    [{ tenantId: randomUUID() }, ['tenantId:whitelistValidation']],
    [{ createdAt: '2020-01-01T00:00:00Z' }, ['createdAt:whitelistValidation']],
    [{ id: randomUUID() }, ['id:whitelistValidation']],
  ])('PATCH %j => 422 %j', async (body, expected) => {
    const problem = expectProblem(await patch(tokenA, employee.id, body), 422, 'VALIDATION_FAILED');
    expect(fieldCodes(problem)).toEqual(expected);
  });

  it('corpo com __proto__, constructor ou prototype (inclusive aninhado) => 422 e nada gravado (QA SEC-002)', async () => {
    const before = await h.migrator.employee.count({ where: { tenantId: a.id } });
    for (const [raw, field] of [
      [`{"unitId":"${unitA}","fullName":"ok","__proto__":{}}`, '__proto__'],
      [`{"unitId":"${unitA}","fullName":"ok","constructor":1}`, 'constructor'],
      [`{"unitId":"${unitA}","fullName":"ok","x":{"y":[{"prototype":{}}]}}`, 'x.y.0.prototype'],
    ] as const) {
      const response = await auth(request(server()).post('/v1/employees'), tokenA)
        .set('Content-Type', 'application/json')
        .send(raw);
      const problem = expectProblem(response, 422, 'VALIDATION_FAILED');
      expect(problem.errors).toEqual([
        { field, code: 'whitelistValidation', message: 'propriedade não permitida no corpo' },
      ]);
    }
    const onPatch = await auth(request(server()).patch(`/v1/employees/${employee.id}`), tokenA)
      .set('Content-Type', 'application/json')
      .send('{"__proto__":{"fullName":"x"}}');
    expect(fieldCodes(expectProblem(onPatch, 422, 'VALIDATION_FAILED'))).toEqual([
      '__proto__:whitelistValidation',
    ]);
    await expect(h.migrator.employee.count({ where: { tenantId: a.id } })).resolves.toBe(before);
    await expect(rowOf(employee.id)).resolves.toMatchObject({ fullName: 'Alvo de validação' });
  });

  it('inactivate com corpo não vazio => 422', async () => {
    const problem = expectProblem(
      await inactivate(tokenA, employee.id, { reason: 'x' }),
      422,
      'VALIDATION_FAILED',
    );
    expect(fieldCodes(problem)).toEqual(['reason:whitelistValidation']);
  });

  it('JSON malformado => 400 BAD_REQUEST', async () => {
    const response = await auth(request(server()).post('/v1/employees'), tokenA)
      .set('Content-Type', 'application/json')
      .send('{"fullName": ');
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ status: 400, code: 'BAD_REQUEST' });
  });

  it.each([
    ['get', (id: string) => getOne(tokenA, id)],
    ['patch', (id: string) => patch(tokenA, id, { fullName: 'x' })],
    ['inactivate', (id: string) => inactivate(tokenA, id)],
    [
      'put termination',
      (id: string) => putTermination(tokenA, id, { terminationDate: '2026-01-01' }),
    ],
    ['delete termination', (id: string) => deleteTermination(tokenA, id)],
  ])(':id não UUID (%s) => 422 uuid, registrado com resource_id NULL', async (_label, call) => {
    const response = await call('nao-uuid');
    const problem = expectProblem(response, 422, 'VALIDATION_FAILED');
    expect(problem.errors).toEqual([{ field: 'id', code: 'uuid', message: 'id deve ser um UUID' }]);
    const records = await recordsOf(response.headers['x-request-id'] as string);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      statusCode: 422,
      resourceId: null,
      resourceType: 'employees',
    });
  });

  it.each([
    ['/v1/employees?unitId=x', ['unitId:uuid']],
    ['/v1/employees?status=gone', ['status:enum']],
    ['/v1/employees?unitId=a&unitId=b', ['unitId:notString']],
    ['/v1/employees?limit=0', ['limit:range']],
    ['/v1/employees?limit=201', ['limit:range']],
    ['/v1/employees?cursor=adulterado', ['cursor:invalidCursor']],
    ['/v1/employees?__proto__=x', ['__proto__:unknownParameter']],
    ['/v1/employees?constructor=x', ['constructor:unknownParameter']],
    [
      '/v1/employees?unitId=x&status=gone&limit=0&cursor=x',
      ['unitId:uuid', 'status:enum', 'limit:range', 'cursor:invalidCursor'],
    ],
  ])('%s => 422 %j (um único 422)', async (url, expected) => {
    const response = await auth(request(server()).get(url), tokenA);
    expect(fieldCodes(expectProblem(response, 422, 'VALIDATION_FAILED'))).toEqual(expected);
  });

  it.each(['/v1/employees?tenantId=x', '/v1/employees?fullName=x', '/v1/employees?externalId=x'])(
    '%s (chave desconhecida visível) => 422 unknownParameter com mensagem fixa',
    async (url) => {
      const problem = expectProblem(
        await auth(request(server()).get(url), tokenA),
        422,
        'VALIDATION_FAILED',
      );
      expect(problem.errors).toEqual([
        expect.objectContaining({ code: 'unknownParameter', message: 'parâmetro desconhecido' }),
      ]);
    },
  );

  it('externalId repetido no tenant => 409 sem ecoar; aceito em outro tenant; " A1 " gravado como "A1"', async () => {
    const externalId = `DUP-${randomUUID()}`;
    const first = await createEmployee(tokenA, {
      unitId: unitA,
      fullName: 'Primeiro',
      externalId: ` ${externalId} `,
    });
    expect(first.externalId).toBe(externalId);
    const problem = expectProblem(
      await post(tokenA, { unitId: unitA, fullName: 'Segundo', externalId }),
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
    const other = await createEmployee(tokenA, { unitId: unitA, fullName: 'Outro' });
    expectProblem(await patch(tokenA, other.id, { externalId }), 409, 'CONFLICT');
    // Inativo continua reservando o externalId.
    await inactivate(tokenA, first.id).expect(200);
    expectProblem(
      await post(tokenA, { unitId: unitA, fullName: 'x', externalId }),
      409,
      'CONFLICT',
    );
    await createEmployee(tokenB, { unitId: unitB, fullName: 'B', externalId });
  });

  it('corrida: duas criações simultâneas com o mesmo externalId => um 201 e um 409 (sem 500)', async () => {
    for (let round = 0; round < 3; round += 1) {
      const externalId = `RACE-${randomUUID()}`;
      const responses = await Promise.all([
        post(tokenA, { unitId: unitA, fullName: 'R1', externalId }),
        post(tokenA, { unitId: unitA, fullName: 'R2', externalId }),
      ]);
      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    }
  });
});

describe('AC1 — vínculo com unidade (C12, E5; OQ-44, OQ-57)', () => {
  it('unitId inexistente, inativo e de outro tenant => 422 EMPLOYEE_UNIT_INVALID com corpo idêntico', async () => {
    const inactiveUnit = await createUnit(tokenA, 'Inativa');
    await auth(request(server()).post(`/v1/units/${inactiveUnit}/inactivate`), tokenA).expect(200);
    const before = await h.migrator.employee.count({ where: { tenantId: a.id } });
    const bodies: Problem[] = [];
    for (const unitId of [randomUUID(), inactiveUnit, unitB]) {
      const problem = expectProblem(
        await post(tokenA, { unitId, fullName: 'Vínculo' }),
        422,
        'EMPLOYEE_UNIT_INVALID',
      );
      expect(JSON.stringify(problem)).not.toContain(unitId);
      bodies.push(problem);
    }
    expect(bodies[0]).toMatchObject({
      detail: 'unitId não referencia uma unidade ativa deste tenant',
      errors: [
        {
          field: 'unitId',
          code: 'unitInvalid',
          message: 'unitId deve referenciar uma unidade ativa deste tenant',
        },
      ],
    });
    const [first, ...rest] = bodies.map(stripVolatile);
    for (const body of rest) expect(body).toEqual(first);
    await expect(h.migrator.employee.count({ where: { tenantId: a.id } })).resolves.toBe(before);
  });

  it('unidade inativada depois: colaborador permanece, listável e editável; transferência só para unidade ativa', async () => {
    const unit = await createUnit(tokenA, 'Vai inativar');
    const employee = await createEmployee(tokenA, { unitId: unit, fullName: 'Fica' });
    await auth(request(server()).post(`/v1/units/${unit}/inactivate`), tokenA).expect(200);
    const page = (await list(tokenA, { unitId: unit }).expect(200)).body as Page;
    expect(page.data.map((e) => e.id)).toEqual([employee.id]);
    await patch(tokenA, employee.id, { fullName: 'Editado', unitId: unit }).expect(200);
    const other = await createUnit(tokenA, 'Destino inativo');
    await auth(request(server()).post(`/v1/units/${other}/inactivate`), tokenA).expect(200);
    expectProblem(
      await patch(tokenA, employee.id, { unitId: other }),
      422,
      'EMPLOYEE_UNIT_INVALID',
    );
    expectProblem(
      await patch(tokenA, employee.id, { unitId: unitB }),
      422,
      'EMPLOYEE_UNIT_INVALID',
    );
    await expect(rowOf(employee.id)).resolves.toMatchObject({ unitId: unit, fullName: 'Editado' });
  });

  it('a FK composta rejeita unit_id de outro tenant por SQL cru como pontocerto_app', async () => {
    await expect(
      h.app.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${a.id}, true)`;
        return tx.$executeRaw`
          INSERT INTO app.employees (id, unit_id, full_name, created_at, updated_at)
          VALUES (gen_random_uuid(), ${unitB}::uuid, 'fk', now(), now())`;
      }),
    ).rejects.toThrow(/employees_tenant_id_unit_id_fkey/);
  });
});

describe('AC4 — isolamento HTTP entre tenants (ADR-001 A7)', () => {
  let employeeA: EmployeeResponse;
  let employeeB: EmployeeResponse;

  beforeAll(async () => {
    employeeA = await createEmployee(tokenA, {
      unitId: unitA,
      fullName: 'Só de A',
      externalId: `ISO-${randomUUID()}`,
    });
    employeeB = await createEmployee(tokenB, {
      unitId: unitB,
      fullName: 'Só de B',
      externalId: `ISO-${randomUUID()}`,
      admissionDate: '2020-01-01',
    });
    await putTermination(tokenB, employeeB.id, { terminationDate: '2026-02-01' }).expect(200);
  });

  const allIds = async (token: string): Promise<string[]> => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const query: Record<string, string> = { limit: '200' };
      if (cursor !== null) query.cursor = cursor;
      const page = (await list(token, query).expect(200)).body as Page;
      ids.push(...page.data.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    return ids;
  };

  it('a listagem de A nunca contém colaborador de B, e vice-versa', async () => {
    const idsA = await allIds(tokenA);
    const idsB = await allIds(tokenB);
    expect(idsA).toContain(employeeA.id);
    expect(idsA).not.toContain(employeeB.id);
    expect(idsB).toContain(employeeB.id);
    expect(idsB).not.toContain(employeeA.id);
  });

  it('GET, PATCH, inactivate, PUT e DELETE termination de B com token de A => 404 idêntico ao inexistente; B intacto', async () => {
    const before = await rowOf(employeeB.id);
    const missing = randomUUID();
    const calls: [string, (id: string) => request.Test][] = [
      ['get', (id) => getOne(tokenA, id)],
      ['patch', (id) => patch(tokenA, id, { fullName: 'invadido', externalId: null })],
      ['inactivate', (id) => inactivate(tokenA, id)],
      ['put termination', (id) => putTermination(tokenA, id, { terminationDate: '2026-03-01' })],
      ['delete termination', (id) => deleteTermination(tokenA, id)],
    ];
    for (const [label, call] of calls) {
      const foreign = expectProblem(await call(employeeB.id), 404, 'RESOURCE_NOT_FOUND');
      const absent = expectProblem(await call(missing), 404, 'RESOURCE_NOT_FOUND');
      expect(stripVolatile(foreign), label).toEqual(stripVolatile(absent));
      expect(foreign.detail).toBe('recurso não encontrado');
      expect(JSON.stringify(foreign)).not.toContain('Só de B');
    }
    await expect(rowOf(employeeB.id)).resolves.toEqual(before);
  });

  it('cursor fabricado com id de B não revela B; externalId de B não gera 409 em A', async () => {
    const page = (await list(tokenA, { cursor: encodeCursor(employeeB.id) }).expect(200))
      .body as Page;
    expect(page.data.map((e) => e.id)).not.toContain(employeeB.id);
    await post(tokenA, {
      unitId: unitA,
      fullName: 'Mesmo código de B',
      externalId: employeeB.externalId,
    }).expect(201);
  });
});

describe('AC3 — autenticação e scopes (C9)', () => {
  let readOnly: string;
  let writeOnly: string;
  let employee: EmployeeResponse;

  beforeAll(async () => {
    readOnly = await integrationToken(a.id, ['employees:read']);
    writeOnly = await integrationToken(a.id, ['employees:write']);
    employee = await createEmployee(tokenA, { unitId: unitA, fullName: 'Scopes' });
  });

  it('sem token => 401 em todas as rotas', async () => {
    const id = employee.id;
    for (const test of [
      request(server()).post('/v1/employees').send({ unitId: unitA, fullName: 'x' }),
      request(server()).get('/v1/employees'),
      request(server()).get(`/v1/employees/${id}`),
      request(server()).patch(`/v1/employees/${id}`).send({ fullName: 'x' }),
      request(server()).post(`/v1/employees/${id}/inactivate`),
      request(server())
        .put(`/v1/employees/${id}/termination`)
        .send({ terminationDate: '2026-01-01' }),
      request(server()).delete(`/v1/employees/${id}/termination`),
    ]) {
      expectProblem(await test, 401, 'UNAUTHENTICATED');
    }
  });

  it('employees:read em rota de escrita => 403 INSUFFICIENT_SCOPE, registrado', async () => {
    for (const test of [
      post(readOnly, { unitId: unitA, fullName: 'x' }),
      patch(readOnly, employee.id, { fullName: 'x' }),
      inactivate(readOnly, employee.id),
      putTermination(readOnly, employee.id, { terminationDate: '2026-01-01' }),
      deleteTermination(readOnly, employee.id),
    ]) {
      const response = await test;
      expectProblem(response, 403, 'INSUFFICIENT_SCOPE');
      const records = await recordsOf(response.headers['x-request-id'] as string);
      expect(records.map((r) => r.statusCode)).toEqual([403]);
    }
    await expect(rowOf(employee.id)).resolves.toMatchObject({
      status: 'active',
      terminationDate: null,
    });
  });

  it('employees:write em GET => 403 (sem implicação entre scopes)', async () => {
    expectProblem(await list(writeOnly), 403, 'INSUFFICIENT_SCOPE');
    expectProblem(await getOne(writeOnly, employee.id), 403, 'INSUFFICIENT_SCOPE');
  });

  it('só employees:write recebe o colaborador no corpo das escritas', async () => {
    const created = (await post(writeOnly, { unitId: unitA, fullName: 'Escrita' }).expect(201))
      .body as EmployeeResponse;
    expect(created.fullName).toBe('Escrita');
    await patch(writeOnly, created.id, { fullName: 'Escrita 2' }).expect(200);
    await putTermination(writeOnly, created.id, { terminationDate: '2026-01-01' }).expect(200);
    await deleteTermination(writeOnly, created.id).expect(200);
    expect(
      ((await inactivate(writeOnly, created.id).expect(200)).body as EmployeeResponse).status,
    ).toBe('inactive');
  });
});

describe('AC3 — log de acesso: 1 registro por chamada (ADR-007 Adendo A, L4; E6)', () => {
  it('cada rota gera exatamente um registro com resource_type, resource_id, action e status reais', async () => {
    const created = await post(tokenA, {
      unitId: unitA,
      fullName: 'Logado Pessoal',
      externalId: `LOG-${randomUUID()}`,
    }).expect(201);
    const id = (created.body as EmployeeResponse).id;
    const route = '/v1/employees/:id';
    const calls: [request.Response, Record<string, unknown>][] = [
      [
        created,
        {
          method: 'POST',
          route: '/v1/employees',
          action: 'create',
          resourceId: null,
          statusCode: 201,
        },
      ],
      [
        await list(tokenA, { unitId: unitA, status: 'active', limit: '5' }).expect(200),
        {
          method: 'GET',
          route: '/v1/employees',
          action: 'read',
          resourceId: null,
          statusCode: 200,
        },
      ],
      [
        await getOne(tokenA, id).expect(200),
        { method: 'GET', route, action: 'read', resourceId: id, statusCode: 200 },
      ],
      [
        await patch(tokenA, id, { fullName: 'Logado Pessoal 2' }).expect(200),
        { method: 'PATCH', route, action: 'update', resourceId: id, statusCode: 200 },
      ],
      [
        await putTermination(tokenA, id, { terminationDate: '2026-04-01' }).expect(200),
        {
          method: 'PUT',
          route: `${route}/termination`,
          action: 'update',
          resourceId: id,
          statusCode: 200,
        },
      ],
      [
        await deleteTermination(tokenA, id).expect(200),
        {
          method: 'DELETE',
          route: `${route}/termination`,
          action: 'update',
          resourceId: id,
          statusCode: 200,
        },
      ],
      [
        await inactivate(tokenA, id).expect(200),
        {
          method: 'POST',
          route: `${route}/inactivate`,
          action: 'update',
          resourceId: id,
          statusCode: 200,
        },
      ],
      [await getOne(tokenA, randomUUID()).expect(404), { route, action: 'read', statusCode: 404 }],
      [
        await post(tokenA, { unitId: unitA, fullName: '' }).expect(422),
        { route: '/v1/employees', action: 'create', resourceId: null, statusCode: 422 },
      ],
    ];
    for (const [response, expected] of calls) {
      const records = await recordsOf(response.headers['x-request-id'] as string);
      expect(records, JSON.stringify(expected)).toHaveLength(1);
      const [record] = records;
      expect(record).toMatchObject({ tenantId: a.id, resourceType: 'employees', ...expected });
      // Nem query string nem corpo (dado pessoal) no registro.
      expect(record?.route).not.toContain('?');
      expect(JSON.stringify(record)).not.toContain('Logado');
      expect(JSON.stringify(record)).not.toContain('LOG-');
    }
  });
});

describe('Task 5.7 — dado pessoal fora do log técnico (E8)', () => {
  const FULL_NAME = 'Zelinda Pirassununga Quixabeira';
  const EXTERNAL_ID = `MATR-PII-${randomUUID()}`;
  const CHECK_MARK = 'Yrsulina';
  let logged: NestExpressApplication;
  const lines: string[] = [];

  beforeAll(async () => {
    logged = await bootIsolationApp(h, jwks, {
      clock,
      logStream: {
        write: (line: string) => {
          lines.push(line);
        },
      },
    });
  });

  afterAll(async () => {
    await logged?.close();
  });

  const on = () => logged.getHttpServer();

  it('criar/atualizar/listar/409/422 com valores reconhecíveis: nada no log, no detail nem em errors[].message', async () => {
    lines.length = 0;
    const created = (
      await post(
        tokenA,
        { unitId: unitA, fullName: FULL_NAME, externalId: EXTERNAL_ID },
        on(),
      ).expect(201)
    ).body as EmployeeResponse;
    await patch(tokenA, created.id, { fullName: `${FULL_NAME} II` }, on()).expect(200);
    await auth(request(on()).get('/v1/employees').query({ unitId: unitA }), tokenA).expect(200);
    const conflict = await post(
      tokenA,
      { unitId: unitA, fullName: FULL_NAME, externalId: EXTERNAL_ID },
      on(),
    );
    expectProblem(conflict, 409, 'CONFLICT');
    const invalid = await post(
      tokenA,
      {
        unitId: unitA,
        fullName: `${FULL_NAME}${'x'.repeat(200)}`,
        externalId: EXTERNAL_ID,
        cpf: '98765432100',
      },
      on(),
    );
    expectProblem(invalid, 422, 'VALIDATION_FAILED');
    await putTermination(tokenA, created.id, { terminationDate: '2026-02-30' }, on()).expect(422);
    const log = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const value of [FULL_NAME, EXTERNAL_ID, 'Pirassununga', '98765432100']) {
      expect(log).not.toContain(value);
      expect(JSON.stringify(conflict.body)).not.toContain(value);
      expect(JSON.stringify(invalid.body)).not.toContain(value);
    }
    const records = await h.migrator.accessLog.findMany({
      where: { resourceType: 'employees', tenantId: a.id },
    });
    expect(JSON.stringify(records)).not.toContain('Pirassununga');
    expect(JSON.stringify(records)).not.toContain(EXTERNAL_ID);
    expect(records.every((r) => !r.route.includes('?'))).toBe(true);
  });

  it('(b) violação de CHECK 23514 pelo repositório: 500 e o log não tem nenhum valor da linha; detail do driver redigido; nome da constraint presente', async () => {
    const service = logged.get(EmployeesService);
    const repository = logged.get(EmployeesRepository, { strict: false });
    const externalId = `CHK-${randomUUID()}`;
    const spy = vi.spyOn(service, 'create').mockImplementationOnce(async () => {
      // Sem passar pelo DTO: full_name com 201 caracteres reconhecíveis (CHECK de tamanho).
      await repository.create(
        {
          unitId: unitA,
          fullName: CHECK_MARK.repeat(30).slice(0, 201),
          externalId,
          admissionDate: new Date('2026-03-01T00:00:00.000Z'),
          createdAt: new Date(nowMs),
          updatedAt: new Date(nowMs),
        },
        async () => undefined,
      );
      throw new Error('inalcançável');
    });
    try {
      lines.length = 0;
      const response = await post(tokenA, { unitId: unitA, fullName: 'ok' }, on());
      expectProblem(response, 500, 'INTERNAL_ERROR');
      expect(JSON.stringify(response.body)).not.toContain(CHECK_MARK);
    } finally {
      spy.mockRestore();
    }
    const log = lines.join('\n');
    const errorLines = lines.filter((line) => line.includes('falha inesperada'));
    expect(errorLines).toHaveLength(1);
    const entry = JSON.parse(errorLines[0] ?? '{}') as {
      err?: { meta?: { driverAdapterError?: { cause?: Record<string, unknown> } } };
    };
    const cause = entry.err?.meta?.driverAdapterError?.cause;
    expect(cause?.detail).toBe('[REDACTED]');
    expect(cause?.originalMessage).toEqual(
      expect.stringContaining('employees_full_name_length_check'),
    );
    expect(log).toContain('employees_full_name_length_check');
    for (const value of [CHECK_MARK, externalId, '2026-03-01']) {
      expect(log).not.toContain(value);
    }
    expect(log).not.toContain('Failing row contains');
  });
});

describe('Task 5.8 — banco: privilégios e CHECKs de pontocerto_app em app.employees (C7, E1)', () => {
  let employeeA: EmployeeResponse;
  let employeeB: EmployeeResponse;

  beforeAll(async () => {
    employeeA = await createEmployee(tokenA, { unitId: unitA, fullName: 'Privilégios A' });
    employeeB = await createEmployee(tokenB, { unitId: unitB, fullName: 'Privilégios B' });
  });

  /** SQL cru como pontocerto_app no contexto de A (transação com set_config). */
  const asAppInA = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    h.app.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${a.id}, true)`;
      return fn(tx);
    });

  type Statement = (tx: Prisma.TransactionClient) => Promise<number>;
  it.each<[string, Statement]>([
    ['DELETE', (tx) => tx.$executeRaw`DELETE FROM app.employees`],
    ['TRUNCATE', (tx) => tx.$executeRaw`TRUNCATE app.employees`],
    ['UPDATE id', (tx) => tx.$executeRaw`UPDATE app.employees SET id = gen_random_uuid()`],
    ['UPDATE tenant_id', (tx) => tx.$executeRaw`UPDATE app.employees SET tenant_id = tenant_id`],
    ['UPDATE created_at', (tx) => tx.$executeRaw`UPDATE app.employees SET created_at = now()`],
  ])('%s => permission denied', async (_label, statement) => {
    await expect(asAppInA(statement)).rejects.toThrow(/permission denied/i);
    await expect(rowOf(employeeA.id)).resolves.not.toBeNull();
  });

  it('no contexto de A, SQL cru não lê nem altera linha de B', async () => {
    const seen = await asAppInA(
      (tx) =>
        tx.$queryRaw<
          { id: string }[]
        >`SELECT id::text FROM app.employees WHERE id = ${employeeB.id}::uuid`,
    );
    expect(seen).toEqual([]);
    const changed = await asAppInA(
      (tx) =>
        tx.$executeRaw`UPDATE app.employees SET full_name = 'invadido' WHERE id = ${employeeB.id}::uuid`,
    );
    expect(changed).toBe(0);
    await expect(rowOf(employeeB.id)).resolves.toMatchObject({ fullName: 'Privilégios B' });
  });

  it.each<[string, string]>([
    ['employees_status_check', `status = 'x'`],
    ['employees_full_name_length_check', `full_name = ''`],
    ['employees_external_id_length_check', `external_id = ''`],
    ['employees_inactivation_check', `status = 'inactive'`],
    ['employees_termination_recorded_check', `termination_date = DATE '2026-01-01'`],
    [
      'employees_dates_order_check',
      `admission_date = DATE '2026-02-01', termination_date = DATE '2026-01-01', termination_recorded_at = now()`,
    ],
  ])(
    '%s rejeita a linha inválida (SQL cru como pontocerto_app)',
    async (constraint, assignment) => {
      await expect(
        asAppInA((tx) =>
          tx.$executeRawUnsafe(
            `UPDATE app.employees SET ${assignment} WHERE id = '${employeeA.id}'::uuid`,
          ),
        ),
      ).rejects.toThrow(new RegExp(constraint));
      await expect(rowOf(employeeA.id)).resolves.toMatchObject({
        status: 'active',
        terminationDate: null,
      });
    },
  );
});

describe('QA REL-001 da 1.6 — lock, depois relógio, depois escrita', () => {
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

  const on = () => racing.getHttpServer();

  it('PATCH × inactivate em paralelo (20 rodadas): updatedAt final >= inactivatedAt e GETs nunca veem updatedAt recuar', async () => {
    for (let round = 0; round < 20; round += 1) {
      const created = (
        await post(tokenA, { unitId: unitA, fullName: `Rodada ${String(round)}` }, on()).expect(201)
      ).body as EmployeeResponse;
      let done = false;
      const observed: number[] = [];
      const poll = (async () => {
        while (!done) {
          const response = await getOne(tokenA, created.id, on()).expect(200);
          observed.push(Date.parse((response.body as EmployeeResponse).updatedAt));
        }
      })();
      const [patched, inactivated] = await Promise.all([
        patch(tokenA, created.id, { fullName: `Rodada ${String(round)} editada` }, on()),
        inactivate(tokenA, created.id, undefined, on()),
      ]);
      done = true;
      await poll;
      expect([patched.status, inactivated.status]).toEqual([200, 200]);
      const final = (await getOne(tokenA, created.id, on()).expect(200)).body as EmployeeResponse;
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

  it('PUT termination × PATCH admissionDate compatíveis em paralelo: ambas gravam e o updatedAt final é o da última', async () => {
    for (let round = 0; round < 10; round += 1) {
      const created = (
        await post(tokenA, { unitId: unitA, fullName: `Datas ${String(round)}` }, on()).expect(201)
      ).body as EmployeeResponse;
      const [put, patched] = await Promise.all([
        putTermination(tokenA, created.id, { terminationDate: '2026-06-30' }, on()),
        patch(tokenA, created.id, { admissionDate: '2026-01-01' }, on()),
      ]);
      expect([put.status, patched.status]).toEqual([200, 200]);
      const last = Math.max(
        Date.parse((put.body as EmployeeResponse).updatedAt),
        Date.parse((patched.body as EmployeeResponse).updatedAt),
      );
      const final = (await getOne(tokenA, created.id, on()).expect(200)).body as EmployeeResponse;
      expect(final).toMatchObject({ admissionDate: '2026-01-01', terminationDate: '2026-06-30' });
      expect(Date.parse(final.updatedAt)).toBe(last);
      const stored = await rowOf(created.id);
      expect(stored?.terminationRecordedAt?.getTime()).toBeLessThanOrEqual(last);
    }
  });
});

describe('Task 3.1 — EmployeesService.findById / findByIdForUpdate (E5, E7)', () => {
  it('lê na transação do chamador; findByIdForUpdate trava a linha e exige tenantTx aberto', async () => {
    const service = app.get(EmployeesService);
    const tenantPrisma = app.get(TenantPrismaService);
    const ctx = app.get(RequestContext);
    const existing = await createEmployee(tokenA, { unitId: unitA, fullName: 'Lido na transação' });
    const foreign = await createEmployee(tokenB, { unitId: unitB, fullName: 'De B' });

    const result = await ctx.runInTenant(a.id, () =>
      tenantPrisma.tenantTx(async () => ({
        found: await service.findById(existing.id),
        locked: await service.findByIdForUpdate(existing.id),
        otherTenant: await service.findByIdForUpdate(foreign.id),
      })),
    );
    expect(result.found).toEqual(existing);
    expect(result.locked).toEqual(existing);
    expect(result.otherTenant).toBeNull();
    await expect(
      ctx.runInTenant(a.id, () => service.findByIdForUpdate(existing.id)),
    ).rejects.toThrow(/tenantTx aberto/);
    await expect(ctx.runInTenant(a.id, () => service.findById(existing.id))).resolves.toEqual(
      existing,
    );
  });

  it('o lock FOR NO KEY UPDATE do colaborador não bloqueia a criação de colaborador na unidade travada', async () => {
    const unit = await createUnit(tokenA, 'Travada');
    const tenantPrisma = app.get(TenantPrismaService);
    const ctx = app.get(RequestContext);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const locking = ctx.runInTenant(a.id, () =>
      tenantPrisma.tenantTx(async (tx) => {
        await tx.$queryRaw`SELECT id FROM app.units WHERE id = ${unit}::uuid FOR NO KEY UPDATE`;
        await held;
      }),
    );
    try {
      // A FK só pede FOR KEY SHARE na unidade: não espera o lock acima.
      const created = await createEmployee(tokenA, { unitId: unit, fullName: 'Sem espera' });
      expect(created.unitId).toBe(unit);
    } finally {
      release();
      await locking;
    }
  });
});

describe('AC3 — rate limit nas rotas de colaboradores (Story 1.5)', () => {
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

  it('exceder o limite por token em GET /v1/employees => 429 com Retry-After, sem registro de acesso', async () => {
    const tenant = await h.createTenant('employees-rl');
    const client = await createIntegrationClient(h, tenant.id, ['employees:read']);
    const token = await issueAccessToken(limited, client);
    const listOn = (): request.Test =>
      request(limited.getHttpServer()).get('/v1/employees').set('Authorization', `Bearer ${token}`);
    for (let i = 0; i < 3; i += 1) await listOn().expect(200);
    const refused = await listOn();
    expectProblem(refused, 429, 'RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    await expect(recordsOf(refused.headers['x-request-id'] as string)).resolves.toEqual([]);
  });
});
