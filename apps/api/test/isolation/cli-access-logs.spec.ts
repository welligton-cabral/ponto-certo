import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AccessLogsQueryResult } from '../../src/cli/access-logs-query.command.js';
import { CliOutput } from '../../src/cli/cli-output.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from '../../src/cli/run-cli.js';
import {
  createIsolationHarness,
  type IsolationHarness,
  type SeededTenant,
} from '../setup/isolation-harness.js';
import { TEST_BASE_URL } from '../support/test-app.js';

/**
 * CLI `access-logs:query` contra PostgreSQL real como `pontocerto_ops` (Story 1.4 AC2 Task 4.3;
 * ADR-007 Adendo A, L6; OQ-29/OQ-30): consulta só o tenant informado, imprime `ip`/
 * `userAgent`, grava primeiro o registro `platform` do operador no tenant consultado e
 * recusa uso inválido sem gravar nada. Executada pelo `runCli` (mesmo caminho de
 * `main.cli.ts`), com a configuração da CLI apontando para o banco do worker.
 */

let h: IsolationHarness;
let a: SeededTenant;
let b: SeededTenant;
const EMPLOYEE = randomUUID();

const run = async (args: string[]) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(['access-logs:query', ...args], {
    output: new CliOutput(
      { write: (c: string) => stdout.push(c) },
      { write: (c: string) => stderr.push(c) },
    ),
    env: {
      APP_ENV: 'test',
      PUBLIC_BASE_URL: TEST_BASE_URL,
      DATABASE_URL_OPS: h.urlFor('pontocerto_ops'),
    },
  });
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
};

const platformRecords = (actorId: string) =>
  h.migrator.accessLog.findMany({ where: { actorId }, orderBy: { occurredAt: 'asc' } });

const seed = (tenantId: string, actorId: string, count: number) =>
  h.ctx.runInTenant(tenantId, async () => {
    for (let i = 0; i < count; i += 1) {
      await h.tenantPrisma.client.accessLog.create({
        data: {
          occurredAt: new Date(Date.now() + 60_000 + i * 1000),
          requestId: randomUUID(),
          actorType: 'client',
          actorId,
          clientId: actorId,
          method: 'GET',
          route: '/v1/employees/:id',
          resourceType: 'employees',
          resourceId: EMPLOYEE,
          action: 'read',
          statusCode: 200,
          ip: '198.51.100.20',
          userAgent: 'erp-client/2.1',
        },
      });
    }
  });

beforeAll(async () => {
  h = await createIsolationHarness();
  a = await h.createTenant('cli-logs-a');
  b = await h.createTenant('cli-logs-b');
  await seed(a.id, 'kci_cli_a', 3);
  await seed(b.id, 'kci_cli_b', 2);
});

afterAll(async () => {
  await h?.close();
});

describe('access-logs:query (L6)', () => {
  it('por slug: só registros do tenant, com ip/userAgent, e grava o registro platform', async () => {
    const out = await run([
      '--tenant',
      a.slug,
      '--operator',
      'ops.bia',
      '--resource-type',
      'employees',
    ]);
    expect(out.stderr).toBe('');
    expect(out.code).toBe(EXIT_OK);
    const result = JSON.parse(out.stdout) as AccessLogsQueryResult;
    expect(result.data).toHaveLength(3);
    expect(result.data.every((item) => item.actorId === 'kci_cli_a')).toBe(true);
    expect(result.data[0]).toMatchObject({
      ip: '198.51.100.20',
      userAgent: 'erp-client/2.1',
      resourceId: EMPLOYEE,
    });
    expect(result.nextCursor).toBeNull();

    const [platform, ...others] = await platformRecords('ops.bia');
    expect(others).toEqual([]);
    expect(platform).toMatchObject({
      tenantId: a.id,
      requestId: result.requestId,
      actorType: 'platform',
      actorId: 'ops.bia',
      clientId: null,
      method: 'CLI',
      route: 'cli:access-logs:query',
      resourceType: 'access-logs',
      resourceId: null,
      action: 'read',
      statusCode: 200,
      ip: null,
      userAgent: null,
    });
  });

  it('por id: o registro platform da própria execução aparece no resultado (gravado antes)', async () => {
    const out = await run([
      '--tenant',
      b.id.toUpperCase(),
      '--operator',
      'ops.caio',
      '--limit',
      '200',
    ]);
    expect(out.code).toBe(EXIT_OK);
    const result = JSON.parse(out.stdout) as AccessLogsQueryResult;
    expect(result.data.map((i) => i.actorId).sort()).toEqual([
      'kci_cli_b',
      'kci_cli_b',
      'ops.caio',
    ]);
    expect(result.data.find((i) => i.actorType === 'platform')?.requestId).toBe(result.requestId);
    // Nada de A aparece numa consulta de B.
    expect(JSON.stringify(result)).not.toContain('kci_cli_a');
  });

  it('paginação por --cursor e filtro --actor-id', async () => {
    const first = JSON.parse(
      (
        await run([
          '--tenant',
          a.slug,
          '--operator',
          'ops.bia',
          '--actor-id',
          'kci_cli_a',
          '--limit',
          '2',
        ])
      ).stdout,
    ) as AccessLogsQueryResult;
    expect(first.data).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = JSON.parse(
      (
        await run([
          '--tenant',
          a.slug,
          '--operator',
          'ops.bia',
          '--actor-id',
          'kci_cli_a',
          '--limit',
          '2',
          '--cursor',
          first.nextCursor ?? '',
        ])
      ).stdout,
    ) as AccessLogsQueryResult;
    expect(second.data).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.data, ...second.data].map((i) => i.id)).size).toBe(3);
  });

  it('tenant inexistente => exit 1, nada impresso e nenhum registro gravado', async () => {
    const out = await run(['--tenant', 'nao-existe', '--operator', 'ops.dani']);
    expect(out.code).toBe(EXIT_FAILURE);
    expect(out.stdout).toBe('');
    expect(out.stderr).toMatch(/tenant inexistente/);
    await expect(platformRecords('ops.dani')).resolves.toEqual([]);
  });

  it.each([
    [['--tenant', 'x'], /--operator/],
    [['--tenant', 'x', '--operator', 'ana@pontocerto.com.br'], /--operator/],
    [['--tenant', 'x', '--operator', 'Ana'], /--operator/],
    [['--operator', 'ops.ana'], /--tenant/],
    [['--tenant', 'x', '--operator', 'ops.ana', '--limit', '500'], /--limit/],
    [['--tenant', 'x', '--operator', 'ops.ana', '--from', 'ontem'], /--from/],
    [['--tenant', 'x', '--operator', 'ops.ana', '--resource-id', 'x'], /--resource-id/],
    [['--tenant', 'x', '--operator', 'ops.ana', '--cursor', 'zzz'], /--cursor/],
    [['--tenant', 'x', '--operator', 'ops.ana', '--tenant-id', 'y'], /tenant-id/],
  ])('%j => uso inválido (2), sem gravar', async (args, message) => {
    const out = await run(args);
    expect(out.code).toBe(EXIT_USAGE);
    expect(out.stdout).toBe('');
    expect(out.stderr).toMatch(message);
  });
});
