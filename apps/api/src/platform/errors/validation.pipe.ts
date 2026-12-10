import { type ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import type { ValidationError } from 'class-validator';

import { type FieldError, ValidationFailedError } from '#platform/errors/domain-error.js';

/**
 * Achata os erros do `class-validator` em `errors[]` (`field`, `code` = nome da restrição,
 * `message`). Campos aninhados viram `pai.filho`. As mensagens padrão do `class-validator`
 * descrevem a regra (ex.: "property tenantId should not exist"); o valor recebido não é
 * copiado para a resposta.
 */
export function toFieldErrors(errors: readonly ValidationError[], parent = ''): FieldError[] {
  const result: FieldError[] = [];
  for (const error of errors) {
    const field = parent === '' ? error.property : `${parent}.${error.property}`;
    for (const [code, message] of Object.entries(error.constraints ?? {})) {
      result.push({ field, code, message });
    }
    result.push(...toFieldErrors(error.children ?? [], field));
  }
  return result;
}

/** Código e mensagem de parâmetro de query desconhecido (ADR-013, C1). */
export const UNKNOWN_QUERY_PARAMETER_CODE = 'unknownParameter';
export const UNKNOWN_QUERY_PARAMETER_MESSAGE = 'parâmetro desconhecido';

/** Restrição do `class-validator` para propriedade fora do DTO (`forbidNonWhitelisted`). */
const WHITELIST_CODE = 'whitelistValidation';

/**
 * Na query, chave fora do DTO sai com o código estável `unknownParameter` (ADR-013, C1), o
 * mesmo das chaves cruas descartadas pelo parser do Express (`unknownQueryKeys`). No corpo a
 * propriedade desconhecida continua `whitelistValidation`. As demais regras não mudam.
 */
export function normalizeQueryErrors(errors: readonly FieldError[]): FieldError[] {
  return errors.map((error) =>
    error.code === WHITELIST_CODE
      ? {
          field: error.field,
          code: UNKNOWN_QUERY_PARAMETER_CODE,
          message: UNKNOWN_QUERY_PARAMETER_MESSAGE,
        }
      : error,
  );
}

/** `ValidationPipe` que normaliza os erros de parâmetro desconhecido na query (C1). */
export class PontoCertoValidationPipe extends ValidationPipe {
  override async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    try {
      return (await super.transform(value, metadata)) as unknown;
    } catch (error) {
      if (metadata.type === 'query' && error instanceof ValidationFailedError) {
        throw new ValidationFailedError(normalizeQueryErrors(error.errors));
      }
      throw error;
    }
  }
}

/**
 * `ValidationPipe` global (security.md; ADR-007 Adendo A, L7): `whitelist` +
 * `forbidNonWhitelisted` (parâmetro desconhecido — inclusive `tenantId` — é recusado, não
 * ignorado), `transform` e `errorHttpStatusCode: 422`, convertendo para
 * `VALIDATION_FAILED` com `errors[]`. Só valida parâmetros tipados por classe (DTO). Na query,
 * parâmetro desconhecido sai como `unknownParameter` (`PontoCertoValidationPipe`; ADR-013, C1).
 */
export function createValidationPipe(): ValidationPipe {
  return new PontoCertoValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    errorHttpStatusCode: 422,
    exceptionFactory: (errors: ValidationError[]) =>
      new ValidationFailedError(toFieldErrors(errors)),
  });
}
