import { AsyncLocalStorage } from 'node:async_hooks';

import {
  type ArgumentsHost,
  BadRequestException,
  ForbiddenException,
  HttpException,
  Logger,
  MethodNotAllowedException,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { CLS_ID, ClsService } from 'nestjs-cls';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AccessLogWriteFailedError } from '#platform/access-log/access-log.errors.js';
import type { AccessLogRecorder } from '#platform/access-log/access-log.recorder.js';
import type { AppConfig } from '#platform/config/app-config.js';
import {
  ConflictError,
  DomainError,
  InsufficientScopeError,
  ResourceNotFoundError,
  UnauthenticatedError,
  ValidationFailedError,
} from '#platform/errors/domain-error.js';
import {
  ProblemDetailsFilter,
  requestPath,
  resolveHttpException,
} from '#platform/errors/problem-details.filter.js';
import { RequestContext } from '#platform/request-context/request-context.js';
import { TenantContextMissingError } from '#platform/request-context/tenant-context.errors.js';

/**
 * Filtro RFC 9457 (Story 1.3a Task 6.3; ADR-002 Adendo A, D8) e gravação do registro de
 * acesso das respostas de erro (Story 1.4; ADR-007 Adendo A, L1/L3). O gravador real (com
 * banco) é exercitado na suíte de isolamento; aqui só a decisão do filtro sobre o status.
 */

type RecordFn = AccessLogRecorder['record'];
const recorderOf = (record: RecordFn = async () => undefined): AccessLogRecorder =>
  ({ record }) as unknown as AccessLogRecorder;

// O filtro registra falhas 5xx no log; aqui o log não interessa.
beforeAll(() => Logger.overrideLogger(false));
afterAll(() => Logger.overrideLogger(['log', 'error', 'warn', 'debug', 'verbose']));

interface Captured {
  status?: number;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}

const run = async (
  exception: unknown,
  url = '/v1/x?tenantId=b',
  recorder: AccessLogRecorder = recorderOf(),
): Promise<Captured> => {
  const cls = new ClsService(new AsyncLocalStorage());
  const filter = new ProblemDetailsFilter(
    { publicBaseUrl: 'http://api.pontocerto.test' } as AppConfig,
    new RequestContext(cls),
    recorder,
  );
  const captured: Captured = { headers: {} };
  const response = {
    set statusCode(value: number) {
      captured.status = value;
    },
    setHeader: (name: string, value: string) => {
      captured.headers[name.toLowerCase()] = value;
    },
    end: (body: string) => {
      captured.body = JSON.parse(body) as Record<string, unknown>;
    },
  };
  const host = {
    switchToHttp: () => ({ getRequest: () => ({ originalUrl: url }), getResponse: () => response }),
  } as unknown as ArgumentsHost;
  await cls.run(async () => {
    cls.set(CLS_ID, 'req-1');
    await filter.catch(exception, host);
  });
  return captured;
};

describe('ProblemDetailsFilter', () => {
  it('401 sem token: problem+json, WWW-Authenticate: Bearer, requestId, sem query no instance', async () => {
    const out = await run(new UnauthenticatedError(false));
    expect(out.status).toBe(401);
    expect(out.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(out.headers['www-authenticate']).toBe('Bearer');
    expect(out.body).toEqual({
      type: 'http://api.pontocerto.test/docs/errors#UNAUTHENTICATED',
      title: 'Autenticação necessária',
      status: 401,
      detail: 'token ausente',
      instance: '/v1/x',
      code: 'UNAUTHENTICATED',
      requestId: 'req-1',
    });
  });

  it('401 com token rejeitado: Bearer error="invalid_token"', async () => {
    expect((await run(new UnauthenticatedError(true))).headers['www-authenticate']).toBe(
      'Bearer error="invalid_token"',
    );
  });

  it('403 INSUFFICIENT_SCOPE sem WWW-Authenticate', async () => {
    const out = await run(new InsufficientScopeError(['units:read']));
    expect(out.status).toBe(403);
    expect(out.body).toMatchObject({
      code: 'INSUFFICIENT_SCOPE',
      detail: 'scope exigido: units:read',
    });
    expect(out.headers['www-authenticate']).toBeUndefined();
  });

  it('429 RATE_LIMITED emite só os cabeçalhos da allowlist (T10)', async () => {
    const out = await run(
      new DomainError('RATE_LIMITED', 'limite excedido', {
        'retry-after': '7',
        'RateLimit-Limit': '5',
        'RateLimit-Remaining': '0',
        'RateLimit-Reset': '7',
        'Set-Cookie': 'x=1',
        'X-Internal': 'segredo',
      }),
    );
    expect(out.status).toBe(429);
    expect(out.body).toMatchObject({ code: 'RATE_LIMITED', requestId: 'req-1' });
    expect(out.headers).toMatchObject({
      'retry-after': '7',
      'ratelimit-limit': '5',
      'ratelimit-remaining': '0',
      'ratelimit-reset': '7',
    });
    expect(out.headers).not.toHaveProperty('set-cookie');
    expect(out.headers).not.toHaveProperty('x-internal');
  });

  it('cabeçalhos do erro não saem quando a gravação do registro falha (500)', async () => {
    const failing = recorderOf(async () => {
      throw new AccessLogWriteFailedError();
    });
    const out = await run(
      new DomainError('CONFLICT', undefined, { 'Retry-After': '3' }),
      '/v1/x',
      failing,
    );
    expect(out.status).toBe(500);
    expect(out.headers).not.toHaveProperty('retry-after');
  });

  it('DomainError genérico sem detail', async () => {
    const out = await run(new DomainError('CONFLICT'));
    expect(out.status).toBe(409);
    expect(out.body).not.toHaveProperty('detail');
  });

  it.each([
    [new NotFoundException(), 404, 'RESOURCE_NOT_FOUND'],
    [new BadRequestException('JSON malformado'), 400, 'BAD_REQUEST'],
    [new PayloadTooLargeException(), 413, 'BAD_REQUEST'],
    [new ForbiddenException('JSON malformado'), 403, 'BAD_REQUEST'],
    [new MethodNotAllowedException('JSON malformado'), 405, 'BAD_REQUEST'],
    [new UnsupportedMediaTypeException('JSON malformado'), 415, 'BAD_REQUEST'],
    [new UnprocessableEntityException('JSON malformado'), 422, 'VALIDATION_FAILED'],
    [new HttpException('x', 503), 500, 'INTERNAL_ERROR'],
  ])('HttpException %s => %i %s', async (exception, status, code) => {
    const out = await run(exception);
    expect(out.status).toBe(status);
    expect(out.body).toMatchObject({ status, code });
    expect(JSON.stringify(out.body)).not.toContain('JSON malformado');
  });

  it.each([
    new TenantContextMissingError(),
    new Error('connect ECONNREFUSED 10.0.0.1:5432 senha=xyz'),
    'string lançada',
  ])('falha inesperada => 500 INTERNAL_ERROR sem mensagem interna (%#)', async (exception) => {
    const out = await run(exception);
    expect(out.status).toBe(500);
    expect(out.body).toMatchObject({ code: 'INTERNAL_ERROR', title: 'Erro interno' });
    expect(JSON.stringify(out.body)).not.toMatch(/ECONNREFUSED|senha|tenant context|stack/);
  });

  it('fora de contexto CLS o requestId é "unknown"', async () => {
    const filter = new ProblemDetailsFilter(
      { publicBaseUrl: 'http://x' } as AppConfig,
      new RequestContext(new ClsService(new AsyncLocalStorage())),
      recorderOf(),
    );
    let body = '';
    await filter.catch(new NotFoundException(), {
      switchToHttp: () => ({
        getRequest: () => ({ url: '/a' }),
        getResponse: () => ({ setHeader: () => undefined, end: (b: string) => (body = b) }),
      }),
    } as unknown as ArgumentsHost);
    expect(JSON.parse(body)).toMatchObject({ requestId: 'unknown', instance: '/a' });
  });

  it('422 VALIDATION_FAILED leva errors[] (ValidationPipe / filtros)', async () => {
    const errors = [{ field: 'tenantId', code: 'whitelistValidation', message: 'm' }];
    const out = await run(new ValidationFailedError(errors));
    expect(out.status).toBe(422);
    expect(out.body).toMatchObject({ code: 'VALIDATION_FAILED', errors });
  });

  it('409 CONFLICT de domínio leva errors[] de qualquer DomainError (ADR-013, C2)', async () => {
    const out = await run(new ConflictError('externalId'), '/v1/units');
    expect(out.status).toBe(409);
    expect(out.body).toEqual({
      type: 'http://api.pontocerto.test/docs/errors#CONFLICT',
      title: 'Conflito',
      status: 409,
      detail: 'o valor de externalId já está em uso neste tenant',
      instance: '/v1/units',
      code: 'CONFLICT',
      requestId: 'req-1',
      errors: [
        {
          field: 'externalId',
          code: 'unique',
          message: 'o valor de externalId já está em uso neste tenant',
        },
      ],
    });
  });

  it('404 RESOURCE_NOT_FOUND de domínio: detail fixo, sem errors[] nem id', async () => {
    const out = await run(
      new ResourceNotFoundError(),
      '/v1/units/0190f0b6-0000-7000-8000-000000000001',
    );
    expect(out.status).toBe(404);
    expect(out.body).toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
      detail: 'recurso não encontrado',
    });
    expect(out.body).not.toHaveProperty('errors');
    expect(out.body?.detail).not.toContain('0190f0b6');
  });

  it('DomainError genérico com errors e headers: emite os dois (headers só da allowlist)', async () => {
    const errors = [{ field: 'a', code: 'b', message: 'c' }];
    const out = await run(
      new DomainError('RATE_LIMITED', 'x', { 'Retry-After': '5', 'X-Other': '1' }, errors),
    );
    expect(out.body).toMatchObject({ errors });
    expect(out.headers['retry-after']).toBe('5');
    expect(out.headers).not.toHaveProperty('x-other');
  });

  it('grava o registro de acesso com o status resolvido antes de responder', async () => {
    const record = vi.fn<RecordFn>(async () => undefined);
    const out = await run(new InsufficientScopeError(['units:read']), '/v1/x', recorderOf(record));
    expect(out.status).toBe(403);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]?.[1]).toBe(403);
  });

  it('falha ao gravar o registro => 500 INTERNAL_ERROR (falha fechada, L3)', async () => {
    const failing = recorderOf(async () => {
      throw new AccessLogWriteFailedError();
    });
    const out = await run(new InsufficientScopeError(['units:read']), '/v1/x', failing);
    expect(out.status).toBe(500);
    expect(out.body).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(out.body).not.toHaveProperty('detail');
  });

  it('AccessLogWriteFailedError do interceptor => 500 sem segunda tentativa de gravação', async () => {
    const record = vi.fn<RecordFn>(async () => undefined);
    const out = await run(new AccessLogWriteFailedError(), '/v1/x', recorderOf(record));
    expect(out.status).toBe(500);
    expect(out.body).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(record).not.toHaveBeenCalled();
  });

  it('helpers', () => {
    expect(requestPath(undefined)).toBe('/');
    expect(requestPath('/v1/a?b=c')).toBe('/v1/a');
    expect(resolveHttpException(new HttpException('x', 429))).toEqual({
      status: 429,
      code: 'RATE_LIMITED',
    });
  });
});
