# Componentes


## Plataforma (`apps/api/src/platform/`) — transversal, sem regra de negócio

| Componente | Responsabilidade | Interfaces principais | Depende de |
|---|---|---|---|
| `config` | Carregar e validar configuração (env + YAML) na inicialização; falha rápida se inválida | `AppConfig` tipado | — |
| `request-context` | CLS com `requestId`, `tenantId`, `actor`, `scopes`; único ponto de escrita do tenant (ADR-001, Adendo A1) | `RequestContext.get()`, `tenantIdOrThrow()`, `inTenantTx()`, `runInTenant()` (1.2), `bindTenant()` (1.3a) | `nestjs-cls` |
| `database` | Clients Prisma por papel; client estendido de tenant; `tenantTx()`; classificação do erro de unicidade do Prisma 7 + `adapter-pg` (ADR-013, C2) | `TenantPrismaService`, `AuthPrismaService`, `OpsPrismaService`, `uniqueViolationOf()` | `request-context`, Prisma |
| `pagination` | Funções puras de listagem: `limit`, cursor versionado, chaves cruas desconhecidas, montagem de página (1.6; ADR-013, C1) | `parseLimit`, `encodeCursor`/`decodeCursor`, `unknownQueryKeys`, `toPage` | `errors` (tipo `FieldError`) |
| `auth-guard` | Validar JWT (`jose`, JWKS em processo), popular contexto, checar scopes; catálogo único de scopes (ADR-002, Adendo A, D5/D6) | `JwtAuthGuard`, `ScopesGuard`, `@RequireScopes()`, `@Public()` | `request-context`, `config` |
| `rate-limit` | Limites por token e tenant no `/v1` e por `client_id`/IP em `POST /oauth/token`; seguro em memória se o Valkey falhar (ADR-003, Adendo A) | `RateLimitGuard`, middleware de `POST /oauth/token` (montado por `app.setup.ts`) | Valkey (`ioredis`), `tenant_settings` via `database`, `request-context`, `config` |
| `access-log` | Interceptor transversal de log de acesso (ADR-007) | `AccessLogInterceptor`, `@SkipAccessLog()`, `@AccessLogAction()` | `database` |
| `crypto` | Envelope encryption; porta `KeyProvider` (ADR-005); porta, `LocalKeyProvider` e `purpose: 'webhook-secret'` na 1.9, adaptador KMS e `'biometric-template'` na 1.12 (ADR-013, Adendo C, W1) | `FieldCipher.encrypt/decrypt(purpose, context)` | KMS ou chave local |
| `errors` | Filtro global RFC 9457; catálogo de códigos (criado na 1.3a com o mínimo; ADR-002, Adendo A, D8); erros de recurso, pipe de `:id` e validador de texto (1.6; ADR-013, C2, C3, C6) | `ProblemDetailsFilter`, `DomainError`, `ResourceNotFoundError`, `ConflictError`, `ResourceIdPipe`, `@IsSafeText()` | `request-context` |
| `observability` | Logger pino com redação, métricas, health | `Logger`, `/v1/health` | — |
| `outbox` | Gravar eventos de domínio na transação corrente | `OutboxPublisher.publish({ type, occurredAt, payload })` (por `tenantTx`, sem `tx` na assinatura; ADR-013, Adendo B, P1); `OutboxSubscriberRegistry` para o fan-out da 1.9 na mesma transação (Adendo C, W8) | `database` |

## Módulos de domínio (`apps/api/src/modules/`)

| Módulo | Responsabilidade | Histórias |
|---|---|---|
| `auth` | Montar `oidc-provider` em `/oauth`, adapter Prisma (`auth`), interação de login, emissão de claims `tid`/`scope` | 1.3 |
| `tenants` | Tenant e `TenantSettings` quando houver uso fora da CLI (não criado na 1.3a). Os comandos de provisionamento ficam em `src/cli/`, único consumidor de `OpsPrismaService` (ADR-002, Adendo A, D4/D9) | 1.5, 1.10 |
| `units` | CRUD + inativação (ADR-013); expõe `UnitsService.findById` para a 1.7 (C12) | 1.6 |
| `employees` | CRUD, inativação, desligamento/reversão | 1.7 |
| `punches` | Criar/consultar; publica `punch.created` no outbox | 1.8 |
| `webhooks` | Endpoints de webhook, fan-out de entregas, worker de entrega, assinatura, SSRF guard | 1.9 |
| `privacy` | Termos de consentimento, bases legais, exportação do titular | 1.11, 1.14 |
| `biometrics` | Gravação cifrada de template, rejeição de imagem, job de retenção | 1.12, 1.13 |
| `access-logs` | Consulta `/v1/access-logs` e CLI de consulta interna | 1.4 |

Regras de fronteira: um módulo só importa outro pelo seu `*.module.ts`/service público (nunca repositórios ou models alheios); dependência circular é erro de lint (`import/no-cycle`).

## Front-ends e pacotes

| Componente | Responsabilidade no M1 |
|---|---|
| `apps/web` | Esqueleto React + Vite com lint, typecheck e um teste (OQ-16) |
| `apps/mobile` | Esqueleto Expo com lint, typecheck e um teste (OQ-16) |
| `packages/api-client` | Tipos e cliente gerados do OpenAPI |
| `packages/config-typescript`, `packages/config-eslint` | `tsconfig` base e regras ESLint compartilhadas |

## Diagrama de componentes (API)

```mermaid
graph LR
  REQ[Requisição HTTP] --> MW[requestId + CLS]
  MW --> AG[JwtAuthGuard<br/>tenantId do token]
  AG --> RL[RateLimitGuard]
  RL --> SG[ScopesGuard]
  SG --> VP[ValidationPipe]
  VP --> CT[Controller]
  CT --> SV[Service de domínio]
  SV --> TP[TenantPrismaService<br/>filtro + set_config]
  TP --> PG[(PostgreSQL RLS)]
  SV --> FC[FieldCipher] --> KP[KeyProvider]
  SV --> OB[Outbox]
  CT --> AL[AccessLogInterceptor] --> PG
  CT -. erro .-> EF[ProblemDetailsFilter]
```
