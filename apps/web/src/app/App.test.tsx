import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { App } from './App.js';

describe('App (fumaça)', () => {
  it('renderiza o esqueleto do painel', () => {
    expect(renderToStaticMarkup(<App />)).toContain('<h1>Ponto Certo</h1>');
  });
});
