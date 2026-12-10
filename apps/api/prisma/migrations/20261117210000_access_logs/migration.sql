-- Story 1.4 — Log de acesso a dados de clientes (ADR-007 + Adendo A, L2/L3/L5/L6/L9).
-- Aplicada como pontocerto_migrator (dono dos objetos, BYPASSRLS) via `pnpm db:migrate`.
-- Pré-condição (ADR-001 Adendo A4): os papéis pontocerto_* existem. Esta migração não cria papel.
-- DDL base gerado por `prisma migrate diff` (tabela, índice, FK) e ajustado à mão:
-- PARTITION BY RANGE, CHECKs, RLS, políticas, privilégios, schema app_partitions, trigger de
-- imutabilidade e função de manutenção de partições — o Prisma não modela nada disso.
-- Revisão obrigatória do @data-engineer antes do gate do @architect (L10).

-- ---------------------------------------------------------------------------
-- Tabela particionada por mês em occurred_at (L2). A PK inclui a chave de partição.
-- Nunca recebe corpo, query string ou dado biométrico (ADR-007).
-- ---------------------------------------------------------------------------
CREATE TABLE "app"."access_logs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL DEFAULT app.current_tenant_id(),
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "request_id" TEXT NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "client_id" TEXT,
    "method" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" UUID,
    "action" TEXT NOT NULL,
    "status_code" SMALLINT NOT NULL,
    "ip" INET,
    "user_agent" TEXT,

    CONSTRAINT "access_logs_pkey" PRIMARY KEY ("occurred_at","id"),
    -- `platform` só para a CLI do time interno (L6); o JWT continua só com user | client.
    CONSTRAINT "access_logs_actor_type_check"
        CHECK ("actor_type" IN ('user', 'client', 'platform')),
    CONSTRAINT "access_logs_action_check"
        CHECK ("action" IN ('read', 'create', 'update', 'delete', 'export')),
    -- L5: user agent truncado em 256 caracteres e sem caracteres de controle.
    CONSTRAINT "access_logs_user_agent_check"
        CHECK ("user_agent" IS NULL
               OR (char_length("user_agent") <= 256 AND "user_agent" !~ '[[:cntrl:]]'))
) PARTITION BY RANGE ("occurred_at");

-- CreateIndex (tenant-scoped: começa por tenant_id; ordem natural da consulta, L7)
CREATE INDEX "access_logs_tenant_time_idx" ON "app"."access_logs"("tenant_id", "occurred_at" DESC);

-- AddForeignKey
ALTER TABLE "app"."access_logs" ADD CONSTRAINT "access_logs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "app"."tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- Imutabilidade (L9; mesma defesa prevista para punches, ADR-011): além do privilégio
-- (pontocerto_app sem UPDATE/DELETE/TRUNCATE), triggers que recusam qualquer alteração ou
-- exclusão também para o dono (pontocerto_migrator). A remoção por retenção é DROP de partição
-- (maintain_access_log_partitions) e não dispara trigger.
-- - por linha (BEFORE UPDATE OR DELETE): o PostgreSQL o clona para toda partição, inclusive
--   as criadas depois, cobrindo UPDATE/DELETE direto numa partição pelo dono;
-- - por comando (BEFORE UPDATE OR DELETE OR TRUNCATE) no pai: recusa também o comando que
--   não alcança nenhuma linha (ex.: UPDATE/DELETE com filtro de outro tenant). Trigger por
--   comando NÃO é clonado para partições: o TRUNCATE direto numa partição é recusado pelo
--   trigger access_logs_immutable_truncate (BEFORE TRUNCATE, por comando, mesma função),
--   que maintain_access_log_partitions cria em cada partição que cria ou encontra sem ele.
--   UPDATE/DELETE direto numa partição que não alcança nenhuma linha não é recusado (não
--   altera nada).
-- ---------------------------------------------------------------------------
CREATE FUNCTION app.reject_access_log_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'app.access_logs is append-only: % is not allowed', TG_OP;
END $$;

REVOKE ALL ON FUNCTION app.reject_access_log_mutation() FROM PUBLIC;

CREATE TRIGGER access_logs_immutable_row
  BEFORE UPDATE OR DELETE ON app.access_logs
  FOR EACH ROW EXECUTE FUNCTION app.reject_access_log_mutation();

CREATE TRIGGER access_logs_immutable_statement
  BEFORE UPDATE OR DELETE OR TRUNCATE ON app.access_logs
  FOR EACH STATEMENT EXECUTE FUNCTION app.reject_access_log_mutation();

-- ---------------------------------------------------------------------------
-- Privilégios (ADR-001 item 4; Adendo A4; ADR-007 L6/L9). Concessões explícitas, sem
-- ALTER DEFAULT PRIVILEGES.
-- - pontocerto_app: SELECT, INSERT (append-only por privilégio);
-- - pontocerto_ops: SELECT, INSERT para access-logs:query (consulta + registro `platform`);
-- - pontocerto_worker: nenhum (menor privilégio; a política tenant_isolation o nomeia só pelo
--   padrão verificado pelo meta-teste de catálogo).
-- ---------------------------------------------------------------------------
REVOKE ALL ON app.access_logs FROM PUBLIC;
GRANT SELECT, INSERT ON app.access_logs TO pontocerto_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app.access_logs FROM pontocerto_app;
GRANT SELECT, INSERT ON app.access_logs TO pontocerto_ops;
REVOKE UPDATE, DELETE, TRUNCATE ON app.access_logs FROM pontocerto_ops;
REVOKE ALL ON app.access_logs FROM pontocerto_worker;

-- ---------------------------------------------------------------------------
-- RLS (ENABLE + FORCE) e políticas sempre restritas a papéis (TO ...).
-- ops_query (L6): pontocerto_ops lê o tenant do contexto (set_config de
-- OpsPrismaService.provisioningTx/enterTenant) e só insere o registro `platform` nele.
-- ---------------------------------------------------------------------------
ALTER TABLE app.access_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.access_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.access_logs TO pontocerto_app, pontocerto_worker
  USING (tenant_id = (SELECT app.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant_id()));
CREATE POLICY ops_query ON app.access_logs TO pontocerto_ops
  USING (tenant_id = (SELECT app.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant_id()) AND actor_type = 'platform');

-- ---------------------------------------------------------------------------
-- Partições (L2): schema próprio, sem USAGE para nenhum papel de runtime e sem GRANT em
-- partição, nunca — pontocerto_app/pontocerto_ops só alcançam os dados pelo pai, onde valem RLS e
-- políticas. Sem partição DEFAULT: partição ausente faz o INSERT falhar (falha fechada, L3).
-- ---------------------------------------------------------------------------
CREATE SCHEMA app_partitions;
REVOKE ALL ON SCHEMA app_partitions FROM PUBLIC;

-- Cria as partições mensais UTC [1º dia 00:00, 1º dia do mês seguinte) do mês de p_today
-- até p_months_ahead meses à frente (app_partitions.access_logs_pAAAAMM) e remove (DROP,
-- sem arquivamento) as partições cujo limite superior seja <= início do mês de p_today
-- menos p_retention_months meses: cada registro fica no mínimo 12 meses completos e no
-- máximo ~13 (OQ-11/OQ-32). Toda partição mantida recebe o trigger por comando
-- access_logs_immutable_truncate (BEFORE TRUNCATE; o PostgreSQL não clona trigger por comando
-- do pai), inclusive as que já existiam sem ele. O DROP da retenção não dispara trigger.
-- Idempotente; serializada por advisory lock. Dona pontocerto_migrator,
-- não SECURITY DEFINER, EXECUTE só do dono. Chamada pela migração, por `pnpm db:partitions`
-- (prisma/maintenance/access-log-partitions.sql) e pelos testes (p_today controlado).
CREATE FUNCTION app.maintain_access_log_partitions(
  p_today date,
  p_retention_months integer,
  p_months_ahead integer
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_month  date;
  v_cutoff date;
  v_start  date;
  v_name   text;
  r        record;
BEGIN
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'p_today is required';
  END IF;
  -- Piso do Marco Civil citado na OQ-11 (>= 6 meses).
  IF p_retention_months IS NULL OR p_retention_months < 6 THEN
    RAISE EXCEPTION 'p_retention_months must be >= 6 (got %)', p_retention_months;
  END IF;
  IF p_months_ahead IS NULL OR p_months_ahead < 1 THEN
    RAISE EXCEPTION 'p_months_ahead must be >= 1 (got %)', p_months_ahead;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('app.maintain_access_log_partitions'));

  v_month := date_trunc('month', p_today::timestamp)::date;

  FOR i IN 0..p_months_ahead LOOP
    v_start := (v_month + make_interval(months => i))::date;
    v_name := 'access_logs_p' || to_char(v_start, 'YYYYMM');
    IF to_regclass(format('app_partitions.%I', v_name)) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE app_partitions.%I PARTITION OF app.access_logs FOR VALUES FROM (%L) TO (%L)',
        v_name,
        to_char(v_start, 'YYYY-MM-DD') || ' 00:00:00+00',
        to_char((v_start + interval '1 month')::date, 'YYYY-MM-DD') || ' 00:00:00+00'
      );
    END IF;
  END LOOP;

  v_cutoff := (v_month - make_interval(months => p_retention_months))::date;
  FOR r IN
    SELECT c.oid AS relid, c.relname
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE i.inhparent = 'app.access_logs'::regclass
       AND n.nspname = 'app_partitions'
       AND c.relname ~ '^access_logs_p[0-9]{6}$'
  LOOP
    v_start := to_date(substring(r.relname FROM 14), 'YYYYMM');
    IF (v_start + interval '1 month')::date <= v_cutoff THEN
      EXECUTE format('DROP TABLE app_partitions.%I', r.relname);
    ELSIF NOT EXISTS (
      SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = r.relid AND t.tgname = 'access_logs_immutable_truncate'
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER access_logs_immutable_truncate BEFORE TRUNCATE ON app_partitions.%I '
        'FOR EACH STATEMENT EXECUTE FUNCTION app.reject_access_log_mutation()',
        r.relname
      );
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION app.maintain_access_log_partitions(date, integer, integer) FROM PUBLIC;

-- Todo banco recém-migrado já tem o mês corrente + 3 (L2).
SELECT app.maintain_access_log_partitions((now() AT TIME ZONE 'UTC')::date, 12, 3);

-- ---------------------------------------------------------------------------
-- Rollback (manual; o Prisma não executa "down"). APAGA A TRILHA DE AUDITORIA: só com
-- aprovação explícita do responsável técnico. Rodar como pontocerto_migrator e depois remover a
-- linha da migração de _prisma_migrations:
--   DROP TABLE app.access_logs;            -- remove também as partições em app_partitions
--   DROP FUNCTION app.maintain_access_log_partitions(date, integer, integer);
--   DROP FUNCTION app.reject_access_log_mutation();
--   DROP SCHEMA app_partitions;
--   DELETE FROM public._prisma_migrations WHERE migration_name = '20261117210000_access_logs';
-- (Os privilégios e as políticas caem junto com a tabela.)
-- ---------------------------------------------------------------------------
