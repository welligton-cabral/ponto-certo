import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createIsolationHarness,
  type IsolationHarness,
  type SeededTenant,
} from '../setup/isolation-harness.js';
import {
  bootIsolationApp,
  createIntegrationClient,
  type IntegrationClient,
  issueAccessToken,
} from '../setup/token-factory.js';
import { decodeJwt, generateTestJwks, signTestToken } from '../support/jwks.js';
import type { OAuthJwks } from '#platform/config/oauth-jwks.js';

/**
 * Nível HTTP do isolamento (Story 1.3a AC2/AC3; ADR-001 Adendo A7): tokens de A e B
 * emitidos pelo próprio `oidc-provider`; o tenant do contexto vem só do `tid`; `tenantId`
 * forjado em header/query/body é ignorado; a leitura pelo `TenantPrismaService` com token
 * de A nunca alcança B. Rota protegida: sonda só de teste `/v1/test-probe` (D5). O bloco
 * cresce com as 1.4/1.6+ (rotas reais).
 */

let h: IsolationHarness;
let app: NestExpressApplication;
let jwks: OAuthJwks;
let a: SeededTenant;
let b: SeededTenant;
let clientA: IntegrationClient;
let clientB: IntegrationClient;
let tokenA: string;
let tokenB: string;

const PROBE = '/v1/test-probe';
const probe = (token: string): request.Test =>
  request(app.getHttpServer()).get(PROBE).set('Authorization', `Bearer ${token}`);

beforeAll(async () => {
  h = await createIsolationHarness();
  jwks = generateTestJwks();
  app = await bootIsolationApp(h, jwks);
  a = await h.createTenant('http-a');
  b = await h.createTenant('http-b');
  for (const tenant of [a, b]) {
    await h.ctx.runInTenant(tenant.id, () =>
      h.tenantPrisma.client.tenantSettings.create({ data: {} }),
    );
  }
  clientA = await createIntegrationClient(h, a.id, ['units:read']);
  clientB = await createIntegrationClient(h, b.id, ['units:read', 'employees:read']);
  tokenA = await issueAccessToken(app, clientA);
  tokenB = await issueAccessToken(app, clientB);
});

afterAll(async () => {
  await app?.close();
  await h?.close();
});

describe('tenant do contexto = tid do token (AC2)', () => {
  it('token de A => contexto A, ator client, scopes do token; lê só tenant_settings de A', async () => {
    const response = await probe(tokenA).expect(200);
    expect(response.body).toEqual({
      tenantId: a.id,
      actor: { type: 'client', subject: clientA.clientId, clientId: clientA.clientId },
      scopes: ['units:read'],
      settingsTenantIds: [a.id],
    });
  });

  it('token de B => contexto B; nenhuma leitura de A', async () => {
    const response = await probe(tokenB).expect(200);
    expect(response.body.tenantId).toBe(b.id);
    expect(response.body.settingsTenantIds).toEqual([b.id]);
  });

  it('tenantId de B forjado em header, query e body é ignorado com token de A', async () => {
    const forged = await request(app.getHttpServer())
      .post(`${PROBE}?tenantId=${b.id}&tid=${b.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .set('X-Tenant-Id', b.id)
      .set('Tenant-Id', b.id)
      .send({ tenantId: b.id, tid: b.id })
      .expect(201);
    expect(forged.body.tenantId).toBe(a.id);
    expect(forged.body.settingsTenantIds).toEqual([a.id]);
  });

  it('requisições concorrentes de A e B não misturam contexto', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => probe(i % 2 === 0 ? tokenA : tokenB).expect(200)),
    );
    results.forEach((response, i) => {
      const expected = i % 2 === 0 ? a.id : b.id;
      expect(response.body.tenantId).toBe(expected);
      expect(response.body.settingsTenantIds).toEqual([expected]);
    });
  });
});

describe('/v1 protegida recusa token inválido (AC3)', () => {
  it('sem token => 401 problem+json', async () => {
    const response = await request(app.getHttpServer()).get(PROBE).expect(401);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.body.code).toBe('UNAUTHENTICATED');
  });

  it('token real de A adulterado para tid de B => 401', async () => {
    const [header, payload, signature] = tokenA.split('.');
    const claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')) as object;
    const forged = Buffer.from(JSON.stringify({ ...claims, tid: b.id })).toString('base64url');
    await probe(`${header}.${forged}.${signature}`).expect(401);
  });

  it('token expirado assinado com a chave do servidor => 401', async () => {
    const { payload } = decodeJwt(tokenA);
    const key = jwks.keys[0];
    if (key === undefined) throw new Error('sem chave');
    const expired = await signTestToken(key, {
      ...payload,
      iat: (payload.iat ?? 0) - 3600,
      exp: Math.floor(Date.now() / 1000) - 120,
    });
    await probe(expired).expect(401);
  });

  it('token de outro emissor (outra chave) => 401', async () => {
    const other = generateTestJwks().keys[0];
    if (other === undefined) throw new Error('sem chave');
    await probe(await signTestToken(other, decodeJwt(tokenA).payload)).expect(401);
  });

  it('token válido sem o scope da rota => 403 INSUFFICIENT_SCOPE', async () => {
    const onlyEmployees = await issueAccessToken(app, clientB, { scope: 'employees:read' });
    const response = await probe(onlyEmployees).expect(403);
    expect(response.body.code).toBe('INSUFFICIENT_SCOPE');
  });

  it('/v1/health continua público', async () => {
    await request(app.getHttpServer()).get('/v1/health').expect(200);
  });
});
