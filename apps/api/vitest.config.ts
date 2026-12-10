import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC emite os metadados de decorators de que o DI do Nest depende (esbuild não emite).
// A condição "source" faz os subpath imports (#platform/*) apontarem para src/ nos testes.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  resolve: {
    conditions: ['source'],
  },
  ssr: {
    resolve: {
      conditions: ['source'],
    },
  },
  test: {
    // Meta de testing-strategy.md: platform/** (tenancy, auth, crypto, access-log,
    // rate-limit) >= 90% de linhas e branches. Medida com `pnpm test:coverage`.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/generated/**', 'src/**/__tests__/**', 'src/main.api.ts', 'src/main.cli.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        'src/platform/**': { lines: 90, branches: 90 },
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.spec.ts'],
          // Integração com banco real (*.int.spec.ts) roda em projeto próprio (test:int).
          exclude: ['**/node_modules/**', '**/*.int.spec.ts'],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'e2e',
          include: ['test/e2e/**/*.e2e.spec.ts'],
          environment: 'node',
          // Sobe a app Nest inteira; folga para runners de CI lentos/concorridos.
          hookTimeout: 30_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'isolation',
          // Suíte de isolamento entre tenants contra PostgreSQL 17 real (Testcontainers;
          // requer Docker). Story 1.2 AC3-AC5; job de CI tenant-isolation.
          include: ['test/isolation/**/*.spec.ts'],
          environment: 'node',
          globalSetup: ['test/setup/global-setup.ts'],
          // Subir o contêiner, migrar o template e clonar o banco do worker leva tempo
          // em runners de CI.
          hookTimeout: 180_000,
          testTimeout: 60_000,
        },
      },
    ],
  },
});
