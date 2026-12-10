import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createIsolationHarness,
  type IsolationHarness,
  type SeededTenant,
} from '../setup/isolation-harness.js';
import type { BasePrismaClient } from '#platform/database/prisma-client.factory.js';

/**
 * Partições, imutabilidade e privilégios de `app.access_logs` (Story 1.4 Task 1.3/5.5;
 * ADR-007 Adendo A, L2/L6/L9; OQ-32) contra PostgreSQL real.
 *
 * `maintain_access_log_partitions` é chamada pelo client `migrator` com `p_today`
 * controlado. Os cenários de remoção usam meses de 2020/2021 (nunca removem as partições
 * correntes, de que as demais suítes do worker dependem) e o `afterAll` limpa o que criou.
 */

let h: IsolationHarness;
let a: SeededTenant;
let b: SeededTenant;
let worker: BasePrismaClient;

const maintain = (today: string, retention = 12, ahead = 3) =>
  h.migrator.$executeRaw`
    SELECT app.maintain_access_log_partitions(${today}::date, ${retention}::int, ${ahead}::int)`;

const partitions = async (): Promise<string[]> =>
  (
    await h.migrator.$queryRaw<{ name: string }[]>`
      SELECT c.relname AS name
        FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'app.access_logs'::regclass
       ORDER BY 1`
  ).map((row) => row.name);

/** Client ou transação com SQL cru (template tag). */
type Sql = Pick<BasePrismaClient, '$executeRaw' | '$queryRaw'>;

const insertAs = (client: Sql, tenantId: string, occurredAt: string, actorType = 'client') =>
  client.$executeRaw`
    INSERT INTO app.access_logs (id, tenant_id, occurred_at, request_id, actor_type, actor_id,
                                 method, route, resource_type, action, status_code)
    VALUES (${randomUUID()}::uuid, ${tenantId}::uuid, ${occurredAt}::timestamptz, 'req',
            ${actorType}, 'x', 'GET', '/v1/x', 'x', 'read', 200)`;

/** Transação com `app.tenant_id` do tenant (como faz a aplicação). */
const inTenant = <T>(client: BasePrismaClient, tenantId: string, query: (tx: Sql) => Promise<T>) =>
  client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return query(tx);
  });

beforeAll(async () => {
  h = await createIsolationHarness();
  a = await h.createTenant('part-a');
  b = await h.createTenant('part-b');
  worker = h.connect('pontocerto_worker');
});

afterAll(async () => {
  // Remove as partições de 2020/2021 criadas aqui sem tocar nas correntes.
  if (h !== undefined) {
    await h.migrator.$executeRaw`
      SELECT app.maintain_access_log_partitions((now() AT TIME ZONE 'UTC')::date, 12, 3)`;
  }
  await worker?.$disconnect();
  await h?.close();
});

describe('maintain_access_log_partitions (L2; OQ-32)', () => {
  it('cria o mês de p_today + 3 meses, com limites UTC, e é idempotente', async () => {
    await maintain('2020-01-15');
    await maintain('2020-01-31');
    const created = (await partitions()).filter((p) => p.startsWith('access_logs_p2020'));
    expect(created).toEqual([
      'access_logs_p202001',
      'access_logs_p202002',
      'access_logs_p202003',
      'access_logs_p202004',
    ]);
    const [bound] = await h.migrator.$queryRaw<{ bound: string }[]>`
      SELECT pg_get_expr(c.relpartbound, c.oid) AS bound
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'app_partitions' AND c.relname = 'access_logs_p202001'`;
    expect(bound?.bound).toMatch(
      /FROM \('2020-01-01 00:00:00\+00'\) TO \('2020-02-01 00:00:00\+00'\)/,
    );
  });

  it('remove partições inteiras com limite superior <= início do mês - 12 meses (12 a ~13 meses)', async () => {
    await insertAs(h.migrator, a.id, '2020-04-15T12:00:00Z');
    // 2021-04: corte = 2020-04-01 => remove 2020-01..2020-03; 2020-04 fica (12 meses completos).
    await maintain('2021-04-30', 12, 1);
    let current = (await partitions()).filter((p) => p.startsWith('access_logs_p202'));
    expect(current).not.toContain('access_logs_p202003');
    expect(current).toContain('access_logs_p202004');
    await expect(
      h.migrator.accessLog.count({ where: { occurredAt: new Date('2020-04-15T12:00:00Z') } }),
    ).resolves.toBe(1);
    // 2021-05: corte = 2020-05-01 => 2020-04 é removida inteira (com o registro).
    await maintain('2021-05-01', 12, 1);
    current = await partitions();
    expect(current).not.toContain('access_logs_p202004');
    await expect(
      h.migrator.accessLog.count({ where: { occurredAt: new Date('2020-04-15T12:00:00Z') } }),
    ).resolves.toBe(0);
  });

  it.each([
    [
      'retenção < 6 meses (piso do Marco Civil)',
      () => maintain('2020-01-15', 5, 3),
      /p_retention_months/,
    ],
    ['horizonte < 1 mês', () => maintain('2020-01-15', 12, 0), /p_months_ahead/],
    [
      'p_today nulo',
      () => h.migrator.$executeRaw`SELECT app.maintain_access_log_partitions(NULL, 12, 3)`,
      /p_today/,
    ],
  ])('%s => erro', async (_label, run, message) => {
    await expect(run()).rejects.toThrow(message);
  });

  it('INSERT sem partição para o mês falha (sem partição DEFAULT; falha fechada do L3)', async () => {
    await expect(insertAs(h.migrator, a.id, '2099-01-15T00:00:00Z')).rejects.toThrow(
      /no partition/,
    );
    await expect(
      h.ctx.runInTenant(a.id, () =>
        h.tenantPrisma.client.accessLog.create({
          data: {
            occurredAt: new Date('2099-01-15T00:00:00Z'),
            requestId: 'r',
            actorType: 'client',
            actorId: 'x',
            method: 'GET',
            route: '/v1/x',
            resourceType: 'x',
            action: 'read',
            statusCode: 200,
          },
        }),
      ),
    ).rejects.toThrow();
  });

  it('o script db:partitions chama a função com retenção 12 e horizonte 3', () => {
    const script = readFileSync(
      fileURLToPath(new URL('../../prisma/maintenance/access-log-partitions.sql', import.meta.url)),
      'utf8',
    );
    expect(script).toMatch(
      /SELECT app\.maintain_access_log_partitions\(\(now\(\) AT TIME ZONE 'UTC'\)::date, 12, 3\);/,
    );
  });
});

describe('imutabilidade (L9; coding-standards [BLOQUEANTE])', () => {
  beforeAll(async () => {
    await h.ctx.runInTenant(a.id, () =>
      h.tenantPrisma.client.accessLog.create({
        data: {
          requestId: 'imm',
          actorType: 'client',
          actorId: 'x',
          method: 'GET',
          route: '/v1/x',
          resourceType: 'x',
          action: 'read',
          statusCode: 200,
        },
      }),
    );
  });

  it.each([
    [
      'UPDATE',
      () =>
        inTenant(h.app, a.id, (tx) => tx.$executeRaw`UPDATE app.access_logs SET status_code = 500`),
    ],
    ['DELETE', () => inTenant(h.app, a.id, (tx) => tx.$executeRaw`DELETE FROM app.access_logs`)],
    ['TRUNCATE', () => h.app.$executeRaw`TRUNCATE app.access_logs`],
  ])('pontocerto_app: %s => permissão negada', async (_label, run) => {
    await expect(run()).rejects.toThrow(/permission denied/);
  });

  it.each([
    ['UPDATE', () => h.migrator.$executeRaw`UPDATE app.access_logs SET status_code = 500`],
    [
      'UPDATE sem linhas',
      () => h.migrator.$executeRaw`UPDATE app.access_logs SET status_code = 1 WHERE false`,
    ],
    ['DELETE', () => h.migrator.$executeRaw`DELETE FROM app.access_logs`],
    ['TRUNCATE', () => h.migrator.$executeRaw`TRUNCATE app.access_logs`],
  ])('dono (pontocerto_migrator): %s => trigger recusa', async (_label, run) => {
    await expect(run()).rejects.toThrow(/append-only/);
  });

  it('partição acessada diretamente pelo dono também recusa UPDATE/DELETE (trigger clonado)', async () => {
    const current = (verb: 'UPDATE' | 'DELETE') =>
      verb === 'UPDATE'
        ? h.migrator.$executeRaw`DO $$ BEGIN
            EXECUTE format('UPDATE app_partitions.%I SET status_code = 1',
              'access_logs_p' || to_char(now() AT TIME ZONE 'UTC', 'YYYYMM'));
          END $$`
        : h.migrator.$executeRaw`DO $$ BEGIN
            EXECUTE format('DELETE FROM app_partitions.%I',
              'access_logs_p' || to_char(now() AT TIME ZONE 'UTC', 'YYYYMM'));
          END $$`;
    await expect(current('UPDATE')).rejects.toThrow(/append-only/);
    await expect(current('DELETE')).rejects.toThrow(/append-only/);
    const [count] = await h.migrator.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.access_logs WHERE request_id = 'imm'`;
    expect(count?.n).toBe(1);
  });

  it('partição acessada diretamente pelo dono recusa TRUNCATE (trigger por comando na partição)', async () => {
    await expect(
      h.migrator.$executeRaw`DO $$ BEGIN
        EXECUTE format('TRUNCATE app_partitions.%I',
          'access_logs_p' || to_char(now() AT TIME ZONE 'UTC', 'YYYYMM'));
      END $$`,
    ).rejects.toThrow(/append-only: TRUNCATE/);
    const [count] = await h.migrator.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.access_logs WHERE request_id = 'imm'`;
    expect(count?.n).toBe(1);
  });

  it('partição sem o trigger de TRUNCATE o recebe na manutenção; a retenção ainda a remove (DROP)', async () => {
    const hasTruncateTrigger = async (partition: string): Promise<boolean> => {
      const [row] = await h.migrator.$queryRaw<{ ok: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_trigger t
           WHERE t.tgrelid = to_regclass(${`app_partitions.${partition}`}::text)
             AND t.tgname = 'access_logs_immutable_truncate') AS ok`;
      return row?.ok === true;
    };
    await maintain('2021-01-15', 12, 1);
    expect(await hasTruncateTrigger('access_logs_p202101')).toBe(true);
    // Partição pré-existente sem o trigger (ex.: criada antes da correção): a manutenção o recria.
    await h.migrator
      .$executeRaw`DROP TRIGGER access_logs_immutable_truncate ON app_partitions.access_logs_p202101`;
    expect(await hasTruncateTrigger('access_logs_p202101')).toBe(false);
    await maintain('2021-01-15', 12, 1);
    await maintain('2021-01-15', 12, 1);
    expect(await hasTruncateTrigger('access_logs_p202101')).toBe(true);
    await expect(
      h.migrator.$executeRaw`TRUNCATE app_partitions.access_logs_p202101`,
    ).rejects.toThrow(/append-only: TRUNCATE/);
    // Retenção: o DROP da partição não dispara o trigger e continua funcionando.
    await insertAs(h.migrator, a.id, '2021-01-20T12:00:00Z');
    await maintain('2022-02-01', 12, 1);
    expect(await partitions()).not.toContain('access_logs_p202101');
  });

  it('nenhum código em src/ altera ou apaga registro de acesso', () => {
    const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (entry === 'generated' || entry === '__tests__') continue;
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts')) {
          const text = readFileSync(path, 'utf8');
          if (/accessLog\s*\.\s*(update|updateMany|upsert|delete|deleteMany)\b/.test(text)) {
            offenders.push(path);
          }
          if (/(UPDATE|DELETE\s+FROM|TRUNCATE)\s+(app\.)?access_logs/i.test(text)) {
            offenders.push(path);
          }
        }
      }
    };
    walk(srcDir);
    expect(offenders).toEqual([]);
  });
});

describe('privilégios por papel (L6/L9)', () => {
  it('pontocerto_app não lê partição diretamente nem executa a manutenção', async () => {
    await expect(h.app.$queryRaw`SELECT 1 FROM app_partitions.access_logs_p202001`).rejects.toThrow(
      /permission denied|does not exist/,
    );
    await expect(
      h.app.$executeRaw`SELECT app.maintain_access_log_partitions(current_date, 12, 3)`,
    ).rejects.toThrow(/permission denied/);
  });

  it('pontocerto_worker não tem privilégio em access_logs', async () => {
    await expect(
      inTenant(worker, a.id, (tx) => tx.$queryRaw`SELECT id FROM app.access_logs`),
    ).rejects.toThrow(/permission denied/);
  });

  it('pontocerto_ops: só insere actor_type platform no tenant do contexto; não lê outro tenant', async () => {
    const now = new Date().toISOString();
    await insertAs(h.migrator, b.id, now);
    const ops = h.connect('pontocerto_ops');
    try {
      await expect(inTenant(ops, a.id, (tx) => insertAs(tx, a.id, now, 'client'))).rejects.toThrow(
        /row-level security/,
      );
      await expect(
        inTenant(ops, a.id, (tx) => insertAs(tx, b.id, now, 'platform')),
      ).rejects.toThrow(/row-level security/);
      await expect(inTenant(ops, a.id, (tx) => insertAs(tx, a.id, now, 'platform'))).resolves.toBe(
        1,
      );
      const rows = await inTenant(
        ops,
        a.id,
        (tx) =>
          tx.$queryRaw<{ tenantId: string }[]>`
          SELECT DISTINCT tenant_id::text AS "tenantId" FROM app.access_logs`,
      );
      expect(rows).toEqual([{ tenantId: a.id }]);
      await expect(
        inTenant(ops, a.id, (tx) => tx.$executeRaw`UPDATE app.access_logs SET status_code = 1`),
      ).rejects.toThrow(/permission denied/);
      await expect(
        inTenant(ops, a.id, (tx) => tx.$executeRaw`DELETE FROM app.access_logs`),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await ops.$disconnect();
    }
  });
});
