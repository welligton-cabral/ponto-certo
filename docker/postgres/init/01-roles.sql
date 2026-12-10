-- Papéis do banco local (ADR-001). Executado uma única vez, na criação do volume.
-- Senhas: valores locais de desenvolvimento (iguais a .env.example), nunca usados em AWS.
-- Privilégios de schema/tabela, RLS e app.current_tenant_id() chegam com a Story 1.2.
-- Nenhuma extensão é criada (Resolução G3: ids UUIDv7 são gerados pelo Prisma).

CREATE ROLE pontocerto_migrator LOGIN BYPASSRLS PASSWORD 'pontocerto_migrator_local_dev';
CREATE ROLE pontocerto_app LOGIN PASSWORD 'pontocerto_app_local_dev';
CREATE ROLE pontocerto_auth LOGIN PASSWORD 'pontocerto_auth_local_dev';
CREATE ROLE pontocerto_worker LOGIN PASSWORD 'pontocerto_worker_local_dev';
CREATE ROLE pontocerto_ops LOGIN PASSWORD 'pontocerto_ops_local_dev';

-- pontocerto_migrator é o dono do banco e dos objetos (DDL das migrações).
ALTER DATABASE pontocerto OWNER TO pontocerto_migrator;
