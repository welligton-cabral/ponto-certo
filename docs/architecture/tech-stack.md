# Tech Stack


> **Fonte única de verdade de tecnologia.** Toda dependência nova fora desta tabela exige ajuste aqui (pelo @architect) antes do uso. Versões são a linha **major/minor-alvo**; a Story 1.1 fixa as versões exatas no `pnpm-lock.yaml` e atualiza esta tabela se algum patch/minor divergir. Não adotar releases candidatas (ex.: Prisma 8 RC em 2026-11).

## Tabela de tecnologias

| Categoria | Tecnologia | Versão | Propósito | Justificativa |
|---|---|---|---|---|
| Linguagem | TypeScript | 6.0.x (Story 1.1: 6.0.3; 7.x não adotado — `typescript-eslint` 8 aceita < 6.1 e o Nest CLI 12 usa ~6.0) | Todo o código, inclusive IaC | CON-5 |
| Runtime | Node.js | 24 LTS (≥ 24.11) | API, worker, CLI, tooling | LTS ativa; requisito mínimo das libs abaixo |
| Gerenciador / monorepo | pnpm workspaces | 10.x (Story 1.1: 10.34.9 em `packageManager`) | Dependências e scripts do monorepo | CON-1; lockfile único |
| Framework back-end | NestJS | 12.x (ESM) (Story 1.1: 12.5.1; CLI 12.0.13) | API `/v1`, módulos, DI, guards | CON-2 |
| ORM | Prisma ORM + `@prisma/adapter-pg` | 7.x (Story 1.1: 7.10.1; Prisma 8 ainda RC) | Acesso a dados, migrações | CON-2; Prisma 7 exige driver adapter; extensions substituem middleware |
| Banco | PostgreSQL | 17 (RDS e local) | Dados de todos os tenants | CON-2; RLS nativo; versão madura no RDS |
| Cache / rate limit | Valkey (ElastiCache Serverless) + `ioredis` + `rate-limiter-flexible` | Valkey 8.x; Story 1.5: `ioredis` **5.11.1** e `rate-limiter-flexible` **11.4.1** exatas (`ioredis` 6.x, RESP3 por padrão, não é adotada — ADR-003, Adendo A, T9) | Contadores de rate limit por token e tenant (`/v1`) e por `client_id`/IP (`POST /oauth/token`) | ADR-003 |
| Servidor de autorização | `oidc-provider` (panva) | 9.x (Story 1.3a: **9.15.0 exata**, sem `^` — ADR-002 Adendo A, D1) | OAuth2: auth code + PKCE, client credentials, refresh token, revogação, JWKS | ADR-002; OpenID Certified |
| Tipos do servidor de autorização | `@types/oidc-provider` (dev) | 9.13.1 | Tipagem do `oidc-provider`, que não publica tipos | ADR-002, Adendo A |
| Validação de JWT | `jose` | 6.x (Story 1.3a: 6.2.17; o `oidc-provider` 9.15.0 exige ^6.2.15) | Validação de access token no resource server; geração do JWKS local | Padrão de fato, sem dependências nativas |
| Hash de segredo de cliente OAuth | `node:crypto` (`scrypt`, `timingSafeEqual`) | Node 24 | Hash do segredo de integração (sem cifra reversível) | ADR-002, Adendo A, D1; sem dependência nova |
| Hash de senha | `@node-rs/argon2` | 2.x (Story 1.3b: **2.2.2 exata**, sem `^`) | argon2id (m = 19 MiB, t = 2, p = 1, PHC) para senha de admins do tenant | Recomendação OWASP; ADR-002, Adendo B, D13 |
| Cabeçalhos HTTP de segurança | `helmet` | 8.x (Story 1.3b: **8.3.0 exata**, sem `^`) | Cabeçalhos padrão e CSP das páginas HTML de login/definição de senha (e `/docs` na 1.10) | ADR-002, Adendo B, D14; seção de Segurança |
| Contexto de requisição | `nestjs-cls` (AsyncLocalStorage) | 6.x | Propagar `tenantId`, `actor`, `requestId` | Base do filtro obrigatório (ADR-001) |
| Validação de entrada | `class-validator` + `class-transformer` | 0.14.x / 0.5.x (Story 1.4: **0.14.4** / **0.5.1** exatas; `class-validator` 0.15.1 existe e não é adotada — ADR-007, Adendo A, L7) | DTOs da API | Integração nativa com `ValidationPipe` e `@nestjs/swagger` |
| OpenAPI | `@nestjs/swagger` (plugin CLI) + Swagger UI | 12.x (Story 1.10: **12.1.1 exata**, que fixa `swagger-ui-dist` 5.34.1) | Spec gerada do código e UI navegável com PKCE | ADR-006; Adendo A, O1 |
| Lint de contrato | `@redocly/cli` (dev) | 2.x (Story 1.10: **2.77.0 exata**) | Lint da spec no CI | Story 1.10 AC5; ADR-006, Adendo A, O1 |
| Renderização de guias | `markdown-it` (dev, só build) | 15.x (Story 1.10: **15.0.3 exata**) | `apps/api/docs/*.md` → HTML estático commitado (`html: false`) | ADR-006, Adendo A, O2 |
| Detecção de mudança incompatível | `oasdiff` (binário Go no CI) | **v1.37.0** (SHA-256 fixado no workflow) | Passo consultivo do job `contract`; bloqueante a partir do primeiro consumidor externo | ADR-006, Adendo A, O5 |
| Cliente gerado | `openapi-typescript` + `openapi-fetch` | 7.x / 0.x | Tipos e cliente de `web`/`mobile`, **a partir do M2** (primeiro consumidor; não entra na 1.10) | Contrato único; sem DTO manual duplicado; ADR-006, Adendo A, O6 |
| Logging | `pino` via `nestjs-pino` | 10.x / 5.x (Story 1.1: pino 10.4.0, nestjs-pino 5.3.1, pino-http 11.0.0; `nestjs-pino` 4.x não suporta NestJS 12 — troca de major pendente de confirmação do @architect) | Logs JSON estruturados com redação | Rápido; redação de campos sensíveis |
| Criptografia de campo | `node:crypto` (AES-256-GCM) + `@aws-sdk/client-kms` | AWS SDK v3 | Envelope encryption da biometria e de segredos | ADR-005 |
| Linguagem front-end | TypeScript | idem | `apps/web`, `apps/mobile` | CON-5 |
| Framework web | React + Vite | React 19.x / Vite estável corrente (≥ 7) (Story 1.1: React 19.3.0, Vite 8.3.8) | Painel web (esqueleto no M1) | CON-3 |
| Framework mobile | Expo (React Native) | SDK 58 (Story 1.1: expo 58.0.25, React Native 0.88.1, expo-router 58.0.31) | App de ponto (esqueleto no M1) | CON-4; SDK estável mais recente em 2026-11 |
| Biblioteca de UI | A definir no M2 | — | — | Identidade visual e acessibilidade em aberto (OQ-22) |
| Estado / dados no front | TanStack Query | 5.x | Cache de chamadas à API (M2) | Padrão para cliente REST; definido agora para evitar divergência |
| CSS | A definir no M2 | — | — | OQ-22 |
| Testes (todas as camadas) | Vitest (+ `unplugin-swc` na API) | estável corrente (≥ 3.2) (Story 1.1: Vitest 5.1.0, unplugin-swc 2.0.0; Story 1.2: `@vitest/coverage-v8` 5.1.0) | Unitário, integração, e2e de API | Um runner no monorepo; SWC emite metadados de decorators do Nest |
| Testes HTTP | `supertest` | 7.x (Story 1.1: 7.3.2) | E2E da API em processo | — |
| Banco em teste | Testcontainers (`@testcontainers/postgresql`, `@testcontainers/valkey`) | 12.x (Story 1.2: 12.2.1; Story 1.5: `@testcontainers/valkey` **12.2.1** — ADR-003, Adendo A, T11) | PostgreSQL 17 real e Valkey reais em integração/CI | Story 1.2 AC5; PRD exige banco real |
| E2E de UI | Playwright | — | Somente a partir do M2 | Sem UI no M1 |
| Build da API | `tsc` (Nest CLI) | — | Compilação ESM | Sem bundler no back-end |
| Bundler web | Vite | idem | Build do painel | CON-3 |
| Contêiner | Docker (imagem `node:24-slim`, multi-stage) | — | Artefato único api/worker/cli | — |
| Ambiente local | Docker Compose | v2 | PostgreSQL 17 + Valkey 8 | Um comando para subir dependências (Story 1.1 AC2) |
| IaC | AWS CDK v2 (TypeScript) | 2.x | VPC, ECS, RDS, KMS, WAF etc. | ADR-009; mantém CON-5 também na infraestrutura |
| CI/CD | GitHub Actions + OIDC para AWS | — | CI, deploy de staging e produção | OQ-17 (decidido) |
| Segurança no CI | gitleaks, osv-scanner, Trivy | — | Segredos, dependências, imagem | Gate `security_scan` do Épico 1 |
| Monitoramento | CloudWatch (métricas, alarmes, Container Insights) | — | Saúde e alarmes | Nativo; sem fornecedor adicional no M1 |
| Logs | CloudWatch Logs (JSON do pino) | — | Logs técnicos; log de acesso de negócio fica no PostgreSQL | ADR-007 |
| Lint/format | ESLint (flat config) + `typescript-eslint` + Prettier | 9.x / 8.x / 3.x (Story 1.1: 9.39.5 / 8.73.0 / 3.10.1; ESLint 9 está marcado como sem suporte no npm — avaliar 10.x com o @architect) | Padrões de código | — |

## Dependências explicitamente **não** adotadas no M1

| Tecnologia | Motivo |
|---|---|
| Amazon Cognito / Auth0 / Keycloak | Ver ADR-002 |
| SQS / BullMQ / pg-boss | Outbox em PostgreSQL atende ao volume e à atomicidade do M1 (ADR-004) |
| S3 para dados de aplicação | Nenhum fluxo do M1 precisa de arquivos persistidos; a exportação do titular é transmitida sem cópia em disco (ADR-010). S3 só para logs de ALB/CloudTrail e assets do CDK |
| Nx / Turborepo | Ver Introdução |
| Sentry/Datadog | Não decidido; CloudWatch atende ao M1 (reavaliar no M2) |
