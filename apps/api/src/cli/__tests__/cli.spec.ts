import { describe, expect, it } from 'vitest';

import { CliUsageError } from '#cli/cli-errors.js';
import { CliOutput } from '#cli/cli-output.js';
import { parseClientCreateInput } from '#cli/client-create.command.js';
import { parseIntegrationScopes, parseName } from '#cli/integration-client.js';
import { generateLocalJwks, localKid } from '#cli/oauth-generate-jwks.command.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from '#cli/run-cli.js';
import { parseTenantCreateInput } from '#cli/tenant-create.command.js';
import { parseTenantSetRateLimitInput } from '#cli/tenant-set-rate-limit.command.js';
import { parseOAuthJwks } from '#platform/config/oauth-jwks.js';

/** CLI sem banco (Story 1.3a Task 7; ADR-002 Adendo A, D2/D5/D9). */

const capture = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    output: new CliOutput(
      { write: (c: string) => stdout.push(c) },
      { write: (c: string) => stderr.push(c) },
    ),
  };
};

describe('parseIntegrationScopes (D5)', () => {
  it('aceita lista separada por vírgula/espaço, sem duplicatas', () => {
    expect(parseIntegrationScopes('units:read, employees:read units:read')).toEqual([
      'units:read',
      'employees:read',
    ]);
  });

  it.each([
    [undefined, /obrigatório/],
    [' , ', /obrigatório/],
    ['units:delete', /desconhecido/],
    ['access-logs:read', /exclusivo do tenant_admin/],
  ])('%j => CliUsageError', (raw, message) => {
    expect(() => parseIntegrationScopes(raw)).toThrow(CliUsageError);
    expect(() => parseIntegrationScopes(raw)).toThrow(message);
  });

  it('parseName exige texto e limita o tamanho', () => {
    expect(parseName('  ERP  ', '--name')).toBe('ERP');
    expect(() => parseName(' ', '--name')).toThrow(/obrigatório/);
    expect(() => parseName('x'.repeat(201), '--name')).toThrow(/200/);
  });
});

describe('parseTenantCreateInput', () => {
  const base = { name: 'ACME', slug: 'acme', 'admin-email': ' Admin@ACME.test ' };

  it('normaliza e-mail; cliente opcional', () => {
    expect(parseTenantCreateInput(base)).toEqual({
      name: 'ACME',
      slug: 'acme',
      adminEmail: 'admin@acme.test',
    });
    expect(
      parseTenantCreateInput({ ...base, 'client-name': 'ERP', 'client-scopes': 'units:read' }),
    ).toMatchObject({ client: { name: 'ERP', scopes: ['units:read'] } });
  });

  it.each([
    [{ ...base, slug: 'ACME' }, /--slug/],
    [{ ...base, slug: '-acme' }, /--slug/],
    [{ ...base, slug: undefined }, /--slug/],
    [{ ...base, 'admin-email': 'nao-e-email' }, /--admin-email/],
    [{ ...base, 'admin-email': `${'a'.repeat(250)}@x.io` }, /--admin-email/],
    [{ ...base, name: undefined }, /--name/],
    [{ ...base, 'client-name': 'ERP' }, /andam juntos/],
    [{ ...base, 'client-scopes': 'units:read' }, /andam juntos/],
    [{ ...base, 'client-name': 'ERP', 'client-scopes': 'access-logs:read' }, /exclusivo/],
  ])('rejeita %o', (values, message) => {
    expect(() => parseTenantCreateInput(values)).toThrow(message);
  });
});

describe('parseClientCreateInput', () => {
  it('exige --tenant, --name e --scopes', () => {
    expect(parseClientCreateInput({ tenant: ' acme ', name: 'ERP', scopes: 'units:read' })).toEqual(
      { tenant: 'acme', name: 'ERP', scopes: ['units:read'] },
    );
    expect(() => parseClientCreateInput({ name: 'ERP', scopes: 'units:read' })).toThrow(/--tenant/);
    expect(() => parseClientCreateInput({ tenant: 'a', scopes: 'units:read' })).toThrow(/--name/);
    expect(() => parseClientCreateInput({ tenant: 'a', name: 'x' })).toThrow(/--scopes/);
  });
});

describe('oauth:generate-jwks (D2)', () => {
  it('kid local-AAAAMMDD-6hex', () => {
    expect(localKid(new Date('2026-11-17T23:00:00Z'))).toMatch(/^local-20261117-[0-9a-f]{6}$/);
  });

  it('gera um JWKS privado ES256 válido para o AppConfig', async () => {
    const jwks = await generateLocalJwks(new Date('2026-11-17T00:00:00Z'));
    const parsed = parseOAuthJwks(JSON.stringify(jwks), { rejectLocalKeys: false });
    expect(parsed.problems).toEqual([]);
    expect(parseOAuthJwks(JSON.stringify(jwks), { rejectLocalKeys: true }).problems).not.toEqual(
      [],
    );
  });
});

describe('runCli (códigos de saída; D9)', () => {
  it('oauth:generate-jwks imprime um JWKS no stdout e sai com 0', async () => {
    const io = capture();
    await expect(
      runCli(['oauth:generate-jwks'], { output: io.output, env: { APP_ENV: 'local' } }),
    ).resolves.toBe(EXIT_OK);
    const printed = JSON.parse(io.stdout.join('')) as { keys: { kid: string; d: string }[] };
    expect(printed.keys[0]?.kid).toMatch(/^local-/);
    expect(printed.keys[0]?.d).toBeTruthy();
    expect(io.stderr).toEqual([]);
  });

  it.each(['staging', 'production'])(
    'todo comando que imprime segredo ou dado pessoal é recusado com APP_ENV=%s',
    async (appEnv) => {
      for (const args of [
        ['oauth:generate-jwks'],
        ['tenant:create', '--name', 'A', '--slug', 'a', '--admin-email', 'a@a.io'],
        ['client:create', '--tenant', 'a', '--name', 'A', '--scopes', 'units:read'],
        ['access-logs:query', '--tenant', 'a', '--operator', 'ops.ana'],
      ]) {
        const io = capture();
        await expect(runCli(args, { output: io.output, env: { APP_ENV: appEnv } })).resolves.toBe(
          EXIT_FAILURE,
        );
        expect(io.stdout).toEqual([]);
        expect(io.stderr.join('')).toMatch(/recusado/);
      }
    },
  );

  it('sem comando, --help ou comando desconhecido => uso (2)', async () => {
    for (const argv of [[], ['--help'], ['tenant:delete']]) {
      const io = capture();
      await expect(runCli(argv, { output: io.output, env: {} })).resolves.toBe(EXIT_USAGE);
      expect(io.stderr.join('')).toMatch(/Uso: pnpm --filter @ponto-certo\/api cli/);
    }
  });

  it.each([
    [['tenant:create', '--nome', 'x']],
    [['tenant:create', 'posicional']],
    [['tenant:create', '--name', 'A', '--slug', 'A!', '--admin-email', 'a@a.io']],
  ])('argumento inválido %j => uso (2)', async (argv) => {
    const io = capture();
    await expect(runCli(argv, { output: io.output, env: { APP_ENV: 'local' } })).resolves.toBe(
      EXIT_USAGE,
    );
    expect(io.stderr.join('')).toMatch(/uso inválido/);
  });

  it('APP_ENV ausente ou configuração do banco ausente => falha (1) com a lista de problemas', async () => {
    const missingEnv = capture();
    await expect(
      runCli(['oauth:generate-jwks'], { output: missingEnv.output, env: {} }),
    ).resolves.toBe(EXIT_FAILURE);
    expect(missingEnv.stderr.join('')).toMatch(/APP_ENV é obrigatória/);

    const missingDb = capture();
    await expect(
      runCli(['client:create', '--tenant', 'a', '--name', 'A', '--scopes', 'units:read'], {
        output: missingDb.output,
        env: { APP_ENV: 'local' },
      }),
    ).resolves.toBe(EXIT_FAILURE);
    expect(missingDb.stderr.join('')).toMatch(/DATABASE_URL_OPS é obrigatória/);
  });

  it('falha inesperada (banco inalcançável) => 1 com mensagem', async () => {
    const io = capture();
    await expect(
      runCli(['client:create', '--tenant', 'a', '--name', 'A', '--scopes', 'units:read'], {
        output: io.output,
        env: {
          APP_ENV: 'local',
          PUBLIC_BASE_URL: 'http://localhost:3000',
          DATABASE_URL_OPS: 'postgresql://pontocerto_ops:x@127.0.0.1:1/pontocerto',
        },
      }),
    ).resolves.toBe(EXIT_FAILURE);
    expect(io.stderr.join('')).toMatch(/falha inesperada/);
  });
});

describe('tenant:set-rate-limit (Story 1.5; ADR-003 Adendo A, T7)', () => {
  const base = { tenant: 'acme', operator: 'ops.ana' };

  it('aceita número, "default" (NULL) e só um dos dois limites', () => {
    expect(
      parseTenantSetRateLimitInput({
        ...base,
        'tenant-per-min': '1000',
        'token-per-min': 'default',
      }),
    ).toEqual({ tenant: 'acme', operator: 'ops.ana', tenantPerMin: 1000, tokenPerMin: null });
    expect(parseTenantSetRateLimitInput({ ...base, 'token-per-min': ' 1 ' })).toEqual({
      tenant: 'acme',
      operator: 'ops.ana',
      tokenPerMin: 1,
    });
    expect(parseTenantSetRateLimitInput({ ...base, 'tenant-per-min': '100000' })).toMatchObject({
      tenantPerMin: 100000,
    });
  });

  it.each([
    [{ ...base }, /ao menos um/],
    [{ ...base, 'tenant-per-min': '0' }, /--tenant-per-min/],
    [{ ...base, 'tenant-per-min': '100001' }, /--tenant-per-min/],
    [{ ...base, 'token-per-min': '2.5' }, /--token-per-min/],
    [{ ...base, 'token-per-min': '-1' }, /--token-per-min/],
    [{ ...base, 'token-per-min': 'DEFAULT' }, /--token-per-min/],
    [{ ...base, 'token-per-min': true }, /--token-per-min/],
    [{ operator: 'ops.ana', 'token-per-min': '5' }, /--tenant/],
    [{ tenant: 'acme', 'token-per-min': '5' }, /--operator/],
    [{ ...base, operator: 'ana@pontocerto.io', 'token-per-min': '5' }, /--operator/],
  ])('uso inválido %# => CliUsageError', (values, message) => {
    expect(() => parseTenantSetRateLimitInput(values)).toThrow(CliUsageError);
    expect(() => parseTenantSetRateLimitInput(values)).toThrow(message);
  });

  it.each(['staging', 'production'])(
    'não é recusado com APP_ENV=%s (só imprime ids e limites)',
    async (appEnv) => {
      const io = capture();
      await expect(
        runCli(
          [
            'tenant:set-rate-limit',
            '--tenant',
            'a',
            '--operator',
            'ops.ana',
            '--token-per-min',
            '5',
          ],
          { output: io.output, env: { APP_ENV: appEnv } },
        ),
      ).resolves.toBe(EXIT_FAILURE);
      expect(io.stderr.join('')).not.toMatch(/recusado/);
      expect(io.stderr.join('')).toMatch(/DATABASE_URL_OPS é obrigatória/);
    },
  );

  it('uso inválido pelo runCli => 2', async () => {
    const io = capture();
    await expect(
      runCli(['tenant:set-rate-limit', '--tenant', 'a', '--operator', 'ops.ana'], {
        output: io.output,
        env: { APP_ENV: 'local' },
      }),
    ).resolves.toBe(EXIT_USAGE);
    expect(io.stderr.join('')).toMatch(/tenant:set-rate-limit --tenant/);
  });

  it('CliOutput.event escreve uma linha JSON no stderr', () => {
    const io = capture();
    io.output.event({ event: 'x.y', tenantId: 't' });
    expect(io.stdout).toEqual([]);
    expect(JSON.parse(io.stderr.join(''))).toEqual({ level: 'info', event: 'x.y', tenantId: 't' });
  });
});
