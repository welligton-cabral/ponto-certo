import { Transform } from 'class-transformer';
import { ValidateBy, type ValidationArguments } from 'class-validator';

/** Limites de tamanho de um campo de texto livre, em code points depois do `trim`. */
export interface SafeTextOptions {
  readonly minLength: number;
  readonly maxLength: number;
}

/** Tamanho em code points (como o `char_length` do PostgreSQL e o `isLength` do validador). */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** Caracteres de controle C0 (`U+0000`–`U+001F`), DEL e C1 (`U+007F`–`U+009F`). */
export function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Controles de direção bidirecional (QA C3 da 1.6; "Trojan Source"): embeddings/overrides
 * `U+202A`–`U+202E` e isolates `U+2066`–`U+2069`. Recusados em qualquer posição.
 */
export function hasBidiControl(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  }
  return false;
}

/** Caractere visível: nem espaço Unicode (`White_Space`) nem de formato (`Cf`, ex.: `U+200B`). */
const VISIBLE_CHARACTER = /[^\p{White_Space}\p{Cf}]/u;

/**
 * Tem ao menos um caractere visível (QA C3 da 1.6): recusa texto feito só de caracteres
 * invisíveis que o `trim()` não remove (`U+200B`, `U+2060`, `U+FEFF` no meio...). ZWJ/ZWNJ
 * dentro de texto com caractere visível (emoji composto, escritas que os usam) continuam aceitos.
 */
export function hasVisibleCharacter(value: string): boolean {
  return VISIBLE_CHARACTER.test(value);
}

/** `trim()` só de string; outro tipo segue intacto para a validação de tipo (C3). */
export function trimIfString(value: unknown): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

const isString = (value: unknown): value is string => typeof value === 'string';

/**
 * Texto livre de recurso de domínio (ADR-013, C3): string JSON, `trim()` antes de validar e
 * de gravar, tamanho em code points depois do `trim`, sem caracteres de controle (C0, DEL,
 * C1), sem string malformada (surrogate isolado; `String.prototype.isWellFormed`) e, desde a
 * 1.7 (QA C3 da 1.6), sem controles bidirecionais (`U+202A`–`U+202E`, `U+2066`–`U+2069`) e
 * com ao menos um caractere que não seja espaço nem de formato (`Cf`), sem normalização
 * Unicode. Cada regra tem o seu código em `errors[].code` (`required`, `string`, `length`,
 * `controlCharacters`, `wellFormed`, `safeText`), e as mensagens descrevem a regra sem ecoar o
 * valor. Sem CHECK correspondente no banco (a barreira é a aplicação; C3). Ausente/`null` ⇒ `required`; em campo opcional, combine com `@IsOptional()` (que
 * pula `undefined`/`null`) ou `@ValidateIf()`.
 */
export function IsSafeText(options: SafeTextOptions): PropertyDecorator {
  const { minLength, maxLength } = options;
  const decorators: PropertyDecorator[] = [
    Transform(({ value }: { value: unknown }) => trimIfString(value)),
    ValidateBy({
      name: 'required',
      validator: {
        validate: (value: unknown) => value !== undefined && value !== null,
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'campo'} é obrigatório`,
      },
    }),
    ValidateBy({
      name: 'string',
      validator: {
        validate: (value: unknown) => value === undefined || value === null || isString(value),
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'campo'} deve ser texto`,
      },
    }),
    ValidateBy({
      name: 'length',
      validator: {
        validate: (value: unknown) => {
          if (!isString(value)) return true;
          const length = codePointLength(value);
          return length >= minLength && length <= maxLength;
        },
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'campo'} deve ter de ${String(minLength)} a ${String(maxLength)} caracteres, sem contar espaços nas pontas`,
      },
    }),
    ValidateBy({
      name: 'controlCharacters',
      validator: {
        validate: (value: unknown) => !isString(value) || !hasControlCharacter(value),
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'campo'} não pode conter caracteres de controle`,
      },
    }),
    ValidateBy({
      name: 'safeText',
      validator: {
        // Texto vazio já é `length`: aqui só o que passou do tamanho mínimo.
        validate: (value: unknown) =>
          !isString(value) ||
          value.length === 0 ||
          (!hasBidiControl(value) && hasVisibleCharacter(value)),
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'campo'} deve ter ao menos um caractere visível e não pode conter controles de direção do texto`,
      },
    }),
    ValidateBy({
      name: 'wellFormed',
      validator: {
        validate: (value: unknown) => !isString(value) || value.isWellFormed(),
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'campo'} deve ser texto Unicode bem formado`,
      },
    }),
  ];
  return (target: object, propertyKey: string | symbol): void => {
    for (const decorator of decorators) decorator(target, propertyKey);
  };
}
