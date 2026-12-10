import { parseArgs } from 'node:util';

import { NestFactory } from '@nestjs/core';

import {
  ACCESS_LOGS_QUERY_OPTIONS,
  ACCESS_LOGS_QUERY_USAGE,
  AccessLogsQueryCommand,
  parseAccessLogsQueryInput,
} from './access-logs-query.command.js';
import { CliCommandError, CliUsageError } from './cli-errors.js';
import { CliModule } from './cli.module.js';
import type { CliOutput } from './cli-output.js';
import {
  CLIENT_CREATE_OPTIONS,
  CLIENT_CREATE_USAGE,
  ClientCreateCommand,
  parseClientCreateInput,
} from './client-create.command.js';
import { runOAuthGenerateJwks } from './oauth-generate-jwks.command.js';
import {
  parseTenantCreateInput,
  TENANT_CREATE_OPTIONS,
  TENANT_CREATE_USAGE,
  TenantCreateCommand,
} from './tenant-create.command.js';
import {
  parseTenantSetRateLimitInput,
  TENANT_SET_RATE_LIMIT_OPTIONS,
  TENANT_SET_RATE_LIMIT_USAGE,
  TenantSetRateLimitCommand,
} from './tenant-set-rate-limit.command.js';
import { Clock } from '#platform/clock/clock.js';
import {
  type AppEnvironment,
  AppConfigError,
  appEnvFromEnvironment,
  CliConfig,
  REMOTE_APP_ENVS,
} from '#platform/config/app-config.js';

/** Códigos de saída (D9): 0 ok, 1 falha, 2 uso inválido. */
export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

type ParsedValues = Readonly<Record<string, string | boolean | undefined>>;
type Options = NonNullable<Parameters<typeof parseArgs>[0]>['options'];

interface CommandDefinition {
  readonly usage: string;
  readonly options: Options;
  /**
   * O comando não imprime segredo, chave nem dado pessoal e roda também com `APP_ENV`
   * staging/production (ex.: `tenant:set-rate-limit`; ADR-003 Adendo A, T7).
   */
  readonly allowRemoteEnv?: boolean;
  run(values: ParsedValues, io: CliRuntime): Promise<void>;
}

export interface CliRuntime {
  readonly output: CliOutput;
  /** Ambiente lido (padrão: o do processo, via `platform/config`). */
  readonly env?: AppEnvironment;
}

async function withCliContext<T>(
  io: CliRuntime,
  fn: (get: <C>(type: new (...args: never[]) => C) => C) => Promise<T>,
): Promise<T> {
  const config = CliConfig.fromEnvironment(io.env);
  const app = await NestFactory.createApplicationContext(CliModule.register(config, io.output), {
    logger: false,
    abortOnError: false,
  });
  try {
    return await fn((type) => app.get(type));
  } finally {
    await app.close();
  }
}

/** Mapa nome -> comando (um arquivo por comando em `src/cli/`). */
export const COMMANDS: Readonly<Record<string, CommandDefinition>> = {
  'tenant:create': {
    usage: TENANT_CREATE_USAGE,
    options: TENANT_CREATE_OPTIONS,
    run: async (values, io) => {
      const input = parseTenantCreateInput(values);
      await withCliContext(io, (get) => get(TenantCreateCommand).run(input));
    },
  },
  'client:create': {
    usage: CLIENT_CREATE_USAGE,
    options: CLIENT_CREATE_OPTIONS,
    run: async (values, io) => {
      const input = parseClientCreateInput(values);
      await withCliContext(io, (get) => get(ClientCreateCommand).run(input));
    },
  },
  'access-logs:query': {
    usage: ACCESS_LOGS_QUERY_USAGE,
    options: ACCESS_LOGS_QUERY_OPTIONS,
    run: async (values, io) => {
      const input = parseAccessLogsQueryInput(values);
      await withCliContext(io, (get) => get(AccessLogsQueryCommand).run(input));
    },
  },
  'tenant:set-rate-limit': {
    usage: TENANT_SET_RATE_LIMIT_USAGE,
    options: TENANT_SET_RATE_LIMIT_OPTIONS,
    allowRemoteEnv: true,
    run: async (values, io) => {
      const input = parseTenantSetRateLimitInput(values);
      await withCliContext(io, (get) => get(TenantSetRateLimitCommand).run(input));
    },
  },
  'oauth:generate-jwks': {
    usage: 'oauth:generate-jwks',
    options: {},
    run: async (_values, io) => {
      await runOAuthGenerateJwks(io.output, new Clock().now());
    },
  },
};

function usage(output: CliOutput): void {
  output.error('Uso: pnpm --filter @ponto-certo/api cli <comando> [opções]');
  for (const definition of Object.values(COMMANDS)) output.error(`  ${definition.usage}`);
}

/**
 * Executa um comando da CLI e devolve o código de saída. Os comandos que imprimem segredo,
 * link, chave privada ou dado pessoal (`access-logs:query`: `ip`/`userAgent`) recusam
 * `APP_ENV` staging/produção até a 1.15/1.19a definir um canal em AWS que não copie a saída
 * para o CloudWatch Logs (ADR-002 Adendo A, D9; ADR-007 Adendo A, L6). Exceção explícita
 * (`allowRemoteEnv`): `tenant:set-rate-limit`, que só imprime ids e limites (T7).
 */
export async function runCli(argv: readonly string[], io: CliRuntime): Promise<number> {
  const [name, ...rest] = argv;
  const definition = name === undefined ? undefined : COMMANDS[name];
  if (definition === undefined) {
    if (name !== undefined && name !== '--help') io.output.error(`comando desconhecido: ${name}`);
    usage(io.output);
    return EXIT_USAGE;
  }

  try {
    const appEnv = appEnvFromEnvironment(io.env);
    if (definition.allowRemoteEnv !== true && REMOTE_APP_ENVS.includes(appEnv)) {
      io.output.error(
        `${name} imprime segredo, chave ou dado pessoal e é recusado com APP_ENV=${appEnv} ` +
          '(canal de entrega em AWS: Stories 1.15/1.19a).',
      );
      return EXIT_FAILURE;
    }
    const { values } = parseArgs({
      args: [...rest],
      options: definition.options,
      strict: true,
      allowPositionals: false,
    });
    await definition.run(values, io);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof CliUsageError || isParseArgsError(error)) {
      io.output.error(`uso inválido: ${(error as Error).message}`);
      io.output.error(`  ${definition.usage}`);
      return EXIT_USAGE;
    }
    if (error instanceof CliCommandError) {
      io.output.error(`erro: ${error.message}`);
      return EXIT_FAILURE;
    }
    if (error instanceof AppConfigError) {
      io.output.error(`configuração inválida:\n  - ${error.problems.join('\n  - ')}`);
      return EXIT_FAILURE;
    }
    io.output.error(
      `falha inesperada (${error instanceof Error ? error.name : 'erro'}): ${String(
        error instanceof Error ? error.message : error,
      )}`,
    );
    return EXIT_FAILURE;
  }
}

function isParseArgsError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    typeof (error as { code?: unknown }).code === 'string' &&
    String((error as unknown as { code: string }).code).startsWith('ERR_PARSE_ARGS')
  );
}
