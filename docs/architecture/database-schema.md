# Esquema do Banco de Dados


> Fonte normativa: `apps/api/prisma/schema/*.prisma` + migrações SQL em `apps/api/prisma/migrations/`. RLS, políticas, papéis, triggers e particionamento são escritos em SQL dentro das migrações (o Prisma não os modela). Schemas PostgreSQL: `app` (dados do produto) e `auth` (servidor de autorização).

```sql
-- Função de contexto (falha fechada)
CREATE FUNCTION app.current_tenant_id() RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
DECLARE v text := current_setting('app.tenant_id', true);
BEGIN
  IF v IS NULL OR v = '' THEN
    RAISE EXCEPTION 'tenant context missing' USING ERRCODE = 'KT001';
  END IF;
  RETURN v::uuid;
END $$;

CREATE TABLE app.units (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL DEFAULT app.current_tenant_id() REFERENCES app.tenants(id),
  name          text NOT NULL,
  external_id   text,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  inactivated_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, external_id)
);

CREATE TABLE app.employees (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL DEFAULT app.current_tenant_id(),
  unit_id          uuid NOT NULL,
  full_name        text NOT NULL,
  external_id      text,
  admission_date   date,
  termination_date date,
  termination_recorded_at timestamptz,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  inactivated_at   timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (char_length(full_name) BETWEEN 1 AND 200),
  CHECK (external_id IS NULL OR char_length(external_id) BETWEEN 1 AND 100),
  CHECK ((status = 'inactive') = (inactivated_at IS NOT NULL)),
  CHECK ((termination_date IS NULL) = (termination_recorded_at IS NULL)),
  CHECK (termination_date IS NULL OR admission_date IS NULL OR termination_date >= admission_date),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, external_id),
  FOREIGN KEY (tenant_id, unit_id) REFERENCES app.units (tenant_id, id)
);
CREATE INDEX employees_retention_idx ON app.employees (tenant_id, termination_date)
  WHERE termination_date IS NOT NULL;

CREATE TABLE app.punches (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL DEFAULT app.current_tenant_id(),
  employee_id  uuid NOT NULL,
  occurred_at  timestamptz NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  source       text NOT NULL DEFAULT 'api' CHECK (source IN ('api')),
  external_id  text CHECK (external_id IS NULL OR char_length(external_id) BETWEEN 1 AND 100),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, external_id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES app.employees (tenant_id, id)
);
CREATE INDEX punches_employee_time_idx ON app.punches (tenant_id, employee_id, occurred_at);

-- Função genérica de imutabilidade (1.8; access_logs mantém a sua da 1.4)
CREATE FUNCTION app.raise_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is immutable: % is not allowed', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, TG_OP;
END $$;
REVOKE ALL ON FUNCTION app.raise_immutable() FROM PUBLIC;
CREATE TRIGGER punches_immutable BEFORE UPDATE OR DELETE ON app.punches
  FOR EACH ROW EXECUTE FUNCTION app.raise_immutable();
CREATE TRIGGER punches_immutable_statement BEFORE UPDATE OR DELETE OR TRUNCATE ON app.punches
  FOR EACH STATEMENT EXECUTE FUNCTION app.raise_immutable();

CREATE TABLE app.domain_events (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL DEFAULT app.current_tenant_id() REFERENCES app.tenants(id),
  type         text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND char_length(type) <= 100),
  payload      jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at  timestamptz NOT NULL,
  UNIQUE (tenant_id, id)
);

CREATE TABLE app.biometric_templates (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL DEFAULT app.current_tenant_id(),
  employee_id    uuid NOT NULL,
  format         text NOT NULL,
  ciphertext     bytea NOT NULL,
  iv             bytea NOT NULL,
  auth_tag       bytea NOT NULL,
  encrypted_dek  bytea NOT NULL,
  kms_key_id     text NOT NULL,
  enc_version    smallint NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, employee_id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES app.employees (tenant_id, id)
);

CREATE TABLE app.webhook_endpoints (
  id                   uuid PRIMARY KEY,
  tenant_id            uuid NOT NULL DEFAULT app.current_tenant_id() REFERENCES app.tenants(id),
  url                  text NOT NULL CHECK (char_length(url) BETWEEN 1 AND 2048),
  event_types          text[] NOT NULL CHECK (cardinality(event_types) >= 1),
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  secret_ciphertext    bytea NOT NULL,
  secret_iv            bytea NOT NULL,
  secret_auth_tag      bytea NOT NULL,
  secret_encrypted_dek bytea NOT NULL,
  secret_kms_key_id    text NOT NULL,
  secret_enc_version   smallint NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE app.webhook_deliveries (
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL DEFAULT app.current_tenant_id(),
  event_id        uuid NOT NULL,
  endpoint_id     uuid NOT NULL,
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','in_flight','retrying','succeeded','failed')),
  locked_until    timestamptz,
  attempt         int  NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 9),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  first_attempt_at timestamptz,
  last_attempt_at timestamptz,
  last_status_code int,
  last_error      text CHECK (last_error IS NULL OR last_error IN ('timeout','connection_failed','dns_failed',
                  'blocked_target','tls_error','non_2xx','endpoint_disabled','internal_error')),
  last_latency_ms int,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'in_flight') = (locked_until IS NOT NULL)),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, event_id, endpoint_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES app.domain_events (tenant_id, id),
  FOREIGN KEY (tenant_id, endpoint_id) REFERENCES app.webhook_endpoints (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX webhook_deliveries_endpoint_idx ON app.webhook_deliveries (tenant_id, endpoint_id, id);
CREATE INDEX webhook_deliveries_due_idx ON app.webhook_deliveries (next_attempt_at)
  WHERE status IN ('pending','retrying','in_flight');

CREATE TABLE app.access_logs (
  id            uuid NOT NULL,
  tenant_id     uuid NOT NULL DEFAULT app.current_tenant_id(),
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  request_id    text NOT NULL,
  actor_type    text NOT NULL,
  actor_id      text NOT NULL,
  client_id     text,
  method        text NOT NULL,
  route         text NOT NULL,
  resource_type text NOT NULL,
  resource_id   uuid,
  action        text NOT NULL,
  status_code   smallint NOT NULL,
  ip            inet,
  user_agent    text,
  PRIMARY KEY (occurred_at, id)
) PARTITION BY RANGE (occurred_at);
CREATE INDEX access_logs_tenant_time_idx ON app.access_logs (tenant_id, occurred_at DESC);

-- Para CADA tabela com tenant_id (padrão obrigatório nas migrações):
ALTER TABLE app.units ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.units FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.units TO pontocerto_app, pontocerto_worker
  USING (tenant_id = (SELECT app.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant_id()));

-- Exceção controlada: único caminho entre tenants (worker de webhooks)
CREATE FUNCTION app.claim_due_webhook_deliveries(batch int)
RETURNS TABLE (delivery_id uuid, tenant_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = app, pg_temp AS $$
  UPDATE app.webhook_deliveries d
     SET status = 'in_flight', locked_until = now() + interval '2 minutes'
   WHERE d.id IN (
     SELECT id FROM app.webhook_deliveries
      WHERE (status IN ('pending','retrying') AND next_attempt_at <= now())
         OR (status = 'in_flight' AND locked_until < now())
      ORDER BY next_attempt_at
      LIMIT batch
      FOR UPDATE SKIP LOCKED)
  RETURNING d.id, d.tenant_id
$$;  -- dona: pontocerto_migrator (BYPASSRLS)
REVOKE ALL ON FUNCTION app.claim_due_webhook_deliveries(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.claim_due_webhook_deliveries(int) TO pontocerto_worker;

-- Append-only por privilégio
REVOKE UPDATE, DELETE ON app.punches, app.access_logs, app.legal_basis_records FROM pontocerto_app;
```

Notas:

- `(SELECT app.current_tenant_id())` em subconsulta faz o planner avaliar a função uma vez por consulta (*initPlan*), não por linha.
- Todo índice de tabela tenant-scoped começa por `tenant_id` (exceto o índice de fila do worker).
- `app.access_logs` (1.4): `occurred_at` `timestamptz(3)`, CHECKs de `actor_type`/`action`/`user_agent` (≤ 256), FK para `app.tenants`, partições mensais no schema `app_partitions` (nenhum privilégio para papéis de runtime) mantidas por `app.maintain_access_log_partitions` (`pnpm db:partitions`, como `pontocerto_migrator`), trigger de imutabilidade, `pontocerto_app` só `SELECT, INSERT`, `pontocerto_worker` sem privilégio e política `ops_query TO pontocerto_ops`: ADR-007, Adendo A (L2, L6, L9).
- `app.units` (1.6): datas `timestamptz(3)` gravadas pelo `Clock`; CHECKs de tamanho de `name` (1–200) e `external_id` (1–100) e de coerência `(status = 'inactive') = (inactivated_at IS NOT NULL)`; constraint `units_tenant_id_external_id_key` nomeada no schema Prisma; `pontocerto_app` com `SELECT, INSERT` e `UPDATE` só nas colunas `name, external_id, status, inactivated_at, updated_at`, sem `DELETE`; nenhum privilégio para `pontocerto_worker`/`pontocerto_ops`; o índice de `UNIQUE (tenant_id, id)` serve a listagem por keyset: ADR-013, C1, C3, C7, C8.
- `app.employees` (1.7): instantes `timestamptz(3)` gravados pelo `Clock`; `admission_date`/`termination_date` `date` (contrato `YYYY-MM-DD`, mapper UTC); CHECKs nomeados `employees_status_check`, `employees_full_name_length_check`, `employees_external_id_length_check`, `employees_inactivation_check`, `employees_termination_recorded_check` e `employees_dates_order_check`; constraints `employees_tenant_id_id_key`, `employees_tenant_id_external_id_key` e FK `employees_tenant_id_unit_id_fkey` nomeadas no schema Prisma; `termination_recorded_at` = instante do registro do desligamento (salvaguarda do job de retenção da 1.13); `pontocerto_app` com `SELECT, INSERT` e `UPDATE` só em `unit_id, full_name, external_id, admission_date, termination_date, termination_recorded_at, status, inactivated_at, updated_at`, sem `DELETE`; nenhum privilégio para `pontocerto_worker`/`pontocerto_ops` até a 1.13; único índice próprio é o parcial `employees_retention_idx`: ADR-013, C7, C8 e Adendo A (E1, E2, E9).
- `app.punches` (1.8): instantes `timestamptz(3)`, `recorded_at` gravado pelo `Clock`; CHECKs nomeados `punches_source_check` e `punches_external_id_length_check`; constraints `punches_tenant_id_id_key`, `punches_tenant_id_external_id_key` e FK `punches_tenant_id_employee_id_fkey`; `pontocerto_app` só `SELECT, INSERT`; triggers por linha e por comando (inclui `TRUNCATE`) com `app.raise_immutable()`; sem particionamento no M1 (a chave de partição teria de entrar nas `UNIQUE`); nenhum privilégio para `pontocerto_worker`/`pontocerto_ops`: ADR-011 e ADR-013, Adendo B (P2, P3).
- `app.domain_events` (1.8): outbox; `occurred_at` `timestamptz(3)` = instante do evento no Ponto Certo; CHECKs `domain_events_type_check` (forma e tamanho, sem lista de tipos) e `domain_events_payload_check`; `UNIQUE (tenant_id, id)` (`domain_events_tenant_id_id_key`) como alvo de `webhook_deliveries`; `pontocerto_app` só `SELECT, INSERT`, sem trigger (cópia derivada; ciclo de vida na 1.9); nada para `pontocerto_worker` até a 1.9: ADR-013, Adendo B (P1, P8).
- `app.webhook_endpoints` / `app.webhook_deliveries` (1.9): instantes `timestamptz(3)` pelo `Clock`; CHECKs nomeados (`*_status_check`, `webhook_endpoints_url_length_check`, `webhook_endpoints_event_types_check` com a forma de `domain_events_type_check`, `webhook_deliveries_attempt_check`, `webhook_deliveries_last_error_check`, `webhook_deliveries_lease_check`); `pontocerto_app` em endpoints com `INSERT`, `DELETE`, `UPDATE (url, event_types, status, updated_at)` e `SELECT` sem as colunas de envelope; `pontocerto_worker` com `SELECT` das colunas que entrega e do envelope; em entregas, `pontocerto_app` `SELECT, INSERT` e `pontocerto_worker` `SELECT` + `UPDATE` só nas colunas de estado; `pontocerto_worker` com `SELECT` em `domain_events`; cascata do endpoint para as entregas (ação referencial roda como dono, sem RLS); `app.webhook_queue_stats()` (`SECURITY DEFINER`, só agregados, `EXECUTE` a `pontocerto_worker`) e `app.purge_webhook_data(p_now, p_retention_days, p_batch)` (dona `pontocerto_migrator`, `pnpm db:purge-webhooks`, 30 dias): ADR-013, Adendo C (W2, W3, W9, W11).
- `app.tenant_settings` (1.5): `CHECK` de `rate_limit_tenant_per_min`/`rate_limit_token_per_min` (`NULL` ou 1–100 000) e `GRANT UPDATE (rate_limit_tenant_per_min, rate_limit_token_per_min) ON app.tenant_settings TO pontocerto_ops` (por coluna; a política `ops_provision` já cobre o `UPDATE`) para `tenant:set-rate-limit`: ADR-003, Adendo A, T7. Pendência: `pontocerto_app`/`pontocerto_worker` ainda têm `UPDATE` (e `INSERT`/`DELETE`) de tabela desde a 1.2; passa a `UPDATE` por coluna, sem `rate_limit_*`, antes do primeiro escritor por `/v1` ou pelo job (no mais tardar na 1.13), com o meta-teste fixando a lista (T7, LOW-1 do @data-engineer).
- Migrações seguem *expand/contract*: nunca remover/renomear coluna no mesmo deploy que deixa de usá-la (rollback de deploy da 1.16 precisa de schema compatível com a versão anterior).
- `app.tenants`: RLS `ENABLE` + `FORCE`, política `tenant_isolation FOR SELECT TO pontocerto_app, pontocerto_worker USING (id = (SELECT app.current_tenant_id()))` e `auth_read FOR SELECT TO pontocerto_auth USING (true)` (ADR-001, Adendo A3). Papéis vêm da infra; `GRANT`/`REVOKE`, RLS, políticas e funções vêm das migrações (Adendo A4).
- As demais tabelas (`tenants`, `tenant_settings`, `consent_term_versions`, `legal_basis_records`, `biometric_deletion_events`, `webhook_endpoints`, `domain_events`, `data_export_requests` e o schema `auth`) seguem o mesmo padrão; o detalhamento final é da Story 1.2 em diante, com @data-engineer como executor/gate conforme o quadro do épico.
