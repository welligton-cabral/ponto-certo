import {
  ConflictError,
  type FieldError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '#platform/errors/domain-error.js';

/** Unidade inexistente **ou de outro tenant**: mesmo corpo nos dois casos (ADR-013, C2). */
export function unitNotFound(): ResourceNotFoundError {
  return new ResourceNotFoundError();
}

/** `externalId` já usado por outra unidade do tenant, ativa ou inativa (C2; OQ-42). */
export function unitExternalIdConflict(): ConflictError {
  return new ConflictError('externalId');
}

/** Item de `errors[]` do `PATCH` sem campo atualizável (`{}`; ADR-013, C4). */
export const EMPTY_UNIT_PATCH: FieldError = {
  field: 'body',
  code: 'minProperties',
  message: 'o corpo deve trazer ao menos um campo atualizável (name, externalId)',
};

/** `PATCH` sem nenhum campo atualizável ⇒ 422 `minProperties` (C4). */
export function emptyUnitPatch(): ValidationFailedError {
  return new ValidationFailedError([EMPTY_UNIT_PATCH]);
}

/** Query de `GET /v1/units` inválida ⇒ um único 422 com todos os problemas (C1). */
export function invalidUnitsQuery(problems: readonly FieldError[]): ValidationFailedError {
  return new ValidationFailedError(problems);
}
