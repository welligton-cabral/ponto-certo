import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Global, Module } from '@nestjs/common';
import { ClsModule } from 'nestjs-cls';

import { RequestContext } from '#platform/request-context/request-context.js';

/** Header com o id da requisição (também no corpo `problem+json`). */
export const REQUEST_ID_HEADER = 'X-Request-Id';

/**
 * Registra o CLS (`nestjs-cls`) e expõe `RequestContext`. Desde a 1.3a o middleware do
 * CLS é montado em todas as rotas Nest: abre um contexto por requisição HTTP e grava o
 * `requestId` (UUID gerado pelo servidor; nunca o do cliente, para não aceitar valor
 * arbitrário em log) no contexto e no header `X-Request-Id`. É o primeiro passo da ordem
 * global (middleware -> `JwtAuthGuard` -> `ScopesGuard` -> controller -> filtro).
 */
@Global()
@Module({
  imports: [
    ClsModule.forRoot({
      global: true,
      middleware: {
        mount: true,
        generateId: true,
        idGenerator: (): string => randomUUID(),
        setup: (cls, _req: IncomingMessage, res: ServerResponse): void => {
          res.setHeader(REQUEST_ID_HEADER, cls.getId());
        },
      },
    }),
  ],
  providers: [RequestContext],
  exports: [RequestContext],
})
export class RequestContextModule {}
