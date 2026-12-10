-- Story 1.3a — Schema auth (servidor de autorização) e privilégios de pontocerto_auth/pontocerto_ops.
-- ADR-002 + Adendo A (D1, D3, D4, D10, D11); ADR-001 itens 4 e 6, Adendo A4/A10.
-- Aplicada como pontocerto_migrator (dono dos objetos) via `pnpm db:migrate`.
-- Pré-condição (Adendo A4): os papéis pontocerto_* existem (infra: docker/postgres/init/01-roles.sql
-- localmente e no Testcontainers; AWS na 1.15/1.19a). Esta migração não cria papel nem senha.
-- Partes geradas pelo Prisma (schema, enums, tabelas, índices, FKs) + SQL escrito à mão
-- (CHECKs, privilégios e políticas TO pontocerto_ops), que o Prisma não modela.
-- REVISÃO OBRIGATÓRIA do @data-engineer antes do gate do @architect (ADR-002 Adendo A, D12).
--
-- O schema auth é GLOBAL (ADR-001 item 6; Adendo A D3): sem tenant_id com RLS; o isolamento
-- é por privilégio. A coluna tenant_id dos models auth é o campo Prisma `ownerTenantId`.

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "auth";

-- CreateEnum
CREATE TYPE "auth"."user_account_role" AS ENUM ('tenant_admin');

-- CreateEnum
CREATE TYPE "auth"."user_account_status" AS ENUM ('invited', 'active', 'disabled');

-- CreateEnum
CREATE TYPE "auth"."oauth_client_kind" AS ENUM ('public', 'confidential');

-- CreateEnum
CREATE TYPE "auth"."oauth_client_status" AS ENUM ('active', 'disabled');

-- CreateTable
CREATE TABLE "auth"."user_accounts" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT,
    "role" "auth"."user_account_role" NOT NULL DEFAULT 'tenant_admin',
    "status" "auth"."user_account_status" NOT NULL DEFAULT 'invited',
    "password_setup_token_hash" TEXT,
    "password_setup_expires_at" TIMESTAMPTZ(3),
    "last_login_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."oauth_clients" (
    "id" UUID NOT NULL,
    "client_id" TEXT NOT NULL,
    "tenant_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "auth"."oauth_client_kind" NOT NULL,
    "secret_hash" TEXT,
    "grant_types" TEXT[],
    "scopes" TEXT[],
    "redirect_uris" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "auth"."oauth_client_status" NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth"."oidc_payloads" (
    "kind" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "grant_id" TEXT,
    "user_code" TEXT,
    "uid" TEXT,
    "expires_at" TIMESTAMPTZ(3),
    "consumed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oidc_payloads_pkey" PRIMARY KEY ("kind","id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_accounts_email_key" ON "auth"."user_accounts"("email");

-- CreateIndex
CREATE UNIQUE INDEX "user_accounts_password_setup_token_hash_key" ON "auth"."user_accounts"("password_setup_token_hash");

-- CreateIndex
CREATE INDEX "user_accounts_tenant_id_idx" ON "auth"."user_accounts"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_clients_client_id_key" ON "auth"."oauth_clients"("client_id");

-- CreateIndex
CREATE INDEX "oauth_clients_tenant_id_idx" ON "auth"."oauth_clients"("tenant_id");

-- CreateIndex
CREATE INDEX "oidc_payloads_grant_id_idx" ON "auth"."oidc_payloads"("grant_id");

-- CreateIndex
CREATE INDEX "oidc_payloads_user_code_idx" ON "auth"."oidc_payloads"("user_code");

-- CreateIndex
CREATE INDEX "oidc_payloads_uid_idx" ON "auth"."oidc_payloads"("uid");

-- CreateIndex
CREATE INDEX "oidc_payloads_expires_at_idx" ON "auth"."oidc_payloads"("expires_at");

-- AddForeignKey
ALTER TABLE "auth"."user_accounts" ADD CONSTRAINT "user_accounts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "auth"."oauth_clients" ADD CONSTRAINT "oauth_clients_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- ---------------------------------------------------------------------------
-- Integridade (escrito à mão; o Prisma não modela CHECK). Listas de escalares do Prisma
-- viram TEXT[] anulável no DDL gerado; o NOT NULL fica em CHECK para não gerar drift.
-- ---------------------------------------------------------------------------
ALTER TABLE "auth"."oauth_clients"
  ADD CONSTRAINT "oauth_clients_lists_not_null_check"
    CHECK ("grant_types" IS NOT NULL AND "scopes" IS NOT NULL AND "redirect_uris" IS NOT NULL),
  -- D1: cliente confidencial sempre tem hash de segredo (nunca o segredo nem cifra).
  ADD CONSTRAINT "oauth_clients_confidential_secret_check"
    CHECK ("kind" <> 'confidential' OR "secret_hash" IS NOT NULL),
  ADD CONSTRAINT "oauth_clients_secret_hash_format_check"
    CHECK ("secret_hash" IS NULL OR "secret_hash" LIKE 'scrypt$%');

-- D10: hash e validade do link de definição de senha andam juntos.
ALTER TABLE "auth"."user_accounts"
  ADD CONSTRAINT "user_accounts_password_setup_pair_check"
    CHECK (("password_setup_token_hash" IS NULL) = ("password_setup_expires_at" IS NULL));

-- ---------------------------------------------------------------------------
-- Privilégios (ADR-002 Adendo A, D4). Concessões explícitas por tabela, sem
-- ALTER DEFAULT PRIVILEGES (mesma regra da 1.2).
-- ---------------------------------------------------------------------------

-- Ninguém além dos papéis listados abaixo enxerga o schema auth.
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM PUBLIC;
-- pontocerto_app e pontocerto_worker: nenhum privilégio no schema auth (ADR-001 item 4). Explícito.
REVOKE ALL ON SCHEMA auth FROM pontocerto_app, pontocerto_worker;
REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM pontocerto_app, pontocerto_worker;

-- pontocerto_auth (1.3a): leitura de contas e clientes; DML só no armazenamento do provider.
-- Mantém SELECT em app.tenants (política auth_read, migração 20261117120000) para o
-- adapter recusar cliente de tenant suspenso (D7). A 1.3b acrescenta UPDATE em
-- auth.user_accounts (senha, último login).
GRANT USAGE ON SCHEMA auth TO pontocerto_auth;
GRANT SELECT ON auth.user_accounts, auth.oauth_clients TO pontocerto_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.oidc_payloads TO pontocerto_auth;

-- pontocerto_ops (CLI de provisionamento: tenant:create, client:create). Sem BYPASSRLS, sem
-- UPDATE/DELETE e sem acesso a auth.oidc_payloads. SELECT existe porque o Prisma grava
-- com INSERT ... RETURNING e a CLI checa duplicidade/existência.
GRANT USAGE ON SCHEMA app, auth TO pontocerto_ops;
GRANT EXECUTE ON FUNCTION app.current_tenant_id() TO pontocerto_ops;

GRANT SELECT, INSERT ON app.tenants TO pontocerto_ops;
CREATE POLICY ops_provision_read ON app.tenants FOR SELECT TO pontocerto_ops USING (true);
CREATE POLICY ops_provision_insert ON app.tenants FOR INSERT TO pontocerto_ops WITH CHECK (true);

-- tenant_settings é tenant-scoped: pontocerto_ops só lê/insere no tenant do contexto
-- (set_config feito por OpsPrismaService.provisioningTx; D4).
GRANT SELECT, INSERT ON app.tenant_settings TO pontocerto_ops;
CREATE POLICY ops_provision ON app.tenant_settings TO pontocerto_ops
  USING (tenant_id = (SELECT app.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant_id()));

GRANT SELECT, INSERT ON auth.user_accounts, auth.oauth_clients TO pontocerto_ops;

-- ---------------------------------------------------------------------------
-- Rollback (manual; o Prisma não executa "down"). Rodar como pontocerto_migrator e depois
-- remover a linha da migração de _prisma_migrations. Apaga contas e clientes OAuth.
--   DROP POLICY ops_provision ON app.tenant_settings;
--   DROP POLICY ops_provision_insert ON app.tenants;
--   DROP POLICY ops_provision_read ON app.tenants;
--   REVOKE ALL ON app.tenant_settings, app.tenants FROM pontocerto_ops;
--   REVOKE EXECUTE ON FUNCTION app.current_tenant_id() FROM pontocerto_ops;
--   REVOKE USAGE ON SCHEMA app FROM pontocerto_ops;
--   DROP TABLE auth.oidc_payloads;
--   DROP TABLE auth.oauth_clients;
--   DROP TABLE auth.user_accounts;
--   DROP TYPE auth.oauth_client_status;
--   DROP TYPE auth.oauth_client_kind;
--   DROP TYPE auth.user_account_status;
--   DROP TYPE auth.user_account_role;
--   DROP SCHEMA auth;
--   DELETE FROM public._prisma_migrations
--    WHERE migration_name = '20261117180000_auth_schema_and_ops_grants';
-- ---------------------------------------------------------------------------
