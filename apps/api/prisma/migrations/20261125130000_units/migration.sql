-- Story 1.6 — Unidades (OQ-08, OQ-27; ADR-013 C1, C2, C3, C7, C8).
-- Aplicada como pontocerto_migrator (dono dos objetos, BYPASSRLS) via `pnpm db:migrate`.
-- Pré-condição (ADR-001 Adendo A4): os papéis pontocerto_* existem. Esta migração não cria papel.
-- DDL base gerado por `prisma migrate diff` (tabela, índices únicos nomeados por `map:`, FK) e
-- acrescido à mão de CHECKs, RLS, política e privilégios, que o Prisma não modela.
-- Revisão obrigatória do @data-engineer antes do gate do @architect (R7; mesma regra de D12/L10/T7).

-- CreateTable
CREATE TABLE "app"."units" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT app.current_tenant_id(),
    "name" TEXT NOT NULL,
    "external_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "inactivated_at" TIMESTAMPTZ(3),
    -- Gravados pela aplicação com o Clock (C8); o DEFAULT é só reserva para escrita externa.
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "units_pkey" PRIMARY KEY ("id"),
    -- C8: status em texto + CHECK (sem enum do PostgreSQL).
    CONSTRAINT "units_status_check" CHECK ("status" IN ('active', 'inactive')),
    -- C3: espelho dos limites validados pela API (contagem em code points, como o char_length).
    CONSTRAINT "units_name_length_check" CHECK (char_length("name") BETWEEN 1 AND 200),
    CONSTRAINT "units_external_id_length_check"
        CHECK ("external_id" IS NULL OR char_length("external_id") BETWEEN 1 AND 100),
    -- C3/C5: inativa se e somente se tem instante de inativação.
    CONSTRAINT "units_inactivation_check"
        CHECK (("status" = 'inactive') = ("inactivated_at" IS NOT NULL))
);

-- CreateIndex: alvo da FK composta de app.employees (1.7) e índice do keyset `id ASC` (C1).
CREATE UNIQUE INDEX "units_tenant_id_id_key" ON "app"."units"("tenant_id", "id");

-- CreateIndex: externalId único por tenant entre ativas e inativas (C2, C3; OQ-42). NULL não
-- colide. O 409 é traduzido pelo nome desta constraint (uniqueViolationOf).
CREATE UNIQUE INDEX "units_tenant_id_external_id_key" ON "app"."units"("tenant_id", "external_id");

-- AddForeignKey
ALTER TABLE "app"."units" ADD CONSTRAINT "units_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- Privilégios (ADR-001 item 4; ADR-013 C7). Concessões explícitas, sem ALTER DEFAULT
-- PRIVILEGES. Sem exclusão física (OQ-08): pontocerto_app sem DELETE nem TRUNCATE, e UPDATE só nas
-- colunas mutáveis; id, tenant_id e created_at ficam imutáveis por privilégio. Coluna mutável
-- nova exige GRANT UPDATE (coluna) na própria migração.
-- pontocerto_worker, pontocerto_ops e pontocerto_auth: nenhum privilégio (sem consumidor concreto).
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT ON "app"."units" TO pontocerto_app;
GRANT UPDATE ("name", "external_id", "status", "inactivated_at", "updated_at")
    ON "app"."units" TO pontocerto_app;

-- ---------------------------------------------------------------------------
-- RLS (ENABLE + FORCE) e política restrita a papéis. pontocerto_worker aparece na política só pelo
-- padrão do meta-teste de catálogo (como em L6); não tem privilégio na tabela.
-- ---------------------------------------------------------------------------
ALTER TABLE "app"."units" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."units" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "app"."units" TO pontocerto_app, pontocerto_worker
  USING (tenant_id = (SELECT app.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant_id()));

-- ---------------------------------------------------------------------------
-- Rollback (manual; o Prisma não executa "down"). Só antes de existir dado de cliente ou de a
-- 1.7 referenciar a tabela. Rodar como pontocerto_migrator e depois remover a linha da migração de
-- _prisma_migrations:
--   DROP TABLE "app"."units";
--   DELETE FROM public._prisma_migrations WHERE migration_name = '20261125130000_units';
-- ---------------------------------------------------------------------------
