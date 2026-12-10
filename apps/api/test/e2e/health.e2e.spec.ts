import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { bootTestApp, buildTestConfig } from '../support/test-app.js';
import { readPackageVersion } from '#platform/config/app-config.js';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';

// O health não toca o banco: as URLs de banco são válidas e inalcançáveis. A guarda de
// papel do banco (SEC-001), que conecta no bootstrap, é coberta pela suíte de isolamento
// contra PostgreSQL real e fica desligada aqui.
describe('GET /v1/health (e2e)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await bootTestApp({
      config: buildTestConfig({ env: { GIT_COMMIT_SHA: COMMIT } }),
      skipDatabaseRoleGuard: true,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('responde 200 com status, version e commit (rota @Public, sem token)', async () => {
    const response = await request(app.getHttpServer()).get('/v1/health').expect(200);

    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.body).toEqual({
      status: 'ok',
      version: readPackageVersion(),
      commit: COMMIT,
    });
  });

  it('ignora ?deep=true e devolve a mesma resposta rasa (Resolução G4)', async () => {
    const shallow = await request(app.getHttpServer()).get('/v1/health').expect(200);
    const deep = await request(app.getHttpServer()).get('/v1/health?deep=true').expect(200);

    expect(deep.body).toEqual(shallow.body);
  });

  it('não expõe a rota sem o prefixo /v1', async () => {
    await request(app.getHttpServer()).get('/health').expect(404);
  });

  it('não expõe versões inexistentes', async () => {
    await request(app.getHttpServer()).get('/v2/health').expect(404);
  });
});
