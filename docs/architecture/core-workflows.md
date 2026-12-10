# Fluxos Principais


## Client credentials e chamada autenticada com isolamento

```mermaid
sequenceDiagram
  participant P as Integração (parceiro)
  participant O as /oauth (oidc-provider)
  participant A as /v1 (resource server)
  participant V as Valkey
  participant D as PostgreSQL
  P->>O: POST /oauth/token (client_credentials, client_secret_basic, resource=/v1)
  O->>D: buscar cliente (papel pontocerto_auth, schema auth)
  O-->>P: access_token JWT (tid, scope, aud) 15 min
  P->>A: GET /v1/employees (Bearer)
  A->>A: validar assinatura/aud/exp; CLS.tenantId = tid
  A->>V: consumir rl:tok e rl:ten
  alt limite excedido
    A-->>P: 429 + Retry-After
  end
  A->>D: BEGIN; set_config('app.tenant_id', tid, true); SELECT ... WHERE tenant_id = tid; COMMIT
  Note over D: RLS reaplica o filtro; sem contexto -> erro KT001
  A->>D: INSERT access_logs
  A-->>P: 200 { data, nextCursor }
```

## Authorization code + PKCE (admin do tenant) e refresh

```mermaid
sequenceDiagram
  participant B as Navegador (Swagger UI / web M2)
  participant O as /oauth
  participant D as PostgreSQL (auth)
  B->>O: GET /oauth/auth?code_challenge=S256...&resource=/v1
  O-->>B: redirect /oauth/interaction/:uid (login)
  B->>O: POST e-mail + senha
  O->>D: argon2id verify; rate limit login
  O-->>B: redirect_uri?code=...
  B->>O: POST /oauth/token (code + code_verifier)
  O-->>B: access_token (15 min) + refresh_token (rotativo)
  B->>O: POST /oauth/token (refresh_token)
  O->>D: consumir refresh; emitir novo par
  Note over O: reuso de refresh consumido => grant revogado
```

## Marcação → webhook com retry

```mermaid
sequenceDiagram
  participant P as Parceiro
  participant A as API
  participant D as PostgreSQL
  participant W as Worker
  participant R as Receptor
  P->>A: POST /v1/punches
  A->>D: TX: INSERT punch; INSERT domain_event; INSERT webhook_deliveries (1 por endpoint)
  A-->>P: 201
  loop a cada 1 s
    W->>D: claim_due_webhook_deliveries(n)
    W->>D: (contexto do tenant) carregar evento + endpoint + segredo cifrado
    W->>W: decifrar segredo; HMAC-SHA256(t.corpo); checar SSRF
    W->>R: POST evento + PontoCerto-Signature
    alt 2xx em até 10 s
      W->>D: status=succeeded
    else falha
      W->>D: status=retrying, next_attempt_at = backoff (até 24 h) ou failed
    end
  end
```

## Gravação de template biométrico

```mermaid
sequenceDiagram
  participant C as Cliente
  participant A as API (biometrics)
  participant K as KMS (alias/pontocerto-env-biometric)
  participant D as PostgreSQL
  C->>A: PUT /v1/employees/{id}/biometric-template {format, template}
  A->>A: base64 válido? tamanho <= limite? assinatura de imagem? -> 422
  A->>D: base legal vigente? -> 409 se não
  A->>K: GenerateDataKey(context: tenant, employee, purpose)
  K-->>A: DEK clara + DEK cifrada
  A->>A: AES-256-GCM(template, AAD=context); zerar DEK
  A->>D: UPSERT biometric_templates (ciphertext, iv, tag, encrypted_dek)
  A-->>C: 204 (sem eco do template)
```

## Job de retenção

```mermaid
sequenceDiagram
  participant S as EventBridge Scheduler
  participant J as ECS RunTask (cli retention:run)
  participant D as PostgreSQL
  S->>J: diário 03:00 BRT
  J->>D: pg_try_advisory_lock(retention)
  loop para cada tenant ativo
    J->>D: tenantTx: SELECT employees desligados com termination_date + carência <= hoje, termination_recorded_at <= agora - resfriamento (ADR-013, Adendo A, E9) e template existente
    J->>D: DELETE biometric_templates; INSERT biometric_deletion_events
  end
  J->>J: log estruturado (contagens por tenant, sem dados pessoais)
```
