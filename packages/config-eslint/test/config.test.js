import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ESLint } from 'eslint';

import { nestApiConfig } from '../index.js';

/**
 * @param {string} code
 * @param {string} filePath
 * @returns {Promise<(string | null)[]>}
 */
const lintApiSource = async (code, filePath) => {
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: nestApiConfig });
  const results = await eslint.lintText(code, { filePath });
  return results.flatMap((result) => result.messages.map((m) => m.ruleId));
};

test('API: proíbe console.* em src/', async () => {
  const rules = await lintApiSource('console.log("x");\n', 'src/foo.ts');
  assert.ok(rules.includes('no-console'));
});

test('API: proíbe process.env fora de src/platform/config', async () => {
  const rules = await lintApiSource('export const p = process.env.PORT;\n', 'src/foo.ts');
  assert.ok(rules.includes('no-restricted-syntax'));
});

/** @type {{ label: string, code: string }[]} */
const processEnvBypasses = [
  { label: "process['env']", code: "export const p = process['env'].PORT;\n" },
  {
    label: 'const { env } = process',
    code: 'const { env } = process;\nexport const p = env.PORT;\n',
  },
  {
    label: "const { 'env': e } = process",
    code: "const { 'env': e } = process;\nexport const p = e.PORT;\n",
  },
  {
    label: '({ env } = process)',
    code: 'let env: NodeJS.ProcessEnv;\n({ env } = process);\nexport const p = env.PORT;\n',
  },
];

for (const { label, code } of processEnvBypasses) {
  test(`API: proíbe ${label} fora de src/platform/config`, async () => {
    const rules = await lintApiSource(code, 'src/foo.ts');
    assert.ok(rules.includes('no-restricted-syntax'), `regras: ${rules.join(', ')}`);
  });
}

for (const source of ['process', 'node:process']) {
  test(`API: proíbe import { env } from '${source}'`, async () => {
    const rules = await lintApiSource(
      `import { env } from '${source}';\nexport const p = env.PORT;\n`,
      'src/foo.ts',
    );
    assert.ok(rules.includes('no-restricted-imports'), `regras: ${rules.join(', ')}`);
  });
}

test('API: permite outras propriedades de process (process.argv, const { argv } = process)', async () => {
  const rules = await lintApiSource(
    'const { argv } = process;\nexport const a = [argv, process.platform];\n',
    'src/foo.ts',
  );
  assert.deepEqual(rules, []);
});

test('API: permite process.env em src/platform/config', async () => {
  const rules = await lintApiSource(
    'export const p = process.env.PORT;\n',
    'src/platform/config/app-config.ts',
  );
  assert.deepEqual(rules, []);
});

test('API: proíbe import relativo que sobe diretório', async () => {
  const rules = await lintApiSource("import { x } from '../x.js';\nexport { x };\n", 'src/a/b.ts');
  assert.ok(rules.includes('no-restricted-imports'));
});

test('API: permite import relativo do mesmo diretório', async () => {
  const rules = await lintApiSource("import { x } from './x.js';\nexport { x };\n", 'src/a/b.ts');
  assert.deepEqual(rules, []);
});

for (const method of ['$queryRawUnsafe', '$executeRawUnsafe']) {
  for (const filePath of ['src/foo.ts', 'src/platform/database/x.ts', 'test/x.spec.ts']) {
    test(`API: proíbe ${method} em ${filePath}`, async () => {
      const rules = await lintApiSource(
        `declare const db: Record<string, (q: string) => void>;\ndb.${method}('SELECT 1');\ndb['${method}']('SELECT 1');\n`,
        filePath,
      );
      assert.equal(rules.filter((r) => r === 'no-restricted-syntax').length, 2, rules.join(','));
    });
  }
}

test('API: permite $queryRaw com template tag', async () => {
  const rules = await lintApiSource(
    'declare const db: { $queryRaw: (s: TemplateStringsArray) => void };\nexport const r = db.$queryRaw`SELECT 1`;\n',
    'src/foo.ts',
  );
  assert.deepEqual(rules, []);
});

for (const filePath of ['src/foo.ts', 'src/platform/config/x.ts', 'test/setup/x.ts']) {
  test(`API: proíbe new PrismaClient() em ${filePath}`, async () => {
    const rules = await lintApiSource(
      'declare class PrismaClient {}\nexport const c = new PrismaClient();\n',
      filePath,
    );
    assert.ok(rules.includes('no-restricted-syntax'), `regras: ${rules.join(', ')}`);
  });
}

test('API: permite new PrismaClient() em src/platform/database', async () => {
  const rules = await lintApiSource(
    'declare class PrismaClient {}\nexport const c = new PrismaClient();\n',
    'src/platform/database/prisma-client.factory.ts',
  );
  assert.deepEqual(rules, []);
});

test('API: process.env continua proibido em src/platform/database', async () => {
  const rules = await lintApiSource(
    'export const p = process.env.PORT;\n',
    'src/platform/database/x.ts',
  );
  assert.ok(rules.includes('no-restricted-syntax'));
});

test('API: process.env continua permitido em src/platform/config', async () => {
  const rules = await lintApiSource(
    'export const p = process.env.PORT;\n',
    'src/platform/config/app-config.ts',
  );
  assert.deepEqual(rules, []);
});

const FACTORY_IMPORT =
  "import { createPrismaClient } from '#platform/database/prisma-client.factory.js';\nexport const f = createPrismaClient;\n";

/** @type {{ label: string, code: string }[]} */
const factoryImports = [
  { label: 'import nomeado', code: FACTORY_IMPORT },
  {
    label: 'import com alias',
    code: "import { createPrismaClient as c } from '#platform/database/prisma-client.factory.js';\nexport const f = c;\n",
  },
  {
    label: 'import de namespace',
    code: "import * as factory from '#platform/database/prisma-client.factory.js';\nexport const f = factory;\n",
  },
  {
    label: 're-export',
    code: "export { createPrismaClient } from '#platform/database/prisma-client.factory.js';\n",
  },
];

for (const filePath of ['src/foo.ts', 'src/platform/config/x.ts', 'test/isolation/x.spec.ts']) {
  for (const { label, code } of factoryImports) {
    test(`API: proíbe createPrismaClient (${label}) em ${filePath}`, async () => {
      const rules = await lintApiSource(code, filePath);
      assert.ok(rules.includes('no-restricted-imports'), `regras: ${rules.join(', ')}`);
    });
  }
}

for (const filePath of ['src/platform/database/database.module.ts', 'test/setup/harness.ts']) {
  test(`API: permite createPrismaClient em ${filePath}`, async () => {
    const rules = await lintApiSource(FACTORY_IMPORT, filePath);
    assert.deepEqual(rules, []);
  });
}

for (const filePath of ['src/foo.ts', 'test/isolation/x.spec.ts']) {
  test(`API: permite import só de tipo da fábrica (BasePrismaClient) em ${filePath}`, async () => {
    const rules = await lintApiSource(
      "import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';\nexport type C = BasePrismaClient;\n",
      filePath,
    );
    assert.deepEqual(rules, []);
  });
}

test('API: src/platform/database mantém a proibição de ../ e de import { env }', async () => {
  const rules = await lintApiSource(
    "import { env } from 'node:process';\nimport { x } from '../x.js';\nexport const p = [env, x];\n",
    'src/platform/database/x.ts',
  );
  assert.equal(rules.filter((r) => r === 'no-restricted-imports').length, 2, rules.join(','));
});

// Story 1.3a: clients por papel, CLS e setters do tenant.

const AUTH_IMPORT =
  "import { AuthPrismaService } from '#platform/database/auth-prisma.service.js';\nexport const a = AuthPrismaService;\n";
const OPS_IMPORTS = [
  "import { OpsPrismaService } from '#platform/database/ops-prisma.service.js';\nexport const o = OpsPrismaService;\n",
  "import type { ProvisioningTx } from '#platform/database/ops-prisma.service.js';\nexport type T = ProvisioningTx;\n",
  "import { OpsDatabaseModule } from '#platform/database/ops-database.module.js';\nexport const m = OpsDatabaseModule;\n",
];

for (const filePath of [
  'src/foo.ts',
  'src/cli/x.ts',
  'src/modules/units/x.ts',
  'test/e2e/x.spec.ts',
]) {
  test(`API: proíbe AuthPrismaService em ${filePath}`, async () => {
    const rules = await lintApiSource(AUTH_IMPORT, filePath);
    assert.ok(rules.includes('no-restricted-imports'), `regras: ${rules.join(', ')}`);
  });
}

for (const filePath of ['src/modules/auth/x.ts', 'src/platform/database/x.ts', 'test/setup/x.ts']) {
  test(`API: permite AuthPrismaService em ${filePath}`, async () => {
    assert.deepEqual(await lintApiSource(AUTH_IMPORT, filePath), []);
  });
}

for (const filePath of ['src/foo.ts', 'src/modules/auth/x.ts', 'test/isolation/x.spec.ts']) {
  for (const [index, code] of OPS_IMPORTS.entries()) {
    test(`API: proíbe OpsPrismaService/OpsDatabaseModule (${index}) em ${filePath}`, async () => {
      const rules = await lintApiSource(code, filePath);
      assert.ok(rules.includes('no-restricted-imports'), `regras: ${rules.join(', ')}`);
    });
  }
}

for (const filePath of ['src/cli/x.ts', 'src/platform/database/x.ts', 'test/setup/x.ts']) {
  test(`API: permite OpsPrismaService em ${filePath}`, async () => {
    for (const code of OPS_IMPORTS) assert.deepEqual(await lintApiSource(code, filePath), []);
  });
}

const CLS_IMPORT = "import { ClsService } from 'nestjs-cls';\nexport const c = ClsService;\n";

for (const filePath of [
  'src/foo.ts',
  'src/platform/auth-guard/x.ts',
  'src/cli/x.ts',
  'src/modules/auth/x.ts',
]) {
  test(`API: proíbe nestjs-cls (cls.set) em ${filePath}`, async () => {
    const rules = await lintApiSource(CLS_IMPORT, filePath);
    assert.ok(rules.includes('no-restricted-imports'), `regras: ${rules.join(', ')}`);
  });
}

test('API: permite nestjs-cls em src/platform/request-context', async () => {
  assert.deepEqual(await lintApiSource(CLS_IMPORT, 'src/platform/request-context/x.ts'), []);
});

for (const method of ['bindTenant', 'bindPrincipal']) {
  const code = `declare const ctx: { ${method}(v: unknown): void };\nctx.${method}('x');\n`;
  for (const filePath of [
    'src/foo.ts',
    'src/modules/units/x.service.ts',
    'src/cli/x.ts',
    'src/platform/database/x.ts',
  ]) {
    test(`API: proíbe ${method} em ${filePath}`, async () => {
      const rules = await lintApiSource(code, filePath);
      assert.ok(rules.includes('no-restricted-syntax'), `regras: ${rules.join(', ')}`);
    });
  }
  test(`API: permite ${method} em src/platform/auth-guard`, async () => {
    assert.deepEqual(await lintApiSource(code, 'src/platform/auth-guard/jwt-auth.guard.ts'), []);
  });
}

const RUN_IN_TENANT =
  "declare const ctx: { runInTenant(t: string, f: () => Promise<void>): Promise<void> };\nexport const r = ctx.runInTenant('t', async () => undefined);\n";

for (const filePath of [
  'src/modules/units/units.service.ts',
  'src/platform/observability/x.controller.ts',
]) {
  test(`API: proíbe runInTenant em ${filePath}`, async () => {
    const rules = await lintApiSource(RUN_IN_TENANT, filePath);
    assert.ok(rules.includes('no-restricted-syntax'), `regras: ${rules.join(', ')}`);
  });
}

for (const filePath of [
  'src/cli/x.ts',
  'src/platform/request-context/x.ts',
  'test/isolation/x.spec.ts',
]) {
  test(`API: permite runInTenant em ${filePath}`, async () => {
    assert.deepEqual(await lintApiSource(RUN_IN_TENANT, filePath), []);
  });
}

test('API: testes unitários (src/**/__tests__) podem simular o contexto com nestjs-cls', async () => {
  assert.deepEqual(
    await lintApiSource(CLS_IMPORT, 'src/platform/auth-guard/__tests__/x.spec.ts'),
    [],
  );
  const rules = await lintApiSource(AUTH_IMPORT, 'src/platform/auth-guard/__tests__/x.spec.ts');
  assert.ok(rules.includes('no-restricted-imports'), `regras: ${rules.join(', ')}`);
});
