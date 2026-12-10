import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';

import { AccessLogWriteFailedError } from '#platform/access-log/access-log.errors.js';
import {
  AccessLogRecorder,
  type AccessLogRequest,
} from '#platform/access-log/access-log.recorder.js';
import { AppConfig } from '#platform/config/app-config.js';
import {
  DomainError,
  ERROR_CATALOG,
  type ErrorCode,
  type FieldError,
  UnauthenticatedError,
} from '#platform/errors/domain-error.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/** Corpo RFC 9457 (docs/architecture/error-handling.md). */
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly instance?: string;
  readonly code: ErrorCode;
  readonly requestId: string;
  readonly errors?: readonly FieldError[];
}

export const PROBLEM_JSON = 'application/problem+json';

/**
 * Únicos cabeçalhos que o filtro copia de `DomainError.headers` (ADR-003 Adendo A, T10): os do
 * 429 de `RATE_LIMITED`. Comparação sem diferenciar maiúsculas; o resto é descartado.
 */
export const PROBLEM_RESPONSE_HEADERS: readonly string[] = [
  'Retry-After',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
];
const ALLOWED_HEADER_NAMES = new Map(PROBLEM_RESPONSE_HEADERS.map((n) => [n.toLowerCase(), n]));

/**
 * Status de `HttpException` do Nest => código do catálogo (D8). 403 não entra: falta de
 * scope chega como `InsufficientScopeError` (`DomainError`); um 403 genérico do Nest não é
 * problema de scope.
 */
const HTTP_STATUS_CODES: Readonly<Record<number, ErrorCode>> = {
  401: 'UNAUTHENTICATED',
  404: 'RESOURCE_NOT_FOUND',
  409: 'CONFLICT',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
};

interface Resolved {
  readonly status: number;
  readonly code: ErrorCode;
  readonly detail?: string;
  readonly errors?: readonly FieldError[];
  readonly headers?: Readonly<Record<string, string>>;
}

const INTERNAL_ERROR: Resolved = { status: 500, code: 'INTERNAL_ERROR' };

/**
 * Código do catálogo para um `HttpException` do Nest. 4xx sem código próprio (ex.: 400 de
 * JSON malformado, 403 genérico, 405, 413, 415) ficam com o código neutro `BAD_REQUEST`
 * mantendo o status original; 5xx viram `INTERNAL_ERROR` 500.
 */
export function resolveHttpException(exception: HttpException): Resolved {
  const status = exception.getStatus();
  if (status >= 500) return INTERNAL_ERROR;
  return { status, code: HTTP_STATUS_CODES[status] ?? 'BAD_REQUEST' };
}

/**
 * Filtro global (ADR-002 Adendo A, D8): toda resposta de erro das rotas Nest sai em
 * `application/problem+json`, com `requestId` do contexto e sem stack/mensagem interna.
 * Falha inesperada (inclui `TenantContextMissingError`/`TenantScopeViolationError`) vira
 * `INTERNAL_ERROR` e é registrada com stack no log. Não atua em `/oauth`: o
 * `oidc-provider` responde no formato OAuth (RFC 6749 §5.2) antes do Nest.
 *
 * Desde a 1.4 (ADR-007 Adendo A, L1/L3) grava o registro de acesso de toda resposta de erro
 * a requisição autenticada (inclusive 403 de guard e 422 de pipe), aguardando a gravação
 * antes de escrever o corpo; se a gravação falhar, a resposta vira `500 INTERNAL_ERROR`
 * (falha fechada; o gravador já emitiu `access_log.write_failed`).
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemDetailsFilter.name);

  constructor(
    private readonly config: AppConfig,
    private readonly ctx: RequestContext,
    private readonly recorder: AccessLogRecorder,
  ) {}

  async catch(exception: unknown, host: ArgumentsHost): Promise<void> {
    const http = host.switchToHttp();
    const request = http.getRequest<
      IncomingMessage & AccessLogRequest & { originalUrl?: string }
    >();
    const response = http.getResponse<ServerResponse>();
    const requestId = this.ctx.requestId() ?? 'unknown';

    let resolved = this.resolve(exception);
    if (exception instanceof AccessLogWriteFailedError) {
      // Já registrado no log técnico pelo gravador (só ids); a causa não vai ao log geral.
    } else {
      if (resolved.status >= 500) {
        // Stack e nome no log técnico, nunca na resposta (sem payload da requisição).
        this.logger.error(
          { requestId, err: exception instanceof Error ? exception : String(exception) },
          'falha inesperada',
        );
      }
      try {
        await this.recorder.record(request, resolved.status);
      } catch {
        resolved = INTERNAL_ERROR;
      }
    }

    if (exception instanceof UnauthenticatedError) {
      // RFC 6750 §3: sem token => só o esquema; token rejeitado => invalid_token.
      response.setHeader(
        'WWW-Authenticate',
        exception.tokenPresented ? 'Bearer error="invalid_token"' : 'Bearer',
      );
    }
    // Só a allowlist (T10), e só se o erro original ainda é a resposta (não virou 500).
    for (const [name, value] of Object.entries(resolved.headers ?? {})) {
      const allowed = ALLOWED_HEADER_NAMES.get(name.toLowerCase());
      if (allowed !== undefined) response.setHeader(allowed, value);
    }

    const body: ProblemDetails = {
      type: `${this.config.publicBaseUrl}/docs/errors#${resolved.code}`,
      title: ERROR_CATALOG[resolved.code].title,
      status: resolved.status,
      ...(resolved.detail === undefined ? {} : { detail: resolved.detail }),
      instance: requestPath(request.originalUrl ?? request.url),
      code: resolved.code,
      requestId,
      ...(resolved.errors === undefined ? {} : { errors: resolved.errors }),
    };
    response.statusCode = resolved.status;
    response.setHeader('Content-Type', `${PROBLEM_JSON}; charset=utf-8`);
    response.end(JSON.stringify(body));
  }

  private resolve(exception: unknown): Resolved {
    if (exception instanceof DomainError) {
      // `errors` de qualquer DomainError (ADR-013, C2), no mesmo padrão dos `headers` (T10).
      return {
        status: exception.status,
        code: exception.code,
        detail: exception.detail,
        ...(exception.errors === undefined ? {} : { errors: exception.errors }),
        ...(exception.headers === undefined ? {} : { headers: exception.headers }),
      };
    }
    if (exception instanceof HttpException) return resolveHttpException(exception);
    return INTERNAL_ERROR;
  }
}

/** Caminho da requisição sem a query string (que pode carregar dados do cliente). */
export function requestPath(url: string | undefined): string {
  return (url ?? '/').split('?')[0] ?? '/';
}
