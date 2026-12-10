import { ValidateBy, type ValidationArguments } from 'class-validator';

/**
 * Datas de calendário do contrato `/v1` (ADR-013 Adendo A, E2): `YYYY-MM-DD`, sem fuso. Tudo em
 * UTC: a data `s` é o instante `s + 'T00:00:00.000Z'` (é assim que o Prisma grava e lê uma
 * coluna `@db.Date`), e a leitura volta por `toISOString().slice(0, 10)`. Proibido
 * `getDate()`/`getFullYear()`/`toLocaleDateString()` ou qualquer conversão pelo fuso local:
 * num servidor em `America/Sao_Paulo` elas deslocariam a data em um dia.
 */

const ISO_DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
/** Anos aceitos: o PostgreSQL não tem ano zero, e o `Date` aceita anos que o banco recusa. */
const MIN_YEAR = 1;
const MAX_YEAR = 9999;

/**
 * `true` se `value` é string `YYYY-MM-DD` de uma data de calendário real, com ano de 0001 a
 * 9999 (E2). A ida e volta recusa `2026-02-30` (o `Date` rolaria para março) e data-hora.
 * Sem faixa de negócio (nenhum requisito a define).
 */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  if (year < MIN_YEAR || year > MAX_YEAR) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** `YYYY-MM-DD` ⇒ `Date` à meia-noite UTC (valor de gravação de uma coluna `date`). */
export function isoDateToDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/** `Date` lido de uma coluna `date` ⇒ `YYYY-MM-DD` em UTC (nunca pelo fuso local). */
export function dateToIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Data de calendário `YYYY-MM-DD` (E2). Código estável `date` em `errors[].code`; a mensagem
 * descreve a regra e nunca ecoa o valor. `null`/ausente também falham aqui: em campo opcional,
 * combine com `@IsOptional()` ou `@ValidateIf()`.
 */
export function IsIsoDate(): PropertyDecorator {
  return ValidateBy({
    name: 'date',
    validator: {
      validate: (value: unknown) => isIsoDate(value),
      defaultMessage: (args?: ValidationArguments) =>
        `${args?.property ?? 'campo'} deve ser uma data válida no formato AAAA-MM-DD`,
    },
  });
}
