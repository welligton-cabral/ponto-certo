import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AccessLogsQueryCommand } from '../../src/cli/access-logs-query.command.js';
import { CliOutput } from '../../src/cli/cli-output.js';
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
import { generateTestJwks, signTestToken } from '../support/jwks.js';
import { TEST_BASE_URL } from '../support/test-app.js';
import type { AccessLogItem } from '#platform/access-log/access-log.types.js';
import { parseAccessLogQuery } from '#platform/access-log/access-log-query.js';
import type { OAuthJwks } from '#platform/config/oauth-jwks.js';

/**
 * `GET /v1/access-logs` contra PostgreSQL real (Story 1.4 AC2/AC3; ADR-007 Adendo A, L6/L7/L8;
 * OQ-29/OQ-30). **Primeiro teste HTTP de isolamento de rota de dados real** (ADR-001 Adendo
 * A7): com token de A a listagem nunca contém registros de B, nem filtrando por ids de B;
 * `tenantId` na query => 422; header ignorado. Tokens de admin assinados pelo JWKS de teste
 * (L8); token de integração emitido pelo `oidc-provider` real.
 */

const ITEM_KEYS = [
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
].sort();

interface Page {
  data: AccessLogItem[];
  nextCursor: string | null;
}

let h: IsolationHarness;
let app: NestExpressApplication;
let jwks: OAuthJwks;
let a: SeededTenant;
let b: SeededTenant;
let adminA: { token: string; subject: string };
let adminB: { token: string; subject: string };
const EMPLOYEE_A = randomUUID();
const EMPLOYEE_B = randomUUID();
/** Instante base dos registros semeados (futuro próximo, dentro das partições criadas). */
const BASE = new Date(Date.now() + 60_000);
const at = (seconds: number): Date => new Date(BASE.getTime() + seconds * 1000);
const seededA: string[] = [];
const seededB: string[] = [];

const list = (token: string, query: Record<string, string> = {}): request.Test =>
  request(app.getHttpServer())
    .get('/v1/access-logs')
    .query(query)
    .set('Authorization', `Bearer ${token}`);

const seed = (tenantId: string, rows: Record<string, unknown>[]): Promise<string[]> =>
  h.ctx.runInTenant(tenantId, async () => {
    const ids: string[] = [];
    for (const data of rows) {
      const created = await h.tenantPrisma.client.accessLog.create({
        data: {
          requestId: randomUUID(),
          actorType: 'client',
          clientId: 'kci_seed',
          method: 'GET',
          action: 'read',
          statusCode: 200,
          ip: '203.0.113.7',
          userAgent: 'seed-agent/1.0',
          ...data,
        } as never,
      });
      ids.push(created.id);
    }
    return ids;
  });

beforeAll(async () => {
  h = await createIsolationHarness();
  jwks = generateTestJwks();
  app = await bootIsolationApp(h, jwks);
  a = await h.createTenant('logs-a');
  b = await h.createTenant('logs-b');
  adminA = await signTenantAdminToken(jwks, a.id);
  adminB = await signTenantAdminToken(jwks, b.id);
  seededA.push(
    ...(await seed(
      a.id,
      [0, 1, 2, 3, 4].map((i) => ({
        occurredAt: at(i),
        actorId: i % 2 === 0 ? 'actor-a1' : 'actor-a2',
        route: '/v1/employees/:id',
        resourceType: 'employees',
        resourceId: i < 3 ? EMPLOYEE_A : null,
      })),
    )),
  );
  seededB.push(
    ...(await seed(b.id, [
      {
        occurredAt: at(2),
        actorId: 'actor-b',
        route: '/v1/employees/:id',
        resourceType: 'employees',
        resourceId: EMPLOYEE_B,
      },
      { occurredAt: at(3), actorId: 'actor-b', route: '/v1/units', resourceType: 'units' },
    ])),
  );
});

afterAll(async () => {
  await app?.close();
  await h?.close();
});

describe('AC2 — admin do tenant consulta os registros do próprio tenant', () => {
  it('lista os registros de A, mais recentes primeiro, com o contrato de L7 (sem ip/userAgent/tenantId)', async () => {
    const response = await list(adminA.token, { resourceType: 'employees' }).expect(200);
    const page = response.body as Page;
    expect(page.data.map((i) => i.id)).toEqual([...seededA].reverse());
    expect(page.nextCursor).toBeNull();
    for (const item of page.data) expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    // OQ-29: a linha tem ip e user agent; a resposta HTTP nunca.
    const stored = await h.migrator.accessLog.findFirst({ where: { id: seededA[0] } });
    expect(stored).toMatchObject({ ip: '203.0.113.7', userAgent: 'seed-agent/1.0' });
    expect(JSON.stringify(response.body)).not.toMatch(/ip"|userAgent|tenantId|203\.0\.113\.7/);
    expect(page.data[0]).toMatchObject({
      actorType: 'client',
      method: 'GET',
      route: '/v1/employees/:id',
      action: 'read',
      statusCode: 200,
      occurredAt: at(4).toISOString(),
    });
  });

  it.each([
    [{ actorId: 'actor-a1' }, [0, 2, 4]],
    [{ actorId: 'actor-a2' }, [1, 3]],
    [{ resourceId: EMPLOYEE_A }, [0, 1, 2]],
    [{ from: at(1).toISOString(), to: at(3).toISOString() }, [1, 2]],
    [{ from: at(3).toISOString() }, [3, 4]],
    [{ to: at(1).toISOString() }, [0]],
    [{ actorId: 'actor-a1', resourceId: EMPLOYEE_A, from: at(1).toISOString() }, [2]],
  ])('filtro %j', async (filter, expected) => {
    const response = await list(adminA.token, { resourceType: 'employees', ...filter }).expect(200);
    expect((response.body as Page).data.map((i) => i.id)).toEqual(
      expected.map((i) => seededA[i]).reverse(),
    );
  });

  it('intervalo vazio => data [] e nextCursor null', async () => {
    const response = await list(adminA.token, {
      from: new Date('2001-01-01T00:00:00Z').toISOString(),
      to: new Date('2001-02-01T00:00:00Z').toISOString(),
    }).expect(200);
    expect(response.body).toEqual({ data: [], nextCursor: null });
  });

  it('paginação por cursor: páginas cheias, última página, sem repetição', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const query: Record<string, string> = { resourceType: 'employees', limit: '2' };
      if (cursor !== null) query.cursor = cursor;
      const page = (await list(adminA.token, query).expect(200)).body as Page;
      sizes.push(page.data.length);
      seen.push(...page.data.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(sizes).toEqual([2, 2, 1]);
    expect(seen).toEqual([...seededA].reverse());
  });

  it('limit padrão 50 e máximo 200 aceitos', async () => {
    await list(adminA.token, { limit: '200' }).expect(200);
    const page = (await list(adminA.token).expect(200)).body as Page;
    expect(page.data.length).toBeLessThanOrEqual(50);
  });

  it.each([
    [{ limit: '201' }, 'limit'],
    [{ limit: '0' }, 'limit'],
    [{ cursor: 'adulterado' }, 'cursor'],
    [{ from: '2026-11-01' }, 'from'],
    [{ from: at(2).toISOString(), to: at(1).toISOString() }, 'to'],
    [{ resourceId: 'nao-uuid' }, 'resourceId'],
    // L7: `tenantId` na query é recusado (forbidNonWhitelisted), não ignorado.
    [{ tenantId: randomUUID() }, 'tenantId'],
  ])('%j => 422 VALIDATION_FAILED com errors[%s]', async (query, field) => {
    const response = await list(adminA.token, query as Record<string, string>).expect(422);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.body.code).toBe('VALIDATION_FAILED');
    expect((response.body.errors as { field: string }[]).map((e) => e.field)).toContain(field);
  });

  it.each(['tenantId', 'foo'])(
    '?%s (chave desconhecida visível) => 422 unknownParameter (ADR-013, C1; antes whitelistValidation)',
    async (key) => {
      const response = await list(adminA.token, { [key]: 'x' }).expect(422);
      expect(response.body.errors).toEqual([
        { field: key, code: 'unknownParameter', message: 'parâmetro desconhecido' },
      ]);
    },
  );

  it.each([
    // REQ-002 (QA 1.4): o class-transformer não copia __proto__ para o DTO; a chave crua é vista.
    ['/v1/access-logs?__proto__=x', '__proto__'],
    ['/v1/access-logs?__proto__[limit]=1', '__proto__[limit]'],
    ['/v1/access-logs?constructor=x', 'constructor'],
    // REQ-003 (QA 1.4): data de calendário impossível não rola para o mês seguinte.
    ['/v1/access-logs?from=2026-02-30T00:00:00Z', 'from'],
    ['/v1/access-logs?to=2026-04-31T00:00:00Z', 'to'],
    // ADR-013 Adendo B, P5: ano 0000 (o PostgreSQL recusa) => 422, não 500.
    ['/v1/access-logs?from=0000-01-01T00:00:00Z', 'from'],
  ])('%s => 422 VALIDATION_FAILED com errors[%s], registrado uma vez', async (url, field) => {
    const response = await request(app.getHttpServer())
      .get(url)
      .set('Authorization', `Bearer ${adminA.token}`)
      .expect(422);
    expect(response.body.code).toBe('VALIDATION_FAILED');
    expect((response.body.errors as { field: string }[]).map((e) => e.field)).toContain(field);
    const records = await h.migrator.accessLog.findMany({
      where: { requestId: response.headers['x-request-id'] as string },
    });
    expect(records.map((r) => r.statusCode)).toEqual([422]);
  });

  it('cursor com instante impossível => 422 (REQ-003); dia bissexto válido => 200', async () => {
    const cursor = Buffer.from(
      JSON.stringify({ v: 1, t: '2026-02-30T00:00:00.000Z', i: randomUUID() }),
    ).toString('base64url');
    const invalid = await list(adminA.token, { cursor }).expect(422);
    expect((invalid.body.errors as { field: string }[]).map((e) => e.field)).toEqual(['cursor']);
    await list(adminA.token, {
      from: '2028-02-29T00:00:00Z',
      to: '2028-03-01T00:00:00Z',
    }).expect(200);
  });

  it('token de integração (sem o scope) => 403 INSUFFICIENT_SCOPE', async () => {
    const client = await createIntegrationClient(h, a.id, ['units:read']);
    const token = await issueAccessToken(app, client);
    const response = await list(token).expect(403);
    expect(response.body.code).toBe('INSUFFICIENT_SCOPE');
  });

  it('defesa em profundidade: actor_type client com access-logs:read forjado => 403', async () => {
    const key = jwks.keys[0];
    if (key === undefined) throw new Error('sem chave');
    const iat = Math.floor(Date.now() / 1000);
    const token = await signTestToken(key, {
      iss: `${TEST_BASE_URL}/oauth`,
      aud: `${TEST_BASE_URL}/v1`,
      sub: 'kci_forjado',
      client_id: 'kci_forjado',
      jti: randomUUID(),
      tid: a.id,
      actor_type: 'client',
      scope: 'access-logs:read',
      iat,
      exp: iat + 300,
    });
    const response = await list(token).expect(403);
    expect(response.body.code).toBe('INSUFFICIENT_SCOPE');
  });

  it('a própria consulta gera registro (L4): access-logs, read, actor = sub do admin', async () => {
    const first = await list(adminA.token, { resourceType: 'employees' }).expect(200);
    const requestId = first.headers['x-request-id'] as string;
    const page = (
      await list(adminA.token, { resourceType: 'access-logs', limit: '200' }).expect(200)
    ).body as Page;
    expect(page.data.find((i) => i.requestId === requestId)).toMatchObject({
      actorType: 'user',
      actorId: adminA.subject,
      method: 'GET',
      route: '/v1/access-logs',
      resourceType: 'access-logs',
      resourceId: null,
      action: 'read',
      statusCode: 200,
    });
  });
});

describe('AC2/OQ-30 — consulta do time Ponto Certo (CLI) aparece para o admin do tenant consultado', () => {
  it('após access-logs:query para A, o admin de A vê o registro platform do operador; o de B não', async () => {
    const command = new AccessLogsQueryCommand(
      h.ops,
      { now: () => new Date() },
      new CliOutput({ write: () => true }, { write: () => true }),
    );
    const result = await command.run({
      tenant: a.slug,
      operator: 'ops.ana',
      query: parseAccessLogQuery({ resourceType: 'employees' }),
    });
    const platformA = ((await list(adminA.token, { actorId: 'ops.ana' }).expect(200)).body as Page)
      .data;
    expect(platformA).toEqual([
      expect.objectContaining({
        requestId: result.requestId,
        actorType: 'platform',
        actorId: 'ops.ana',
        clientId: null,
        method: 'CLI',
        route: 'cli:access-logs:query',
        resourceType: 'access-logs',
        action: 'read',
        statusCode: 200,
      }),
    ]);
    const platformB = ((await list(adminB.token, { actorId: 'ops.ana' }).expect(200)).body as Page)
      .data;
    expect(platformB).toEqual([]);
  });
});

describe('AC3 — isolamento HTTP: token de A nunca alcança B', () => {
  const allIds = async (token: string, query: Record<string, string> = {}): Promise<string[]> => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const q: Record<string, string> = { ...query, limit: '200' };
      if (cursor !== null) q.cursor = cursor;
      const page = (await list(token, q).expect(200)).body as Page;
      ids.push(...page.data.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    return ids;
  };

  it('listagem completa de A não contém nenhum registro de B (e vice-versa)', async () => {
    const idsA = await allIds(adminA.token);
    const idsB = await allIds(adminB.token);
    expect(idsA).toEqual(expect.arrayContaining(seededA));
    expect(idsB).toEqual(expect.arrayContaining(seededB));
    expect(idsA.filter((id) => seededB.includes(id))).toEqual([]);
    expect(idsB.filter((id) => seededA.includes(id))).toEqual([]);
    const tenantsOfA = await h.migrator.accessLog.findMany({
      where: { id: { in: idsA } },
      select: { tenantId: true },
    });
    expect(new Set(tenantsOfA.map((r) => r.tenantId))).toEqual(new Set([a.id]));
  });

  it.each([[{ actorId: 'actor-b' }], [{ resourceId: EMPLOYEE_B }], [{ resourceType: 'units' }]])(
    'filtro com valor de B %j => vazio para A',
    async (query) => {
      await expect(allIds(adminA.token, query)).resolves.toEqual([]);
    },
  );

  it('header X-Tenant-Id / Tenant-Id de B é ignorado', async () => {
    const response = await list(adminA.token, { resourceType: 'employees' })
      .set('X-Tenant-Id', b.id)
      .set('Tenant-Id', b.id)
      .expect(200);
    expect((response.body as Page).data.map((i) => i.id)).toEqual([...seededA].reverse());
  });

  it('cursor fabricado com id de B não revela B (só posiciona dentro de A)', async () => {
    const forged = Buffer.from(
      JSON.stringify({ v: 1, t: at(10).toISOString(), i: seededB[0] }),
    ).toString('base64url');
    const ids = (
      (await list(adminA.token, { cursor: forged, limit: '200' }).expect(200)).body as Page
    ).data.map((i) => i.id);
    expect(ids.filter((id) => seededB.includes(id))).toEqual([]);
  });

  it('SQL cru como pontocerto_app no contexto de A não lê B (RLS)', async () => {
    const [, rows] = await h.app.$transaction([
      h.app.$executeRaw`SELECT set_config('app.tenant_id', ${a.id}, true)`,
      h.app.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM app.access_logs WHERE tenant_id = ${b.id}::uuid`,
    ]);
    expect(rows).toEqual([]);
  });

  it('SQL cru sem contexto => KT001', async () => {
    await expect(h.app.$queryRaw`SELECT id FROM app.access_logs`).rejects.toThrow(
      /tenant context missing/,
    );
  });

  it('INSERT como pontocerto_app no contexto de A com tenant_id de B => violação de RLS', async () => {
    await expect(
      h.app.$transaction([
        h.app.$executeRaw`SELECT set_config('app.tenant_id', ${a.id}, true)`,
        h.app.$executeRaw`
          INSERT INTO app.access_logs (id, tenant_id, request_id, actor_type, actor_id, method,
                                       route, resource_type, action, status_code)
          VALUES (${randomUUID()}::uuid, ${b.id}::uuid, 'r', 'client', 'x', 'GET', '/v1/x',
                  'x', 'read', 200)`,
      ]),
    ).rejects.toThrow(/row-level security/);
  });
});
