import { Module } from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';

import { AccessLogModule } from '#platform/access-log/access-log.module.js';
import { ProblemDetailsFilter } from '#platform/errors/problem-details.filter.js';
import { createValidationPipe } from '#platform/errors/validation.pipe.js';

/**
 * `ProblemDetailsFilter` global (RFC 9457; ADR-002 Adendo A, D8), que desde a 1.4 grava o
 * registro de acesso das respostas de erro (`AccessLogRecorder`; ADR-007 Adendo A, L1), e o
 * `ValidationPipe` global que produz `VALIDATION_FAILED` (422, `errors[]`; L7).
 */
@Module({
  imports: [AccessLogModule],
  providers: [
    { provide: APP_FILTER, useClass: ProblemDetailsFilter },
    { provide: APP_PIPE, useFactory: createValidationPipe },
  ],
})
export class ErrorsModule {}
