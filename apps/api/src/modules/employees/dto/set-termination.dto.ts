import { IsIsoDate } from '#platform/errors/iso-date.validator.js';

/**
 * Corpo de `PUT /v1/employees/{id}/termination` (ADR-013 Adendo A, E3): `terminationDate`
 * obrigatório e não nulo (para remover, `DELETE .../termination`); qualquer outro campo ⇒ 422.
 */
export class SetTerminationDto {
  /**
   * Data de desligamento `YYYY-MM-DD` (passada ou futura; OQ-54), não anterior à admissão.
   * Gatilho da retenção de biometria (1.13), depois da carência do tenant e do resfriamento
   * contado do registro (OQ-55).
   */
  @IsIsoDate()
  terminationDate!: string;
}
