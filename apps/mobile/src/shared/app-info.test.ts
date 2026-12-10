import { describe, expect, it } from 'vitest';

import { APP_NAME, formatScreenTitle } from './app-info';

describe('app-info (fumaça)', () => {
  it('expõe o nome do app', () => {
    expect(APP_NAME).toBe('Ponto Certo');
  });

  it('compõe o título da tela', () => {
    expect(formatScreenTitle('Início')).toBe('Ponto Certo · Início');
    expect(formatScreenTitle('  ')).toBe('Ponto Certo');
  });
});
