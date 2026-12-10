-- Manutenção das partições de app.access_logs (Story 1.4; ADR-007 Adendo A, L2).
-- Executado por `pnpm --filter @ponto-certo/api db:partitions` (prisma db execute, datasource
-- pontocerto_migrator) em todo `db:migrate`, em todo deploy e diariamente em AWS (1.15).
-- Retenção de 12 meses (OQ-11/OQ-32) e horizonte de 3 meses: parâmetros de conformidade,
-- mudam só por PR revisado (não por variável de ambiente).
-- A função também garante, em toda partição mantida, o trigger por comando
-- access_logs_immutable_truncate (BEFORE TRUNCATE), que o PostgreSQL não clona do pai.
SELECT app.maintain_access_log_partitions((now() AT TIME ZONE 'UTC')::date, 12, 3);
