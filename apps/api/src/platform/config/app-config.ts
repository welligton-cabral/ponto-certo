import { readFileSync } from 'node:fs';

import {
  type OAuthJwks,
  type OAuthPublicJwks,
  parseOAuthJwks,
  toPublicJwks,
} from '#platform/config/oauth-jwks.js';

export const APP_ENVS = ['local', 'test', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Variáveis de ambiente lidas por esta configuração (Stories 1.1, 1.2, 1.3a e 1.5). */
export type AppEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * Limites de requisição por janela de 60 s (ADR-003 Adendo A, T2; OQ-07, OQ-33). Os dois
 * do `/v1` são o default do ambiente e aceitam override por tenant (T7); os do
 * `POST /oauth/token` são só por ambiente.
 */
export interface RateLimitValues {
  /** `RATE_LIMIT_TENANT_PER_MIN`: agregado por tenant no `/v1` (600). */
  readonly tenantPerMin: number;
  /** `RATE_LIMIT_TOKEN_PER_MIN`: por token (`client_id` ou `sub`+`client_id`) no `/v1` (120). */
  readonly tokenPerMin: number;
  /** `RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN`: por `client_id` em `POST /oauth/token` (20). */
  readonly oauthTokenClientPerMin: number;
  /** `RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN`: por IP em `POST /oauth/token` (60). */
  readonly oauthTokenIpPerMin: number;
}

/** Configuração da API (`main.api.ts`). Não inclui `DATABASE_URL_OPS` (ADR-002 Adendo A, D4). */
export interface AppConfigValues {
  readonly appEnv: AppEnv;
  readonly port: number;
  readonly logLevel: LogLevel;
  /** Campo `version` de apps/api/package.json. */
  readonly version: string;
  /** SHA do commit implantado (`GIT_COMMIT_SHA`); `"local"` quando ausente. */
  readonly commit: string;
  /** URL PostgreSQL do papel `pontocerto_app` (`DATABASE_URL_APP`), sujeito a RLS. */
  readonly databaseUrlApp: string;
  /** URL PostgreSQL do papel `pontocerto_auth` (`DATABASE_URL_AUTH`), só para `modules/auth`. */
  readonly databaseUrlAuth: string;
  /** Origem pública da API (`PUBLIC_BASE_URL`, sem barra final). */
  readonly publicBaseUrl: string;
  /** JWKS privado de assinatura (`OAUTH_JWKS`; ADR-002 Adendo A, D2). */
  readonly oauthJwks: OAuthJwks;
  /** TTL do access token em segundos (`OAUTH_ACCESS_TOKEN_TTL_SECONDS`, 60–3600). */
  readonly oauthAccessTokenTtlSeconds: number;
  /**
   * URL do Valkey (`VALKEY_URL`, `redis:`/`rediss:`; ADR-003 Adendo A, T11). Pode conter
   * senha: segredo, nunca logada nem ecoada em erro de configuração.
   */
  readonly valkeyUrl: string;
  /** Limites de requisição (T2). */
  readonly rateLimits: RateLimitValues;
}

/** Configuração da CLI de provisionamento (`main.cli.ts`; ADR-002 Adendo A, D4/D9). */
export interface CliConfigValues {
  readonly appEnv: AppEnv;
  readonly version: string;
  /** Origem pública da API: base do link de definição de senha do admin (D10). */
  readonly publicBaseUrl: string;
  /** URL PostgreSQL do papel `pontocerto_ops` (`DATABASE_URL_OPS`); a API não lê. */
  readonly databaseUrlOps: string;
}

export const DEFAULT_PORT = 3000;
export const DEFAULT_LOG_LEVEL: LogLevel = 'info';
export const LOCAL_COMMIT = 'local';
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 900;
export const MIN_ACCESS_TOKEN_TTL_SECONDS = 60;
export const MAX_ACCESS_TOKEN_TTL_SECONDS = 3600;
/** Defaults dos limites (T2; OQ-07, OQ-33) e faixa aceita (1 a 100 000). */
export const DEFAULT_RATE_LIMITS: RateLimitValues = Object.freeze({
  tenantPerMin: 600,
  tokenPerMin: 120,
  oauthTokenClientPerMin: 20,
  oauthTokenIpPerMin: 60,
});
export const MIN_RATE_LIMIT_PER_MIN = 1;
export const MAX_RATE_LIMIT_PER_MIN = 100_000;
/** Ambientes onde chaves locais e comandos que imprimem segredo são recusados (D2, D9). */
export const REMOTE_APP_ENVS: readonly AppEnv[] = ['staging', 'production'];

const POSTGRES_URL_PROTOCOLS = ['postgresql:', 'postgres:'];
const VALKEY_URL_PROTOCOLS = ['redis:', 'rediss:'];
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const INTEGER_PATTERN = /^\d+$/;
const MAX_TCP_PORT = 65_535;

/** Configuração inválida: a aplicação não deve subir (falha rápida). */
export class AppConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Configuração inválida: ${problems.join('; ')}`);
    this.name = 'AppConfigError';
  }
}

/** Coletor de problemas: a configuração reúne todos antes de falhar. */
type Problems = string[];

const isOneOf = <T extends string>(values: readonly T[], value: string): value is T =>
  (values as readonly string[]).includes(value);

const blankToUndefined = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const isPostgresUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return POSTGRES_URL_PROTOCOLS.includes(url.protocol) && url.hostname !== '';
  } catch {
    return false;
  }
};

function parseAppEnv(env: AppEnvironment, problems: Problems): AppEnv {
  const raw = blankToUndefined(env.APP_ENV);
  if (raw === undefined) {
    problems.push(`APP_ENV é obrigatória (${APP_ENVS.join(' | ')})`);
  } else if (isOneOf(APP_ENVS, raw)) {
    return raw;
  } else {
    problems.push(`APP_ENV inválida: use ${APP_ENVS.join(' | ')}`);
  }
  return 'local';
}

function parsePostgresUrl(
  env: AppEnvironment,
  name: string,
  role: string,
  problems: Problems,
): string {
  const raw = blankToUndefined(env[name]);
  if (raw === undefined) {
    problems.push(`${name} é obrigatória (URL PostgreSQL do papel ${role})`);
    return '';
  }
  if (!isPostgresUrl(raw)) {
    problems.push(`${name} inválida: use postgresql://usuario:senha@host:porta/banco`);
    return '';
  }
  return raw;
}

/** `PUBLIC_BASE_URL`: origem http(s) sem caminho, query, fragmento ou credenciais. */
function parsePublicBaseUrl(env: AppEnvironment, problems: Problems): string {
  const raw = blankToUndefined(env.PUBLIC_BASE_URL);
  if (raw === undefined) {
    problems.push('PUBLIC_BASE_URL é obrigatória (ex.: http://localhost:3000)');
    return '';
  }
  try {
    const url = new URL(raw);
    const onlyOrigin =
      url.pathname === '/' && url.search === '' && url.hash === '' && url.username === '';
    if ((url.protocol === 'http:' || url.protocol === 'https:') && onlyOrigin) {
      return url.origin;
    }
  } catch {
    // cai no problema abaixo
  }
  problems.push('PUBLIC_BASE_URL inválida: use a origem http(s) da API, sem caminho');
  return '';
}

function parseVersion(packageVersion: string, problems: Problems): string {
  const version = packageVersion.trim();
  if (!version) problems.push('versão da API ausente em apps/api/package.json');
  return version;
}

function parseAccessTokenTtl(env: AppEnvironment, problems: Problems): number {
  const raw = blankToUndefined(env.OAUTH_ACCESS_TOKEN_TTL_SECONDS);
  if (raw === undefined) return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const parsed = Number(raw);
  if (
    INTEGER_PATTERN.test(raw) &&
    parsed >= MIN_ACCESS_TOKEN_TTL_SECONDS &&
    parsed <= MAX_ACCESS_TOKEN_TTL_SECONDS
  ) {
    return parsed;
  }
  problems.push(
    `OAUTH_ACCESS_TOKEN_TTL_SECONDS inválida: inteiro entre ${MIN_ACCESS_TOKEN_TTL_SECONDS} e ${MAX_ACCESS_TOKEN_TTL_SECONDS}`,
  );
  return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
}

/**
 * `VALKEY_URL` obrigatória (T11): `redis:`/`rediss:` com host; `rediss:` (TLS) em
 * staging/production. As mensagens nunca ecoam o valor (pode conter senha).
 */
function parseValkeyUrl(env: AppEnvironment, appEnv: AppEnv, problems: Problems): string {
  const raw = blankToUndefined(env.VALKEY_URL);
  if (raw === undefined) {
    problems.push('VALKEY_URL é obrigatória (ex.: redis://localhost:6379)');
    return '';
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push('VALKEY_URL inválida: use redis://host:porta ou rediss://host:porta');
    return '';
  }
  if (!VALKEY_URL_PROTOCOLS.includes(url.protocol) || url.hostname === '') {
    problems.push('VALKEY_URL inválida: use redis://host:porta ou rediss://host:porta');
    return '';
  }
  if (REMOTE_APP_ENVS.includes(appEnv) && url.protocol !== 'rediss:') {
    problems.push(`VALKEY_URL deve usar rediss: (TLS) com APP_ENV=${appEnv}`);
    return '';
  }
  return raw;
}

function parseRateLimit(
  env: AppEnvironment,
  name: string,
  fallback: number,
  problems: Problems,
): number {
  const raw = blankToUndefined(env[name]);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (
    INTEGER_PATTERN.test(raw) &&
    parsed >= MIN_RATE_LIMIT_PER_MIN &&
    parsed <= MAX_RATE_LIMIT_PER_MIN
  ) {
    return parsed;
  }
  problems.push(
    `${name} inválida: inteiro entre ${String(MIN_RATE_LIMIT_PER_MIN)} e ${String(MAX_RATE_LIMIT_PER_MIN)}`,
  );
  return fallback;
}

function parseRateLimits(env: AppEnvironment, problems: Problems): RateLimitValues {
  return {
    tenantPerMin: parseRateLimit(
      env,
      'RATE_LIMIT_TENANT_PER_MIN',
      DEFAULT_RATE_LIMITS.tenantPerMin,
      problems,
    ),
    tokenPerMin: parseRateLimit(
      env,
      'RATE_LIMIT_TOKEN_PER_MIN',
      DEFAULT_RATE_LIMITS.tokenPerMin,
      problems,
    ),
    oauthTokenClientPerMin: parseRateLimit(
      env,
      'RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN',
      DEFAULT_RATE_LIMITS.oauthTokenClientPerMin,
      problems,
    ),
    oauthTokenIpPerMin: parseRateLimit(
      env,
      'RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN',
      DEFAULT_RATE_LIMITS.oauthTokenIpPerMin,
      problems,
    ),
  };
}

const EMPTY_JWKS: OAuthJwks = Object.freeze({ keys: Object.freeze([]) });

function parseJwks(env: AppEnvironment, appEnv: AppEnv, problems: Problems): OAuthJwks {
  const raw = blankToUndefined(env.OAUTH_JWKS);
  if (raw === undefined) {
    problems.push(
      'OAUTH_JWKS é obrigatória (JWKS privado ES256; local: pnpm --filter @ponto-certo/api cli oauth:generate-jwks)',
    );
    return EMPTY_JWKS;
  }
  const result = parseOAuthJwks(raw, { rejectLocalKeys: REMOTE_APP_ENVS.includes(appEnv) });
  problems.push(...result.problems);
  return result.jwks ?? EMPTY_JWKS;
}

/**
 * Configuração da **API**. Função pura (sem I/O) para ser testável; reúne todos os
 * problemas antes de falhar. Não lê `DATABASE_URL_OPS` (ADR-002 Adendo A, D4). A CLI
 * (`parseCliConfig`) não lê `VALKEY_URL` nem os limites (ADR-003 Adendo A, T11).
 */
export function parseAppConfig(env: AppEnvironment, packageVersion: string): AppConfigValues {
  const problems: Problems = [];

  const appEnv = parseAppEnv(env, problems);

  const rawPort = blankToUndefined(env.PORT);
  let port = DEFAULT_PORT;
  if (rawPort !== undefined) {
    const parsed = Number(rawPort);
    if (INTEGER_PATTERN.test(rawPort) && parsed >= 1 && parsed <= MAX_TCP_PORT) {
      port = parsed;
    } else {
      problems.push(`PORT inválida: inteiro entre 1 e ${MAX_TCP_PORT}`);
    }
  }

  const rawLogLevel = blankToUndefined(env.LOG_LEVEL);
  let logLevel = DEFAULT_LOG_LEVEL;
  if (rawLogLevel !== undefined) {
    if (isOneOf(LOG_LEVELS, rawLogLevel)) {
      logLevel = rawLogLevel;
    } else {
      problems.push(`LOG_LEVEL inválida: use ${LOG_LEVELS.join(' | ')}`);
    }
  }

  const rawCommit = blankToUndefined(env.GIT_COMMIT_SHA);
  let commit = LOCAL_COMMIT;
  if (rawCommit !== undefined) {
    if (COMMIT_SHA_PATTERN.test(rawCommit)) {
      commit = rawCommit.toLowerCase();
    } else {
      problems.push('GIT_COMMIT_SHA inválida: SHA hexadecimal de 7 a 40 caracteres');
    }
  }

  const databaseUrlApp = parsePostgresUrl(env, 'DATABASE_URL_APP', 'pontocerto_app', problems);
  const databaseUrlAuth = parsePostgresUrl(env, 'DATABASE_URL_AUTH', 'pontocerto_auth', problems);
  const publicBaseUrl = parsePublicBaseUrl(env, problems);
  const oauthJwks = parseJwks(env, appEnv, problems);
  const oauthAccessTokenTtlSeconds = parseAccessTokenTtl(env, problems);
  const valkeyUrl = parseValkeyUrl(env, appEnv, problems);
  const rateLimits = parseRateLimits(env, problems);
  const version = parseVersion(packageVersion, problems);

  if (problems.length > 0) {
    throw new AppConfigError(problems);
  }

  return {
    appEnv,
    port,
    logLevel,
    version,
    commit,
    databaseUrlApp,
    databaseUrlAuth,
    publicBaseUrl,
    oauthJwks,
    oauthAccessTokenTtlSeconds,
    valkeyUrl,
    rateLimits,
  };
}

/**
 * Configuração da **CLI** de provisionamento (D4/D9): só `APP_ENV`, `PUBLIC_BASE_URL` e
 * `DATABASE_URL_OPS`. Função pura; reúne todos os problemas antes de falhar.
 */
export function parseCliConfig(env: AppEnvironment, packageVersion: string): CliConfigValues {
  const problems: Problems = [];
  const appEnv = parseAppEnv(env, problems);
  const publicBaseUrl = parsePublicBaseUrl(env, problems);
  const databaseUrlOps = parsePostgresUrl(env, 'DATABASE_URL_OPS', 'pontocerto_ops', problems);
  const version = parseVersion(packageVersion, problems);
  if (problems.length > 0) {
    throw new AppConfigError(problems);
  }
  return { appEnv, version, publicBaseUrl, databaseUrlOps };
}

/** Lê o campo `version` de apps/api/package.json (mesmo caminho relativo em src/ e dist/). */
export function readPackageVersion(): string {
  const packageJsonUrl = new URL('../../../package.json', import.meta.url);
  const parsed: unknown = JSON.parse(readFileSync(packageJsonUrl, 'utf8'));
  if (typeof parsed === 'object' && parsed !== null && 'version' in parsed) {
    return typeof parsed.version === 'string' ? parsed.version : '';
  }
  return '';
}

/**
 * Única porta de acesso à configuração da API. Nenhum outro módulo lê `process.env`
 * (regra [BLOQUEANTE] de coding-standards.md, imposta por lint).
 */
export class AppConfig implements AppConfigValues {
  readonly appEnv: AppEnv;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly version: string;
  readonly commit: string;
  readonly databaseUrlApp: string;
  readonly databaseUrlAuth: string;
  readonly publicBaseUrl: string;
  readonly oauthJwks: OAuthJwks;
  readonly oauthAccessTokenTtlSeconds: number;
  readonly valkeyUrl: string;
  readonly rateLimits: RateLimitValues;

  constructor(values: AppConfigValues) {
    this.appEnv = values.appEnv;
    this.port = values.port;
    this.logLevel = values.logLevel;
    this.version = values.version;
    this.commit = values.commit;
    this.databaseUrlApp = values.databaseUrlApp;
    this.databaseUrlAuth = values.databaseUrlAuth;
    this.publicBaseUrl = values.publicBaseUrl;
    this.oauthJwks = values.oauthJwks;
    this.oauthAccessTokenTtlSeconds = values.oauthAccessTokenTtlSeconds;
    this.valkeyUrl = values.valkeyUrl;
    this.rateLimits = Object.freeze({ ...values.rateLimits });
    Object.freeze(this);
  }

  /** Issuer do servidor de autorização: `${PUBLIC_BASE_URL}/oauth` (D6). */
  get oauthIssuer(): string {
    return `${this.publicBaseUrl}/oauth`;
  }

  /** Audiência dos access tokens (único resource server): `${PUBLIC_BASE_URL}/v1` (D6). */
  get oauthAudience(): string {
    return `${this.publicBaseUrl}/v1`;
  }

  /** Parte pública do JWKS: o resource server valida tokens em processo (D6). */
  get oauthPublicJwks(): OAuthPublicJwks {
    return toPublicJwks(this.oauthJwks);
  }

  static fromEnvironment(env: AppEnvironment = process.env): AppConfig {
    return new AppConfig(parseAppConfig(env, readPackageVersion()));
  }
}

/** Configuração da CLI de provisionamento (lida só por `main.cli.ts`; D4). */
export class CliConfig implements CliConfigValues {
  readonly appEnv: AppEnv;
  readonly version: string;
  readonly publicBaseUrl: string;
  readonly databaseUrlOps: string;

  constructor(values: CliConfigValues) {
    this.appEnv = values.appEnv;
    this.version = values.version;
    this.publicBaseUrl = values.publicBaseUrl;
    this.databaseUrlOps = values.databaseUrlOps;
    Object.freeze(this);
  }

  static fromEnvironment(env: AppEnvironment = process.env): CliConfig {
    return new CliConfig(parseCliConfig(env, readPackageVersion()));
  }
}

/** `APP_ENV` do processo, para comandos de CLI sem banco (ex.: `oauth:generate-jwks`). */
export function appEnvFromEnvironment(env: AppEnvironment = process.env): AppEnv {
  const problems: Problems = [];
  const appEnv = parseAppEnv(env, problems);
  if (problems.length > 0) throw new AppConfigError(problems);
  return appEnv;
}
