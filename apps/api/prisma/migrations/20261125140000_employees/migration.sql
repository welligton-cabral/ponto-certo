-- Story 1.7 — Colaboradores (OQ-08, OQ-27, OQ-52 a OQ-61; ADR-013 C1, C2, C3, C7, C8 e
-- Adendo A, E1, E2, E3, E9; ADR-001 item 5; ADR-010).
-- Aplicada como pontocerto_migrator (dono dos objetos, BYPASSRLS) via `pnpm db:migrate`.
-- Pré-condição (ADR-001 Adendo A4): os papéis pontocerto_* existem; app.units existe (migração
-- 20261125130000_units). Esta migração não cria papel.
-- DDL base gerado por `prisma migrate diff` (tabela, índices únicos e FKs nomeados por `map:`) e
-- acrescido à mão de CHECKs nomeados, índice parcial de retenção, RLS, política e privilégios,
-- que o Prisma não modela.
-- Primeira tabela com dado pessoal de domínio (model `Employee` com `/// @personal-data`).
-- Revisão obrigatória do @data-engineer antes do gate do @architect (R7; D12/L10/T7).

-- CreateTable
CREATE TABLE "app"."employees" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT app.current_tenant_id(),
    "unit_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "external_id" TEXT,
    -- E2: datas de calendário, sem fuso.
    "admission_date" DATE,
    "termination_date" DATE,
    -- E9: instante do registro do desligamento (interno, fora do contrato /v1). Lido pelo job de
    -- retenção da 1.13 (resfriamento, OQ-55).
    "termination_recorded_at" TIMESTAMPTZ(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "inactivated_at" TIMESTAMPTZ(3),
    -- Gravados pela aplicação com o Clock (C8); o DEFAULT é só reserva para escrita externa.
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employees_pkey" PRIMARY KEY ("id"),
    -- E1 / C8: status em texto + CHECK (sem enum do PostgreSQL).
    CONSTRAINT "employees_status_check" CHECK ("status" IN ('active', 'inactive')),
    -- E1 / C3: espelho dos limites validados pela API (code points, como o char_length).
    CONSTRAINT "employees_full_name_length_check"
        CHECK (char_length("full_name") BETWEEN 1 AND 200),
    CONSTRAINT "employees_external_id_length_check"
        CHECK ("external_id" IS NULL OR char_length("external_id") BETWEEN 1 AND 100),
    -- E1 / C5: inativo se e somente se tem instante de inativação.
    CONSTRAINT "employees_inactivation_check"
        CHECK (("status" = 'inactive') = ("inactivated_at" IS NOT NULL)),
    -- E9: data de desligamento se e somente se há instante de registro.
    CONSTRAINT "employees_termination_recorded_check"
        CHECK (("termination_date" IS NULL) = ("termination_recorded_at" IS NULL)),
    -- E3 / OQ-54: última barreira da ordem das datas (a API responde 422 antes; violação = bug).
    CONSTRAINT "employees_dates_order_check"
        CHECK ("termination_date" IS NULL OR "admission_date" IS NULL
               OR "termination_date" >= "admission_date")
);

-- CreateIndex: alvo das FKs compostas de punches, biometric_templates e bases legais (1.8,
-- 1.11, 1.12) e índice do keyset `id ASC` (C1; filtros unitId/status no mesmo percurso).
CREATE UNIQUE INDEX "employees_tenant_id_id_key" ON "app"."employees"("tenant_id", "id");

-- CreateIndex: externalId único por tenant entre ativos e inativos (C2, C3). NULL não colide.
-- O 409 é traduzido pelo nome desta constraint (uniqueViolationOf).
CREATE UNIQUE INDEX "employees_tenant_id_external_id_key" ON "app"."employees"("tenant_id", "external_id");

-- CreateIndex: insumo do job de retenção da 1.13 (ADR-010; E1). Parcial: só desligados.
-- Não modelado no schema Prisma (o Prisma não representa índice parcial); fica só aqui.
CREATE INDEX "employees_retention_idx" ON "app"."employees"("tenant_id", "termination_date")
    WHERE "termination_date" IS NOT NULL;

-- AddForeignKey
ALTER TABLE "app"."employees" ADD CONSTRAINT "employees_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey: FK composta (ADR-001 item 5): a unidade existe e é do mesmo tenant. Alvo:
-- índice único units_tenant_id_id_key. Unidades não têm DELETE (C7), então não há índice
-- (tenant_id, unit_id) do lado de employees (E1; OQ-20).
ALTER TABLE "app"."employees" ADD CONSTRAINT "employees_tenant_id_unit_id_fkey" FOREIGN KEY ("tenant_id", "unit_id") REFERENCES "app"."units"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- Privilégios (ADR-001 item 4; ADR-013 C7; Adendo A, E1). Concessões explícitas, sem ALTER
-- DEFAULT PRIVILEGES. Sem exclusão física (OQ-08): pontocerto_app sem DELETE nem TRUNCATE, e UPDATE
-- só nas colunas mutáveis; id, tenant_id e created_at ficam imutáveis por privilégio. Coluna
-- mutável nova exige GRANT UPDATE (coluna) na própria migração. O UPDATE por coluna também
-- habilita o `SELECT ... FOR UPDATE` do repositório (QA REL-001 da 1.6).
-- pontocerto_worker, pontocerto_ops e pontocerto_auth: nenhum privilégio (o papel do job de retenção recebe o que
-- precisar na migração da 1.13).
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT ON "app"."employees" TO pontocerto_app;
GRANT UPDATE ("unit_id", "full_name", "external_id", "admission_date", "termination_date",
              "termination_recorded_at", "status", "inactivated_at", "updated_at")
    ON "app"."employees" TO pontocerto_app;

-- ---------------------------------------------------------------------------
-- RLS (ENABLE + FORCE) e política restrita a papéis. pontocerto_worker aparece na política só pelo
-- padrão do meta-teste de catálogo (como em L6); não tem privilégio na tabela.
-- ---------------------------------------------------------------------------
ALTER TABLE "app"."employees" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."employees" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "app"."employees" TO pontocerto_app, pontocerto_worker
  USING (tenant_id = (SELECT app.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant_id()));

-- ---------------------------------------------------------------------------
-- Rollback (manual; o Prisma não executa "down"). Só antes de existir dado de cliente ou de
-- outra tabela (1.8, 1.11, 1.12) referenciar app.employees. Rodar como pontocerto_migrator e depois
-- remover a linha da migração de _prisma_migrations:
--   DROP TABLE "app"."employees";
--   DELETE FROM public._prisma_migrations WHERE migration_name = '20261125140000_employees';
-- ---------------------------------------------------------------------------
