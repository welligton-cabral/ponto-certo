import type { Params } from 'nestjs-pino';

import type { AppConfig } from '#platform/config/app-config.js';

/** Campos nunca registrados em log (docs/architecture/security.md, "Log redaction"). */
export const REDACTED_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.password',
  '*.secret',
  '*.clientSecret',
  '*.template',
  '*.refresh_token',
  '*.access_token',
  '*.code_verifier',
  // Dado pessoal de colaborador (Story 1.7; ADR-013 Adendo A, E8): defesa em profundidade, já
  // que nenhum código de colaboradores registra corpo, parâmetros ou entidade. O curinga cobre
  // um nível; redigir o `externalId` de unidades e marcações é intencional.
  'fullName',
  'externalId',
  '*.fullName',
  '*.externalId',
  // Violação de CHECK (SQLSTATE 23514) chega como P2039 com `Failing row contains (...)`, ou
  // seja, todos os valores da linha; vale para toda tabela. `originalMessage` (nome da
  // constraint, sem valores) continua no log (E8).
  'err.meta.driverAdapterError.cause.detail',
];

export const buildLoggerOptions = (config: AppConfig): Params => ({
  pinoHttp: {
    level: config.logLevel,
    redact: { paths: [...REDACTED_PATHS], censor: '[REDACTED]' },
  },
});
