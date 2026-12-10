import { Injectable, type PipeTransform } from '@nestjs/common';

import { type FieldError, ValidationFailedError } from '#platform/errors/domain-error.js';

/** UUID de qualquer versão, sem diferenciar maiúsculas (mesmo padrão de `platform/access-log`). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `true` se `value` é string UUID (qualquer versão, sem diferenciar maiúsculas; C6). */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/** Item de `errors[]` do `:id` inválido (ADR-013, C6). */
export const INVALID_RESOURCE_ID: FieldError = {
  field: 'id',
  code: 'uuid',
  message: 'id deve ser um UUID',
};

/**
 * `:id` de rota de recurso (ADR-013, C6): aceita UUID de qualquer versão e o devolve em
 * minúsculas; qualquer outro valor ⇒ `422 VALIDATION_FAILED` com
 * `errors[{ field: 'id', code: 'uuid' }]`, sem consulta ao banco. Substitui o `ParseUUIDPipe`
 * do Nest (400, mensagem e semântica de versão próprias). Roda dentro do
 * `AccessLogInterceptor`, então o 422 é registrado com `resource_id` `NULL` (L4).
 */
@Injectable()
export class ResourceIdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (!isUuid(value)) {
      throw new ValidationFailedError([INVALID_RESOURCE_ID]);
    }
    return value.toLowerCase();
  }
}
