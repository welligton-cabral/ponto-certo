import type { AccessLogQueryInvalidError } from '#platform/access-log/access-log.errors.js';
import { InsufficientScopeError, ValidationFailedError } from '#platform/errors/domain-error.js';

/** Filtro/cursor inválido em `GET /v1/access-logs` ⇒ 422 `VALIDATION_FAILED` com `errors[]`. */
export function invalidAccessLogQuery(error: AccessLogQueryInvalidError): ValidationFailedError {
  return new ValidationFailedError(error.problems);
}

/**
 * Defesa em profundidade (ADR-007 Adendo A, L7): `access-logs:read` é exclusivo do
 * `tenant_admin` (ADR-002 Adendo A, D5); token de outro tipo de ator ⇒ 403
 * `INSUFFICIENT_SCOPE`, mesmo que carregue o scope.
 */
export function accessLogsAdminOnly(): InsufficientScopeError {
  return new InsufficientScopeError(['access-logs:read']);
}
