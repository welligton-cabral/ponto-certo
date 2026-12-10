import {
  ConflictError,
  DomainError,
  type FieldError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '#platform/errors/domain-error.js';

/** Colaborador inexistente **ou de outro tenant**: mesmo corpo nos dois casos (ADR-013, C2). */
export function employeeNotFound(): ResourceNotFoundError {
  return new ResourceNotFoundError();
}

/** `externalId` já usado por outro colaborador do tenant, ativo ou inativo (C2). */
export function employeeExternalIdConflict(): ConflictError {
  return new ConflictError('externalId');
}

/** `detail` fixo de `EMPLOYEE_UNIT_INVALID` (ADR-013 Adendo A, E5). */
export const EMPLOYEE_UNIT_INVALID_DETAIL = 'unitId não referencia uma unidade ativa deste tenant';

/** Item único de `errors[]` de `EMPLOYEE_UNIT_INVALID` (mensagem fixa, sem ecoar o valor). */
export const EMPLOYEE_UNIT_INVALID_ERROR: FieldError = {
  field: 'unitId',
  code: 'unitInvalid',
  message: 'unitId deve referenciar uma unidade ativa deste tenant',
};

/**
 * Unidade ausente, inativa **ou de outro tenant** (422 `EMPLOYEE_UNIT_INVALID`; C12, E5): um
 * único corpo e um único caminho de código para os três casos, sem oráculo de existência.
 */
export class EmployeeUnitInvalidError extends DomainError {
  constructor() {
    super('EMPLOYEE_UNIT_INVALID', EMPLOYEE_UNIT_INVALID_DETAIL, undefined, [
      EMPLOYEE_UNIT_INVALID_ERROR,
    ]);
    this.name = 'EmployeeUnitInvalidError';
  }
}

export function employeeUnitInvalid(): EmployeeUnitInvalidError {
  return new EmployeeUnitInvalidError();
}

/** Item de `errors[]` do `PATCH` sem campo atualizável (`{}`; ADR-013, C4). */
export const EMPTY_EMPLOYEE_PATCH: FieldError = {
  field: 'body',
  code: 'minProperties',
  message:
    'o corpo deve trazer ao menos um campo atualizável (unitId, fullName, externalId, admissionDate)',
};

/** `PATCH` sem nenhum campo atualizável ⇒ 422 `minProperties` (C4). */
export function emptyEmployeePatch(): ValidationFailedError {
  return new ValidationFailedError([EMPTY_EMPLOYEE_PATCH]);
}

/** Desligamento anterior à admissão gravada (OQ-54; E3). */
export const TERMINATION_BEFORE_ADMISSION: FieldError = {
  field: 'terminationDate',
  code: 'beforeAdmission',
  message: 'terminationDate não pode ser anterior à data de admissão do colaborador',
};

/** Admissão posterior ao desligamento gravado (OQ-54; E3). */
export const ADMISSION_AFTER_TERMINATION: FieldError = {
  field: 'admissionDate',
  code: 'afterTermination',
  message: 'admissionDate não pode ser posterior à data de desligamento do colaborador',
};

export function terminationBeforeAdmission(): ValidationFailedError {
  return new ValidationFailedError([TERMINATION_BEFORE_ADMISSION]);
}

export function admissionAfterTermination(): ValidationFailedError {
  return new ValidationFailedError([ADMISSION_AFTER_TERMINATION]);
}

/** Query de `GET /v1/employees` inválida ⇒ um único 422 com todos os problemas (C1). */
export function invalidEmployeesQuery(problems: readonly FieldError[]): ValidationFailedError {
  return new ValidationFailedError(problems);
}
