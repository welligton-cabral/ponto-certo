# Especificação da API


> A especificação normativa é `apps/api/openapi/openapi.json`, **gerada do código** (ADR-006). Este resumo orienta as histórias; em caso de divergência, a spec gerada e revisada no PR prevalece.

## Convenções

- **Base:** `https://api.<dominio>/v1` (produção), `https://api.staging.<dominio>/v1` (staging) — domínio: OQ-23. Local: `http://localhost:3000/v1`.
- **Autenticação:** `Authorization: Bearer <JWT>` em todas as rotas exceto `/v1/health`. Scopes por rota (ADR-002).
- **Formato:** JSON camelCase; `Content-Type: application/json` obrigatório em escrita.
- **Paginação:** por cursor — `?limit=50&cursor=<opaco>` (máx. 200); resposta `{ data: [...], nextCursor: string | null }`. Ordem padrão `id ASC`, cursor versionado, `limit` fora de 1–200 ⇒ 422, parâmetro desconhecido (chave crua) ⇒ 422 e utilitário `platform/pagination`: ADR-013, C1.
- **Recursos de domínio (ADR-013):** criação `201` + `Location: /v1/<recurso>/{id}` (C10); `PATCH` parcial, `null` limpa campo anulável, `{}` ⇒ 422, sem escrita quando nada muda (C4); transição de estado por `POST /v1/<recurso>/{id}/<verbo>` idempotente, com corpo vazio (C5); `:id` não UUID ⇒ 422 (C6); unicidade ⇒ `409 CONFLICT` com `errors[]` (C2); scopes `:read`/`:write` independentes (C9).
- **Erros:** RFC 9457 `application/problem+json` (ver [Tratamento de Erros](./error-handling.md)).
- **Recursos de outro tenant** respondem `404`.
- **Versionamento:** prefixo `/v1` (FR5). Mudanças incompatíveis exigem `/v2`; dentro de `/v1` só adições (campos opcionais, novos endpoints, novos tipos de evento).

## Endpoints do M1

| Método e rota | Scope | História | Observação |
|---|---|---|---|
| `GET /v1/health` | público | 1.1 | `{ status, version, commit }`; checa banco e Valkey em `?deep=true` (só rede interna) |
| `POST /v1/units` · `GET /v1/units` · `GET /v1/units/{id}` · `PATCH /v1/units/{id}` | `units:write` / `units:read` | 1.6 | lista filtra por `status` (ausente = todas); convenções: ADR-013 |
| `POST /v1/units/{id}/inactivate` | `units:write` | 1.6 | sem exclusão física (OQ-08) |
| `POST /v1/employees` · `GET /v1/employees` · `GET /v1/employees/{id}` · `PATCH /v1/employees/{id}` | `employees:*` | 1.7 | lista filtra por `unitId`, `status` |
| `POST /v1/employees/{id}/inactivate` | `employees:write` | 1.7 | |
| `PUT /v1/employees/{id}/termination` · `DELETE /v1/employees/{id}/termination` | `employees:write` | 1.7 | registra/reverte desligamento (`terminationDate`); `PUT { terminationDate }` e `DELETE` sem corpo, ambos `200` com o colaborador e idempotentes; não alteram `status` (ADR-013, Adendo A, E3) |
| `POST /v1/punches` · `GET /v1/punches` · `GET /v1/punches/{id}` | `punches:write` / `punches:read` | 1.8 | lista filtra `employeeId`, `from`, `to`; **sem** PATCH/DELETE |
| `POST /v1/webhook-endpoints` · `GET` (lista/item) · `PATCH` · `DELETE /v1/webhook-endpoints/{id}` | `webhooks:manage` | 1.9 | criação `201` + `Location` retorna `secret` uma única vez (`Cache-Control: no-store`); `DELETE` `204` apaga também as entregas; limite por tenant ⇒ `409 WEBHOOK_ENDPOINT_LIMIT_REACHED` (ADR-013, Adendo C, W10) |
| `GET /v1/webhook-endpoints/{id}/deliveries` | `webhooks:manage` | 1.9 | estado e resultado da última tentativa de cada entrega; filtro `status`; `id ASC`; visível até o expurgo de 30 dias (W9, W10) |
| `POST /v1/consent-terms` · `GET /v1/consent-terms` | `privacy:write` / `privacy:read` | 1.11 | versões imutáveis |
| `POST /v1/employees/{id}/legal-bases` · `GET /v1/employees/{id}/legal-bases` | `privacy:*` | 1.11 | `kind: grant \| revocation` |
| `PUT /v1/employees/{id}/biometric-template` | `biometrics:write` | 1.12 | `{ format, template(base64) }`; rejeita imagens (422) e ausência de base legal (409) |
| `GET /v1/employees/{id}/biometric-template` | `privacy:read` | 1.12 | **somente metadados** (`exists`, `format`, `createdAt`) |
| `POST /v1/employees/{id}/data-export` | `privacy:write` | 1.14 | resposta `application/zip` transmitida |
| `GET /v1/access-logs` | `access-logs:read` (só `tenant_admin`) | 1.4 | filtros `from`, `to`, `actorId`, `resourceType`, `resourceId`; campos, ordem, cursor e validação: ADR-007, Adendo A, L7 |
| `/oauth/*` (`authorize`, `token`, `revoke`, `jwks`, `.well-known/openid-configuration`, `interaction`) | — | 1.3 | servidor de autorização (ADR-002) |
| `/docs`, `/docs/openapi.json`, `/docs/webhooks`, `/docs/errors`, `/docs/oauth2-redirect.html` | público | 1.10 | navegável; spec neutra servida como está; `/docs/errors#<code>` é o destino do `type` do `problem+json`; CSP própria (ADR-006, Adendo A, O2, O3, O7) |

## Trecho da especificação (ilustrativo)

```yaml
openapi: 3.1.0
info:
  title: Ponto Certo API
  version: 1.0.0
  description: API pública multi-tenant do Ponto Certo (M1 — Fundação técnica)
servers:
  - url: https://api.staging.<dominio>/v1
    description: Staging (sandbox)
components:
  securitySchemes:
    oauth2:
      type: oauth2
      flows:
        authorizationCode:
          authorizationUrl: https://api.<dominio>/oauth/auth
          tokenUrl: https://api.<dominio>/oauth/token
          scopes: { units:read: Ler unidades, units:write: Gerenciar unidades }
        clientCredentials:
          tokenUrl: https://api.<dominio>/oauth/token
          scopes: { punches:write: Registrar marcações }
paths:
  /punches:
    post:
      security: [{ oauth2: [punches:write] }]
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [employeeId, occurredAt]
              properties:
                employeeId: { type: string, format: uuid }
                occurredAt: { type: string, format: date-time }
                externalId: { type: string, maxLength: 100 }
      responses:
        '201': { description: Marcação criada; evento punch.created publicado }
        '409': { description: externalId já usado neste tenant }
        '422': { description: Validação (VALIDATION_FAILED) ou colaborador inexistente/de outro tenant (PUNCH_EMPLOYEE_INVALID) }
webhooks:
  punch.created:
    post:
      parameters:
        - { in: header, name: PontoCerto-Signature, required: true, schema: { type: string } }
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                id: { type: string }
                type: { const: punch.created }
                apiVersion: { const: v1 }
                createdAt: { type: string, format: date-time }
                tenantId: { type: string, format: uuid }
                data: { type: object, properties: { punch: { $ref: '#/components/schemas/Punch' } } }
```
