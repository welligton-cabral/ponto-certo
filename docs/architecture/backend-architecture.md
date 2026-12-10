# Arquitetura de Backend


## Organização de serviço

Servidor tradicional (contêiner), não serverless. Três entrypoints no mesmo build:

| Entrypoint | Processo | Onde roda |
|---|---|---|
| `src/main.api.ts` | HTTP: `/v1`, `/oauth`, `/docs` | ECS service `api` |
| `src/main.worker.ts` | Loop de entrega de webhooks | ECS service `worker` |
| `src/main.cli.ts` | Comandos (`migrate`, `tenant:create`, `client:create`, `oauth:generate-jwks`, `sandbox:seed`, `retention:run`, `access-logs:query`, `tenant:set-rate-limit`, `openapi:generate`); `node:util` `parseArgs` + contexto Nest sem HTTP (ADR-002, Adendo A, D9) | ECS RunTask / local |

## Organização de um módulo

```text
src/modules/employees/
├── employees.module.ts
├── employees.controller.ts        # HTTP, DTOs, scopes, documentação OpenAPI
├── employees.service.ts           # regras e transações (API pública do módulo)
├── employees.repository.ts        # único lugar com Prisma deste módulo
├── dto/
│   ├── create-employee.dto.ts
│   ├── update-employee.dto.ts
│   └── employee.response.ts
├── employees.errors.ts            # DomainErrors com códigos estáveis
└── __tests__/
    ├── employees.service.spec.ts          # unitário
    └── employees.int.spec.ts              # integração (PostgreSQL real)
```

## Template de controller (padrão a seguir)

```typescript
@ApiTags('employees')
@Controller({ path: 'employees', version: '1' })
export class EmployeesController {
  constructor(private readonly employees: EmployeesService) {}

  @Post()
  @RequireScopes('employees:write')
  @ApiCreatedResponse({ type: EmployeeResponse })
  create(@Body() dto: CreateEmployeeDto): Promise<EmployeeResponse> {
    return this.employees.create(dto); // tenant vem do contexto, nunca do DTO
  }

  @Get(':id')
  @RequireScopes('employees:read')
  findOne(@Param('id', ResourceIdPipe) id: string): Promise<EmployeeResponse> { // 422 se não UUID (ADR-013, C6)
    return this.employees.findOneOrThrow(id); // 404 se não existir no tenant
  }
}
```

## Acesso a dados

```typescript
// platform/database/tenant-prisma.extension.ts (esboço do contrato, não implementação final)
export const withTenantScope = (base: PrismaClient, ctx: RequestContext) =>
  base.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (!isTenantModel(model)) return query(args);
          const tenantId = ctx.tenantIdOrThrow(); // TenantContextMissingError
          const scoped = injectTenantFilter(operation, args, tenantId);
          if (ctx.inTenantTx()) return query(scoped);
          const [, result] = await base.$transaction([
            base.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`,
            query(scoped),
          ]);
          return result;
        },
      },
    },
  });
```

- Repositórios recebem `TenantPrismaService`; `AuthPrismaService` só é injetável dentro de `modules/auth`; `OpsPrismaService` só em comandos de CLI. Uma regra de lint (`no-restricted-imports`) impõe isso.
- `$queryRaw`/`$executeRaw` só em `platform/database` e em repositórios com comentário justificando; sempre com template tag (nunca `Unsafe`).
- `tenantId` explícito em `data` diferente do contexto ⇒ `TenantScopeViolationError` (a extensão rejeita, não sobrescreve; ADR-001, Adendo A2).
- Fora de requisição HTTP (CLI, worker, testes), o código entra no contexto de um tenant só por `RequestContext.runInTenant(tenantId, fn)`; jobs entre tenants chamam uma vez por tenant (ADR-001, Adendo A1).
- Todo método de repositório de domínio executa por `TenantPrismaService.tenantTx(fn)`, nunca pelo `client`: dentro de um `tenantTx` aberto ele reutiliza a transação ativa (o `client` ali é barrado por `TenantTxClientMisuseError`), o que permite a um serviço público de outro módulo (ex.: `UnitsService.findById`, `EmployeesService.findById`) ler na mesma transação do chamador sem receber `tx` na assinatura (ADR-013, C12 e Adendo A, E5).

## Autenticação e autorização

Ver ADR-002 e o fluxo em [Fluxos Principais](./core-workflows.md). Antes do Nest, em `app.setup.ts`, o middleware de limite de `POST /oauth/token` fica à frente do `oidc-provider` (ADR-003, Adendo A, T1–T5). Ordem global no Nest: middleware de `requestId`/CLS → `JwtAuthGuard` (exceto `@Public()`) → `RateLimitGuard` → `ScopesGuard` → `AccessLogInterceptor` (envolve pipes e handler; grava o registro de acesso no sucesso) → `ValidationPipe` (`whitelist`, `forbidNonWhitelisted`, `transform`, 422) → controller → `ProblemDetailsFilter` (grava o registro de acesso nas respostas de erro a requisição autenticada, inclusive 403 de guard). Exceção lançada por guard não passa por interceptor; ver ADR-007, Adendo A, L1. Detalhes de implementação da 1.3a (token, JWKS, scopes, erros, CLI, privilégios de `pontocerto_auth`/`pontocerto_ops`): ADR-002, Adendo A.
