import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createIsolationHarness, type IsolationHarness } from '../setup/isolation-harness.js';
import { GLOBAL_TABLES, isGlobalTable } from './global-tables.js';

/**
 * Meta-teste de catálogo (Story 1.2 AC1; ADR-001): toda tabela de dados de cliente
 * nasce com `tenant_id NOT NULL`, RLS ENABLE + FORCE e política `tenant_isolation`
 * restrita a papéis; papéis sem BYPASSRLS/superuser fora de `pontocerto_migrator`.
 *
 * Partições (Story 1.4; ADR-007 Adendo A, L9): tabelas com `relispartition` saem da
 * verificação principal (o pai particionado, `relkind = 'p'`, continua coberto) e ganham
 * verificação própria — schema `app_partitions`, sem privilégio de runtime.
 */

interface TableRow {
  schema: string;
  table: string;
  rls: boolean;
  forceRls: boolean;
  tenantIdNotNull: boolean | null;
  isPartition: boolean;
  parent: string | null;
}

interface PolicyRow {
  schema: string;
  table: string;
  policy: string;
  command: string;
  roles: string[];
  usingExpr: string | null;
  checkExpr: string | null;
}

const APP_ROLES = ['pontocerto_app', 'pontocerto_worker'];

let h: IsolationHarness;
let tables: TableRow[];
let policies: PolicyRow[];

beforeAll(async () => {
  h = await createIsolationHarness();
  tables = await h.migrator.$queryRaw<TableRow[]>`
    SELECT n.nspname AS schema,
           c.relname AS "table",
           c.relrowsecurity AS rls,
           c.relforcerowsecurity AS "forceRls",
           (SELECT a.attnotnull FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
           ) AS "tenantIdNotNull",
           c.relispartition AS "isPartition",
           (SELECT pn.nspname || '.' || pc.relname
              FROM pg_inherits i
              JOIN pg_class pc ON pc.oid = i.inhparent
              JOIN pg_namespace pn ON pn.oid = pc.relnamespace
             WHERE i.inhrelid = c.oid) AS parent
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND n.nspname NOT LIKE 'pg\\_%'
     ORDER BY 1, 2`;
  policies = await h.migrator.$queryRaw<PolicyRow[]>`
    SELECT schemaname AS schema,
           tablename AS "table",
           policyname AS policy,
           cmd AS command,
           roles::text[] AS roles,
           qual AS "usingExpr",
           with_check AS "checkExpr"
      FROM pg_policies
     ORDER BY 1, 2, 3`;
});

afterAll(async () => {
  await h?.close();
});

const policiesOf = (schema: string, table: string): PolicyRow[] =>
  policies.filter((p) => p.schema === schema && p.table === table);

describe('catálogo: tabelas de dados de cliente', () => {
  it('o schema app existe e tem ao menos uma tabela tenant-scoped', () => {
    expect(tables.some((t) => t.schema === 'app' && !isGlobalTable(t.schema, t.table))).toBe(true);
  });

  it('toda tabela fora da lista global tem tenant_id NOT NULL, RLS ENABLE + FORCE e tenant_isolation', () => {
    const problems: string[] = [];
    for (const t of tables.filter(
      (row) => !row.isPartition && !isGlobalTable(row.schema, row.table),
    )) {
      const name = `${t.schema}.${t.table}`;
      if (t.tenantIdNotNull !== true) problems.push(`${name}: sem tenant_id NOT NULL`);
      if (!t.rls) problems.push(`${name}: RLS não habilitada`);
      if (!t.forceRls) problems.push(`${name}: RLS sem FORCE`);
      const policy = policiesOf(t.schema, t.table).find((p) => p.policy === 'tenant_isolation');
      if (policy === undefined) {
        problems.push(`${name}: sem política tenant_isolation`);
        continue;
      }
      if (policy.command !== 'ALL') problems.push(`${name}: tenant_isolation deve ser FOR ALL`);
      if ([...policy.roles].sort().join(',') !== APP_ROLES.join(',')) {
        problems.push(`${name}: tenant_isolation deve ser TO ${APP_ROLES.join(', ')}`);
      }
      for (const [label, expr] of [
        ['USING', policy.usingExpr],
        ['WITH CHECK', policy.checkExpr],
      ] as const) {
        if (!expr?.includes('tenant_id') || !expr.includes('current_tenant_id()')) {
          problems.push(`${name}: ${label} não compara tenant_id com app.current_tenant_id()`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('nenhuma política vale para PUBLIC (permissivas se combinam por OR)', () => {
    const open = policies.filter((p) => p.roles.includes('public'));
    expect(open.map((p) => `${p.schema}.${p.table}.${p.policy}`)).toEqual([]);
  });

  it('tenant_id tem DEFAULT app.current_tenant_id() nas tabelas tenant-scoped', async () => {
    const rows = await h.migrator.$queryRaw<{ table: string; columnDefault: string | null }[]>`
      SELECT table_schema || '.' || table_name AS "table", column_default AS "columnDefault"
        FROM information_schema.columns
       WHERE column_name = 'tenant_id' AND table_schema = 'app'`;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.columnDefault, row.table).toBe('app.current_tenant_id()');
    }
  });
});

describe('catálogo: tabelas globais', () => {
  it.each(GLOBAL_TABLES.filter((g) => g.requiresRls))(
    '$schema.$table: RLS ENABLE + FORCE e tenant_isolation FOR SELECT sobre id',
    ({ schema, table }) => {
      const t = tables.find((row) => row.schema === schema && row.table === table);
      expect(t, `${schema}.${table} deve existir`).toBeDefined();
      expect(t?.rls).toBe(true);
      expect(t?.forceRls).toBe(true);
      const policy = policiesOf(schema, table).find((p) => p.policy === 'tenant_isolation');
      expect(policy?.command).toBe('SELECT');
      expect([...(policy?.roles ?? [])].sort()).toEqual(APP_ROLES);
      expect(policy?.usingExpr).toMatch(/\bid = .*current_tenant_id\(\)/);
    },
  );

  it('app.tenants: auth_read FOR SELECT só para pontocerto_auth', () => {
    const policy = policiesOf('app', 'tenants').find((p) => p.policy === 'auth_read');
    expect(policy?.command).toBe('SELECT');
    expect(policy?.roles).toEqual(['pontocerto_auth']);
  });

  it('pontocerto_app não acessa _prisma_migrations nem escreve em app.tenants', async () => {
    const [row] = await h.migrator.$queryRaw<
      { migrations: boolean; insertTenant: boolean; updateTenant: boolean }[]
    >`
      SELECT has_table_privilege('pontocerto_app', 'public._prisma_migrations', 'SELECT') AS migrations,
             has_table_privilege('pontocerto_app', 'app.tenants', 'INSERT') AS "insertTenant",
             has_table_privilege('pontocerto_app', 'app.tenants', 'UPDATE') AS "updateTenant"`;
    expect(row).toEqual({ migrations: false, insertTenant: false, updateTenant: false });
  });
});

describe('catálogo: papéis (ADR-001 item 4; Adendo A4)', () => {
  it('só pontocerto_migrator tem BYPASSRLS; nenhum pontocerto_* é superusuário', async () => {
    const roles = await h.migrator.$queryRaw<
      { name: string; bypassRls: boolean; superuser: boolean }[]
    >`
      SELECT rolname AS name, rolbypassrls AS "bypassRls", rolsuper AS superuser
        FROM pg_roles WHERE rolname LIKE 'pontocerto\\_%' ORDER BY rolname`;
    expect(roles).toEqual([
      { name: 'pontocerto_app', bypassRls: false, superuser: false },
      { name: 'pontocerto_auth', bypassRls: false, superuser: false },
      { name: 'pontocerto_migrator', bypassRls: true, superuser: false },
      { name: 'pontocerto_ops', bypassRls: false, superuser: false },
      { name: 'pontocerto_worker', bypassRls: false, superuser: false },
    ]);
  });

  it('pontocerto_migrator é dono das tabelas do schema app', async () => {
    const owners = await h.migrator.$queryRaw<{ owner: string }[]>`
      SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname = 'app'`;
    expect(owners).toEqual([{ owner: 'pontocerto_migrator' }]);
  });

  it('pontocerto_migrator é dono das tabelas do schema auth (1.3a)', async () => {
    const owners = await h.migrator.$queryRaw<{ owner: string }[]>`
      SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname = 'auth'`;
    expect(owners).toEqual([{ owner: 'pontocerto_migrator' }]);
  });
});

/**
 * Privilégios do schema auth e de pontocerto_ops/pontocerto_auth (Story 1.3a Task 1.4; ADR-002
 * Adendo A, D3/D4). Matriz efetiva (`has_*_privilege`), não só o GRANT declarado.
 */
describe('catálogo: privilégios do schema auth e dos papéis da 1.3a', () => {
  const AUTH_TABLES = ['auth.user_accounts', 'auth.oauth_clients', 'auth.oidc_payloads'];
  const DML = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;

  /** Privilégios DML efetivos de um papel em uma tabela, ex.: `SELECT,INSERT`. */
  const grantsOf = async (role: string, table: string): Promise<string> => {
    const granted: string[] = [];
    for (const privilege of DML) {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_table_privilege(${role}, ${table}, ${privilege}) AS ok`;
      if (row?.ok === true) granted.push(privilege);
    }
    return granted.join(',');
  };

  const schemaUsage = async (role: string, schema: string): Promise<boolean> => {
    const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
      SELECT has_schema_privilege(${role}, ${schema}, 'USAGE') AS ok`;
    return row?.ok === true;
  };

  it('schema auth existe com as três tabelas, globais (sem RLS; isolamento por privilégio)', () => {
    const authTables = tables.filter((t) => t.schema === 'auth');
    expect(authTables.map((t) => `${t.schema}.${t.table}`).sort()).toEqual([...AUTH_TABLES].sort());
    expect(authTables.every((t) => !t.rls)).toBe(true);
    expect(authTables.every((t) => isGlobalTable(t.schema, t.table))).toBe(true);
  });

  it.each(['pontocerto_app', 'pontocerto_worker'])(
    '%s: nenhum privilégio no schema auth',
    async (role) => {
      await expect(schemaUsage(role, 'auth')).resolves.toBe(false);
      for (const table of AUTH_TABLES) {
        await expect(grantsOf(role, table), `${role} em ${table}`).resolves.toBe('');
      }
    },
  );

  it('pontocerto_auth: lê contas e clientes; DML só em oidc_payloads; SELECT em app.tenants', async () => {
    await expect(schemaUsage('pontocerto_auth', 'auth')).resolves.toBe(true);
    await expect(grantsOf('pontocerto_auth', 'auth.user_accounts')).resolves.toBe('SELECT');
    await expect(grantsOf('pontocerto_auth', 'auth.oauth_clients')).resolves.toBe('SELECT');
    await expect(grantsOf('pontocerto_auth', 'auth.oidc_payloads')).resolves.toBe(
      'SELECT,INSERT,UPDATE,DELETE',
    );
    await expect(grantsOf('pontocerto_auth', 'app.tenants')).resolves.toBe('SELECT');
    await expect(grantsOf('pontocerto_auth', 'app.tenant_settings')).resolves.toBe('');
  });

  it('pontocerto_ops: só SELECT, INSERT no necessário ao provisionamento; nada em oidc_payloads', async () => {
    await expect(schemaUsage('pontocerto_ops', 'app')).resolves.toBe(true);
    await expect(schemaUsage('pontocerto_ops', 'auth')).resolves.toBe(true);
    for (const table of [
      'app.tenants',
      'app.tenant_settings',
      'auth.user_accounts',
      'auth.oauth_clients',
    ]) {
      await expect(grantsOf('pontocerto_ops', table), table).resolves.toBe('SELECT,INSERT');
    }
    await expect(grantsOf('pontocerto_ops', 'auth.oidc_payloads')).resolves.toBe('');
    const [fn] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
      SELECT has_function_privilege('pontocerto_ops', 'app.current_tenant_id()', 'EXECUTE') AS ok`;
    expect(fn?.ok).toBe(true);
  });

  it('pontocerto_ops: UPDATE só nas duas colunas de rate limit de tenant_settings (Story 1.5; T7)', async () => {
    const columnUpdate = async (column: string): Promise<boolean> => {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_column_privilege('pontocerto_ops', 'app.tenant_settings', ${column}, 'UPDATE') AS ok`;
      return row?.ok === true;
    };
    // O privilégio de tabela continua SELECT,INSERT (o de coluna não aparece nele).
    await expect(grantsOf('pontocerto_ops', 'app.tenant_settings')).resolves.toBe('SELECT,INSERT');
    await expect(columnUpdate('rate_limit_tenant_per_min')).resolves.toBe(true);
    await expect(columnUpdate('rate_limit_token_per_min')).resolves.toBe(true);
    for (const column of ['id', 'tenant_id', 'biometric_retention_grace_days']) {
      await expect(columnUpdate(column), column).resolves.toBe(false);
    }
    // Privilégios de coluna efetivos em tenant_settings (QA TEST-004): has_table_privilege não
    // enxerga GRANT por coluna, então a matriz é conferida coluna a coluna para cada papel.
    const columns = [
      'id',
      'tenant_id',
      'rate_limit_tenant_per_min',
      'rate_limit_token_per_min',
      'biometric_retention_grace_days',
    ];
    const updatable = async (role: string): Promise<string[]> => {
      const out: string[] = [];
      for (const column of columns) {
        const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
          SELECT has_column_privilege(${role}, 'app.tenant_settings', ${column}, 'UPDATE') AS ok`;
        if (row?.ok === true) out.push(column);
      }
      return out;
    };
    await expect(updatable('pontocerto_auth')).resolves.toEqual([]);
    await expect(updatable('pontocerto_ops')).resolves.toEqual([
      'rate_limit_tenant_per_min',
      'rate_limit_token_per_min',
    ]);
    // pontocerto_app/pontocerto_worker já tinham UPDATE de tabela (sujeito a RLS) desde a 1.2.
    for (const role of ['pontocerto_app', 'pontocerto_worker']) {
      await expect(updatable(role)).resolves.toEqual(columns);
    }
    // Grants explícitos por coluna: só os dois de pontocerto_ops (nada de coluna para outro papel).
    const columnGrants = await h.migrator.$queryRaw<{ grantee: string; column: string }[]>`
      SELECT a.grantee::regrole::text AS grantee, att.attname AS column
        FROM pg_attribute att
        CROSS JOIN LATERAL aclexplode(att.attacl) a
       WHERE att.attrelid = 'app.tenant_settings'::regclass AND att.attacl IS NOT NULL
         AND a.privilege_type = 'UPDATE'
       ORDER BY 2`;
    expect(columnGrants).toEqual([
      { grantee: 'pontocerto_ops', column: 'rate_limit_tenant_per_min' },
      { grantee: 'pontocerto_ops', column: 'rate_limit_token_per_min' },
    ]);
  });

  it('CHECK de faixa (1 a 100 000 ou NULL) nas colunas de rate limit (Story 1.5; T7)', async () => {
    const checks = await h.migrator.$queryRaw<{ name: string; definition: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
       WHERE conrelid = 'app.tenant_settings'::regclass AND contype = 'c'
       ORDER BY conname`;
    const byName = new Map(checks.map((c) => [c.name, c.definition]));
    for (const column of ['rate_limit_tenant_per_min', 'rate_limit_token_per_min']) {
      const definition = byName.get(`tenant_settings_${column}_check`) ?? '';
      expect(definition, column).toContain(`${column} IS NULL`);
      expect(definition, column).toMatch(/>= 1\b/);
      expect(definition, column).toMatch(/<= 100000\b/);
    }
  });

  it('políticas de pontocerto_ops são explícitas TO pontocerto_ops (D4)', () => {
    const ops = policies
      .filter((p) => p.roles.includes('pontocerto_ops'))
      .map((p) => ({
        table: `${p.schema}.${p.table}`,
        policy: p.policy,
        command: p.command,
        roles: p.roles,
      }));
    expect(ops).toEqual([
      {
        table: 'app.access_logs',
        policy: 'ops_query',
        command: 'ALL',
        roles: ['pontocerto_ops'],
      },
      {
        table: 'app.tenant_settings',
        policy: 'ops_provision',
        command: 'ALL',
        roles: ['pontocerto_ops'],
      },
      {
        table: 'app.tenants',
        policy: 'ops_provision_insert',
        command: 'INSERT',
        roles: ['pontocerto_ops'],
      },
      {
        table: 'app.tenants',
        policy: 'ops_provision_read',
        command: 'SELECT',
        roles: ['pontocerto_ops'],
      },
    ]);
    const settings = policiesOf('app', 'tenant_settings').find((p) => p.policy === 'ops_provision');
    expect(settings?.usingExpr).toMatch(/tenant_id = .*current_tenant_id\(\)/);
    expect(settings?.checkExpr).toMatch(/tenant_id = .*current_tenant_id\(\)/);
  });

  it('auth continua na lista de schemas globais, sem acréscimo de tabela global', () => {
    expect(GLOBAL_TABLES.map((g) => `${g.schema}.${g.table}`)).toEqual([
      'app.tenants',
      'public._prisma_migrations',
    ]);
    expect(isGlobalTable('auth', 'qualquer')).toBe(true);
  });
});

/**
 * `app.access_logs` e partições (Story 1.4 Task 1.5/5.1; ADR-007 Adendo A, L2/L6/L9):
 * append-only por privilégio, partições sem acesso de runtime, trigger de imutabilidade e
 * função de manutenção só do dono.
 */
describe('catálogo: app.access_logs e partições (1.4)', () => {
  const RUNTIME_ROLES = [
    'pontocerto_app',
    'pontocerto_worker',
    'pontocerto_auth',
    'pontocerto_ops',
  ];
  const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] as const;

  const privilegesOf = async (role: string, table: string): Promise<string> => {
    const granted: string[] = [];
    for (const privilege of PRIVILEGES) {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_table_privilege(${role}, ${table}, ${privilege}) AS ok`;
      if (row?.ok === true) granted.push(privilege);
    }
    return granted.join(',');
  };

  it('access_logs é particionada e coberta pela verificação principal', () => {
    const parent = tables.find((t) => t.schema === 'app' && t.table === 'access_logs');
    expect(parent).toMatchObject({ isPartition: false, rls: true, forceRls: true });
    expect(parent?.tenantIdNotNull).toBe(true);
    expect(isGlobalTable('app', 'access_logs')).toBe(false);
  });

  it('partições: todas em app_partitions, filhas de app.access_logs, com o mês corrente', () => {
    const partitions = tables.filter((t) => t.isPartition);
    expect(partitions.length).toBeGreaterThanOrEqual(4);
    for (const partition of partitions) {
      expect(partition.schema, partition.table).toBe('app_partitions');
      expect(partition.parent, partition.table).toBe('app.access_logs');
      expect(partition.table).toMatch(/^access_logs_p\d{6}$/);
    }
    const now = new Date();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const current = `access_logs_p${String(now.getUTCFullYear())}${month}`;
    expect(partitions.map((p) => p.table)).toContain(current);
  });

  it('nenhum papel de runtime tem privilégio nas partições nem USAGE em app_partitions', async () => {
    const partitions = tables.filter((t) => t.isPartition);
    for (const role of RUNTIME_ROLES) {
      const [usage] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_schema_privilege(${role}, 'app_partitions', 'USAGE') AS ok`;
      expect(usage?.ok, `${role} USAGE app_partitions`).toBe(false);
      for (const partition of partitions) {
        const name = `${partition.schema}.${partition.table}`;
        await expect(privilegesOf(role, name), `${role} em ${name}`).resolves.toBe('');
      }
    }
  });

  it('privilégios efetivos: pontocerto_app e pontocerto_ops SELECT,INSERT; pontocerto_worker e pontocerto_auth nenhum', async () => {
    await expect(privilegesOf('pontocerto_app', 'app.access_logs')).resolves.toBe('SELECT,INSERT');
    await expect(privilegesOf('pontocerto_ops', 'app.access_logs')).resolves.toBe('SELECT,INSERT');
    await expect(privilegesOf('pontocerto_worker', 'app.access_logs')).resolves.toBe('');
    await expect(privilegesOf('pontocerto_auth', 'app.access_logs')).resolves.toBe('');
  });

  it('políticas: tenant_isolation TO pontocerto_app, pontocerto_worker e ops_query (WITH CHECK platform)', () => {
    const names = policiesOf('app', 'access_logs')
      .map((p) => `${p.policy}:${[...p.roles].sort().join(',')}`)
      .sort();
    expect(names).toEqual([
      'ops_query:pontocerto_ops',
      'tenant_isolation:pontocerto_app,pontocerto_worker',
    ]);
    const ops = policiesOf('app', 'access_logs').find((p) => p.policy === 'ops_query');
    expect(ops?.usingExpr).toMatch(/tenant_id = .*current_tenant_id\(\)/);
    expect(ops?.checkExpr).toMatch(/tenant_id = .*current_tenant_id\(\)/);
    expect(ops?.checkExpr).toMatch(/actor_type = 'platform'/);
  });

  it('triggers de imutabilidade no pai (linha e comando) e clonados nas partições', async () => {
    const triggers = await h.migrator.$queryRaw<{ name: string; relation: string }[]>`
      SELECT t.tgname AS name, t.tgrelid::regclass::text AS relation
        FROM pg_trigger t
       WHERE t.tgname LIKE 'access\\_logs\\_immutable\\_%' AND NOT t.tgisinternal
       ORDER BY 2, 1`;
    const onParent = triggers.filter((t) => t.relation === 'app.access_logs').map((t) => t.name);
    expect(onParent).toEqual(['access_logs_immutable_row', 'access_logs_immutable_statement']);
    for (const partition of tables.filter((t) => t.isPartition)) {
      // Linha: clonado pelo PostgreSQL. TRUNCATE por comando: criado pela manutenção (L9).
      const onPartition = triggers
        .filter((t) => t.relation === `app_partitions.${partition.table}`)
        .map((t) => t.name);
      expect(onPartition, partition.table).toEqual(
        expect.arrayContaining(['access_logs_immutable_row', 'access_logs_immutable_truncate']),
      );
    }
  });

  it('maintain_access_log_partitions: dona pontocerto_migrator, sem SECURITY DEFINER nem EXECUTE de runtime', async () => {
    const [fn] = await h.migrator.$queryRaw<{ owner: string; securityDefiner: boolean }[]>`
      SELECT pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS "securityDefiner"
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'app' AND p.proname = 'maintain_access_log_partitions'`;
    expect(fn).toEqual({ owner: 'pontocerto_migrator', securityDefiner: false });
    for (const role of RUNTIME_ROLES) {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_function_privilege(${role},
          'app.maintain_access_log_partitions(date, integer, integer)', 'EXECUTE') AS ok`;
      expect(row?.ok, role).toBe(false);
    }
  });

  it('sem partição DEFAULT (partição ausente faz o INSERT falhar; L2/L3)', async () => {
    const [row] = await h.migrator.$queryRaw<{ hasDefault: boolean }[]>`
      SELECT partdefid <> 0 AS "hasDefault" FROM pg_partitioned_table
       WHERE partrelid = 'app.access_logs'::regclass`;
    expect(row?.hasDefault).toBe(false);
  });
});

/**
 * `app.units` (Story 1.6 Task 1.3/5.5; ADR-013, C3, C7, C8): sem exclusão física, `UPDATE` só nas
 * colunas mutáveis, nada para os outros papéis de runtime, CHECKs nomeados e constraints únicas
 * com o nome do `map:` do schema Prisma.
 */
describe('catálogo: app.units (1.6)', () => {
  const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] as const;
  const COLUMNS = [
    'id',
    'tenant_id',
    'name',
    'external_id',
    'status',
    'inactivated_at',
    'created_at',
    'updated_at',
  ];
  const MUTABLE = ['name', 'external_id', 'status', 'inactivated_at', 'updated_at'];

  const privilegesOf = async (role: string): Promise<string> => {
    const granted: string[] = [];
    for (const privilege of PRIVILEGES) {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_table_privilege(${role}, 'app.units', ${privilege}) AS ok`;
      if (row?.ok === true) granted.push(privilege);
    }
    return granted.join(',');
  };

  const columnsWith = async (role: string, privilege: string): Promise<string[]> => {
    const out: string[] = [];
    for (const column of COLUMNS) {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_column_privilege(${role}, 'app.units', ${column}, ${privilege}) AS ok`;
      if (row?.ok === true) out.push(column);
    }
    return out;
  };

  it('RLS ENABLE + FORCE e tenant_isolation TO pontocerto_app, pontocerto_worker (verificação principal)', () => {
    const units = tables.find((t) => t.schema === 'app' && t.table === 'units');
    expect(units).toMatchObject({ rls: true, forceRls: true, tenantIdNotNull: true });
    expect(
      policiesOf('app', 'units').map(
        (p) => `${p.policy}:${p.command}:${[...p.roles].sort().join(',')}`,
      ),
    ).toEqual(['tenant_isolation:ALL:pontocerto_app,pontocerto_worker']);
  });

  it('pontocerto_app: SELECT,INSERT na tabela, sem UPDATE/DELETE/TRUNCATE de tabela', async () => {
    await expect(privilegesOf('pontocerto_app')).resolves.toBe('SELECT,INSERT');
  });

  it('pontocerto_app: UPDATE por coluna exatamente nas colunas mutáveis', async () => {
    await expect(columnsWith('pontocerto_app', 'UPDATE')).resolves.toEqual(MUTABLE);
    await expect(columnsWith('pontocerto_app', 'SELECT')).resolves.toEqual(COLUMNS);
  });

  it.each(['pontocerto_worker', 'pontocerto_ops', 'pontocerto_auth'])(
    '%s: nenhum privilégio',
    async (role) => {
      await expect(privilegesOf(role)).resolves.toBe('');
      await expect(columnsWith(role, 'UPDATE')).resolves.toEqual([]);
      await expect(columnsWith(role, 'SELECT')).resolves.toEqual([]);
    },
  );

  it('CHECKs nomeados de status, tamanho e coerência da inativação', async () => {
    const checks = await h.migrator.$queryRaw<{ name: string; definition: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
       WHERE conrelid = 'app.units'::regclass AND contype = 'c'
       ORDER BY conname`;
    expect(checks.map((c) => c.name)).toEqual([
      'units_external_id_length_check',
      'units_inactivation_check',
      'units_name_length_check',
      'units_status_check',
    ]);
    const byName = new Map(checks.map((c) => [c.name, c.definition]));
    expect(byName.get('units_name_length_check')).toMatch(/char_length\(name\) >= 1.*<= 200/);
    expect(byName.get('units_external_id_length_check')).toMatch(/external_id IS NULL/);
    expect(byName.get('units_external_id_length_check')).toMatch(/<= 100/);
    expect(byName.get('units_status_check')).toMatch(/'active'.*'inactive'/);
    expect(byName.get('units_inactivation_check')).toMatch(/inactivated_at IS NOT NULL/);
  });

  it('FK units_tenant_id_fkey para app.tenants com ON DELETE/UPDATE RESTRICT (DE LOW-2)', async () => {
    const fks = await h.migrator.$queryRaw<
      { name: string; target: string; onDelete: string; onUpdate: string }[]
    >`
      SELECT conname AS name, confrelid::regclass::text AS target,
             confdeltype::text AS "onDelete", confupdtype::text AS "onUpdate"
        FROM pg_constraint
       WHERE conrelid = 'app.units'::regclass AND contype = 'f'`;
    expect(fks).toEqual([
      { name: 'units_tenant_id_fkey', target: 'app.tenants', onDelete: 'r', onUpdate: 'r' },
    ]);
  });

  it('índices únicos nomeados como no map: do schema Prisma, ambos iniciados por tenant_id', async () => {
    const indexes = await h.migrator.$queryRaw<{ name: string; definition: string }[]>`
      SELECT indexname AS name, indexdef AS definition
        FROM pg_indexes WHERE schemaname = 'app' AND tablename = 'units' ORDER BY indexname`;
    expect(indexes.map((i) => i.name)).toEqual([
      'units_pkey',
      'units_tenant_id_external_id_key',
      'units_tenant_id_id_key',
    ]);
    expect(indexes.find((i) => i.name === 'units_tenant_id_id_key')?.definition).toMatch(
      /UNIQUE INDEX .*\(tenant_id, id\)/,
    );
    expect(indexes.find((i) => i.name === 'units_tenant_id_external_id_key')?.definition).toMatch(
      /UNIQUE INDEX .*\(tenant_id, external_id\)/,
    );
  });
});

/**
 * `app.employees` (Story 1.7 Task 1.3/5.8; ADR-013, C7; Adendo A, E1, E9): sem exclusão física,
 * `UPDATE` só nas colunas de E1, nada para os outros papéis de runtime, os seis CHECKs nomeados,
 * FK composta para `app.units` apoiada em `units_tenant_id_id_key` e o índice parcial de retenção.
 */
describe('catálogo: app.employees (1.7)', () => {
  const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] as const;
  const COLUMNS = [
    'id',
    'tenant_id',
    'unit_id',
    'full_name',
    'external_id',
    'admission_date',
    'termination_date',
    'termination_recorded_at',
    'status',
    'inactivated_at',
    'created_at',
    'updated_at',
  ];
  const MUTABLE = [
    'unit_id',
    'full_name',
    'external_id',
    'admission_date',
    'termination_date',
    'termination_recorded_at',
    'status',
    'inactivated_at',
    'updated_at',
  ];

  const privilegesOf = async (role: string): Promise<string> => {
    const granted: string[] = [];
    for (const privilege of PRIVILEGES) {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_table_privilege(${role}, 'app.employees', ${privilege}) AS ok`;
      if (row?.ok === true) granted.push(privilege);
    }
    return granted.join(',');
  };

  const columnsWith = async (role: string, privilege: string): Promise<string[]> => {
    const out: string[] = [];
    for (const column of COLUMNS) {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT has_column_privilege(${role}, 'app.employees', ${column}, ${privilege}) AS ok`;
      if (row?.ok === true) out.push(column);
    }
    return out;
  };

  it('RLS ENABLE + FORCE e tenant_isolation TO pontocerto_app, pontocerto_worker (verificação principal)', () => {
    const employees = tables.find((t) => t.schema === 'app' && t.table === 'employees');
    expect(employees).toMatchObject({ rls: true, forceRls: true, tenantIdNotNull: true });
    expect(
      policiesOf('app', 'employees').map(
        (p) => `${p.policy}:${p.command}:${[...p.roles].sort().join(',')}`,
      ),
    ).toEqual(['tenant_isolation:ALL:pontocerto_app,pontocerto_worker']);
  });

  it('pontocerto_app: SELECT,INSERT na tabela; UPDATE por coluna exatamente nas colunas de E1', async () => {
    await expect(privilegesOf('pontocerto_app')).resolves.toBe('SELECT,INSERT');
    await expect(columnsWith('pontocerto_app', 'UPDATE')).resolves.toEqual(MUTABLE);
    await expect(columnsWith('pontocerto_app', 'SELECT')).resolves.toEqual(COLUMNS);
  });

  it.each(['pontocerto_worker', 'pontocerto_ops', 'pontocerto_auth'])(
    '%s: nenhum privilégio',
    async (role) => {
      await expect(privilegesOf(role)).resolves.toBe('');
      await expect(columnsWith(role, 'UPDATE')).resolves.toEqual([]);
      await expect(columnsWith(role, 'SELECT')).resolves.toEqual([]);
    },
  );

  it('os seis CHECKs nomeados de E1', async () => {
    const checks = await h.migrator.$queryRaw<{ name: string; definition: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
       WHERE conrelid = 'app.employees'::regclass AND contype = 'c'
       ORDER BY conname`;
    expect(checks.map((c) => c.name)).toEqual([
      'employees_dates_order_check',
      'employees_external_id_length_check',
      'employees_full_name_length_check',
      'employees_inactivation_check',
      'employees_status_check',
      'employees_termination_recorded_check',
    ]);
    const byName = new Map(checks.map((c) => [c.name, c.definition]));
    expect(byName.get('employees_status_check')).toMatch(/'active'.*'inactive'/);
    expect(byName.get('employees_full_name_length_check')).toMatch(
      /char_length\(full_name\) >= 1.*<= 200/,
    );
    expect(byName.get('employees_external_id_length_check')).toMatch(/external_id IS NULL/);
    expect(byName.get('employees_external_id_length_check')).toMatch(/<= 100/);
    expect(byName.get('employees_inactivation_check')).toMatch(/inactivated_at IS NOT NULL/);
    expect(byName.get('employees_termination_recorded_check')).toMatch(
      /termination_date IS NULL.*termination_recorded_at IS NULL/,
    );
    expect(byName.get('employees_dates_order_check')).toMatch(/termination_date >= admission_date/);
  });

  it('FKs: tenant e a composta employees_tenant_id_unit_id_fkey com conindid = units_tenant_id_id_key', async () => {
    const fks = await h.migrator.$queryRaw<
      {
        name: string;
        target: string;
        columns: string;
        targetColumns: string;
        index: string;
        onDelete: string;
        onUpdate: string;
      }[]
    >`
      SELECT c.conname AS name,
             c.confrelid::regclass::text AS target,
             (SELECT string_agg(a.attname, ',' ORDER BY k.n)
                FROM unnest(c.conkey) WITH ORDINALITY k(attnum, n)
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS columns,
             (SELECT string_agg(a.attname, ',' ORDER BY k.n)
                FROM unnest(c.confkey) WITH ORDINALITY k(attnum, n)
                JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum)
               AS "targetColumns",
             c.conindid::regclass::text AS index,
             c.confdeltype::text AS "onDelete", c.confupdtype::text AS "onUpdate"
        FROM pg_constraint c
       WHERE c.conrelid = 'app.employees'::regclass AND c.contype = 'f'
       ORDER BY c.conname`;
    expect(fks).toEqual([
      {
        name: 'employees_tenant_id_fkey',
        target: 'app.tenants',
        columns: 'tenant_id',
        targetColumns: 'id',
        index: 'app.tenants_pkey',
        onDelete: 'r',
        onUpdate: 'r',
      },
      {
        name: 'employees_tenant_id_unit_id_fkey',
        target: 'app.units',
        columns: 'tenant_id,unit_id',
        targetColumns: 'tenant_id,id',
        index: 'app.units_tenant_id_id_key',
        onDelete: 'r',
        onUpdate: 'r',
      },
    ]);
  });

  it('índices: os únicos nomeados como no map: e só o parcial employees_retention_idx além deles', async () => {
    const indexes = await h.migrator.$queryRaw<{ name: string; definition: string }[]>`
      SELECT indexname AS name, indexdef AS definition
        FROM pg_indexes WHERE schemaname = 'app' AND tablename = 'employees' ORDER BY indexname`;
    expect(indexes.map((i) => i.name)).toEqual([
      'employees_pkey',
      'employees_retention_idx',
      'employees_tenant_id_external_id_key',
      'employees_tenant_id_id_key',
    ]);
    const byName = new Map(indexes.map((i) => [i.name, i.definition]));
    expect(byName.get('employees_tenant_id_id_key')).toMatch(/UNIQUE INDEX .*\(tenant_id, id\)/);
    expect(byName.get('employees_tenant_id_external_id_key')).toMatch(
      /UNIQUE INDEX .*\(tenant_id, external_id\)/,
    );
    const retention = byName.get('employees_retention_idx') ?? '';
    expect(retention).not.toMatch(/UNIQUE/);
    expect(retention).toMatch(
      /\(tenant_id, termination_date\) WHERE \(termination_date IS NOT NULL\)/,
    );
  });
});
