import { Controller, Get, Module, type Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../../src/app.module.js';
import { bootTestApp, buildTestConfig } from '../support/test-app.js';
import { AccessLogRouteRegistry } from '#platform/access-log/access-log-routes.js';
import {
  IS_PUBLIC_KEY,
  Public,
  REQUIRED_SCOPES_KEY,
  RequireScopes,
} from '#platform/auth-guard/auth.decorators.js';
import { AppConfig } from '#platform/config/app-config.js';
import { DatabaseRoleGuard } from '#platform/database/database-role.guard.js';

/**
 * "Toda rota tem `@RequireScopes()` ou `@Public()`" (coding-standards.md; Story 1.3a
 * Task 8.3): percorre todos os controllers registrados no `AppModule` de **produção** e
 * falha se algum handler HTTP não tiver uma das duas decisões explícitas.
 */

interface RouteDecision {
  readonly route: string;
  readonly isPublic: boolean;
  readonly scopes: readonly string[];
}

function listRoutes(container: ModulesContainer): RouteDecision[] {
  const routes: RouteDecision[] = [];
  for (const moduleRef of container.values()) {
    for (const wrapper of moduleRef.controllers.values()) {
      const controller = wrapper.metatype as Type | null;
      if (controller === null) continue;
      const prototype = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        if (Reflect.getMetadata(METHOD_METADATA, handler) === undefined) continue;
        const read = <T>(key: string): T | undefined =>
          (Reflect.getMetadata(key, handler) as T | undefined) ??
          (Reflect.getMetadata(key, controller) as T | undefined);
        routes.push({
          route: `${controller.name}.${name} (${String(Reflect.getMetadata(PATH_METADATA, controller))})`,
          isPublic: read<boolean>(IS_PUBLIC_KEY) === true,
          scopes: read<string[]>(REQUIRED_SCOPES_KEY) ?? [],
        });
      }
    }
  }
  return routes;
}

const undecided = (routes: readonly RouteDecision[]): string[] =>
  routes.filter((r) => !r.isPublic && r.scopes.length === 0).map((r) => r.route);

describe('toda rota tem scope ou @Public() (AppModule de produção)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await bootTestApp({ config: buildTestConfig(), skipDatabaseRoleGuard: true });
  });

  afterAll(async () => {
    await app.close();
  });

  it('encontra as rotas registradas (inclui GET /v1/health)', () => {
    const routes = listRoutes(app.get(ModulesContainer));
    expect(routes.map((r) => r.route)).toContain('HealthController.check (health)');
  });

  it('nenhuma rota sem @RequireScopes() ou @Public()', () => {
    expect(undecided(listRoutes(app.get(ModulesContainer)))).toEqual([]);
  });

  it('rotas protegidas de produção: access-logs (1.4), unidades (1.6) e colaboradores (1.7), com seus scopes', () => {
    // D5: a primeira rota protegida de produção é GET /v1/access-logs (Story 1.4); a 1.6 traz
    // as cinco rotas de unidades e a 1.7 as sete de colaboradores (ADR-013, C9: :read e :write
    // independentes).
    const protectedRoutes = listRoutes(app.get(ModulesContainer))
      .filter((r) => !r.isPublic)
      .sort((x, y) => x.route.localeCompare(y.route));
    expect(protectedRoutes).toEqual([
      {
        route: 'AccessLogsController.list (access-logs)',
        isPublic: false,
        scopes: ['access-logs:read'],
      },
      {
        route: 'EmployeesController.clearTermination (employees)',
        isPublic: false,
        scopes: ['employees:write'],
      },
      {
        route: 'EmployeesController.create (employees)',
        isPublic: false,
        scopes: ['employees:write'],
      },
      { route: 'EmployeesController.get (employees)', isPublic: false, scopes: ['employees:read'] },
      {
        route: 'EmployeesController.inactivate (employees)',
        isPublic: false,
        scopes: ['employees:write'],
      },
      {
        route: 'EmployeesController.list (employees)',
        isPublic: false,
        scopes: ['employees:read'],
      },
      {
        route: 'EmployeesController.setTermination (employees)',
        isPublic: false,
        scopes: ['employees:write'],
      },
      {
        route: 'EmployeesController.update (employees)',
        isPublic: false,
        scopes: ['employees:write'],
      },
      { route: 'UnitsController.create (units)', isPublic: false, scopes: ['units:write'] },
      { route: 'UnitsController.get (units)', isPublic: false, scopes: ['units:read'] },
      { route: 'UnitsController.inactivate (units)', isPublic: false, scopes: ['units:write'] },
      { route: 'UnitsController.list (units)', isPublic: false, scopes: ['units:read'] },
      { route: 'UnitsController.update (units)', isPublic: false, scopes: ['units:write'] },
    ]);
  });

  it('unidades: nenhuma rota com @SkipAccessLog() e a rota de ação com @AccessLogAction(update)', () => {
    const registry = app.get(AccessLogRouteRegistry);
    const units = registry.list().filter((r) => r.path.startsWith('/v1/units'));
    expect(units.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /v1/units',
      'GET /v1/units/:id',
      'PATCH /v1/units/:id',
      'POST /v1/units',
      'POST /v1/units/:id/inactivate',
    ]);
    expect(units.filter((r) => r.skip || r.isPublic)).toEqual([]);
    expect(registry.lookup('POST', '/v1/units/:id/inactivate')?.action).toBe('update');
    expect(units.filter((r) => r.path !== '/v1/units/:id/inactivate').map((r) => r.action)).toEqual(
      [undefined, undefined, undefined, undefined],
    );
  });
});

describe('colaboradores: log de acesso (Story 1.7; ADR-013 Adendo A, E6)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await bootTestApp({ config: buildTestConfig(), skipDatabaseRoleGuard: true });
  });

  afterAll(async () => {
    await app.close();
  });

  it('as sete rotas, nenhuma com @SkipAccessLog(); inactivate e as duas de termination com @AccessLogAction(update)', () => {
    const registry = app.get(AccessLogRouteRegistry);
    const employees = registry.list().filter((r) => r.path.startsWith('/v1/employees'));
    expect(employees.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'DELETE /v1/employees/:id/termination',
      'GET /v1/employees',
      'GET /v1/employees/:id',
      'PATCH /v1/employees/:id',
      'POST /v1/employees',
      'POST /v1/employees/:id/inactivate',
      'PUT /v1/employees/:id/termination',
    ]);
    expect(employees.filter((r) => r.skip || r.isPublic)).toEqual([]);
    expect(registry.lookup('POST', '/v1/employees/:id/inactivate')?.action).toBe('update');
    expect(registry.lookup('PUT', '/v1/employees/:id/termination')?.action).toBe('update');
    expect(registry.lookup('DELETE', '/v1/employees/:id/termination')?.action).toBe('update');
    expect(
      employees
        .filter((r) => !r.path.endsWith('/inactivate') && !r.path.endsWith('/termination'))
        .map((r) => r.action),
    ).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('o próprio teste detecta rota sem decisão (controle positivo)', () => {
  @Controller({ path: 'undecided', version: '1' })
  class UndecidedController {
    @Get()
    open(): string {
      return 'x';
    }
  }

  @Controller({ path: 'decided', version: '1' })
  class DecidedController {
    @Get('public')
    @Public()
    pub(): string {
      return 'x';
    }

    @Get('scoped')
    @RequireScopes('units:read')
    scoped(): string {
      return 'x';
    }
  }

  @Module({ controllers: [UndecidedController, DecidedController] })
  class FixtureModule {}

  it('aponta só o handler sem decisão', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule, FixtureModule] })
      .overrideProvider(AppConfig)
      .useValue(buildTestConfig())
      .overrideProvider(DatabaseRoleGuard)
      .useValue({})
      .compile();
    try {
      expect(undecided(listRoutes(moduleRef.get(ModulesContainer)))).toEqual([
        'UndecidedController.open (undecided)',
      ]);
    } finally {
      await moduleRef.close();
    }
  });
});
