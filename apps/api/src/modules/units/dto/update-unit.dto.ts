import { IsOptional, ValidateIf } from 'class-validator';

import { UNIT_EXTERNAL_ID_LENGTH, UNIT_NAME_LENGTH } from '#modules/units/dto/create-unit.dto.js';
import { IsSafeText } from '#platform/errors/safe-text.validator.js';

/**
 * Corpo de `PATCH /v1/units/{id}` (ADR-013, C4): merge parcial de primeiro nível. Campo
 * ausente fica inalterado; `externalId: null` limpa o id externo; `name: null` ⇒ 422. Regras
 * de validação iguais às da criação. Campos de sistema (`id`, `tenantId`, `status`,
 * `inactivatedAt`, `createdAt`, `updatedAt`) ou desconhecidos ⇒ 422 (`forbidNonWhitelisted`);
 * `status` só muda por rota de ação. Corpo sem campo atualizável (`{}`) ⇒ 422 `minProperties`.
 */
export class UpdateUnitDto {
  /** Novo nome: 1 a 200 caracteres depois do `trim`; `null` não é aceito. */
  @ValidateIf((_dto: UpdateUnitDto, value: unknown) => value !== undefined)
  @IsSafeText(UNIT_NAME_LENGTH)
  name?: string;

  /** Novo id externo (1 a 100 caracteres depois do `trim`) ou `null` para limpar. */
  @IsOptional()
  @IsSafeText(UNIT_EXTERNAL_ID_LENGTH)
  externalId?: string | null;
}
