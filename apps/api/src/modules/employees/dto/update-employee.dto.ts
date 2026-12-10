import { IsOptional, ValidateIf } from 'class-validator';

import {
  EMPLOYEE_EXTERNAL_ID_LENGTH,
  EMPLOYEE_FULL_NAME_LENGTH,
  IsUnitId,
} from '#modules/employees/dto/create-employee.dto.js';
import { IsIsoDate } from '#platform/errors/iso-date.validator.js';
import { IsSafeText } from '#platform/errors/safe-text.validator.js';

/**
 * Corpo de `PATCH /v1/employees/{id}` (ADR-013, C4; Adendo A, E4): merge parcial de primeiro
 * nível. Campo ausente fica inalterado; `externalId: null` e `admissionDate: null` limpam;
 * `fullName: null` e `unitId: null` ⇒ 422. Regras de validação iguais às da criação.
 * `terminationDate` (rota de desligamento), `status`/`inactivatedAt` (rota de ação),
 * `terminationRecordedAt`, campos de sistema ou desconhecidos ⇒ 422 (`forbidNonWhitelisted`).
 * Corpo sem campo atualizável (`{}`) ⇒ 422 `minProperties`. É o canal de retificação do
 * cadastro (LGPD art. 18, III).
 */
export class UpdateEmployeeDto {
  /** Transferência para outra unidade **ativa** do tenant (OQ-57); `null` não é aceito. */
  @ValidateIf((_dto: UpdateEmployeeDto, value: unknown) => value !== undefined)
  @IsUnitId()
  unitId?: string;

  /** Novo nome: 1 a 200 caracteres depois do `trim`; `null` não é aceito. */
  @ValidateIf((_dto: UpdateEmployeeDto, value: unknown) => value !== undefined)
  @IsSafeText(EMPLOYEE_FULL_NAME_LENGTH)
  fullName?: string;

  /** Novo id externo (1 a 100 caracteres depois do `trim`) ou `null` para limpar. */
  @IsOptional()
  @IsSafeText(EMPLOYEE_EXTERNAL_ID_LENGTH)
  externalId?: string | null;

  /** Nova data de admissão `YYYY-MM-DD` ou `null` para limpar; não pode passar do desligamento. */
  @IsOptional()
  @IsIsoDate()
  admissionDate?: string | null;
}
