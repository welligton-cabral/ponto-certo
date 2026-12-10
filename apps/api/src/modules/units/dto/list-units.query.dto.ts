import { IsOptional } from 'class-validator';

/** Parâmetros aceitos por `GET /v1/units` (allowlist das chaves cruas; ADR-013, C1). */
export const LIST_UNITS_QUERY_FIELDS = ['status', 'limit', 'cursor'] as const;

/** Filtro de status da listagem. */
export const UNIT_STATUSES = ['active', 'inactive'] as const;

/**
 * Query de `GET /v1/units` (ADR-013, C1, C11). O DTO dá a forma (e a OpenAPI da 1.10) e faz o
 * `ValidationPipe` recusar chave desconhecida visível (`unknownParameter`, normalizado pelo
 * `PontoCertoValidationPipe`), por isso declara **toda** chave da allowlist; os valores são validados
 * por `parseListUnitsQuery` (códigos estáveis `notString`, `enum`, `range`, `invalidCursor`), e
 * as chaves cruas de `req.originalUrl` que o parser do Express descarta são conferidas por
 * `unknownQueryKeys` (`unknownParameter`). `tenantId` na query ⇒ 422.
 */
export class ListUnitsQueryDto {
  /** `active` ou `inactive`; sem o parâmetro, a lista traz ativas e inativas. */
  @IsOptional()
  status?: string;

  /** Tamanho da página: inteiro de 1 a 200, padrão 50. */
  @IsOptional()
  limit?: string;

  /** Cursor opaco devolvido em `nextCursor` da página anterior. */
  @IsOptional()
  cursor?: string;
}
