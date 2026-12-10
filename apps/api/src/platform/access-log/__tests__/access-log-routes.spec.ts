import { All, Controller, Get, Head, Post, Version, VERSION_NEUTRAL } from '@nestjs/common';
import { type DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';

import { AccessLogAction, SkipAccessLog } from '#platform/access-log/access-log.decorators.js';
import { AccessLogRouteRegistry, routeTemplates } from '#platform/access-log/access-log-routes.js';
import { Public, RequireScopes } from '#platform/auth-guard/auth.decorators.js';

/** Registro de rotas montado no bootstrap (ADR-007 Adendo A, L1). */

describe('routeTemplates (versionamento por URI, sem prefixo global)', () => {
  it.each([
    [['access-logs'], ['/'], '1', ['/v1/access-logs']],
    [['access-logs'], [''], '1', ['/v1/access-logs']],
    [['employees'], [':id'], '1', ['/v1/employees/:id']],
    [['/employees/'], ['/:id/legal-bases/'], '1', ['/v1/employees/:id/legal-bases']],
    [['units'], [], ['1', '2'], ['/v1/units', '/v2/units']],
    [['health'], ['/'], undefined, ['/health']],
    [[], ['/'], undefined, ['/']],
    [['a', 'b'], ['x'], '1', ['/v1/a/x', '/v1/b/x']],
  ] as const)('%j + %j (versão %j) => %j', (ctrl, method, version, expected) => {
    expect(routeTemplates(ctrl, method, version)).toEqual(expected);
  });

  it('VERSION_NEUTRAL => sem segmento de versão', () => {
    expect(routeTemplates(['x'], ['/'], VERSION_NEUTRAL)).toEqual(['/x']);
    expect(routeTemplates(['x'], ['/'], [VERSION_NEUTRAL, '1'])).toEqual(['/x', '/v1/x']);
  });
});

@Controller({ path: 'things', version: '1' })
class ThingsController {
  @Get()
  @RequireScopes('units:read')
  list(): string {
    return 'x';
  }

  @Get(':id')
  @RequireScopes('units:read')
  one(): string {
    return 'x';
  }

  @Post(':id/export')
  @RequireScopes('units:read')
  @AccessLogAction('export')
  exportOne(): string {
    return 'x';
  }

  @Head('ping')
  @RequireScopes('units:read')
  ping(): string {
    return 'x';
  }

  notARoute(): string {
    return 'x';
  }
}

@Public()
@SkipAccessLog()
@Controller({ path: 'health', version: '1' })
class OpenController {
  @Get()
  check(): string {
    return 'ok';
  }

  @All('any')
  @Version('2')
  any(): string {
    return 'x';
  }
}

const registryFor = (...controllers: (new () => unknown)[]): AccessLogRouteRegistry => {
  const discovery = {
    getControllers: () => [...controllers.map((metatype) => ({ metatype })), { metatype: null }],
  } as unknown as DiscoveryService;
  const registry = new AccessLogRouteRegistry(discovery, new MetadataScanner(), new Reflector());
  registry.onModuleInit();
  return registry;
};

describe('AccessLogRouteRegistry', () => {
  const registry = registryFor(ThingsController, OpenController);

  it('lista só handlers HTTP, com template, método e decisões de metadado', () => {
    expect(
      registry
        .list()
        .map((r) => `${r.method} ${r.path} ${r.handler}`)
        .sort(),
    ).toEqual([
      'ALL /v2/health/any OpenController.any',
      'GET /v1/health OpenController.check',
      'GET /v1/things ThingsController.list',
      'GET /v1/things/:id ThingsController.one',
      'HEAD /v1/things/ping ThingsController.ping',
      'POST /v1/things/:id/export ThingsController.exportOne',
    ]);
  });

  it('lê @Public, @SkipAccessLog (classe) e @AccessLogAction (método)', () => {
    expect(registry.lookup('GET', '/v1/health')).toMatchObject({ isPublic: true, skip: true });
    expect(registry.lookup('GET', '/v1/things')).toMatchObject({ isPublic: false, skip: false });
    expect(registry.lookup('GET', '/v1/things')?.action).toBeUndefined();
    expect(registry.lookup('post', '/v1/things/:id/export')?.action).toBe('export');
  });

  it('HEAD cai no GET da mesma rota; @All() é a última alternativa; desconhecida => undefined', () => {
    expect(registry.lookup('HEAD', '/v1/things/:id')?.handler).toBe('ThingsController.one');
    expect(registry.lookup('HEAD', '/v1/things/ping')?.handler).toBe('ThingsController.ping');
    expect(registry.lookup('DELETE', '/v2/health/any')?.handler).toBe('OpenController.any');
    expect(registry.lookup('GET', '/v1/nao-existe')).toBeUndefined();
    expect(registry.lookup('HEAD', '/v1/nao-existe')).toBeUndefined();
  });

  it('onModuleInit reconstrói o registro (idempotente)', () => {
    const before = registry.list().length;
    registry.onModuleInit();
    expect(registry.list()).toHaveLength(before);
  });
});
