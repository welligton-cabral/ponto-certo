# Source Tree


> Estrutura-alvo do monorepo ao final do M1. Pastas marcadas *(M2+)* não devem ser criadas antes da história que as usa. Arquivos de framework AIOX (`.aiox-core/`, `.claude/` etc.) ficam fora desta árvore e não são alterados por histórias de produto.

```plaintext
pontocerto/
├── .github/
│   ├── workflows/
│   │   ├── ci.yml                    # PR e push na main: lint, typecheck, testes, isolamento, openapi, segurança
│   │   ├── deploy-staging.yml        # push na main (após CI): build, migrate, deploy, smoke
│   │   ├── deploy-production.yml     # tag v*: aprovação manual, mesma imagem, migrate, deploy, smoke
│   │   ├── infra.yml                 # cdk diff no PR; cdk deploy por ambiente
│   │   └── ops-task.yml              # workflow_dispatch aprovado: comandos de CLI (tenant:create etc.)
│   ├── CODEOWNERS
│   └── pull_request_template.md
├── apps/
│   ├── api/                          # @ponto-certo/api — NestJS + Prisma
│   │   ├── src/
│   │   │   ├── main.api.ts
│   │   │   ├── main.worker.ts
│   │   │   ├── main.cli.ts
│   │   │   ├── app.module.ts
│   │   │   ├── platform/             # transversal (ver Componentes)
│   │   │   │   ├── config/
│   │   │   │   ├── request-context/
│   │   │   │   ├── database/
│   │   │   │   ├── auth-guard/
│   │   │   │   ├── rate-limit/
│   │   │   │   ├── access-log/
│   │   │   │   ├── crypto/
│   │   │   │   ├── errors/
│   │   │   │   ├── identity/         # normalizeEmail puro, usado pela CLI e por modules/auth (1.3b; ADR-002, Adendo B, D13)
│   │   │   │   ├── pagination/       # funções puras de listagem/cursor (1.6; ADR-013, C1)
│   │   │   │   ├── observability/
│   │   │   │   └── outbox/
│   │   │   ├── modules/
│   │   │   │   ├── auth/
│   │   │   │   ├── tenants/
│   │   │   │   ├── units/
│   │   │   │   ├── employees/
│   │   │   │   ├── punches/
│   │   │   │   ├── webhooks/
│   │   │   │   ├── privacy/
│   │   │   │   ├── biometrics/
│   │   │   │   └── access-logs/
│   │   │   └── cli/                  # comandos (um arquivo por comando)
│   │   ├── prisma/
│   │   │   ├── schema/               # *.prisma (multi-arquivo; schemas app e auth)
│   │   │   ├── migrations/           # migrações (inclui SQL de RLS/papéis/triggers)
│   │   │   └── seed/                 # seed local e sandbox (dados fictícios)
│   │   ├── prisma.config.ts
│   │   ├── openapi/openapi.json      # spec gerada, neutra e versionada, servida como está em /docs/openapi.json (ADR-006, Adendo A, O7)
│   │   ├── docs/                     # guias *.md (webhooks.md em /docs/webhooks), examples/ (verificação de assinatura Node/Python/C#) e dist/ (HTML gerado por docs:build e commitado; inclui /docs/errors do ERROR_CATALOG)
│   │   ├── redocly.yaml
│   │   ├── test/
│   │   │   ├── setup/                # Testcontainers, banco template, fábricas
│   │   │   ├── isolation/            # suíte de isolamento entre tenants (job required)
│   │   │   ├── e2e/                  # supertest contra a app inteira
│   │   │   ├── support/              # código só de teste (ex.: controller de sonda protegido; nunca em src/)
│   │   │   └── fixtures/             # inclui amostras de imagem para testes de rejeição
│   │   ├── Dockerfile
│   │   ├── vitest.config.ts
│   │   └── package.json
│   ├── web/                          # @ponto-certo/web — esqueleto React + Vite
│   └── mobile/                       # @ponto-certo/mobile — esqueleto Expo
├── packages/
│   ├── api-client/                   # @ponto-certo/api-client — gerado de apps/api/openapi/openapi.json (no M2, com o primeiro consumidor; ADR-006, Adendo A, O6)
│   ├── config-typescript/            # @ponto-certo/config-typescript — tsconfig base
│   └── config-eslint/                # @ponto-certo/config-eslint — flat config compartilhada
├── infra/                            # @ponto-certo/infra — AWS CDK (TypeScript)
│   ├── bin/pontocerto.ts
│   ├── lib/stacks/                   # network, data, compute, security, observability
│   ├── config/                       # staging.yaml, production.yaml
│   └── test/                         # asserções de infraestrutura (Vitest)
├── docker/
│   └── postgres/init/                # cria papéis pontocerto_* e extensões no contêiner local
├── docs/
│   ├── architecture/                 # arquitetura e ADRs (este documento)
│   └── operations/                   # runbooks: rollback, restauração, rotação de chaves
├── docker-compose.yml                # postgres:17 + valkey:8
├── .env.example                      # sem segredos reais
├── package.json                      # scripts raiz (pnpm -r)
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── eslint.config.js
├── .nvmrc                            # 24
└── README.md
```
