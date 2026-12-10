-- Story 1.5 — Override de rate limit por tenant (ADR-003 Adendo A, T7; OQ-34).
-- Revisão obrigatória do @data-engineer antes do gate do @architect (mesma regra de D12/L10).
--
-- O Prisma não modela privilégios nem CHECK: nada aqui muda o schema Prisma
-- (`prisma migrate diff` continua sem diferença).

-- Integridade: override NULL (= default do ambiente) ou inteiro de 1 a 100 000, a mesma faixa
-- validada pela API (RATE_LIMIT_*_PER_MIN) e pela CLI tenant:set-rate-limit. As linhas
-- existentes têm NULL (nada as preenchia antes da 1.5), então a validação não falha.
ALTER TABLE "app"."tenant_settings"
    ADD CONSTRAINT "tenant_settings_rate_limit_tenant_per_min_check"
        CHECK ("rate_limit_tenant_per_min" IS NULL
               OR "rate_limit_tenant_per_min" BETWEEN 1 AND 100000),
    ADD CONSTRAINT "tenant_settings_rate_limit_token_per_min_check"
        CHECK ("rate_limit_token_per_min" IS NULL
               OR "rate_limit_token_per_min" BETWEEN 1 AND 100000);

-- pontocerto_ops (CLI tenant:set-rate-limit): UPDATE **por coluna**, só nas duas colunas de limite.
-- pontocerto_ops continua sem alterar id, tenant_id e biometric_retention_grace_days, e o privilégio
-- de tabela segue SELECT, INSERT (privilégio de coluna não aparece em has_table_privilege).
-- Nenhuma política nova: ops_provision (migração 20261117180000, sem FOR, logo para todos os
-- comandos, USING/WITH CHECK pelo tenant do contexto) já cobre o UPDATE; o WHERE do UPDATE
-- usa o SELECT que pontocerto_ops já tem.
GRANT UPDATE ("rate_limit_tenant_per_min", "rate_limit_token_per_min")
    ON "app"."tenant_settings" TO pontocerto_ops;

-- ---------------------------------------------------------------------------
-- Rollback (manual; o Prisma não executa "down"). Rodar como pontocerto_migrator e depois remover a
-- linha da migração de _prisma_migrations. Os overrides gravados continuam nas colunas.
--   REVOKE UPDATE ("rate_limit_tenant_per_min", "rate_limit_token_per_min")
--       ON "app"."tenant_settings" FROM pontocerto_ops;
--   ALTER TABLE "app"."tenant_settings"
--       DROP CONSTRAINT "tenant_settings_rate_limit_token_per_min_check",
--       DROP CONSTRAINT "tenant_settings_rate_limit_tenant_per_min_check";
