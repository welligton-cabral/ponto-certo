import { Transform } from 'class-transformer';
import { IsOptional, ValidateBy, type ValidationArguments } from 'class-validator';

import { IsIsoDate } from '#platform/errors/iso-date.validator.js';
import { isUuid } from '#platform/errors/resource-id.pipe.js';
import { IsSafeText } from '#platform/errors/safe-text.validator.js';

/** Limites de OQ-27 (ADR-013, C3), espelhados pelos CHECKs da migração (E1). */
export const EMPLOYEE_FULL_NAME_LENGTH = { minLength: 1, maxLength: 200 } as const;
export const EMPLOYEE_EXTERNAL_ID_LENGTH = { minLength: 1, maxLength: 100 } as const;

/**
 * `unitId` do corpo: UUID (qualquer versão), normalizado para minúsculas; ausente, `null` ou
 * malformado ⇒ `errors[].code` `uuid` (AC3), sem ecoar o valor. Existência, status e tenant da
 * unidade são conferidos pelo serviço (`EMPLOYEE_UNIT_INVALID`; C12, E5).
 */
export function IsUnitId(): PropertyDecorator {
  const decorators: PropertyDecorator[] = [
    Transform(({ value }: { value: unknown }) => (isUuid(value) ? value.toLowerCase() : value)),
    ValidateBy({
      name: 'uuid',
      validator: {
        validate: (value: unknown) => isUuid(value),
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'campo'} deve ser um UUID`,
      },
    }),
  ];
  return (target: object, propertyKey: string | symbol): void => {
    for (const decorator of decorators) decorator(target, propertyKey);
  };
}

/**
 * Corpo de `POST /v1/employees` (OQ-08, OQ-27, OQ-52; ADR-013, C3, C11; Adendo A, E2, E4).
 * `terminationDate`, `status`, `inactivatedAt`, `terminationRecordedAt`, `tenantId`, `id`, campos
 * fora de OQ-27 (ex.: `cpf`) ou qualquer outro ⇒ 422 (`forbidNonWhitelisted`): o tenant vem só
 * do token e o desligamento só pela rota dedicada (cadastro de já desligado em dois passos).
 * `null` em campo opcional equivale a ausente (C4, nota da 1.6).
 */
export class CreateEmployeeDto {
  /** Unidade **ativa** do mesmo tenant. */
  @IsUnitId()
  unitId!: string;

  /** Nome completo: 1 a 200 caracteres depois do `trim`; homônimos são aceitos (OQ-58). */
  @IsSafeText(EMPLOYEE_FULL_NAME_LENGTH)
  fullName!: string;

  /**
   * Id do colaborador no sistema do cliente: 1 a 100 caracteres depois do `trim` (gravado sem
   * os espaços das pontas), único no tenant, sensível a maiúsculas. Repetido ⇒ 409 `CONFLICT`.
   */
  @IsOptional()
  @IsSafeText(EMPLOYEE_EXTERNAL_ID_LENGTH)
  externalId?: string | null;

  /** Data de admissão `YYYY-MM-DD` (data de calendário, sem fuso). */
  @IsOptional()
  @IsIsoDate()
  admissionDate?: string | null;
}
