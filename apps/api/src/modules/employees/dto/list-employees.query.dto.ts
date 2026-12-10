import { IsOptional } from 'class-validator';

/** Parâmetros aceitos por `GET /v1/employees` (allowlist das chaves cruas; ADR-013, C1, C13). */
export const LIST_EMPLOYEES_QUERY_FIELDS = ['unitId', 'status', 'limit', 'cursor'] as const;

/** Filtro de status da listagem. */
export const EMPLOYEE_STATUSES = ['active', 'inactive'] as const;

/**
 * Query de `GET /v1/employees` (ADR-013, C1, C11, C13). O DTO dá a forma (e a OpenAPI da 1.10) e
 * faz o `ValidationPipe` recusar chave desconhecida visível (`unknownParameter`), por isso
 * declara **toda** chave da allowlist só com `@IsOptional()`; os valores são validados por
 * `parseListEmployeesQuery` (`uuid`, `notString`, `enum`, `range`, `invalidCursor`), e as chaves
 * cruas que o parser do Express descarta, por `unknownQueryKeys`. Sem filtro por nome nem por
 * `externalId`: dado pessoal não vai para query string (E8).
 */
export class ListEmployeesQueryDto {
  /** Só colaboradores desta unidade (UUID); unidade de outro tenant ⇒ página vazia. */
  @IsOptional()
  unitId?: string;

  /** `active` ou `inactive`; sem o parâmetro, a lista traz ativos e inativos. */
  @IsOptional()
  status?: string;

  /** Tamanho da página: inteiro de 1 a 200, padrão 50. */
  @IsOptional()
  limit?: string;

  /** Cursor opaco devolvido em `nextCursor` da página anterior. */
  @IsOptional()
  cursor?: string;
}
