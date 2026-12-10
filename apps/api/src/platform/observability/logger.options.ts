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
];

export const buildLoggerOptions = (config: AppConfig): Params => ({
  pinoHttp: {
    level: config.logLevel,
    redact: { paths: [...REDACTED_PATHS], censor: '[REDACTED]' },
  },
});
