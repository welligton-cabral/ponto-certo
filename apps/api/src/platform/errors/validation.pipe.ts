import { type ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import type { ValidationError } from 'class-validator';

import { type FieldError, ValidationFailedError } from '#platform/errors/domain-error.js';
import {
  UNKNOWN_PARAMETER_CODE,
  UNKNOWN_PARAMETER_MESSAGE,
} from '#platform/pagination/pagination.js';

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

/** Restrição do `class-validator` para propriedade fora do DTO (`forbidNonWhitelisted`). */
export const WHITELIST_CODE = 'whitelistValidation';

/**
 * Chaves de corpo recusadas antes do `class-transformer` (QA SEC-002 da 1.6): o `JSON.parse`
 * cria `__proto__` como propriedade própria, e o `class-transformer` descartaria essas chaves
 * em silêncio (ou, num DTO aninhado, poderia tocar o protótipo) antes do
 * `forbidNonWhitelisted`. Recusar é coerente com a query (ADR-013, C1).
 */
export const FORBIDDEN_BODY_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/** Mensagem fixa do item de `errors[]` de chave proibida no corpo (não ecoa valor). */
export const FORBIDDEN_BODY_KEY_MESSAGE = 'propriedade não permitida no corpo';

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Caminhos (`pai.filho`, índice de array como segmento) das chaves `__proto__`, `constructor`
 * e `prototype` em qualquer nível de objetos e arrays aninhados do corpo, em largura (sem
 * recursão de pilha, para corpo profundo). Lê só chaves próprias (`Object.keys`).
 */
export function forbiddenBodyKeyPaths(body: Record<string, unknown>): string[] {
  const found: string[] = [];
  const queue: [unknown, string][] = [[body, '']];
  for (let index = 0; index < queue.length; index += 1) {
    const entry = queue[index];
    if (entry === undefined) break;
    const [node, path] = entry;
    const keys = Array.isArray(node)
      ? node.map((_item, i) => String(i))
      : isPlainObject(node)
        ? Object.keys(node)
        : [];
    for (const key of keys) {
      const childPath = path === '' ? key : `${path}.${key}`;
      if (!Array.isArray(node) && FORBIDDEN_BODY_KEYS.has(key)) found.push(childPath);
      const child: unknown = Object.getOwnPropertyDescriptor(node as object, key)?.value;
      if (typeof child === 'object' && child !== null) queue.push([child, childPath]);
    }
  }
  return found;
}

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
          code: UNKNOWN_PARAMETER_CODE,
          message: UNKNOWN_PARAMETER_MESSAGE,
        }
      : error,
  );
}

/**
 * `ValidationPipe` que (1) recusa no corpo as chaves `__proto__`, `constructor` e `prototype`
 * em qualquer nível, antes do `class-transformer` (422 `whitelistValidation`; QA SEC-002 da
 * 1.6), e (2) normaliza os erros de parâmetro desconhecido na query (C1).
 */
export class PontoCertoValidationPipe extends ValidationPipe {
  override async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    if (metadata.type === 'body' && isPlainObject(value)) {
      const forbidden = forbiddenBodyKeyPaths(value);
      if (forbidden.length > 0) {
        throw new ValidationFailedError(
          forbidden.map((field) => ({
            field,
            code: WHITELIST_CODE,
            message: FORBIDDEN_BODY_KEY_MESSAGE,
          })),
        );
      }
    }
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
