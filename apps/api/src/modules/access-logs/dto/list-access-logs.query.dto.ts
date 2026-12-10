import { IsOptional, IsString } from 'class-validator';

/**
 * Query de `GET /v1/access-logs` (ADR-007 Adendo A, L7). O `ValidationPipe` global garante a
 * forma (só estes parâmetros, um valor de texto cada; `tenantId` ou qualquer outro ⇒ 422
 * por `forbidNonWhitelisted`); as regras de cada filtro e o cursor são validados por
 * `parseAccessLogQuery` (`platform/access-log`), as mesmas da CLI interna.
 */
export class ListAccessLogsQueryDto {
  /** Início inclusivo, ISO 8601 com fuso. */
  @IsOptional()
  @IsString()
  from?: string;

  /** Fim exclusivo, ISO 8601 com fuso; `from >= to` ⇒ 422. */
  @IsOptional()
  @IsString()
  to?: string;

  /** `actor_id` exato (1–128 caracteres). */
  @IsOptional()
  @IsString()
  actorId?: string;

  /** `resource_type` (`^[a-z][a-z0-9-]{0,63}$`). */
  @IsOptional()
  @IsString()
  resourceType?: string;

  /** `resource_id` (UUID). */
  @IsOptional()
  @IsString()
  resourceId?: string;

  /** 1–200, padrão 50. */
  @IsOptional()
  @IsString()
  limit?: string;

  /** Cursor opaco devolvido em `nextCursor`. */
  @IsOptional()
  @IsString()
  cursor?: string;
}
