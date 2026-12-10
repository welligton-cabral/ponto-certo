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
  requestToken,
} from '../setup/token-factory.js';
import { decodeJwt, generateTestJwks } from '../support/jwks.js';
import { TEST_BASE_URL } from '../support/test-app.js';
import type { OAuthJwks } from '#platform/config/oauth-jwks.js';

/**
 * Servidor de autorização contra PostgreSQL real (Story 1.3a AC1; ADR-002 Adendo A,
 * D1/D5/D6/D7/D11): `POST /oauth/token` com client credentials e as recusas.
 *
 * Inclui o teste de integração **obrigatório** do ponto de extensão não documentado
 * `Client.prototype.compareClientSecret` (D1): segredo correto => token; segredo errado,
 * vazio ou o próprio hash enviado como segredo => `invalid_client`.
 */

let h: IsolationHarness;
let app: NestExpressApplication;
let jwks: OAuthJwks;
let tenant: SeededTenant;
let client: IntegrationClient;

const INVALID_CLIENT = { error: 'invalid_client' };

beforeAll(async () => {
  h = await createIsolationHarness();
  jwks = generateTestJwks(2);
  app = await bootIsolationApp(h, jwks);
  tenant = await h.createTenant('oauth');
  client = await createIntegrationClient(h, tenant.id, ['units:read', 'employees:read']);
});

afterAll(async () => {
  await app?.close();
  await h?.close();
});

describe('POST /oauth/token — client credentials válido (AC1)', () => {
  it('emite JWT ES256 at+jwt com iss, aud /v1, exp ≤ 15 min, tid, scope, client_id, jti, actor_type', async () => {
    const response = await requestToken(app, client).expect(200);
    expect(response.body).toMatchObject({ token_type: 'Bearer', expires_in: 900 });
    expect(response.body).not.toHaveProperty('refresh_token');
    expect(response.body).not.toHaveProperty('id_token');

    const { header, payload } = decodeJwt(response.body.access_token as string);
    // Assina com a PRIMEIRA chave do conjunto (D2).
    expect(header).toEqual({ alg: 'ES256', typ: 'at+jwt', kid: jwks.keys[0]?.kid });
    expect(payload).toMatchObject({
      iss: `${TEST_BASE_URL}/oauth`,
      aud: `${TEST_BASE_URL}/v1`,
      sub: client.clientId,
      client_id: client.clientId,
      tid: tenant.id,
      actor_type: 'client',
      scope: 'units:read employees:read',
    });
    expect(typeof payload.jti).toBe('string');
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(900);
    expect(payload).not.toHaveProperty('act');
  });

  it('scope omitido => todos os atribuídos; subconjunto pedido => só ele (D5)', async () => {
    const subset = await requestToken(app, client, { scope: 'employees:read' }).expect(200);
    expect(decodeJwt(subset.body.access_token as string).payload.scope).toBe('employees:read');
  });

  it('resource explícito /v1 é aceito; outro resource => invalid_target', async () => {
    await requestToken(app, client, { resource: `${TEST_BASE_URL}/v1` }).expect(200);
    const other = await requestToken(app, client, { resource: 'https://evil.example/v1' });
    expect(other.status).toBe(400);
    expect(other.body).toMatchObject({ error: 'invalid_target' });
  });

  it('o tid vem da linha do cliente: parâmetro tid/tenantId na requisição é ignorado (AC2)', async () => {
    const response = await requestToken(app, client, {
      tid: '0195f3a0-0000-7000-8000-00000000000b',
      tenantId: '0195f3a0-0000-7000-8000-00000000000b',
    }).expect(200);
    expect(decodeJwt(response.body.access_token as string).payload.tid).toBe(tenant.id);
  });

  it('JWT de client credentials não é persistido (nenhuma linha em auth.oidc_payloads; D6)', async () => {
    await expect(
      h.migrator.oidcPayload.count({
        where: { kind: { in: ['ClientCredentials', 'AccessToken', 'Grant'] } },
      }),
    ).resolves.toBe(0);
  });
});

describe('compareClientSecret substituído (D1) — teste obrigatório', () => {
  it('segredo correto => 200', async () => {
    await requestToken(app, client).expect(200);
  });

  it.each([
    ['segredo errado', () => `${client.clientSecret.slice(0, -2)}xx`],
    ['segredo de outro formato', () => 'kcs_nao-e-este'],
    [
      'o próprio hash enviado como segredo',
      async () => {
        const row = await h.migrator.oAuthClient.findUniqueOrThrow({
          where: { clientId: client.clientId },
        });
        return row.secretHash ?? '';
      },
    ],
  ])('%s => 401 invalid_client', async (_label, secret) => {
    const response = await requestToken(app, {
      clientId: client.clientId,
      clientSecret: await secret(),
    });
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject(INVALID_CLIENT);
  });

  it('segredo vazio no Basic => recusado (400 invalid_request da biblioteca)', async () => {
    const basic = Buffer.from(`${client.clientId}:`).toString('base64');
    const response = await request(app.getHttpServer())
      .post('/oauth/token')
      .set('Authorization', `Basic ${basic}`)
      .type('form')
      .send({ grant_type: 'client_credentials' });
    expect(response.status).toBe(400);
    expect(response.body).not.toHaveProperty('access_token');
  });

  it('o banco guarda só o hash scrypt autodescritivo, nunca o segredo', async () => {
    const row = await h.migrator.oAuthClient.findUniqueOrThrow({
      where: { clientId: client.clientId },
    });
    expect(row.secretHash).toMatch(/^scrypt\$v=1\$ln=14,r=8,p=1\$[\w-]+\$[\w-]+$/);
    expect(row.secretHash).not.toContain(client.clientSecret);
  });
});

describe('recusas (AC1; D5, D7, D11)', () => {
  it('cliente inexistente => invalid_client', async () => {
    const response = await requestToken(app, {
      clientId: 'kci_inexistente',
      clientSecret: client.clientSecret,
    });
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject(INVALID_CLIENT);
  });

  it('scope não atribuído => invalid_scope', async () => {
    const response = await requestToken(app, client, { scope: 'units:read punches:write' });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: 'invalid_scope' });
  });

  it('access-logs:read gravado direto no banco não é emitido (política D5 na emissão)', async () => {
    const tampered = await createIntegrationClient(h, tenant.id, ['units:read']);
    await h.migrator.oAuthClient.update({
      where: { clientId: tampered.clientId },
      data: { scopes: ['units:read', 'access-logs:read'] },
    });

    const omitted = await requestToken(app, tampered).expect(200);
    expect(decodeJwt(omitted.body.access_token as string).payload.scope).toBe('units:read');

    const explicit = await requestToken(app, tampered, { scope: 'access-logs:read' });
    expect(explicit.status).toBe(400);
    expect(explicit.body).toMatchObject({ error: 'invalid_scope' });
    expect(explicit.body).not.toHaveProperty('access_token');
  });

  it('scope desconhecido => invalid_scope', async () => {
    const response = await requestToken(app, client, { scope: 'foo:bar' });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: 'invalid_scope' });
  });

  it.each(['password', 'refresh_token', 'authorization_code', 'implicit'])(
    'grant %s não habilitado => erro OAuth, sem token',
    async (grantType) => {
      const response = await requestToken(app, client, {
        grant_type: grantType,
        username: 'a',
        password: 'b',
        refresh_token: 'x',
        code: 'x',
        redirect_uri: 'https://example.test/cb',
      });
      expect(response.status).toBe(400);
      expect(['unsupported_grant_type', 'unauthorized_client', 'invalid_grant']).toContain(
        response.body.error,
      );
      expect(response.body).not.toHaveProperty('access_token');
    },
  );

  it('client_secret_post (segredo no corpo) é recusado: só client_secret_basic', async () => {
    const response = await request(app.getHttpServer()).post('/oauth/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.clientId,
      client_secret: client.clientSecret,
    });
    expect(response.status).toBe(401);
    expect(response.body).not.toHaveProperty('access_token');
  });

  it('cliente desativado => invalid_client genérico', async () => {
    const disabled = await createIntegrationClient(h, tenant.id);
    await h.migrator.oAuthClient.update({
      where: { clientId: disabled.clientId },
      data: { status: 'disabled' },
    });
    const response = await requestToken(app, disabled);
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject(INVALID_CLIENT);
  });

  it('tenant suspenso => invalid_client genérico (D7); reativado volta a emitir', async () => {
    const suspendedTenant = await h.createTenant('suspended');
    const suspendedClient = await createIntegrationClient(h, suspendedTenant.id);
    await requestToken(app, suspendedClient).expect(200);

    await h.migrator.tenant.update({
      where: { id: suspendedTenant.id },
      data: { status: 'suspended' },
    });
    const refused = await requestToken(app, suspendedClient);
    expect(refused.status).toBe(401);
    expect(refused.body).toMatchObject(INVALID_CLIENT);

    await h.migrator.tenant.update({
      where: { id: suspendedTenant.id },
      data: { status: 'active' },
    });
    await requestToken(app, suspendedClient).expect(200);
  });

  it('cliente sem o grant client_credentials atribuído => invalid_client', async () => {
    const other = await createIntegrationClient(h, tenant.id);
    await h.migrator.oAuthClient.update({
      where: { clientId: other.clientId },
      data: { grantTypes: ['authorization_code'] },
    });
    const response = await requestToken(app, other);
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject(INVALID_CLIENT);
  });
});
