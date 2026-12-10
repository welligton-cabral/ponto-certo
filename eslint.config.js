// Arquivos da raiz do monorepo. Cada app/pacote tem o próprio eslint.config.js
// (consumindo @ponto-certo/config-eslint) e é lintado pelo seu script `lint`.
import { baseConfig } from '@ponto-certo/config-eslint';

export default [
  {
    ignores: ['apps/**', 'packages/**', 'docs/**'],
  },
  ...baseConfig,
];
