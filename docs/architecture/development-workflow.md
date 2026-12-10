# Fluxo de Desenvolvimento


## Pré-requisitos

```bash
node --version   # v24.x (ver .nvmrc)
corepack enable  # ativa o pnpm fixado em package.json#packageManager
docker --version # Docker Desktop / Engine com Compose v2
```

## Setup inicial

```bash
pnpm install
cp .env.example .env            # valores locais, incluindo chaves locais de 32 bytes geradas por script
pnpm dev:up                     # docker compose up -d (postgres + valkey)
pnpm db:migrate                 # prisma migrate deploy como pontocerto_migrator + db:partitions (partições de access_logs; ADR-007, Adendo A, L2)
# pnpm dev:seed não existe: o @po decidiu em 2026-11-17 que não entra na 1.3a (candidato à 1.10, junto com sandbox:seed).
# Para dados locais: pnpm --filter @ponto-certo/api cli tenant:create / client:create (README).
```

## Comandos de desenvolvimento

```bash
pnpm dev                        # API em watch (http://localhost:3000/v1, /docs)
pnpm --filter @ponto-certo/api dev:worker
pnpm --filter @ponto-certo/api cli retention:run
pnpm --filter @ponto-certo/api db:partitions   # partições de access_logs: mês corrente + 3; remove as além de 12 meses (pontocerto_migrator)
pnpm --filter @ponto-certo/api cli access-logs:query --tenant <uuid|slug> --operator <id>   # só local/test (ADR-007, Adendo A, L6)
pnpm --filter @ponto-certo/api cli tenant:set-rate-limit --tenant <uuid|slug> --operator <id> --tenant-per-min <n|default> --token-per-min <n|default>   # override por tenant (ADR-003, Adendo A, T7)
pnpm --filter @ponto-certo/web dev     # esqueleto
pnpm --filter @ponto-certo/api db:generate   # gera o client Prisma (fora do git); após install e após mudar *.prisma
pnpm lint && pnpm typecheck
pnpm test                       # unitários de todo o monorepo
pnpm test:int                   # integração (Testcontainers; requer Docker)
pnpm test:isolation             # suíte de isolamento entre tenants
pnpm test:e2e                   # e2e da API
pnpm openapi:generate           # regenera apps/api/openapi/openapi.json e packages/api-client
```

O "comando único" da Story 1.1 AC2 é `pnpm dev:up && pnpm dev` precedido do setup acima; o README deve trazer exatamente essa sequência.

## Variáveis de ambiente (API)

```bash
APP_ENV=local                       # local | test | staging | production
PORT=3000
PUBLIC_BASE_URL=http://localhost:3000
DATABASE_URL_APP=postgresql://pontocerto_app:...@localhost:5432/pontocerto
DATABASE_URL_AUTH=postgresql://pontocerto_auth:...@localhost:5432/pontocerto
DATABASE_URL_WORKER=postgresql://pontocerto_worker:...@localhost:5432/pontocerto
DATABASE_URL_MIGRATOR=postgresql://pontocerto_migrator:...@localhost:5432/pontocerto   # só CLI de migração
DATABASE_URL_OPS=postgresql://pontocerto_ops:...@localhost:5432/pontocerto             # só CLI de provisionamento (a API não lê)
VALKEY_URL=redis://localhost:6379   # obrigatória na API; rediss:// em staging/produção; segredo se tiver senha (ADR-003, Adendo A, T11)
KEY_PROVIDER=local                  # local | aws-kms
BIOMETRIC_LOCAL_MASTER_KEY=<base64 32 bytes>   # só local/test
SECRETS_LOCAL_MASTER_KEY=<base64 32 bytes>     # só local/test
KMS_BIOMETRIC_KEY_ARN=              # staging/produção
KMS_SECRETS_KEY_ARN=                # staging/produção
OAUTH_JWKS=<json>                   # local: pnpm --filter @ponto-certo/api cli oauth:generate-jwks; em AWS o ECS injeta do Secrets Manager
OAUTH_ACCESS_TOKEN_TTL_SECONDS=900  # 60–3600
OAUTH_REFRESH_TOKEN_TTL_SECONDS=2592000  # 3600–7776000; absoluto, também é o TTL do grant (ADR-002, Adendo B, D17)
OAUTH_COOKIE_KEYS=<json>            # local: pnpm --filter @ponto-certo/api cli oauth:generate-cookie-keys (prefixo local., recusado em staging/produção)
DOCS_OAUTH_CLIENT_ID=               # opcional; client_id do cliente público do Swagger UI (pnpm dev:seed imprime); em AWS, SSM (ADR-006, Adendo A, O8)
RATE_LIMIT_LOGIN_IP_PER_MIN=30      # login de admin por IP (D19)
RATE_LIMIT_LOGIN_ACCOUNT_PER_MIN=10 # falhas de login por conta (D19)
RATE_LIMIT_PASSWORD_SETUP_IP_PER_MIN=10
RATE_LIMIT_TENANT_PER_MIN=600
RATE_LIMIT_TOKEN_PER_MIN=120
RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN=20   # POST /oauth/token por client_id (ADR-003, Adendo A, T2)
RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN=60       # POST /oauth/token por IP
BIOMETRIC_TEMPLATE_MAX_BYTES=65536
WEBHOOK_POLL_INTERVAL_MS=1000      # worker: 200–60000 (o timeout de 10 s é constante de contrato, ADR-013, Adendo C, W12)
WEBHOOK_ALLOW_PRIVATE_TARGETS=false  # true só com APP_ENV local/test; staging/production recusam iniciar
LOG_LEVEL=info
```

Front-ends no M1: apenas `VITE_API_BASE_URL` / `EXPO_PUBLIC_API_BASE_URL` (não usados até o M2). Variáveis com prefixo público **nunca** recebem segredo.
