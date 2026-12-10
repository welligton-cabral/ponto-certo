import { IsOptional } from 'class-validator';

import { IsSafeText } from '#platform/errors/safe-text.validator.js';

/** Limites de OQ-27/OQ-48 (ADR-013, C3), espelhados pelos CHECKs da migração. */
export const UNIT_NAME_LENGTH = { minLength: 1, maxLength: 200 } as const;
export const UNIT_EXTERNAL_ID_LENGTH = { minLength: 1, maxLength: 100 } as const;

/**
 * Corpo de `POST /v1/units` (OQ-08, OQ-27; ADR-013, C3, C11). `tenantId`, `id`, `status`,
 * `inactivatedAt` ou qualquer outro campo ⇒ 422 (`forbidNonWhitelisted`): o tenant vem só do
 * token.
 */
export class CreateUnitDto {
  /** Nome da unidade: 1 a 200 caracteres depois do `trim`; não precisa ser único. */
  @IsSafeText(UNIT_NAME_LENGTH)
  name!: string;

  /**
   * Id da unidade no sistema do cliente: 1 a 100 caracteres depois do `trim` (gravado sem os
   * espaços das pontas), único no tenant entre unidades ativas e inativas, sensível a
   * maiúsculas. Repetido ⇒ 409 `CONFLICT`.
   */
  @IsOptional()
  @IsSafeText(UNIT_EXTERNAL_ID_LENGTH)
  externalId?: string | null;
}
