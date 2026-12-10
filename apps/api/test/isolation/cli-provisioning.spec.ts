import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CliCommandError } from '../../src/cli/cli-errors.js';
import { CliOutput } from '../../src/cli/cli-output.js';
import { ClientCreateCommand } from '../../src/cli/client-create.command.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from '../../src/cli/run-cli.js';
import { PASSWORD_SETUP_TTL_MS, TenantCreateCommand } from '../../src/cli/tenant-create.command.js';
import { createIsolationHarness, type IsolationHarness } from '../setup/isolation-harness.js';
import { TEST_BASE_URL } from '../support/test-app.js';
import { verifyClientSecret } from '#modules/auth/client-secret.js';
import { CliConfig } from '#platform/config/app-config.js';

/**
 * CLI de provisionamento contra PostgreSQL real como `pontocerto_ops` (Story 1.3a AC4; ADR-002
 * Adendo A, D1/D4/D9/D10): sucesso, atomicidade, duplicidade, privilégios mínimos e
 * códigos de saída.
 */

const NOW = new Date('2026-11-17T12:00:00.000Z');

let h: IsolationHarness;
let stdout: string[];
let output: CliOutput;
let tenantCreate: TenantCreateCommand;
let clientCreate: ClientCreateCommand;

const unique = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  h = await createIsolationHarness();
  stdout = [];
  output = new CliOutput({ write: (c: string) => stdout.push(c) }, { write: () => true });
  const config = new CliConfig({
    appEnv: 'test',
    version: '0.0.0',
    publicBaseUrl: TEST_BASE_URL,
    databaseUrlOps: h.urlFor('pontocerto_ops'),
  });
  tenantCreate = new TenantCreateCommand(h.ops, config, { now: () => NOW }, output);
  clientCreate = new ClientCreateCommand(h.ops, output);
});

afterAll(async () => {
  await h?.close();
});

describe('tenant:create (AC4)', () => {
  it('cria tenant + settings + admin convidado (link 24 h, só SHA-256 no banco) + cliente', async () => {
    const slug = unique('acme');
    const email = `${slug}@Example.test`;
    stdout.length = 0;
    const result = await tenantCreate.run({
      name: 'ACME',
      slug,
      adminEmail: email.toLowerCase(),
      client: { name: 'ERP', scopes: ['units:read', 'punches:write'] },
    });

    const tenant = await h.migrator.tenant.findUniqueOrThrow({ where: { slug } });
    expect(tenant).toMatchObject({ id: result.tenantId, name: 'ACME', status: 'active' });
    await expect(h.migrator.tenantSettings.count({ where: { tenantId: tenant.id } })).resolves.toBe(
      1,
    );

    const token = /#token=([\w-]+)$/.exec(result.passwordSetupLink)?.[1] ?? '';
    expect(result.passwordSetupLink).toBe(`${TEST_BASE_URL}/oauth/password-setup#token=${token}`);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    const admin = await h.migrator.userAccount.findUniqueOrThrow({
      where: { email: email.toLowerCase() },
    });
    expect(admin).toMatchObject({
      ownerTenantId: tenant.id,
      role: 'tenant_admin',
      status: 'invited',
      passwordHash: null,
      passwordSetupTokenHash: createHash('sha256').update(token).digest('hex'),
      passwordSetupExpiresAt: new Date(NOW.getTime() + PASSWORD_SETUP_TTL_MS),
    });

    const client = await h.migrator.oAuthClient.findUniqueOrThrow({
      where: { clientId: result.client?.clientId ?? '' },
    });
    expect(client).toMatchObject({
      ownerTenantId: tenant.id,
      kind: 'confidential',
      status: 'active',
      grantTypes: ['client_credentials'],
      scopes: ['units:read', 'punches:write'],
    });
    expect(result.client?.clientId).toMatch(/^kci_[\w-]{22}$/);
    expect(result.client?.clientSecret).toMatch(/^kcs_[\w-]{43}$/);
    await expect(verifyClientSecret(result.client?.clientSecret, client.secretHash)).resolves.toBe(
      true,
    );

    // Segredo e link impressos uma única vez, só pela CliOutput.
    const printed = stdout.join('');
    expect(printed.split(result.client?.clientSecret ?? '-').length - 1).toBe(1);
    expect(printed.split(token).length - 1).toBe(1);
  });

  it('slug duplicado => erro claro e nada gravado', async () => {
    const slug = unique('dup');
    await tenantCreate.run({ name: 'X', slug, adminEmail: `${slug}@a.test` });
    await expect(
      tenantCreate.run({ name: 'Y', slug, adminEmail: `${slug}-2@a.test` }),
    ).rejects.toThrow(CliCommandError);
    await expect(
      h.migrator.userAccount.count({ where: { email: `${slug}-2@a.test` } }),
    ).resolves.toBe(0);
  });

  it('e-mail duplicado => erro e o tenant novo não é criado (transação única)', async () => {
    const first = unique('mail');
    await tenantCreate.run({ name: 'X', slug: first, adminEmail: `${first}@a.test` });
    const second = unique('mail');
    await expect(
      tenantCreate.run({ name: 'Y', slug: second, adminEmail: `${first}@a.test` }),
    ).rejects.toThrow(/e-mail/);
    await expect(h.migrator.tenant.count({ where: { slug: second } })).resolves.toBe(0);
  });

  it('falha no último passo da transação de provisionamento desfaz tudo', async () => {
    const slug = unique('atomic');
    const created = await tenantCreate.run({
      name: 'X',
      slug,
      adminEmail: `${slug}@a.test`,
      client: { name: 'C', scopes: ['units:read'] },
    });
    const existing = await h.migrator.oAuthClient.findUniqueOrThrow({
      where: { clientId: created.client?.clientId ?? '' },
    });
    const before = await h.migrator.tenant.count();
    const slug2 = unique('atomic');
    // Mesma sequência do tenant:create, com client_id duplicado no último INSERT.
    await expect(
      h.ops.provisioningTx(async (tx) => {
        const tenant = await tx.client.tenant.create({ data: { name: 'Z', slug: slug2 } });
        await tx.enterTenant(tenant.id);
        await tx.client.tenantSettings.create({ data: { tenantId: tenant.id } });
        await tx.client.oAuthClient.create({
          data: {
            clientId: existing.clientId,
            ownerTenantId: tenant.id,
            name: 'dup',
            kind: 'confidential',
            secretHash: existing.secretHash,
            grantTypes: ['client_credentials'],
            scopes: ['units:read'],
          },
        });
      }),
    ).rejects.toThrow();
    await expect(h.migrator.tenant.count()).resolves.toBe(before);
    await expect(h.migrator.tenant.count({ where: { slug: slug2 } })).resolves.toBe(0);
  });
});

describe('client:create (AC4)', () => {
  it('cria cliente para tenant existente (por id e por slug), segredo exibido uma vez', async () => {
    const tenant = await h.createTenant('cc');
    stdout.length = 0;
    const byId = await clientCreate.run({
      tenant: tenant.id.toUpperCase(),
      name: 'Integração',
      scopes: ['employees:read'],
    });
    const bySlug = await clientCreate.run({
      tenant: tenant.slug,
      name: 'Outra',
      scopes: ['units:write'],
    });
    expect(byId.tenantId).toBe(tenant.id);
    expect(bySlug.tenantId).toBe(tenant.id);
    expect(byId.clientId).not.toBe(bySlug.clientId);
    const rows = await h.migrator.oAuthClient.findMany({ where: { ownerTenantId: tenant.id } });
    expect(rows).toHaveLength(2);
    expect(stdout.join('').split(byId.clientSecret).length - 1).toBe(1);
  });

  it('tenant inexistente => erro claro', async () => {
    await expect(
      clientCreate.run({ tenant: 'nao-existe', name: 'X', scopes: ['units:read'] }),
    ).rejects.toThrow(/tenant inexistente/);
    await expect(
      clientCreate.run({ tenant: randomUUID(), name: 'X', scopes: ['units:read'] }),
    ).rejects.toThrow(CliCommandError);
  });
});

describe('pontocerto_ops: privilégio mínimo (D4)', () => {
  it('conecta como pontocerto_ops, sem BYPASSRLS nem superuser', async () => {
    await expect(h.ops.currentRole()).resolves.toEqual({
      name: 'pontocerto_ops',
      superuser: false,
      bypassRls: false,
    });
  });

  it('sem contexto de tenant não lê tenant_settings (KT001); no contexto de A não vê B', async () => {
    const tenantA = await h.createTenant('ops-a');
    const tenantB = await h.createTenant('ops-b');
    for (const t of [tenantA, tenantB]) {
      await h.ctx.runInTenant(t.id, () =>
        h.tenantPrisma.client.tenantSettings.create({ data: {} }),
      );
    }
    await expect(h.ops.provisioningTx((tx) => tx.client.tenantSettings.findMany())).rejects.toThrow(
      /tenant context missing/,
    );
    const seen = await h.ops.provisioningTx(async (tx) => {
      await tx.enterTenant(tenantA.id);
      return tx.client.tenantSettings.findMany({ select: { tenantId: true } });
    });
    expect(seen).toEqual([{ tenantId: tenantA.id }]);
  });

  it('não insere tenant_settings para outro tenant (WITH CHECK)', async () => {
    const tenantA = await h.createTenant('ops-wc-a');
    const tenantB = await h.createTenant('ops-wc-b');
    await expect(
      h.ops.provisioningTx(async (tx) => {
        await tx.enterTenant(tenantA.id);
        await tx.client.tenantSettings.create({ data: { tenantId: tenantB.id } });
      }),
    ).rejects.toThrow(/row-level security/);
  });

  type Tx = Parameters<Parameters<IsolationHarness['ops']['provisioningTx']>[0]>[0];
  it.each<[string, (tx: Tx) => Promise<unknown>]>([
    ['UPDATE em app.tenants', (tx) => tx.client.$executeRaw`UPDATE app.tenants SET name = name`],
    ['DELETE em auth.oauth_clients', (tx) => tx.client.$executeRaw`DELETE FROM auth.oauth_clients`],
    [
      'UPDATE em auth.user_accounts',
      (tx) => tx.client.$executeRaw`UPDATE auth.user_accounts SET email = email`,
    ],
    ['SELECT em auth.oidc_payloads', (tx) => tx.client.$queryRaw`SELECT 1 FROM auth.oidc_payloads`],
  ])('%s => permission denied', async (_label, run) => {
    await expect(h.ops.provisioningTx(run)).rejects.toThrow(/permission denied/);
  });
});

describe('runCli (main.cli.ts) contra o banco real', () => {
  const sink = (): { lines: string[]; output: CliOutput } => {
    const lines: string[] = [];
    const write = (chunk: string): boolean => lines.push(chunk) > 0;
    return { lines, output: new CliOutput({ write }, { write }) };
  };

  const env = (): Record<string, string> => ({
    APP_ENV: 'local',
    PUBLIC_BASE_URL: TEST_BASE_URL,
    DATABASE_URL_OPS: h.urlFor('pontocerto_ops'),
  });

  it('tenant:create e client:create => exit 0 (contexto Nest + OpsDatabaseModule)', async () => {
    const slug = unique('cli');
    const created = sink();
    await expect(
      runCli(
        ['tenant:create', '--name', 'CLI', '--slug', slug, '--admin-email', `${slug}@cli.test`],
        { output: created.output, env: env() },
      ),
    ).resolves.toBe(EXIT_OK);
    expect(created.lines.join('')).toContain(`slug: ${slug}`);

    const client = sink();
    await expect(
      runCli(['client:create', '--tenant', slug, '--name', 'ERP', '--scopes', 'units:read'], {
        output: client.output,
        env: env(),
      }),
    ).resolves.toBe(EXIT_OK);
    expect(client.lines.join('')).toMatch(/client_secret: kcs_/);
  });

  it('duplicidade => exit 1 com mensagem; uso inválido => exit 2', async () => {
    const slug = unique('cli-dup');
    const args = [
      'tenant:create',
      '--name',
      'A',
      '--slug',
      slug,
      '--admin-email',
      `${slug}@x.test`,
    ];
    await runCli(args, { output: sink().output, env: env() });
    const again = sink();
    await expect(runCli(args, { output: again.output, env: env() })).resolves.toBe(EXIT_FAILURE);
    expect(again.lines.join('')).toMatch(/já existe tenant/);
    await expect(
      runCli(['client:create', '--tenant', slug, '--name', 'X', '--scopes', 'access-logs:read'], {
        output: sink().output,
        env: env(),
      }),
    ).resolves.toBe(EXIT_USAGE);
  });

  it('DATABASE_URL_OPS com papel BYPASSRLS => exit 1 (guarda de papel; D4)', async () => {
    const out = sink();
    await expect(
      runCli(['client:create', '--tenant', 'x', '--name', 'X', '--scopes', 'units:read'], {
        output: out.output,
        env: { ...env(), DATABASE_URL_OPS: h.urlFor('pontocerto_migrator') },
      }),
    ).resolves.toBe(EXIT_FAILURE);
    expect(out.lines.join('')).toMatch(/DATABASE_URL_OPS.*BYPASSRLS/);
  });
});
