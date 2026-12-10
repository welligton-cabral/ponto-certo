import 'reflect-metadata';

import { CliOutput } from './cli/cli-output.js';
import { runCli } from './cli/run-cli.js';

/**
 * CLI operacional (ADR-002 Adendo A, D9): `tenant:create`, `client:create`,
 * `oauth:generate-jwks`, `access-logs:query` (ADR-007 Adendo A, L6) e `tenant:set-rate-limit`
 * (ADR-003 Adendo A, T7). Uso local: `pnpm --filter @ponto-certo/api cli <comando> [opções]`.
 * Configuração só via `platform/config` (`CliConfig`; `DATABASE_URL_OPS`).
 */
process.exitCode = await runCli(process.argv.slice(2), {
  output: new CliOutput(process.stdout, process.stderr),
});
