// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

/** Ignorados em todos os pacotes. */
const ignores = {
  ignores: ['**/dist/**', '**/coverage/**', '**/node_modules/**', '**/.expo/**', '**/generated/**'],
};

/**
 * Base para todo o monorepo: regras recomendadas de JS e TypeScript, com Prettier
 * desligando as regras de formatação (a formatação é do Prettier).
 * @type {import('eslint').Linter.Config[]}
 */
export const baseConfig = /** @type {import('eslint').Linter.Config[]} */ ([
  ignores,
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  prettier,
]);

/** Seletores: `process.env` fora de `src/platform/config` (acesso só via AppConfig). */
const processEnvSelectors = [
  "MemberExpression[object.name='process'][property.name='env']",
  "MemberExpression[object.name='process'][property.value='env']",
  ":matches(VariableDeclarator[init.name='process'], AssignmentExpression[right.name='process']) > ObjectPattern > Property:matches([key.name='env'], [key.value='env'])",
].map((selector) => ({
  selector,
  message: 'Acesse configuração só via AppConfig (src/platform/config).',
}));

/** Seletores: SQL cru sem template tag (`$queryRawUnsafe`/`$executeRawUnsafe`). */
const unsafeRawSqlSelectors = [
  'MemberExpression[property.name=/^\\$(queryRawUnsafe|executeRawUnsafe)$/]',
  'MemberExpression[property.value=/^\\$(queryRawUnsafe|executeRawUnsafe)$/]',
].map((selector) => ({
  selector,
  message: 'SQL cru só com $queryRaw/$executeRaw e template tag ([BLOQUEANTE]).',
}));

/** Seletor: `new PrismaClient()` fora de `src/platform/database`. */
const newPrismaClientSelectors = [
  {
    selector: "NewExpression[callee.name='PrismaClient']",
    message:
      'Clients Prisma só em src/platform/database (use createPrismaClient/TenantPrismaService).',
  },
];

/** `import { env } from 'process' | 'node:process'` (acesso só via AppConfig). */
const processEnvImportPaths = ['process', 'node:process'].map((name) => ({
  name,
  importNames: ['env'],
  message: 'Acesse configuração só via AppConfig (src/platform/config).',
}));

/** Imports relativos que sobem diretório (usar `#platform/*` e `#modules/*`). */
const parentRelativeImportPatterns = [
  {
    regex: '^\\.\\./',
    message: 'Use subpath imports (#platform/*, #modules/*) em vez de ../',
  },
];

/**
 * `createPrismaClient` (client sem escopo de tenant) fora de `src/platform/database` e
 * `test/setup` (QA SEC-002). Imports só de tipo (`BasePrismaClient`) continuam livres.
 */
const prismaFactoryImportPatterns = [
  {
    regex: '(^|/)prisma-client\\.factory(\\.js|\\.ts)?$',
    importNames: ['createPrismaClient'],
    message:
      'createPrismaClient só em src/platform/database e test/setup; injete TenantPrismaService.',
  },
];

/**
 * Clients Prisma por papel (Story 1.3a; coding-standards.md [BLOQUEANTE]):
 * `AuthPrismaService` (`pontocerto_auth`) só em `src/modules/auth`; `OpsPrismaService`
 * (`pontocerto_ops`) e seu módulo só em `src/cli`. Ambos livres em `src/platform/database` e
 * `test/setup`. Vale também para imports só de tipo.
 */
const authPrismaImportPatterns = [
  {
    regex: '(^|/)auth-prisma\\.service(\\.js|\\.ts)?$',
    message: 'AuthPrismaService (pontocerto_auth) só em src/modules/auth.',
  },
];
const opsPrismaImportPatterns = [
  {
    regex: '(^|/)ops-(prisma\\.service|database\\.module)(\\.js|\\.ts)?$',
    message: 'OpsPrismaService (pontocerto_ops) só em src/cli.',
  },
];

/**
 * `nestjs-cls` (e, com ele, `cls.set(...)`) só em `src/platform/request-context`: o tenant
 * só é gravado por `runInTenant`/`bindTenant` (ADR-001 Adendo A1; Story 1.3a).
 */
const clsImportPaths = [
  {
    name: 'nestjs-cls',
    message: 'Use RequestContext (src/platform/request-context); nunca grave o tenant no CLS.',
  },
];

/** `bindTenant`/`bindPrincipal` só no `JwtAuthGuard` (`src/platform/auth-guard`; Adendo A1). */
const tenantBindingSelectors = ['bindTenant', 'bindPrincipal'].map((method) => ({
  selector: `CallExpression[callee.property.name='${method}']`,
  message: `${method} só no JwtAuthGuard (src/platform/auth-guard); o tenant vem só do token.`,
}));

/** `runInTenant` é proibido em controllers e services de domínio (ADR-001 Adendo A1). */
const runInTenantSelectors = [
  {
    selector: "CallExpression[callee.property.name='runInTenant']",
    message:
      'runInTenant não é usado em controllers/services de domínio: o tenant vem do token (JwtAuthGuard).',
  },
];

/**
 * @param {{ regex: string, message: string, importNames?: string[] }[]} patterns
 * @param {{ name: string, importNames?: string[], message: string }[]} [paths]
 * @returns {import('eslint').Linter.RuleEntry}
 */
const restrictedImports = (patterns, paths = processEnvImportPaths) => [
  'error',
  { paths, patterns },
];

/** Imports proibidos em `src/` por padrão (cada área libera só o que lhe cabe). */
const srcImportPatterns = [
  ...parentRelativeImportPatterns,
  ...prismaFactoryImportPatterns,
  ...authPrismaImportPatterns,
  ...opsPrismaImportPatterns,
];

/** Sintaxe proibida em `src/` por padrão. */
const srcSyntax = [
  ...processEnvSelectors,
  ...unsafeRawSqlSelectors,
  ...newPrismaClientSelectors,
  ...tenantBindingSelectors,
];

/**
 * API NestJS (`apps/api`): aplica as regras [BLOQUEANTE] verificáveis por lint de
 * docs/architecture/coding-standards.md.
 * - sem `console.*` em `src/` (logger pino injetado);
 * - sem `process.env` fora de `src/platform/config` (acesso só via AppConfig);
 * - sem imports relativos que sobem diretório (usar `#platform/*` e `#modules/*`);
 * - sem `$queryRawUnsafe`/`$executeRawUnsafe` (src/ e test/);
 * - sem `new PrismaClient()` fora de `src/platform/database` (src/ e test/);
 * - sem importar `createPrismaClient` fora de `src/platform/database` e `test/setup`;
 * - `AuthPrismaService` só em `src/modules/auth`; `OpsPrismaService` só em `src/cli` (1.3a);
 * - `nestjs-cls` só em `src/platform/request-context`; `bindTenant`/`bindPrincipal` só em
 *   `src/platform/auth-guard`; `runInTenant` proibido em `src/modules` e controllers (1.3a).
 * @type {import('eslint').Linter.Config[]}
 */
export const nestApiConfig = /** @type {import('eslint').Linter.Config[]} */ ([
  ...baseConfig,
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-console': 'error',
      'no-restricted-imports': restrictedImports(srcImportPatterns, [
        ...processEnvImportPaths,
        ...clsImportPaths,
      ]),
      // Cobre process.env, process['env'], const { env } = process e ({ env } = process);
      // `import { env } from 'node:process'` fica em no-restricted-imports acima.
      'no-restricted-syntax': ['error', ...srcSyntax],
    },
  },
  {
    // Domínio e controllers: além do padrão, nada de runInTenant (o tenant vem do token).
    files: ['src/modules/**/*.ts', 'src/**/*.controller.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...srcSyntax, ...runInTenantSelectors],
    },
  },
  {
    // Servidor de autorização: único consumidor de AuthPrismaService.
    files: ['src/modules/auth/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedImports(
        [
          ...parentRelativeImportPatterns,
          ...prismaFactoryImportPatterns,
          ...opsPrismaImportPatterns,
        ],
        [...processEnvImportPaths, ...clsImportPaths],
      ),
    },
  },
  {
    // CLI de provisionamento: único consumidor de OpsPrismaService.
    files: ['src/cli/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedImports(
        [
          ...parentRelativeImportPatterns,
          ...prismaFactoryImportPatterns,
          ...authPrismaImportPatterns,
        ],
        [...processEnvImportPaths, ...clsImportPaths],
      ),
    },
  },
  {
    files: ['src/platform/config/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...unsafeRawSqlSelectors,
        ...newPrismaClientSelectors,
        ...tenantBindingSelectors,
      ],
    },
  },
  {
    files: ['src/platform/database/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedImports(parentRelativeImportPatterns, [
        ...processEnvImportPaths,
        ...clsImportPaths,
      ]),
      'no-restricted-syntax': [
        'error',
        ...processEnvSelectors,
        ...unsafeRawSqlSelectors,
        ...tenantBindingSelectors,
      ],
    },
  },
  {
    // Contexto de requisição: dono do CLS e dos setters do tenant.
    files: ['src/platform/request-context/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedImports(srcImportPatterns),
      'no-restricted-syntax': [
        'error',
        ...processEnvSelectors,
        ...unsafeRawSqlSelectors,
        ...newPrismaClientSelectors,
      ],
    },
  },
  {
    // Resource server: o JwtAuthGuard é o único que chama bindTenant/bindPrincipal.
    files: ['src/platform/auth-guard/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...processEnvSelectors,
        ...unsafeRawSqlSelectors,
        ...newPrismaClientSelectors,
      ],
    },
  },
  {
    // Testes unitários (nunca código de produção) podem abrir um ClsService para simular o
    // contexto da requisição; as demais restrições de import de src/ continuam.
    files: ['src/**/__tests__/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedImports(srcImportPatterns),
    },
  },
  {
    // Testes também não abrem client Prisma por conta própria (Adendo A6: fábrica de
    // platform/database), não usam SQL cru sem template tag nem os clients por papel
    // fora do harness.
    files: ['test/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...unsafeRawSqlSelectors, ...newPrismaClientSelectors],
      'no-restricted-imports': restrictedImports(
        [...prismaFactoryImportPatterns, ...authPrismaImportPatterns, ...opsPrismaImportPatterns],
        [],
      ),
    },
  },
  {
    // O harness (test/setup) monta clients por papel com a fábrica (Adendo A6).
    files: ['test/setup/**/*.ts'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
]);

/**
 * Front-ends (`apps/web`, `apps/mobile`).
 * @type {import('eslint').Linter.Config[]}
 */
export const reactConfig = baseConfig;
