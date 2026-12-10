/** Status de um colaborador (texto + CHECK no banco; ADR-013, C8). */
export type EmployeeStatus = 'active' | 'inactive';

/**
 * Colaborador no contrato `/v1` (data-models.md#Employee; OQ-27, OQ-52, OQ-61). Classe, e não
 * interface, para o plugin do `@nestjs/swagger` da 1.10 (ADR-013, C11). Datas-hora em ISO 8601
 * UTC; datas de calendário em `YYYY-MM-DD` (E2). Contém dado pessoal (`fullName`, `externalId`,
 * datas do vínculo): nunca registrar em log (E8). `terminationRecordedAt` é interno e não faz
 * parte do contrato no M1 (E9). O contrato só cresce: acrescentar campo é compatível.
 */
export class EmployeeResponse {
  /** UUIDv7. */
  id!: string;
  /** Unidade do colaborador (do mesmo tenant). */
  unitId!: string;
  /** Nome completo (1 a 200 caracteres); não precisa ser único (OQ-58). */
  fullName!: string;
  /** Id no sistema do cliente (1 a 100 caracteres), único no tenant, ou `null`. */
  externalId!: string | null;
  /** Data de admissão `YYYY-MM-DD`, ou `null`. */
  admissionDate!: string | null;
  /**
   * Data de desligamento `YYYY-MM-DD`, ou `null`. Único gatilho da retenção de biometria
   * (OQ-53); escrita só por `PUT`/`DELETE /v1/employees/{id}/termination`.
   */
  terminationDate!: string | null;
  /** `active` ou `inactive`; independente do desligamento; sem reativação no M1 (OQ-56). */
  status!: EmployeeStatus;
  /** Instante da inativação, ou `null` se ativo. */
  inactivatedAt!: string | null;
  /** Instante da criação. */
  createdAt!: string;
  /** Instante da última alteração efetiva. */
  updatedAt!: string;
}

/** Página de `GET /v1/employees` (ADR-013, C1, C11). */
export class EmployeePageResponse {
  /** Colaboradores da página, em ordem `id` crescente. */
  data!: EmployeeResponse[];
  /** Cursor da próxima página, ou `null` na última. */
  nextCursor!: string | null;
}

/** Colaborador como visto por outros módulos (`EmployeesService.findById`; E7). */
export type Employee = EmployeeResponse;
