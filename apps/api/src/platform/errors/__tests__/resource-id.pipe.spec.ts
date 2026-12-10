import { describe, expect, it } from 'vitest';

import { ValidationFailedError } from '#platform/errors/domain-error.js';
import { INVALID_RESOURCE_ID, ResourceIdPipe } from '#platform/errors/resource-id.pipe.js';

/** `ResourceIdPipe` (Story 1.6 Task 2.3; ADR-013, C6). */
describe('ResourceIdPipe', () => {
  const pipe = new ResourceIdPipe();

  it.each([
    ['0190F0B6-1C2D-7E3F-8A4B-5C6D7E8F9A0B', '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0b'],
    // Qualquer versão (v4 e v7), não só a do Ponto Certo.
    ['3f1c2a4e-9b8d-4c7e-a6f5-1e2d3c4b5a69', '3f1c2a4e-9b8d-4c7e-a6f5-1e2d3c4b5a69'],
  ])('aceita %s e normaliza para minúsculas', (input, expected) => {
    expect(pipe.transform(input)).toBe(expected);
  });

  it.each([
    'nao-uuid',
    '',
    '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0',
    '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0bb',
    ' 0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0b',
    '{0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0b}',
    undefined,
    42,
  ])('%j => 422 VALIDATION_FAILED com errors[id/uuid], sem ecoar o valor', (input) => {
    let caught: unknown;
    try {
      pipe.transform(input);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ValidationFailedError);
    const failed = caught as ValidationFailedError;
    expect(failed.status).toBe(422);
    expect(failed.errors).toEqual([INVALID_RESOURCE_ID]);
    expect(INVALID_RESOURCE_ID).toEqual({
      field: 'id',
      code: 'uuid',
      message: 'id deve ser um UUID',
    });
  });
});
