# Estratégia de Testes


## Pirâmide

```text
            Smoke pós-deploy (staging/produção)
           E2E de API (supertest, app inteira, banco real)
      Integração (PostgreSQL 17 + Valkey reais via Testcontainers)
 Unitários (services, guards, cifra, assinatura, backoff, validação de imagem)
```

## Organização

| Tipo | Local | Convenção | Banco |
|---|---|---|---|
| Unitário | junto ao código, `__tests__/*.spec.ts` | sem I/O; Clock/KeyProvider/HTTP falsos | nenhum |
| Integração | `__tests__/*.int.spec.ts` | um módulo + banco real | Testcontainers; um banco por worker do Vitest clonado de um banco-template migrado (`CREATE DATABASE ... TEMPLATE`) |
| Isolamento | `apps/api/test/isolation/**/*.spec.ts` (projeto Vitest `isolation`) | matriz por model + meta-testes (ADR-001); fixtures marcam `appendOnly` (1.4) ou `noDelete` (1.6; ADR-013, C7); nível HTTP acrescentado pelas 1.3a/1.4/1.6+ (Adendo A7) | idem, conectado como `pontocerto_app` |
| E2E de API | `apps/api/test/e2e/` | app Nest completa, tokens reais do `oidc-provider`, receptor de webhook local | idem + Valkey |
| Infra | `infra/test/` | asserções CDK (criptografia, TLS, políticas IAM) | — |
| Front (M1) | `apps/web`, `apps/mobile` | um teste de fumaça por app | — |
| UI e2e | Playwright | M2+ | — |

**Harness (`apps/api/test/setup/`, ADR-001 Adendo A5/A6):** contêiner `postgres:17` com `POSTGRES_DB=pontocerto` e `docker/postgres/init/01-roles.sql` em `/docker-entrypoint-initdb.d` (mesma definição de papéis do ambiente local); superusuário só para criar bancos; migrações como `pontocerto_migrator`; tenants A e B inseridos pela conexão `pontocerto_migrator`; dados tenant-scoped criados pelo `TenantPrismaService` dentro de `runInTenant`.

## Testes obrigatórios derivados dos DoDs

| DoD / AC | Teste |
|---|---|
| Nenhuma query retorna dados de outro tenant (C-INFRA) | Suíte de isolamento (ADR-001), job `tenant-isolation` required |
| Webhook com assinatura válida e retry (C-INFRA, 1.9 AC5) | E2E com receptor local: verifica `PontoCerto-Signature`, rejeita assinatura adulterada, receptor falha 2× e a 3ª tentativa é entregue (Clock controlado) |
| OpenAPI gerada (1.10 AC5) | Job `contract` |
| Nenhuma foto persistida em banco e storage (C-LGPD, 1.12 AC4) | Integração: envia JPEG/PNG/HEIC/WebP (como template e em todos os campos de texto das rotas do M1) → 422; varre todas as colunas `bytea`/`text` do banco após a suíte procurando assinaturas de imagem e, para `biometric_templates`, decifra cada registro com o `LocalKeyProvider` e varre também o conteúdo em claro; verifica que nenhuma rota usa storage de arquivos (não há adaptador de storage no M1) |
| Template cifrado com chave dedicada (FR13) | Unitário/integração: ciphertext ≠ plaintext; DEK embrulhada pela chave de biometria e não pela de segredos; troca de `employee_id` no contexto falha a decifragem |
| Job de exclusão com colaborador desligado (C-LGPD, 1.13 AC3) | Integração: desligado além da carência → template excluído e evento gravado; ativo e desligado dentro da carência → intactos |
| Exportação completa (C-LGPD, 1.14 AC4) | Integração: compara o ZIP com os dados semeados + meta-teste `@personal-data` |
| Log de acesso transversal (1.4 AC4) | E2E: percorre todas as rotas `/v1` do OpenAPI e verifica 1 registro por chamada (rota sem `@SkipAccessLog` que não gera log falha o teste); até a 1.10 a fonte das rotas é a enumeração dos controllers do Nest (ADR-007, Adendo A, L9) |
| Rate limit por token e tenant (1.5 AC4) e `POST /oauth/token` por `client_id`/IP (1.5 AC5) | Integração com Valkey real (`@testcontainers/valkey`, banco lógico por worker) e limites baixos por configuração; zero verificações de segredo após o estouro; `X-Forwarded-For` forjado ignorado; política de falha com Valkey indisponível (ADR-003, Adendo A, T11) |

## Metas de cobertura

`platform/**` (tenancy, auth, crypto, access-log, rate-limit): ≥ 90% de linhas e branches. Módulos de domínio: ≥ 80% de linhas. Cobertura não substitui os testes obrigatórios acima.
