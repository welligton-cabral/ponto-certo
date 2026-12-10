# Mutações de isolamento (evidência do AC4 da Story 1.2)

Patches que quebram **deliberadamente** o isolamento entre tenants, para provar que a suíte
`pnpm test:isolation` (job `tenant-isolation` do CI) fica vermelha. **Nunca mergear uma mutação.**

| Patch                         | O que quebra                                                         | Falhas esperadas (local, 2026-11-17) |
| ----------------------------- | -------------------------------------------------------------------- | ------------------------------------ |
| `m1-orm-filter-removed.patch` | A extensão do Prisma deixa de injetar o filtro de tenant             | 9 (matriz "ORM sem RLS")             |
| `m2-rls-policy-open.patch`    | Política `tenant_isolation` de `tenant_settings` vira `USING (true)` | 12 (catálogo, sem contexto, RLS)     |

## Reproduzir localmente (requer Docker)

```bash
git apply apps/api/test/isolation/mutations/m1-orm-filter-removed.patch
pnpm --filter @ponto-certo/api db:generate   # só se o client ainda não foi gerado
pnpm test:isolation                   # deve FALHAR (exit != 0)
git apply -R apps/api/test/isolation/mutations/m1-orm-filter-removed.patch
```

## Reproduzir no CI (@qa)

Em um branch descartável a partir do PR da Story 1.2: `git apply <patch>`, commit e push; o job
`tenant-isolation` deve ficar vermelho. Registrar o link da execução em QA Results e descartar o
branch (o patch não entra na `main` aplicado).
