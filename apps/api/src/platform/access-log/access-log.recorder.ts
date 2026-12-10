import type { IncomingHttpHeaders } from 'node:http';

import { Inject, Injectable, Logger } from '@nestjs/common';

import {
  AccessLogDerivationError,
  actionFor,
  normalizeIp,
  resourceIdOf,
  resourceTypeOf,
  sanitizeUserAgent,
} from '#platform/access-log/access-log-entry.js';
import { AccessLogRouteRegistry } from '#platform/access-log/access-log-routes.js';
import { AccessLogWriteFailedError } from '#platform/access-log/access-log.errors.js';
import { Clock } from '#platform/clock/clock.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/** O que o gravador lê da requisição Express: nunca corpo nem query string. */
export interface AccessLogRequest {
  readonly method?: string;
  /** `req.route` do Express (presente quando a requisição casou com uma rota Nest). */
  readonly route?: { readonly path?: unknown };
  readonly params?: Readonly<Record<string, unknown>>;
  readonly ip?: string;
  readonly headers: IncomingHttpHeaders;
}

/** Status que nunca gera registro (L3): rate limit (1.5), log técnico/métrica apenas. */
const NOT_RECORDED_STATUS = 429;

/** Ids (sem dado pessoal) do log técnico de falha (L3). */
interface WriteFailureLog {
  readonly event: 'access_log.write_failed';
  readonly requestId?: string;
  readonly tenantId?: string;
  readonly route?: string;
  readonly method?: string;
  readonly statusCode: number;
  readonly errorName: string;
  readonly errorCode?: string;
}

const errorCodeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

/**
 * Gravador único do registro de acesso (ADR-007 Adendo A, L1/L3/L4/L5). Chamado pelo
 * `AccessLogInterceptor` (sucesso, depois do handler e antes da resposta) e pelo
 * `ProblemDetailsFilter` (toda resposta de erro, inclusive 403 de guard e 422 de pipe).
 *
 * Regra única: um registro por resposta a requisição que casou com rota Nest, passou pelo
 * `JwtAuthGuard` (tenant e principal no contexto) e não é `@Public()`/`@SkipAccessLog()`,
 * com o status final; **exceto 429**. 401 e rota inexistente não têm principal e não
 * gravam. Gravação síncrona via `TenantPrismaService` (`pontocerto_app`, `INSERT`); o tenant vem
 * do contexto (extensão + `DEFAULT app.current_tenant_id()`), nunca da requisição. Um
 * `WeakSet` de requisições já tratadas impede registro duplo.
 *
 * Falha **fechada** (L3; OQ-31): qualquer erro ao derivar ou gravar emite o log técnico
 * `access_log.write_failed` (só ids) e lança `AccessLogWriteFailedError` (=> 500).
 */
@Injectable()
export class AccessLogRecorder {
  private readonly logger = new Logger(AccessLogRecorder.name);
  private readonly handled = new WeakSet<object>();

  constructor(
    @Inject(TenantPrismaService) private readonly prisma: TenantPrismaService,
    @Inject(RequestContext) private readonly ctx: RequestContext,
    @Inject(AccessLogRouteRegistry) private readonly routes: AccessLogRouteRegistry,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  /** Grava o registro da resposta com `statusCode`, se a requisição o exigir. */
  async record(request: AccessLogRequest, statusCode: number): Promise<void> {
    if (this.handled.has(request) || !this.isRecordable(request, statusCode)) return;
    this.handled.add(request);

    const route = request.route?.path as string;
    const method = (request.method ?? '').toUpperCase();
    try {
      await this.prisma.client.accessLog.create({
        data: this.buildEntry(request, route, method, statusCode),
        select: { id: true },
      });
    } catch (error) {
      const failure: WriteFailureLog = {
        event: 'access_log.write_failed',
        requestId: this.ctx.requestId(),
        tenantId: this.ctx.tenantId(),
        route,
        method,
        statusCode,
        // Só nome e código do erro: a mensagem do banco pode conter valores da linha.
        errorName: error instanceof Error ? error.name : typeof error,
        ...(errorCodeOf(error) === undefined ? {} : { errorCode: errorCodeOf(error) }),
      };
      this.logger.error(failure, 'access_log.write_failed');
      throw new AccessLogWriteFailedError({ cause: error });
    }
  }

  private isRecordable(request: AccessLogRequest, statusCode: number): boolean {
    if (statusCode === NOT_RECORDED_STATUS) return false;
    if (this.ctx.tenantId() === undefined || this.ctx.actor() === undefined) return false;
    const path = request.route?.path;
    if (typeof path !== 'string') return false;
    const descriptor = this.routes.lookup(request.method ?? '', path);
    return descriptor?.isPublic !== true && descriptor?.skip !== true;
  }

  private buildEntry(
    request: AccessLogRequest,
    route: string,
    method: string,
    statusCode: number,
  ): {
    occurredAt: Date;
    requestId: string;
    actorType: string;
    actorId: string;
    clientId: string;
    method: string;
    route: string;
    resourceType: string;
    resourceId: string | null;
    action: string;
    statusCode: number;
    ip: string | null;
    userAgent: string | null;
  } {
    const actor = this.ctx.actor();
    const requestId = this.ctx.requestId();
    const resourceType = resourceTypeOf(route);
    if (actor === undefined || requestId === undefined) {
      throw new AccessLogDerivationError('sem principal ou requestId no contexto');
    }
    if (resourceType === undefined) {
      throw new AccessLogDerivationError(`rota ${route} sem segmento estático de recurso`);
    }
    return {
      occurredAt: this.clock.now(),
      requestId,
      actorType: actor.type,
      // L5: client => client_id; user => sub (id da conta, nunca e-mail).
      actorId: actor.type === 'client' ? actor.clientId : actor.subject,
      clientId: actor.clientId,
      method,
      route,
      resourceType,
      resourceId: resourceIdOf(request.params),
      action: actionFor(method, this.routes.lookup(method, route)?.action),
      statusCode,
      ip: normalizeIp(request.ip),
      userAgent: sanitizeUserAgent(request.headers['user-agent']),
    };
  }
}
