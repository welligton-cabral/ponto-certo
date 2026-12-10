# Segurança


## Requisitos de segurança

**Transporte:** TLS 1.2+ em todos os endpoints públicos (ALB `ELBSecurityPolicy-TLS13-1-2-2021-06`), HSTS `max-age=31536000; includeSubDomains`, TLS para RDS e Valkey (NFR1).

**Back-end:**
- Validação de entrada: `ValidationPipe` global com `whitelist` + `forbidNonWhitelisted`; limites de tamanho de corpo (1 MB global; rota de biometria limitada pela configuração do template); `ResourceIdPipe` em ids (422; ADR-013, C6); texto livre com `trim`, sem caracteres de controle e sem string malformada (ADR-013, C3).
- Rate limiting: ADR-003 (produto; `POST /oauth/token` por `client_id` e por IP antes do provider — Adendo A) + AWS WAF (managed rules Core/KnownBadInputs + taxa por IP). Antes da exposição pública (1.15), `trust proxy` com o número exato de saltos confiáveis (ADR-003, Adendo A, T4).
- CORS: no M1 nenhuma origem de navegador além da própria API (`/docs`); a origem do painel entra no M2 por configuração.
- Cabeçalhos: `helmet` (CSP restritiva em `/docs` e na página de login, `X-Content-Type-Options`, `frame-ancestors 'none'`). Nas páginas de login e de definição de senha: `script-src 'self'` sem inline, **sem** `form-action` (o Chrome a aplica à cadeia de redirecionamentos até o `redirect_uri` do cliente), `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, POST só com `Origin` (ou `Sec-Fetch-Site`) da própria origem (ADR-002, Adendo B, D14 e D18). Em `/docs/*`: `script-src 'self'` (mais o hash do script inline só em `/docs/oauth2-redirect.html`, conferido por teste), `style-src 'self' 'unsafe-inline'` e `img-src 'self' data:` exigidos pelo Swagger UI, `connect-src 'self'`, `frame-ancestors 'none'`, COOP `same-origin` (ADR-006, Adendo A, O3).
- SSRF: guard de webhooks (ADR-004): bloqueia todo bloco de uso especial da IANA não *globally reachable*, resolve na entrega e fixa o IP validado, sem redirect nem proxy, resposta do receptor descartada; `WEBHOOK_ALLOW_PRIVATE_TARGETS` só em `local`/`test` (ADR-013, Adendo C, W4 e W12).
- Segredos: Secrets Manager (DB por papel, JWKS) e SSM Parameter Store (configuração não secreta); nunca em variáveis de build, imagens ou repositório; gitleaks no CI.

**Autenticação:** ADR-002 — tokens curtos, refresh rotativo com detecção de reuso, PKCE obrigatório, argon2id, rate limit de login, mensagens genéricas, nenhum token/senha em log. Segredos de cliente só como hash scrypt; token de definição de senha só como SHA-256 e no fragmento do link; JWT validado só com `ES256`, `typ` `at+jwt`, `iss`/`aud`/`exp`; CLI não imprime segredo fora de local/test (ADR-002, Adendo A).

**Dados em repouso (NFR2):** RDS, snapshots, logs e buckets cifrados com KMS (AES-256) e rotação anual; campo biométrico com envelope encryption e chave dedicada (ADR-005).

**LGPD/biometria (CON-10):** nenhum endpoint aceita imagem; nenhum armazenamento de arquivos de aplicação no M1; corpos de requisição nunca logados nas rotas de biometria; template nunca devolvido pela API nem incluído na exportação; exclusão por job com trilha sem conteúdo.

**Menor privilégio (NFR4):** papéis de banco por função (ADR-001); papéis IAM de tarefa por serviço (`api`, `worker`, `jobs`, `migrate`) com permissões KMS distintas; papel de deploy do GitHub limitado a ECR/ECS/RunTask da conta; humanos via Identity Center (ADR-008); CloudTrail organizacional imutável (bucket com Object Lock) e GuardDuty.

**Log redaction (pino):** `req.headers.authorization`, `req.headers.cookie`, `*.password`, `*.secret`, `*.clientSecret`, `*.template`, `*.refresh_token`, `*.access_token`, `*.code_verifier`, `fullName`, `externalId`, `*.fullName`, `*.externalId`, `*.secretCiphertext`, `*.secretEncryptedDek`, `*.encryptedDek`, `*.signature`, `req.headers["pontocerto-signature"]`, `*.email`, `*.newPassword`, `*.passwordConfirmation`, `*.setupToken` (login de admin, ADR-002, Adendo B, D22) (webhooks, ADR-013, Adendo C, W11; a URL do receptor não é redigida por caminho, porque `*.url` apagaria o `req.url`: o worker nunca a registra) e `err.meta.driverAdapterError.cause.detail` (o `detail` de erro do PostgreSQL sem mapeamento próprio, como violação de CHECK, traz todos os valores da linha). A redação é defesa em profundidade: a primeira barreira é não registrar corpo, parâmetros, query string nem entidade de recurso com dado pessoal (colaboradores; ADR-013, Adendo A, E8).

**Checklist de fechamento (OQ-18, default aceito):** itens do card C-SEG + OWASP ASVS nível 1 aplicável à API, executado na Story 1.20.

## Desempenho

Metas de desempenho não estão definidas (NFR11/OQ-20). Diretrizes: índices sempre iniciados por `tenant_id`; paginação por cursor obrigatória (máx. 200 itens); sem N+1 em listagens (incluir relações explicitamente); pool de conexões por papel dimensionado por tarefa (`api`: 10; `worker`: 5); medir p50/p95 por rota em staging para definir metas antes do M2.
