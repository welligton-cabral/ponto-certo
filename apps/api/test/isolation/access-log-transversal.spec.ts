import { randomUUID } from 'node:crypto';

import { Controller, Get, Module, Post, type Type } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../../src/app.module.js';
import { createIsolationHarness, type IsolationHarness } from '../setup/isolation-harness.js';
import { bootIsolationApp, signTenantAdminToken } from '../setup/token-factory.js';
import { AccessLogProbeModule } from '../support/access-log-probe.controller.js';
import { generateTestJwks } from '../support/jwks.js';
import { buildTestConfig } from '../support/test-app.js';
import {
  type AccessLogRouteDescriptor,
  AccessLogRouteRegistry,
} from '#platform/access-log/access-log-routes.js';
import { AccessLogAction, SkipAccessLog } from '#platform/access-log/access-log.decorators.js';
import { RequireScopes } from '#platform/auth-guard/auth.decorators.js';
import { SCOPES } from '#platform/auth-guard/scopes.js';
import { AppConfig } from '#platform/config/app-config.js';
import { DatabaseRoleGuard } from '#platform/database/database-role.guard.js';

/**
 * Log de acesso transversal (Story 1.4 AC4; testing-strategy.md "1 registro por chamada";
 * ADR-007 Adendo A, L4/L9): percorre **todas** as rotas `/v1` registradas no Nest (até a
 * 1.10, pela enumeração dos controllers; a 1.10 troca a fonte para o `openapi.json`) — as
 * de produção, a sonda `/v1/test-probe` e as sondas `/v1/test-records` (controle positivo:
 * rotas registradas só no teste, sem nenhum código de log, geram registro) — e verifica 1
 * registro por chamada. Falha se uma rota não pública não gerar registro, se tiver
 * `@SkipAccessLog()` ou se um `POST` com parâmetro não declarar `@AccessLogAction()`.
 */

/** Rotas não públicas com `@SkipAccessLog()` (proibido: opt-out só para `health`/`docs`). */
const skippedProtectedRoutes = (routes: readonly AccessLogRouteDescriptor[]): string[] =>
  routes.filter((r) => !r.isPublic && r.skip).map((r) => r.handler);

/** `POST` com parâmetro na rota sem `@AccessLogAction()` (rota de ação; L4). */
const actionRoutesWithoutAction = (routes: readonly AccessLogRouteDescriptor[]): string[] =>
  routes
    .filter((r) => !r.isPublic && r.method === 'POST' && r.path.includes('/:'))
    .filter((r) => r.action === undefined)
    .map((r) => r.handler);

/** Handlers HTTP pela enumeração independente dos controllers (técnica de route-scopes). */
function controllerHandlers(container: ModulesContainer): string[] {
  const handlers: string[] = [];
  for (const moduleRef of container.values()) {
    for (const wrapper of moduleRef.controllers.values()) {
      const controller = wrapper.metatype as Type | null;
      if (controller === null) continue;
      const prototype = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        if (Reflect.getMetadata(METHOD_METADATA, handler) === undefined) continue;
        handlers.push(`${controller.name}.${name}`);
      }
    }
  }
  return handlers.sort();
}

const toUrl = (path: string, id: string): string => path.replace(/:[A-Za-z_]+/g, id);

let h: IsolationHarness;
let app: NestExpressApplication;
let token: string;
let routes: readonly AccessLogRouteDescriptor[];

beforeAll(async () => {
  h = await createIsolationHarness();
  const jwks = generateTestJwks();
  app = await bootIsolationApp(h, jwks, { extraModules: [AccessLogProbeModule] });
  const tenant = await h.createTenant('transversal');
  await h.ctx.runInTenant(tenant.id, () =>
    h.tenantPrisma.client.tenantSettings.create({ data: {} }),
  );
  ({ token } = await signTenantAdminToken(jwks, tenant.id, { scopes: [...SCOPES] }));
  routes = app.get(AccessLogRouteRegistry).list();
});

afterAll(async () => {
  await app?.close();
  await h?.close();
});

const call = (route: AccessLogRouteDescriptor, withToken: boolean): request.Test => {
  const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  const test = request(app.getHttpServer())[method](toUrl(route.path, randomUUID()));
  return withToken ? test.set('Authorization', `Bearer ${token}`) : test;
};

const recordsOf = (requestId: string) => h.migrator.accessLog.findMany({ where: { requestId } });

describe('AC4 — toda rota /v1 gera registro sem código por endpoint', () => {
  it('o registro de rotas cobre todos os handlers do Nest (produção + sondas)', () => {
    const handlers = controllerHandlers(app.get(ModulesContainer));
    expect([...new Set(routes.map((r) => r.handler))].sort()).toEqual(handlers);
    expect(handlers).toEqual(
      expect.arrayContaining([
        'AccessLogsController.list',
        'UnitsController.create',
        'UnitsController.list',
        'UnitsController.get',
        'UnitsController.update',
        'UnitsController.inactivate',
        'EmployeesController.create',
        'EmployeesController.list',
        'EmployeesController.get',
        'EmployeesController.update',
        'EmployeesController.inactivate',
        'EmployeesController.setTermination',
        'EmployeesController.clearTermination',
        'HealthController.check',
        'TestProbeController.read',
        'AccessLogProbeController.read',
      ]),
    );
  });

  it('nenhuma rota não pública tem @SkipAccessLog()', () => {
    expect(skippedProtectedRoutes(routes)).toEqual([]);
  });

  it('todo POST com parâmetro na rota declara @AccessLogAction()', () => {
    expect(actionRoutesWithoutAction(routes)).toEqual([]);
  });

  it('cada chamada autenticada a rota não pública => exatamente 1 registro, com o template da rota', async () => {
    const protectedRoutes = routes.filter((r) => !r.isPublic);
    expect(protectedRoutes.length).toBeGreaterThanOrEqual(10);
    const problems: string[] = [];
    for (const route of protectedRoutes) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await call(route, true);
        const records = await recordsOf(response.headers['x-request-id'] as string);
        // L3: 429 nunca é registrado (única exceção à regra de 1 registro).
        const expected = response.status === 429 ? 0 : 1;
        if (records.length !== expected) {
          problems.push(
            `${route.method} ${route.path} (${String(response.status)}): ${String(records.length)} registros`,
          );
        }
        const [record] = records;
        if (
          record !== undefined &&
          (record.route !== route.path || record.method !== route.method)
        ) {
          problems.push(
            `${route.method} ${route.path}: gravado como ${record.method} ${record.route}`,
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('rotas públicas não geram registro', async () => {
    const publicRoutes = routes.filter((r) => r.isPublic);
    expect(publicRoutes.map((r) => r.handler)).toContain('HealthController.check');
    for (const route of publicRoutes) {
      const response = await call(route, false);
      await expect(
        recordsOf(response.headers['x-request-id'] as string),
        `${route.method} ${route.path}`,
      ).resolves.toEqual([]);
    }
  });
});

describe('o próprio teste detecta rota fora da regra (controle negativo)', () => {
  @Controller({ path: 'bad', version: '1' })
  class BadController {
    @Get()
    @RequireScopes('units:read')
    @SkipAccessLog()
    hidden(): string {
      return 'x';
    }

    @Post(':id/archive')
    @RequireScopes('units:read')
    archive(): string {
      return 'x';
    }

    @Post(':id/export')
    @RequireScopes('units:read')
    @AccessLogAction('export')
    exportOne(): string {
      return 'x';
    }
  }

  @Module({ controllers: [BadController] })
  class BadModule {}

  it('aponta @SkipAccessLog em rota protegida e POST de ação sem @AccessLogAction', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule, BadModule] })
      .overrideProvider(AppConfig)
      .useValue(buildTestConfig())
      .overrideProvider(DatabaseRoleGuard)
      .useValue({})
      .compile();
    try {
      const registry = moduleRef.get(AccessLogRouteRegistry);
      registry.onModuleInit();
      expect(skippedProtectedRoutes(registry.list())).toEqual(['BadController.hidden']);
      expect(actionRoutesWithoutAction(registry.list())).toEqual(['BadController.archive']);
    } finally {
      await moduleRef.close();
    }
  });
});
