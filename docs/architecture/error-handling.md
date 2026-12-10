# Tratamento de Erros


## Fluxo

```mermaid
sequenceDiagram
  participant C as Cliente
  participant G as Guards/Pipes
  participant S as Service
  participant F as ProblemDetailsFilter
  participant L as Logger
  C->>G: requisição
  alt token inválido / scope / rate limit / validação
    G->>F: UnauthorizedError / ForbiddenError / RateLimitedError / ValidationError
  else regra de negócio
    G->>S: ok
    S->>F: DomainError(code)
  else falha inesperada (inclui KT001 tenant context missing)
    S->>F: Error
    F->>L: log error com stack + requestId (sem payload)
  end
  F-->>C: application/problem+json (sem stack)
```

## Formato de resposta (RFC 9457)

```typescript
interface ProblemDetails {
  type: string;        // https://api.<dominio>/docs/errors#<code>
  title: string;       // resumo legível, estável
  status: number;
  detail?: string;     // específico da ocorrência, sem dados internos
  instance?: string;   // rota
  code: string;        // código estável do catálogo, ex.: VALIDATION_FAILED
  requestId: string;   // também no header X-Request-Id
  errors?: Array<{ field: string; code: string; message: string }>; // validação
}
```

## Catálogo inicial

| Código | HTTP | Quando |
|---|---|---|
| `BAD_REQUEST` | 400 (ou o 4xx original) | 4xx genérico do Nest sem código próprio — JSON malformado (400), 403 que não veio do `ScopesGuard`, 405, 413, 415 —, mantendo o status original; não substitui `VALIDATION_FAILED` nem `INSUFFICIENT_SCOPE` (criado provisório na 1.3a, QA MNT-001; ratificado na 1.4) |
| `UNAUTHENTICATED` | 401 | token ausente/inválido/expirado (com `WWW-Authenticate: Bearer`) |
| `INSUFFICIENT_SCOPE` | 403 | scope ausente |
| `RESOURCE_NOT_FOUND` | 404 | inexistente **ou de outro tenant** (corpo idêntico; `ResourceNotFoundError`, ADR-013, C2) |
| `VALIDATION_FAILED` | 422 | DTO, filtro de query, parâmetro desconhecido, cursor ou `:id` de rota inválido (`ValidationPipe` global com `errorHttpStatusCode: 422` e `errors[]`; ADR-007, Adendo A, L7; `ResourceIdPipe` e códigos estáveis de query: ADR-013, C1 e C6) |
| `CONFLICT` | 409 | unicidade (`externalId`), traduzida da constraint do banco (`P2002`) pelo repositório, com `errors[{ field, code: 'unique' }]` e sem ecoar o valor (`ConflictError`, ADR-013, C2) |
| `RATE_LIMITED` | 429 | ADR-003 (+ `Retry-After` e `RateLimit-Limit`/`-Remaining`/`-Reset`, emitidos pelo filtro a partir de `headers` do `DomainError`; ADR-003, Adendo A, T10) |
| `BIOMETRIC_IMAGE_REJECTED` | 422 | payload com assinatura de imagem |
| `BIOMETRIC_TEMPLATE_TOO_LARGE` | 413 | acima do limite configurado |
| `LEGAL_BASIS_REQUIRED` | 409 | template sem base legal vigente |
| `WEBHOOK_ENDPOINT_LIMIT_REACHED` | 409 | tenant já tem o número máximo de endpoints de webhook (constante versionada; ADR-013, Adendo C, W10) |
| `PUNCH_EMPLOYEE_INVALID` | 422 | colaborador inexistente ou de outro tenant em `POST /v1/punches`, com corpo único: `detail` fixo e `errors[{ field: 'employeeId', code: 'employeeInvalid' }]`, sem ecoar o valor (ADR-013, Adendo B, P4) |
| `EMPLOYEE_UNIT_INVALID` | 422 | unidade inexistente, inativa ou de outro tenant, com corpo único: `detail` fixo e `errors[{ field: 'unitId', code: 'unitInvalid' }]`, sem ecoar o valor (ADR-013, Adendo A, E5) |
| `INTERNAL_ERROR` | 500 | qualquer falha inesperada (inclui ausência de contexto de tenant, que também dispara alarme, e `TenantScopeViolationError`, ADR-001 Adendo A2) |

`platform/errors` nasce na 1.3a com `UNAUTHENTICATED`, `INSUFFICIENT_SCOPE`, `INTERNAL_ERROR`, `BAD_REQUEST` e o mapeamento de `HttpException` do Nest (rota inexistente ⇒ `RESOURCE_NOT_FOUND`); os demais códigos chegam com as histórias que os usam. A 1.6 acrescenta `ResourceNotFoundError`, `ConflictError`, `ResourceIdPipe` e `errors?` opcional em todo `DomainError`, emitido pelo filtro como os `headers` de T10 (ADR-013, C2 e C6). A partir da 1.4, o `ProblemDetailsFilter` grava o registro de acesso de toda resposta de erro a requisição autenticada antes de respondê-la, e falha nessa gravação vira `INTERNAL_ERROR` (ADR-007, Adendo A, L1 e L3). Respostas de `/oauth` seguem o formato de erro OAuth (RFC 6749 §5.2) do `oidc-provider`, não `problem+json` (ADR-002, Adendo A, D8); o 429 do limitador de `POST /oauth/token`, que roda antes do provider e fora do filtro, também (`temporarily_unavailable`, com `Retry-After` e `X-Request-Id`; ADR-003, Adendo A, T1).

## Front-end (M2+)

Wrapper do `api-client` converte `problem+json` em `ApiError` tipado (`code`, `status`, `requestId`); UI mostra mensagens por `code` e exibe `requestId` para suporte.
