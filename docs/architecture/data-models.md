# Modelos de Dados


> Modelo conceitual do M1. Campos de negócio marcados com **(OQ-27)** são a proposta mínima do @architect para o default aceito da OQ-08, que fixou operações mas não campos; o @pm/@po confirma antes da Story 1.6. Campos legais da Portaria 671 (NSR, PIS/CPF etc.) ficam para o M2 (OQ-08). Os tipos TypeScript públicos vivem em `packages/api-client` (gerados do OpenAPI); as interfaces abaixo são ilustrativas do contrato.

Convenções: ids são **UUIDv7** (ordenáveis por tempo, gerados pelo Prisma `@default(uuid(7))`); datas-hora em ISO 8601 UTC; datas civis (`YYYY-MM-DD`) para admissão/desligamento; JSON em camelCase.

## Tenant

**Propósito:** empresa cliente; raiz do isolamento. Tabela global (sem `tenant_id`) **com RLS** `ENABLE` + `FORCE`: legível por `pontocerto_app`/`pontocerto_worker` só pelo próprio id do contexto, por `pontocerto_auth` sem restrição; escrita só pela CLI (ADR-001, Adendo A3).

**Atributos principais:** `id`, `name`, `slug` (único), `status` (`active` | `suspended`), `isSandbox`, `createdAt`.

```typescript
interface Tenant { id: string; name: string; slug: string; status: 'active' | 'suspended'; isSandbox: boolean; createdAt: string; }
```

**Relacionamentos:** 1:1 `TenantSettings`; 1:N com todas as entidades do tenant.

## TenantSettings

**Propósito:** parâmetros configuráveis por tenant sem alteração de código.

**Atributos:** `rateLimitTenantPerMin?`, `rateLimitTokenPerMin?` (OQ-07; `null` = default do ambiente, senão 1–100 000; alterados só pela CLI `tenant:set-rate-limit` — ADR-003, Adendo A, T7), `biometricRetentionGraceDays` (0–30, padrão 0; OQ-13).

## Unit (unidade)

**Propósito:** unidade/estabelecimento da empresa cliente (FR6).

**Atributos (OQ-27):** `name` (obrigatório), `externalId?` (id no sistema do cliente, único por tenant), `status` (`active` | `inactive`), `inactivatedAt?`.

**Regras (ADR-013):** `name` com 1–200 caracteres e `externalId` com 1–100, ambos com `trim` e sem caracteres de controle; `externalId` sensível a maiúsculas e reservado também em unidade inativa; `name` não é único; inativação só por `POST /v1/units/{id}/inactivate`, idempotente e sem reativação no M1; sem exclusão física.

```typescript
interface Unit { id: string; name: string; externalId: string | null; status: 'active' | 'inactive'; inactivatedAt: string | null; createdAt: string; updatedAt: string; }
```

## Employee (colaborador)

**Propósito:** colaborador vinculado a uma unidade do mesmo tenant (FR7). `/// @personal-data`.

**Atributos (OQ-27):** `unitId`, `fullName`, `externalId?`, `admissionDate?`, `terminationDate?` (insumo do job de retenção), `status` (`active` | `inactive`), `inactivatedAt?` (ADR-013, Adendo A, E1).

**Regras (ADR-013, C13 e Adendo A):** `fullName` com 1–200 caracteres e `externalId` com 1–100 (base de C3; `externalId` único por tenant); `admissionDate`/`terminationDate` como data de calendário `YYYY-MM-DD` (`@IsIsoDate()`, `date` no banco, E2); `terminationDate` não anterior a `admissionDate`; `terminationDate` só por `PUT`/`DELETE /v1/employees/{id}/termination` e `status` só por `POST .../inactivate` (E3, E4), independentes entre si; unidade ativa do mesmo tenant na criação e na troca de unidade (E5); sem exclusão física. Coluna interna `termination_recorded_at` (fora do contrato `/v1`; salvaguarda do job de retenção, E9). Dado pessoal: nunca em log técnico (E8).

```typescript
interface Employee { id: string; unitId: string; fullName: string; externalId: string | null; admissionDate: string | null; terminationDate: string | null; status: 'active' | 'inactive'; inactivatedAt: string | null; createdAt: string; updatedAt: string; }
```

**Relacionamentos:** N:1 `Unit` (FK composta); 1:N `Punch`, `LegalBasisRecord`; 0..1 `BiometricTemplate`.

## Punch (marcação)

**Propósito:** registro de marcação de ponto via API (FR8). **Imutável** (ADR-011). `/// @personal-data`.

**Atributos (OQ-27):** `employeeId`, `occurredAt` (instante informado pelo cliente), `recordedAt` (instante do servidor), `source` (`api` no M1), `externalId` (deduplicação do lado do parceiro, único por tenant; **obrigatório no `POST /v1/punches`** desde a OQ-63: ausente, `null`, vazio ou só espaços ⇒ `422`; a coluna continua anulável e a resposta continua `string | null`, para que relaxar a regra depois seja compatível).

**Regras (ADR-013, C13 e Adendo B):** só criar e consultar; `employeeId` de colaborador do mesmo tenant, senão `422 PUNCH_EMPLOYEE_INVALID` (P4); `occurredAt` ISO 8601 com fuso obrigatório, fração truncada ao milissegundo, guardado e devolvido em UTC (P5); `externalId` obrigatório na criação (OQ-63, P9), com a base de C3 e `409` por C2; lista em `id ASC` com `from`/`to` sobre `occurredAt` (P6); cada criação grava `punch.created` em `DomainEvent` na mesma transação (P1).

```typescript
interface Punch { id: string; employeeId: string; occurredAt: string; recordedAt: string; source: 'api'; externalId: string | null; }
```

## ConsentTermVersion e LegalBasisRecord

**Propósito:** base legal e consentimento por colaborador (FR14, OQ-15). Append-only. `/// @personal-data` (LegalBasisRecord).

- `ConsentTermVersion`: `version` (sequencial por tenant), `text`, `publishedAt`.
- `LegalBasisRecord`: `employeeId`, `kind` (`grant` | `revocation`), `legalBasis` (enum com as hipóteses do art. 11 da LGPD — inciso I, consentimento, e as alíneas do inciso II —, escolhida pelo tenant conforme OQ-15), `consentTermVersionId?` (obrigatório quando a base é consentimento), `recordedAt`, `recordedBy` (ator), `evidence?` (texto livre curto, ex.: canal de coleta).

## BiometricTemplate

**Propósito:** template biométrico opaco, cifrado (FR12, FR13). Nunca exposto pela API. `/// @personal-data` (metadados exportados; conteúdo não).

**Atributos:** `employeeId` (único), `format` (identificador opaco do fornecedor/versão, OQ-12), `ciphertext`, `iv`, `authTag`, `encryptedDek`, `kmsKeyId`, `encVersion`, `createdAt`, `replacedAt?`.

## BiometricDeletionEvent

**Propósito:** trilha auditável da exclusão sem conteúdo biométrico (Story 1.13 AC2). `/// @personal-data`.

**Atributos:** `employeeId`, `terminationDate`, `deletedAt`, `reason` (`retention_job`).

## WebhookEndpoint, DomainEvent, WebhookDelivery

- `WebhookEndpoint`: `url`, `eventTypes[]` (`punch.created` no M1), `status` (`active` | `disabled`), `secretCiphertext` (+ metadados de envelope, nunca na API), `createdAt`, `updatedAt`. Contrato: `{ id, url, eventTypes, status, createdAt, updatedAt }`, com `secret` só na resposta `201` (ADR-013, Adendo C, W2 e W10).
- `DomainEvent` (outbox): `type`, `payload` (JSON), `occurredAt` (instante do evento no Ponto Certo). `/// @personal-data derived-from: Punch` (cópia derivada da marcação; ADR-013, Adendo B, P1 e P8).
- `WebhookDelivery`: `eventId`, `endpointId`, `status` (`pending` | `in_flight` | `retrying` | `succeeded` | `failed`), `lockedUntil?`, `attempt`, `nextAttemptAt`, `lastStatusCode?`, `lastError?` (lista fechada), `lastAttemptAt?`, `firstAttemptAt?`, `lastLatencyMs?`, `createdAt`. Só a última tentativa fica registrada (ADR-013, Adendo C, W3 e W10).

## AccessLog e DataExportRequest

- `AccessLog`: ver ADR-007.
- `DataExportRequest`: `employeeId`, `requestedBy`, `requestedAt`, `formatVersion`, `entityCounts` (JSON).

## Entidades do schema `auth` (não acessíveis por `pontocerto_app`)

- `UserAccount`: `ownerTenantId` (coluna `tenant_id`), `email` (único global no M1), `passwordHash?` (argon2id; nulo até a definição de senha na 1.3b), `role` (`tenant_admin`), `status` (`invited` | `active` | `disabled`), `passwordSetupTokenHash?` (SHA-256 do token de uso único), `passwordSetupExpiresAt?`, `lastLoginAt?`.
- `OAuthClient`: `clientId` (`kci_…`), `ownerTenantId` (coluna `tenant_id`; anulável só para `kind = 'public'`, como o cliente do Swagger UI, ADR-002, Adendo B, D15), `name`, `kind` (`public` | `confidential`), `secretHash?` (scrypt; nunca o segredo nem cifra reversível), `grantTypes[]`, `scopes[]`, `redirectUris[]`, `status` (`active` | `disabled`).
- `OidcPayload`: armazenamento genérico do adapter do `oidc-provider` (grants, refresh tokens, sessões, interações), com `expiresAt` e índice de limpeza; `accountId?` (1.3b) para revogar tudo de uma conta (ADR-002, Adendo B, D20, D21).
- O campo de tenant dos models `auth` é `ownerTenantId`, **nunca** `tenantId`: assim eles ficam fora da classificação tenant-scoped da ADR-001 (`tenant-models.ts`) sem allowlist de exceção. Formatos de segredo, hash e status: ADR-002, Adendo A (D1, D3, D10).

[AUTO-DECISION] e-mail único global em `UserAccount` no M1 → (motivo: o login acontece antes de se conhecer o tenant; um admin em vários tenants não é cenário de nenhum card do M1 — revisitar no M6, painel multicliente de contabilidades).

```mermaid
erDiagram
  TENANT ||--|| TENANT_SETTINGS : tem
  TENANT ||--o{ UNIT : possui
  UNIT ||--o{ EMPLOYEE : aloca
  EMPLOYEE ||--o{ PUNCH : registra
  EMPLOYEE ||--o{ LEGAL_BASIS_RECORD : tem
  CONSENT_TERM_VERSION ||--o{ LEGAL_BASIS_RECORD : referencia
  EMPLOYEE ||--o| BIOMETRIC_TEMPLATE : tem
  EMPLOYEE ||--o{ BIOMETRIC_DELETION_EVENT : gera
  TENANT ||--o{ WEBHOOK_ENDPOINT : configura
  DOMAIN_EVENT ||--o{ WEBHOOK_DELIVERY : origina
  WEBHOOK_ENDPOINT ||--o{ WEBHOOK_DELIVERY : recebe
  TENANT ||--o{ ACCESS_LOG : audita
  EMPLOYEE ||--o{ DATA_EXPORT_REQUEST : solicita
```
