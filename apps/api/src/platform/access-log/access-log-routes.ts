import { Injectable, type OnModuleInit, RequestMethod, VERSION_NEUTRAL } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, VERSION_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';

import {
  ACCESS_LOG_ACTION_KEY,
  SKIP_ACCESS_LOG_KEY,
} from '#platform/access-log/access-log.decorators.js';
import type { AccessLogAction } from '#platform/access-log/access-log.types.js';
import { IS_PUBLIC_KEY } from '#platform/auth-guard/auth.decorators.js';

/** Metadado de uma rota Nest relevante para o registro de acesso. */
export interface AccessLogRouteDescriptor {
  /** Método HTTP em maiúsculas (`ALL` para `@All()`). */
  readonly method: string;
  /** Template da rota como o Express o registra (`/v1/access-logs/:id`). */
  readonly path: string;
  /** `@Public()`: sem identidade, nunca gera registro. */
  readonly isPublic: boolean;
  /** `@SkipAccessLog()`. */
  readonly skip: boolean;
  /** `@AccessLogAction()`, se declarado. */
  readonly action?: AccessLogAction;
  /** `Controller.handler`, para mensagens de teste e diagnóstico. */
  readonly handler: string;
}

type VersionMetadata = string | symbol | readonly (string | symbol)[] | undefined;

const toArray = <T>(value: T | readonly T[] | undefined): readonly T[] => {
  if (value === undefined) return [];
  return Array.isArray(value) ? (value as readonly T[]) : [value as T];
};

/**
 * Templates de rota de um handler (versionamento por URI com prefixo `v`, sem prefixo
 * global — configuração de `configureHttpApp`): `/v<versão>/<controller>/<método>`, com
 * barras normalizadas. `VERSION_NEUTRAL` ou sem versão ⇒ sem segmento de versão.
 */
export function routeTemplates(
  controllerPaths: readonly string[],
  methodPaths: readonly string[],
  versions: VersionMetadata,
): string[] {
  const versionList = toArray<string | symbol>(versions as string | symbol | undefined);
  const prefixes =
    versionList.length === 0
      ? ['']
      : versionList.map((version) => (version === VERSION_NEUTRAL ? '' : `/v${String(version)}`));
  const templates: string[] = [];
  for (const prefix of prefixes) {
    for (const controllerPath of controllerPaths.length === 0 ? [''] : controllerPaths) {
      for (const methodPath of methodPaths.length === 0 ? [''] : methodPaths) {
        const joined = `/${[prefix, controllerPath, methodPath].join('/')}`
          .replace(/\/{2,}/g, '/')
          .replace(/(.)\/$/, '$1');
        templates.push(joined);
      }
    }
  }
  return [...new Set(templates)];
}

const routeKey = (method: string, path: string): string => `${method.toUpperCase()} ${path}`;

/**
 * Registro das rotas Nest montado no bootstrap a partir dos controllers
 * (`DiscoveryService`/`MetadataScanner` do `@nestjs/core`; ADR-007 Adendo A, L1). O
 * `AccessLogInterceptor` e o `ProblemDetailsFilter` resolvem o descritor pelo mesmo
 * registro (`método + req.route.path`), para que sucesso e erro da mesma rota gerem o mesmo
 * `resource_type`/`action` — o filtro não recebe o handler quando a exceção vem de guard.
 */
@Injectable()
export class AccessLogRouteRegistry implements OnModuleInit {
  private readonly routes = new Map<string, AccessLogRouteDescriptor>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  onModuleInit(): void {
    this.routes.clear();
    for (const wrapper of this.discovery.getControllers()) {
      const controller = wrapper.metatype as (new (...args: never[]) => unknown) | null;
      if (typeof controller !== 'function') continue;
      const prototype = controller.prototype as Record<string, unknown>;
      const controllerPaths = toArray<string>(
        Reflect.getMetadata(PATH_METADATA, controller) as string | string[] | undefined,
      );
      for (const name of this.scanner.getAllMethodNames(prototype)) {
        const handler = prototype[name];
        if (typeof handler !== 'function') continue;
        const requestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as
          RequestMethod | undefined;
        if (requestMethod === undefined) continue;
        const targets = [handler, controller];
        const methodPaths = toArray<string>(
          Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined,
        );
        const versions =
          (Reflect.getMetadata(VERSION_METADATA, handler) as VersionMetadata) ??
          (Reflect.getMetadata(VERSION_METADATA, controller) as VersionMetadata);
        const action = this.reflector.getAllAndOverride<AccessLogAction | undefined>(
          ACCESS_LOG_ACTION_KEY,
          targets,
        );
        for (const path of routeTemplates(controllerPaths, methodPaths, versions)) {
          const descriptor: AccessLogRouteDescriptor = {
            method: RequestMethod[requestMethod],
            path,
            isPublic:
              this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, targets) ===
              true,
            skip:
              this.reflector.getAllAndOverride<boolean | undefined>(
                SKIP_ACCESS_LOG_KEY,
                targets,
              ) === true,
            handler: `${controller.name}.${name}`,
            ...(action === undefined ? {} : { action }),
          };
          this.routes.set(routeKey(descriptor.method, path), descriptor);
        }
      }
    }
  }

  /**
   * Descritor da rota pelo método e template do Express. `HEAD` cai no `GET` da mesma rota
   * (o Express atende HEAD com o handler GET) e `@All()` é a última alternativa.
   */
  lookup(method: string, path: string): AccessLogRouteDescriptor | undefined {
    const upper = method.toUpperCase();
    return (
      this.routes.get(routeKey(upper, path)) ??
      (upper === 'HEAD' ? this.routes.get(routeKey('GET', path)) : undefined) ??
      this.routes.get(routeKey('ALL', path))
    );
  }

  /** Todas as rotas registradas (teste transversal do AC4). */
  list(): readonly AccessLogRouteDescriptor[] {
    return [...this.routes.values()];
  }
}
