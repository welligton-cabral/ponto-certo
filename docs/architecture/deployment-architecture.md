# Arquitetura de Deploy e Infraestrutura


## Estratégia de deploy

**Back-end:** imagem Docker única (`apps/api/Dockerfile`, multi-stage, usuário não-root, `node:24-slim`) publicada no ECR da conta de cada ambiente, identificada por digest. Serviços ECS `api` (staging: 1 tarefa; produção: ≥ 2 tarefas em 2 AZs, autoscaling por CPU) e `worker` (1 tarefa; ≥ 2 em produção). Deploy *rolling* com **ECS deployment circuit breaker + rollback automático** e health check do ALB em `/v1/health` (Story 1.16 AC4).

**Front-end (M2+):** `apps/web` → S3 + CloudFront (mesma conta do ambiente); `apps/mobile` → EAS Build/Submit. Nada publicado no M1.

**Documentação/sandbox:** servida pela própria API em `/docs` em staging e produção; sandbox = tenant `sandbox` no staging (ADR-006).

## Pipeline de CI/CD

```yaml
# .github/workflows/ci.yml (esqueleto ilustrativo)
on: { pull_request: {}, push: { branches: [main] } }
jobs:
  # jobs que compilam/testam a API rodam `pnpm --filter @ponto-certo/api db:generate` após o install (ADR-001, Adendo A8)
  quality:       # pnpm install --frozen-lockfile; db:generate; lint; typecheck; test (unit); build
  integration:   # pnpm test:int (Testcontainers: postgres:17, valkey:8) — criado pela 1ª história com *.int.spec.ts
  tenant-isolation:  # db:generate; pnpm test:isolation — REQUIRED status check (NFR8; Adendo A9)
  e2e-api:       # db:generate; pnpm test:e2e
  contract:      # openapi:generate + docs:build + git diff --exit-code (openapi.json e docs/dist) + redocly lint + exemplo Python de assinatura + oasdiff consultivo (ADR-006, Adendo A; drift do Prisma fica no projeto isolation, O10)
  security:      # gitleaks; osv-scanner (falha em HIGH/CRITICAL); trivy na imagem
```

```yaml
# deploy-staging.yml: on push main, após CI verde
#  1. OIDC -> role de deploy da conta staging (sem chave de longa duração)
#  2. build + push imagem (tag = SHA) no ECR
#  3. ECS RunTask: cli migrate (papel pontocerto_migrator)
#  4. atualizar serviços api e worker para o novo digest; aguardar estabilidade
#  5. smoke: /v1/health, token client_credentials do sandbox, GET /v1/units, varredura TLS
# deploy-production.yml: on push tag v*.*.*
#  1. environment "production" com required reviewers (aprovação manual, OQ-17)
#  2. verifica que o SHA da tag já foi implantado com sucesso em staging
#  3. copia a MESMA imagem (digest) para o ECR de produção; migrate; deploy; smoke
```

**Rollback (Story 1.16 AC4):** automático pelo circuit breaker; manual reimplantando o digest anterior (`ops-task.yml`/`deploy-*` com input de digest). Migrações são *expand/contract*, portanto a versão anterior roda contra o schema novo. Runbook em `docs/operations/rollback.md`, exercitado uma vez em staging.

**Proteção da `main`:** PR obrigatório, 1 aprovação, checks `quality`, `integration`, `tenant-isolation`, `e2e-api`, `contract`, `security` obrigatórios; sem force-push; CODEOWNERS exige @architect em `apps/api/src/platform/**`, `apps/api/prisma/**` e `infra/**`. Configurada pelo @devops na 1.19a, exceto o check `tenant-isolation`, marcado como obrigatório pelo @devops já no PR da 1.2 (ADR-001, Adendo A9); um check só entra na lista depois que o job existir.

## Ambientes

| Ambiente | Front-end | Back-end | Propósito |
|---|---|---|---|
| Local | `http://localhost:5173` (M2+) | `http://localhost:3000/v1` | Desenvolvimento (Docker Compose) |
| CI | — | em processo + Testcontainers | Testes |
| Staging | `https://app.staging.<dominio>` (M2+) | `https://api.staging.<dominio>/v1` | Pré-produção, sandbox de parceiros, deploy a cada merge |
| Produção | `https://app.<dominio>` (M2+) | `https://api.<dominio>/v1` | Clientes; deploy por tag com aprovação |

Domínio: **OQ-23**.

## Custos e dimensionamento (indicativo, a validar com baseline — OQ-20)

Staging: 1 tarefa `api` + 1 `worker` (0,5 vCPU/1 GB), RDS `db.t4g.medium` Single-AZ, Valkey Serverless, 1 NAT. Produção: 2+2 tarefas, RDS `db.m7g.large` Multi-AZ, 2 NAT. WAF e GuardDuty em ambas as contas.
