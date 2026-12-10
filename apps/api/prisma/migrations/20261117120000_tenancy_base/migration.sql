-- Story 1.2 — Tenancy base (ADR-001 + Adendo A).
-- Aplicada como pontocerto_migrator (dono dos objetos, BYPASSRLS) via `pnpm db:migrate`.
-- Pré-condição (Adendo A4): os papéis pontocerto_* existem (infra: docker/postgres/init/01-roles.sql
-- localmente e no Testcontainers; AWS na 1.15/1.19a). Esta migração não cria papel nem senha.
-- Partes geradas pelo Prisma (schema, enum, tabelas, índices, FK) + SQL escrito à mão
-- (função de contexto, CHECK, privilégios, RLS e políticas), que o Prisma não modela.

-- CreateSchema (antes da função app.current_tenant_id(); Adendo A10)
CREATE SCHEMA IF NOT EXISTS "app";

-- Função de contexto (falha fechada): sem app.tenant_id na transação => erro KT001.
-- Texto idêntico a docs/architecture/database-schema.md.
CREATE FUNCTION app.current_tenant_id() RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
DECLARE v text := current_setting('app.tenant_id', true);
BEGIN
  IF v IS NULL OR v = '' THEN
    RAISE EXCEPTION 'tenant context missing' USING ERRCODE = 'KT001';
  END IF;
  RETURN v::uuid;
END $$;

-- CreateEnum
CREATE TYPE "app"."tenant_status" AS ENUM ('active', 'suspended');

-- CreateTable (global: sem tenant_id; RLS sobre id abaixo)
CREATE TABLE "app"."tenants" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "status" "app"."tenant_status" NOT NULL DEFAULT 'active',
    "is_sandbox" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);

-- CreateTable (tenant-scoped)
CREATE TABLE "app"."tenant_settings" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT app.current_tenant_id(),
    "rate_limit_tenant_per_min" INTEGER,
    "rate_limit_token_per_min" INTEGER,
    "biometric_retention_grace_days" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "tenant_settings_pkey" PRIMARY KEY ("id"),
    -- OQ-13: carência de retenção biométrica entre 0 e 30 dias (data-models.md).
    CONSTRAINT "tenant_settings_biometric_retention_grace_days_check"
        CHECK ("biometric_retention_grace_days" BETWEEN 0 AND 30)
);

-- CreateIndex
CREATE UNIQUE INDEX "tenants_slug_key" ON "app"."tenants"("slug");

-- CreateIndex (1:1 com tenants; começa por tenant_id)
CREATE UNIQUE INDEX "tenant_settings_tenant_id_key" ON "app"."tenant_settings"("tenant_id");

-- AddForeignKey
ALTER TABLE "app"."tenant_settings" ADD CONSTRAINT "tenant_settings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- Privilégios (ADR-001 item 4; Adendo A3/A4). Concessões explícitas por tabela,
-- sem ALTER DEFAULT PRIVILEGES: tabela nova só fica acessível quando a migração
-- dela concede o acesso (junto com RLS e política, verificados pelo meta-teste).
-- pontocerto_ops: nenhum privilégio na 1.2 (Adendo A4; a 1.3a concede o mínimo).
-- ---------------------------------------------------------------------------
REVOKE ALL ON SCHEMA app FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO pontocerto_app, pontocerto_worker, pontocerto_auth;

REVOKE ALL ON FUNCTION app.current_tenant_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.current_tenant_id() TO pontocerto_app, pontocerto_worker;

-- tenants: leitura do próprio tenant (pontocerto_app/pontocerto_worker) e leitura irrestrita (pontocerto_auth).
-- Escrita de tenant é da CLI (1.3a).
GRANT SELECT ON app.tenants TO pontocerto_app, pontocerto_worker, pontocerto_auth;

-- tenant_settings: DML sujeito a RLS.
GRANT SELECT, INSERT, UPDATE, DELETE ON app.tenant_settings TO pontocerto_app, pontocerto_worker;

-- ---------------------------------------------------------------------------
-- RLS (ENABLE + FORCE) e políticas sempre restritas a papéis (TO ...): políticas
-- permissivas se combinam por OR, então nenhuma pode valer para PUBLIC.
-- (SELECT app.current_tenant_id()) em subconsulta => avaliada uma vez (initPlan).
-- ---------------------------------------------------------------------------
ALTER TABLE app.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.tenants FOR SELECT TO pontocerto_app, pontocerto_worker
  USING (id = (SELECT app.current_tenant_id()));
CREATE POLICY auth_read ON app.tenants FOR SELECT TO pontocerto_auth
  USING (true);

ALTER TABLE app.tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.tenant_settings TO pontocerto_app, pontocerto_worker
  USING (tenant_id = (SELECT app.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant_id()));

-- ---------------------------------------------------------------------------
-- Rollback (manual; o Prisma não executa "down"). Banco sem dados de cliente na 1.2.
-- Rodar como pontocerto_migrator e depois remover a linha da migração de _prisma_migrations:
--   DROP TABLE app.tenant_settings;
--   DROP TABLE app.tenants;
--   DROP TYPE app.tenant_status;
--   DROP FUNCTION app.current_tenant_id();
--   DROP SCHEMA app;
--   DELETE FROM public._prisma_migrations WHERE migration_name = '20261117120000_tenancy_base';
-- ---------------------------------------------------------------------------
