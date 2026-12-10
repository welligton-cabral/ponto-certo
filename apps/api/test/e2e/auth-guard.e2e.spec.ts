import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { generateTestJwk, signTestToken, unsignedToken } from '../support/jwks.js';
import { bootTestApp, buildTestConfig, TEST_BASE_URL } from '../support/test-app.js';
import type { OAuthPrivateJwk } from '#platform/config/oauth-jwks.js';

/**
 * Resource server sem banco (Story 1.3a AC3; ADR-002 Adendo A, D6/D8): `/v1` protegida
 * recusa token ausente/inválido com 401 `problem+json`, scope ausente com 403, e `/oauth`
 * publica só a parte pública do JWKS. Fluxos com token válido que tocam dados ficam na
 * suíte de isolamento (banco real).
 */

const TENANT = '0195f3a0-0000-7000-8000-00000000000a';
const PROBE = '/v1/test-probe';

let app: NestExpressApplication;
let signingKey: OAuthPrivateJwk;
let foreignKey: OAuthPrivateJwk;

const now = (): number => Math.floor(Date.now() / 1000);
const claims = (overrides: Record<string, unknown> = {}) => ({
  iss: `${TEST_BASE_URL}/oauth`,
  aud: `${TEST_BASE_URL}/v1`,
  sub: 'kci_test',
  client_id: 'kci_test',
  jti: 'jti-1',
  tid: TENANT,
  scope: 'units:read',
  actor_type: 'client',
  iat: now(),
  exp: now() + 300,
  ...overrides,
});

beforeAll(async () => {
  signingKey = generateTestJwk('test-signing');
  foreignKey = generateTestJwk('test-signing'); // mesmo kid, outra chave
  app = await bootTestApp({
    config: buildTestConfig({ jwks: { keys: [signingKey] } }),
    withProbe: true,
    skipDatabaseRoleGuard: true,
  });
});

afterAll(async () => {
  await app.close();
});

const expectUnauthenticated = (response: request.Response, presented: boolean): void => {
  expect(response.status).toBe(401);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(response.headers['www-authenticate']).toBe(
    presented ? 'Bearer error="invalid_token"' : 'Bearer',
  );
  expect(response.body).toMatchObject({
    type: `${TEST_BASE_URL}/docs/errors#UNAUTHENTICATED`,
    status: 401,
    code: 'UNAUTHENTICATED',
    instance: PROBE,
  });
  expect(response.body.requestId).toBe(response.headers['x-request-id']);
  expect(JSON.stringify(response.body)).not.toMatch(/stack|at .*\.ts/);
};

describe('/v1 protegida sem token válido => 401 UNAUTHENTICATED (AC3)', () => {
  it('sem Authorization', async () => {
    expectUnauthenticated(await request(app.getHttpServer()).get(PROBE), false);
  });

  it.each([
    ['esquema Basic', 'Basic abc'],
    ['Bearer vazio', 'Bearer '],
    ['token malformado', 'Bearer not-a-jwt'],
    ['dois tokens', 'Bearer a.b.c d.e.f'],
  ])('%s', async (_label, header) => {
    expectUnauthenticated(
      await request(app.getHttpServer()).get(PROBE).set('Authorization', header),
      true,
    );
  });

  const cases: [string, () => Promise<string>][] = [
    ['alg none', async () => unsignedToken(claims())],
    ['assinatura de outra chave', () => signTestToken(foreignKey, claims())],
    ['aud errado', () => signTestToken(signingKey, claims({ aud: `${TEST_BASE_URL}/v2` }))],
    ['iss errado', () => signTestToken(signingKey, claims({ iss: 'https://evil.example/oauth' }))],
    [
      'expirado (além da tolerância de 30 s)',
      () => signTestToken(signingKey, claims({ iat: now() - 1000, exp: now() - 60 })),
    ],
    ['typ diferente de at+jwt', () => signTestToken(signingKey, claims(), { typ: 'JWT' })],
    ['sem tid', () => signTestToken(signingKey, claims({ tid: undefined }))],
    ['tid não UUID', () => signTestToken(signingKey, claims({ tid: 'tenant-a' }))],
    ['actor_type desconhecido', () => signTestToken(signingKey, claims({ actor_type: 'admin' }))],
    ['sem jti', () => signTestToken(signingKey, claims({ jti: undefined }))],
  ];

  it.each(cases)('%s', async (_label, build) => {
    const token = await build();
    expectUnauthenticated(
      await request(app.getHttpServer()).get(PROBE).set('Authorization', `Bearer ${token}`),
      true,
    );
  });

  it('token adulterado (payload trocado, assinatura original)', async () => {
    const token = await signTestToken(signingKey, claims());
    const [header, , signature] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify(claims({ tid: '0195f3a0-0000-7000-8000-00000000000b' })),
    ).toString('base64url');
    expectUnauthenticated(
      await request(app.getHttpServer())
        .get(PROBE)
        .set('Authorization', `Bearer ${header}.${forged}.${signature}`),
      true,
    );
  });

  it('POST também é protegido (antes de ler o corpo)', async () => {
    const response = await request(app.getHttpServer()).post(PROBE).send({ tenantId: TENANT });
    expectUnauthenticated(response, false);
  });
});

describe('scopes e erros (AC3; D8)', () => {
  it('token válido sem o scope, sem banco para o registro de acesso => 500 (falha fechada)', async () => {
    // Story 1.4 (ADR-007 Adendo A, L1/L3; OQ-31): o 403 de requisição autenticada é
    // registrado antes de responder; sem banco a gravação falha e a resposta vira 500
    // INTERNAL_ERROR. O 403 INSUFFICIENT_SCOPE com banco real está em
    // test/isolation/http-auth.spec.ts e access-logs-http.spec.ts.
    const token = await signTestToken(signingKey, claims({ scope: 'employees:read' }));
    const response = await request(app.getHttpServer())
      .get(PROBE)
      .set('Authorization', `Bearer ${token}`)
      .expect(500);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR', status: 500 });
    expect(response.body).not.toHaveProperty('detail');
  });

  it('rota inexistente => 404 RESOURCE_NOT_FOUND em problem+json, com X-Request-Id', async () => {
    const response = await request(app.getHttpServer()).get('/v1/nao-existe?x=1').expect(404);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.body).toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
      status: 404,
      instance: '/v1/nao-existe',
    });
    expect(response.body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers['x-request-id']).toBe(response.body.requestId);
  });

  it('X-Request-Id enviado pelo cliente não é adotado (id gerado pelo servidor)', async () => {
    const response = await request(app.getHttpServer())
      .get('/v1/health')
      .set('X-Request-Id', 'forjado')
      .expect(200);
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('/oauth (servidor de autorização; D2, D11)', () => {
  it('/oauth/jwks publica só a parte pública da chave', async () => {
    const response = await request(app.getHttpServer()).get('/oauth/jwks').expect(200);
    expect(response.body.keys).toEqual([
      expect.objectContaining({ kid: signingKey.kid, kty: 'EC', crv: 'P-256', alg: 'ES256' }),
    ]);
    expect(response.body.keys[0]).not.toHaveProperty('d');
  });

  it('discovery: issuer, só client_credentials e client_secret_basic; sem introspecção/revogação/registro/userinfo', async () => {
    const response = await request(app.getHttpServer())
      .get('/oauth/.well-known/openid-configuration')
      .expect(200);
    expect(response.body).toMatchObject({
      issuer: `${TEST_BASE_URL}/oauth`,
      // Endpoints vêm do Host da requisição (comportamento da biblioteca); o issuer é fixo.
      token_endpoint: expect.stringMatching(/\/oauth\/token$/),
      grant_types_supported: ['client_credentials'],
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
    });
    for (const endpoint of [
      'introspection_endpoint',
      'revocation_endpoint',
      'registration_endpoint',
      'userinfo_endpoint',
    ]) {
      expect(response.body).not.toHaveProperty(endpoint);
    }
  });

  it('erros de /oauth seguem o formato OAuth (RFC 6749), não problem+json', async () => {
    const response = await request(app.getHttpServer())
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'client_credentials' })
      .expect(400);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.body).toMatchObject({ error: 'invalid_request' });
  });

  it('devInteractions desligado: sem página de interação de desenvolvimento', async () => {
    const response = await request(app.getHttpServer()).get('/oauth/interaction/abc');
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});
