import { IsOptional } from 'class-validator';
import { describe, expect, it } from 'vitest';

import { type FieldError, ValidationFailedError } from '#platform/errors/domain-error.js';
import {
  codePointLength,
  hasBidiControl,
  hasControlCharacter,
  hasVisibleCharacter,
  IsSafeText,
  trimIfString,
} from '#platform/errors/safe-text.validator.js';
import { createValidationPipe } from '#platform/errors/validation.pipe.js';

/** `@IsSafeText()` (Story 1.6 Task 2.4; ADR-013, C3), pelo `ValidationPipe` global real. */

class TextDto {
  @IsSafeText({ minLength: 1, maxLength: 5 })
  name!: string;

  @IsOptional()
  @IsSafeText({ minLength: 1, maxLength: 3 })
  code?: string | null;
}

const transform = (value: unknown): Promise<TextDto> =>
  createValidationPipe().transform(value, { type: 'body', metatype: TextDto }) as Promise<TextDto>;

const errorsOf = async (value: unknown): Promise<FieldError[]> => {
  const error = await transform(value).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ValidationFailedError);
  return [...(error as ValidationFailedError).errors];
};

describe('IsSafeText', () => {
  it('faz trim antes de validar e de gravar; tamanho em code points', async () => {
    const dto = await transform({ name: '  ab😀d  ', code: ' A1 ' });
    expect(dto.name).toBe('ab😀d');
    expect(dto.code).toBe('A1');
    // 5 code points (o emoji conta 1, embora tenha 2 unidades UTF-16).
    await expect(transform({ name: '😀😀😀😀😀' })).resolves.toMatchObject({ name: '😀😀😀😀😀' });
  });

  it('opcional: ausente e null passam sem validação', async () => {
    await expect(transform({ name: 'a' })).resolves.toMatchObject({ name: 'a' });
    await expect(transform({ name: 'a', code: null })).resolves.toMatchObject({ code: null });
  });

  it.each([
    [{}, 'name', 'required'],
    [{ name: null }, 'name', 'required'],
    [{ name: 12 }, 'name', 'string'],
    [{ name: ['a'] }, 'name', 'string'],
    [{ name: '   ' }, 'name', 'length'],
    [{ name: 'abcdef' }, 'name', 'length'],
    [{ name: 'a\u0000b' }, 'name', 'controlCharacters'],
    [{ name: 'a\u001fb' }, 'name', 'controlCharacters'],
    [{ name: 'a\u007fb' }, 'name', 'controlCharacters'],
    [{ name: 'a\u0085b' }, 'name', 'controlCharacters'],
    [{ name: 'a\ud800b' }, 'name', 'wellFormed'],
    [{ name: 'ok', code: '' }, 'code', 'length'],
    [{ name: 'ok', code: 7 }, 'code', 'string'],
  ])('%j => errors[%s/%s], sem ecoar o valor', async (value, field, code) => {
    const errors = await errorsOf(value);
    expect(errors).toContainEqual(expect.objectContaining({ field, code }));
    for (const error of errors) {
      expect(error.message).not.toContain('abcdef');
      expect(error.message.length).toBeGreaterThan(0);
    }
  });

  it('mensagens descrevem a regra', async () => {
    const [length] = await errorsOf({ name: 'abcdef' });
    expect(length?.message).toBe(
      'name deve ter de 1 a 5 caracteres, sem contar espaços nas pontas',
    );
    const [control] = await errorsOf({ name: 'a\tb' });
    expect(control?.message).toBe('name não pode conter caracteres de controle');
  });

  it('funções puras', () => {
    expect(codePointLength('a😀')).toBe(2);
    expect(hasControlCharacter('abc')).toBe(false);
    expect(hasControlCharacter('\u009f')).toBe(true);
    expect(hasControlCharacter(' ')).toBe(false);
    expect(trimIfString(' x ')).toBe('x');
    expect(trimIfString(3)).toBe(3);
  });
});

describe('IsSafeText — invisíveis e controles bidirecionais (QA C3 da 1.6)', () => {
  class NameDto {
    @IsSafeText({ minLength: 1, maxLength: 200 })
    name!: string;
  }

  const transform = (value: unknown): Promise<NameDto> =>
    createValidationPipe().transform(value, {
      type: 'body',
      metatype: NameDto,
    }) as Promise<NameDto>;

  const errorsOf = async (value: unknown): Promise<FieldError[]> => {
    const error = await transform(value).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationFailedError);
    return [...(error as ValidationFailedError).errors];
  };

  const SAFE_TEXT_MESSAGE =
    'name deve ter ao menos um caractere visível e não pode conter controles de direção do texto';

  it.each([
    ['só U+200B', '\u200b'],
    ['só U+202E', '\u202e'],
    ['texto com U+202E no meio', 'Ana\u202eevil'],
    ['isolate U+2066', 'a\u2066b'],
    ['isolate U+2069 no fim', 'ab\u2069'],
    ['U+202A', '\u202ax'],
    ['só ZWJ', '\u200d'],
  ])('%s => errors[name/safeText], sem ecoar o valor', async (_label, name) => {
    const errors = await errorsOf({ name });
    expect(errors).toEqual([{ field: 'name', code: 'safeText', message: SAFE_TEXT_MESSAGE }]);
    expect(JSON.stringify(errors)).not.toContain('Ana');
  });

  it.each([
    ['emoji com ZWJ', '\u{1F469}\u200d\u{1F4BB}'],
    ['nome acentuado', 'João'],
    ['ZWNJ entre letras', 'a\u200cb'],
  ])('%s é aceito', async (_label, name) => {
    await expect(transform({ name })).resolves.toMatchObject({ name });
  });

  it('vazio depois do trim continua só length (sem safeText duplicado)', async () => {
    await expect(errorsOf({ name: '   ' })).resolves.toEqual([
      expect.objectContaining({ field: 'name', code: 'length' }),
    ]);
  });

  it('funções puras', () => {
    expect(hasBidiControl('abc')).toBe(false);
    expect(hasBidiControl('\u202d')).toBe(true);
    expect(hasBidiControl('\u2067')).toBe(true);
    expect(hasVisibleCharacter('\u200b\u2060 ')).toBe(false);
    expect(hasVisibleCharacter('\u200bx')).toBe(true);
  });
});
