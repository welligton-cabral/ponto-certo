import { afterEach, describe, expect, it } from 'vitest';

import { type FieldError, ValidationFailedError } from '#platform/errors/domain-error.js';
import {
  dateToIsoDate,
  IsIsoDate,
  isIsoDate,
  isoDateToDate,
} from '#platform/errors/iso-date.validator.js';
import { createValidationPipe } from '#platform/errors/validation.pipe.js';

/** `@IsIsoDate()` e conversões UTC (Story 1.7 Task 2.1; ADR-013 Adendo A, E2). */

class DateDto {
  @IsIsoDate()
  day!: string;
}

const errorsOf = async (value: unknown): Promise<FieldError[]> => {
  const error = await createValidationPipe()
    .transform(value, { type: 'body', metatype: DateDto })
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ValidationFailedError);
  return [...(error as ValidationFailedError).errors];
};

describe('isIsoDate', () => {
  it.each(['2026-11-25', '2024-02-29', '0001-01-01', '9999-12-31', '1970-01-01'])(
    '%s é aceita',
    (value) => {
      expect(isIsoDate(value)).toBe(true);
    },
  );

  it.each([
    '2026-02-30',
    '2023-02-29',
    '2026-13-01',
    '2026-00-10',
    '0000-01-01',
    '2026-11-25T00:00:00Z',
    '2026-11-25 ',
    ' 2026-11-25',
    '26-11-25',
    '2026-1-5',
    '20261125',
    '+02026-11-25',
    '',
  ])('%j é recusada', (value) => {
    expect(isIsoDate(value)).toBe(false);
  });

  it.each([null, undefined, 20261125, new Date('2026-11-25T00:00:00Z'), ['2026-11-25']])(
    '%j (não string) é recusada',
    (value) => {
      expect(isIsoDate(value)).toBe(false);
    },
  );
});

describe('@IsIsoDate()', () => {
  it('código date, mensagem que descreve a regra sem ecoar o valor', async () => {
    const errors = await errorsOf({ day: '2026-02-30' });
    expect(errors).toEqual([
      { field: 'day', code: 'date', message: 'day deve ser uma data válida no formato AAAA-MM-DD' },
    ]);
    expect(JSON.stringify(errors)).not.toContain('2026-02-30');
    await expect(errorsOf({ day: null })).resolves.toEqual([
      expect.objectContaining({ code: 'date' }),
    ]);
    await expect(errorsOf({})).resolves.toEqual([expect.objectContaining({ code: 'date' })]);
  });

  it('data válida passa intacta (string, sem conversão)', async () => {
    await expect(
      createValidationPipe().transform({ day: '2026-03-01' }, { type: 'body', metatype: DateDto }),
    ).resolves.toMatchObject({ day: '2026-03-01' });
  });
});

describe('isoDateToDate / dateToIsoDate (UTC)', () => {
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('ida e volta: meia-noite UTC e leitura pelo UTC', () => {
    const date = isoDateToDate('2026-03-01');
    expect(date.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(dateToIsoDate(date)).toBe('2026-03-01');
  });

  it('com TZ=America/Sao_Paulo a data não desloca (o fuso local daria o dia anterior)', () => {
    process.env.TZ = 'America/Sao_Paulo';
    const date = isoDateToDate('2026-03-01');
    // Prova de que o fuso está ativo: à meia-noite UTC, em São Paulo ainda é 28/02 (UTC-3).
    expect(date.getTimezoneOffset()).toBe(180);
    expect(date.getDate()).toBe(28);
    // As conversões do contrato ignoram o fuso local.
    expect(date.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(dateToIsoDate(date)).toBe('2026-03-01');
    for (const value of ['2026-01-01', '2026-12-31', '2024-02-29', '0001-01-01', '9999-12-31']) {
      expect(dateToIsoDate(isoDateToDate(value))).toBe(value);
      expect(isIsoDate(value)).toBe(true);
    }
    expect(isIsoDate('2026-02-30')).toBe(false);
  });
});
