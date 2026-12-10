import type { ServerResponse } from 'node:http';

import {
  type CallHandler,
  type ExecutionContext,
  Inject,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { mergeMap, type Observable } from 'rxjs';

import {
  AccessLogRecorder,
  type AccessLogRequest,
} from '#platform/access-log/access-log.recorder.js';

/**
 * Interceptor global (ADR-007; Story 1.4 AC4): no caminho de **sucesso**, depois do handler
 * e antes de a resposta sair, grava o registro de acesso com o status já definido pelo
 * Nest. Nenhum controller escreve log de acesso. Erros (de guard, pipe ou handler) não são
 * capturados aqui: o `ProblemDetailsFilter` grava o registro deles (Adendo A, L1). Envolve
 * `ValidationPipe` e handler (ordem do Nest: guards → interceptors → pipes → handler).
 */
@Injectable()
export class AccessLogInterceptor implements NestInterceptor {
  constructor(@Inject(AccessLogRecorder) private readonly recorder: AccessLogRecorder) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const http = context.switchToHttp();
    const request = http.getRequest<AccessLogRequest>();
    const response = http.getResponse<ServerResponse>();
    return next.handle().pipe(
      mergeMap(async (body: unknown) => {
        await this.recorder.record(request, response.statusCode);
        return body;
      }),
    );
  }
}
