# Coding Standards


> Regras **mínimas e críticas** para agentes de desenvolvimento. Estilo geral fica a cargo de ESLint + Prettier; aqui estão as regras que evitam os erros caros deste projeto. Violação de qualquer regra marcada **[BLOQUEANTE]** bloqueia o PR (revisão do @architect via CODEOWNERS).

## Regras críticas

- **[BLOQUEANTE]** **Tenant só do token:** `tenantId` vem exclusivamente do contexto de requisição (CLS) preenchido pelo `JwtAuthGuard`. Nunca aceite `tenantId` em DTO, query string, header ou path; nunca o defina manualmente em `create`.
- **[BLOQUEANTE]** **Um único client para dados de cliente:** código de domínio usa somente `TenantPrismaService` via repositório do próprio módulo. `AuthPrismaService` só em `modules/auth`; `OpsPrismaService` só em `src/cli`. Nunca `new PrismaClient()` fora de `platform/database`.
- **[BLOQUEANTE]** **Tabela nova = RLS no mesmo PR:** toda migração que cria tabela com dados de cliente inclui `tenant_id` (`DEFAULT app.current_tenant_id()`), `ENABLE` + `FORCE ROW LEVEL SECURITY`, política `tenant_isolation TO pontocerto_app, pontocerto_worker`, FKs compostas `(tenant_id, x_id)` e fixture no harness de isolamento. Tabela global exige ADR.
- **[BLOQUEANTE]** **SQL cru:** apenas `$queryRaw`/`$executeRaw` com template tag; `$queryRawUnsafe`/`$executeRawUnsafe` são proibidos.
- **[BLOQUEANTE]** **Biometria:** nunca logar, ecoar, retornar ou exportar o template; nunca aceitar `multipart/form-data` ou imagem; cifrar só via `FieldCipher` com `purpose: 'biometric-template'`.
- **[BLOQUEANTE]** **Segredos e chaves:** nada de segredo em código, teste versionado, `.env.example` ou log. Acesso a configuração só por `AppConfig` (nunca `process.env` fora de `platform/config`).
- **[BLOQUEANTE]** **Marcações e registros de auditoria são imutáveis:** sem `update`/`delete` em `punches`, `access_logs`, `legal_basis_records`, `biometric_deletion_events`.
- **[BLOQUEANTE]** **Contrato `/v1` só cresce:** remover/renomear campo, mudar tipo ou tornar campo obrigatório em `/v1` é proibido; o diff de `openapi.json` no PR é revisado.
- **Toda rota tem scope:** `@RequireScopes(...)` ou `@Public()` explícito; um teste e2e falha se houver rota sem um dos dois.
- **Recurso de outro tenant = 404**, nunca 403.
- **Erros:** lançar `DomainError` com código do catálogo; nunca retornar objeto de erro manual nem expor stack/mensagem de banco ao cliente.
- **Transações:** operações que gravam mais de uma tabela (ex.: marcação + outbox + entregas) usam `tenantTx()`; nenhuma chamada HTTP externa ou KMS dentro de transação de banco aberta (na gravação de template, o `GenerateDataKey` e a cifragem ocorrem **antes** de abrir a transação).
- **Datas:** `timestamptz` e ISO 8601 UTC na API; datas civis como `date`/`YYYY-MM-DD`; obter "agora" só via `Clock` injetável (testável).
- **Ids:** UUIDv7 gerados pelo Prisma; validar `:id` de rota com `ResourceIdPipe` de `platform/errors` (422 `VALIDATION_FAILED`), não com o `ParseUUIDPipe` do Nest (400; ADR-013, C6).
- **Recursos `/v1`:** paginação, erros 404/409, `PATCH`, rotas de ação, privilégios, datas e DTOs seguem a ADR-013; desvio exige adendo, não decisão do @dev.
- **Imports:** absolutos (Constituição, Art. VI) — entre pacotes por nome (`@ponto-certo/api-client`); dentro de um app por *subpath imports* do Node (`#platform/*`, `#modules/*`), configurados na Story 1.1. Sem `../../..`.
- **ESM:** todos os pacotes `"type": "module"`; `moduleResolution: "NodeNext"`; sem `require`.
- **Testes:** todo AC com teste automatizado; integração com banco real — **proibido mockar Prisma/PostgreSQL** em testes de tenancy, retenção, exportação e log de acesso.
- **Logs:** logger injetado (pino); proibido `console.*` em `apps/api/src`; logar ids, nunca dados pessoais (nome, e-mail) ou payloads.
- **Dependências:** só as da [Tech Stack](./tech-stack.md); nova dependência exige atualização da tabela no mesmo PR (aprovação do @architect).
- **Commits:** Conventional Commits com id da história (`feat(api): ... [Story 1.6]`).

## Convenções de nomes

| Elemento | Front-end | Back-end | Exemplo |
|---|---|---|---|
| Componentes | PascalCase | — | `EmployeeList.tsx` |
| Hooks | camelCase com `use` | — | `useEmployees.ts` |
| Arquivos Nest | — | kebab-case com sufixo de papel | `employees.controller.ts`, `create-employee.dto.ts` |
| Classes | PascalCase | PascalCase | `EmployeesService`, `CreateEmployeeDto` |
| Rotas da API | — | kebab-case, plural | `/v1/webhook-endpoints` |
| Campos JSON | camelCase | camelCase | `terminationDate` |
| Tabelas/colunas | — | snake_case plural / snake_case | `app.legal_basis_records.recorded_at` |
| Models Prisma | — | PascalCase singular com `@@map` | `model LegalBasisRecord { @@map("legal_basis_records") }` |
| Scopes | — | `recurso:ação` | `employees:write` |
| Eventos | — | `recurso.passado` | `punch.created` |
| Códigos de erro | — | SCREAMING_SNAKE | `LEGAL_BASIS_REQUIRED` |
| Variáveis de ambiente | `VITE_*`/`EXPO_PUBLIC_*` | SCREAMING_SNAKE | `RATE_LIMIT_TOKEN_PER_MIN` |
| Testes | `*.test.tsx` | `*.spec.ts` (unit), `*.int.spec.ts`, `*.e2e.spec.ts` | `employees.int.spec.ts` |
