import { existsSync } from 'node:fs';

import { defineConfig, env } from 'prisma/config';

// O Prisma CLI não carrega .env sozinho: usa o .env da raiz do monorepo quando existir
// (variáveis já definidas no ambiente, como no CI, têm precedência).
const rootEnvFile = new URL('../../.env', import.meta.url);
if (existsSync(rootEnvFile)) {
  process.loadEnvFile(rootEnvFile);
}

export default defineConfig({
  schema: 'prisma/schema',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Migrações rodam como pontocerto_migrator (dono dos objetos; ADR-001).
    url: env('DATABASE_URL_MIGRATOR'),
  },
});
