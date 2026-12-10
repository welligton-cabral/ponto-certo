/** Status de uma unidade (texto + CHECK no banco; ADR-013, C8). */
export type UnitStatus = 'active' | 'inactive';

/**
 * Unidade no contrato `/v1` (data-models.md#Unit; OQ-27). Classe, e não interface, para o
 * plugin do `@nestjs/swagger` da 1.10 (ADR-013, C11). Datas em ISO 8601 UTC. O contrato só
 * cresce: acrescentar campo é compatível; remover ou renomear, não.
 */
export class UnitResponse {
  /** UUIDv7. */
  id!: string;
  /** Nome da unidade (1 a 200 caracteres). */
  name!: string;
  /** Id no sistema do cliente (1 a 100 caracteres), único no tenant, ou `null`. */
  externalId!: string | null;
  /** `active` ou `inactive`; a inativação é irreversível pela API no M1. */
  status!: UnitStatus;
  /** Instante da inativação, ou `null` se ativa. */
  inactivatedAt!: string | null;
  /** Instante da criação. */
  createdAt!: string;
  /** Instante da última alteração efetiva. */
  updatedAt!: string;
}

/** Página de `GET /v1/units` (ADR-013, C1, C11). */
export class UnitPageResponse {
  /** Unidades da página, em ordem `id` crescente. */
  data!: UnitResponse[];
  /** Cursor da próxima página, ou `null` na última. */
  nextCursor!: string | null;
}

/** Unidade como vista por outros módulos (`UnitsService.findById`, 1.7; ADR-013, C12). */
export type Unit = UnitResponse;
