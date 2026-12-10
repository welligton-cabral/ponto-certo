import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  AppConfig,
  AppConfigError,
  appEnvFromEnvironment,
  CliConfig,
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  DEFAULT_LOG_LEVEL,
  DEFAULT_PORT,
  DEFAULT_RATE_LIMITS,
  LOCAL_COMMIT,
  parseAppConfig,
  parseCliConfig,
  readPackageVersion,
} from '#platform/config/app-config.js';

const VERSION = '1.2.3';
// URLs locais de desenvolvimento (não são segredo; iguais a .env.example).
const DB_URL = 'postgresql://pontocerto_app:pontocerto_app_local_dev@localhost:5432/pontocerto';
const AUTH_URL = 'postgresql://pontocerto_auth:pontocerto_auth_local_dev@localhost:5432/pontocerto';
const OPS_URL = 'postgresql://pontocerto_ops:pontocerto_ops_local_dev@localhost:5432/pontocerto';
const VALKEY_URL = 'redis://localhost:6379';
// Valor fictício com senha: nenhuma mensagem de erro pode ecoá-lo (T11).
const VALKEY_URL_WITH_PASSWORD = 'redis://:s3nh4-n40-ec04@valkey.internal:6379';

/** Chave gerada em memória (nenhuma chave versionada; D2). */
const testJwk = (kid: string) => {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    format: 'jwk',
  });
  return { kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig', kid, x: jwk.x, y: jwk.y, d: jwk.d };
};
const KEY = testJwk('test-1');
const JWKS = JSON.stringify({ keys: [KEY] });

const BASE = {
  DATABASE_URL_APP: DB_URL,
  DATABASE_URL_AUTH: AUTH_URL,
  PUBLIC_BASE_URL: 'http://localhost:3000',
  OAUTH_JWKS: JWKS,
  VALKEY_URL,
} as const;

describe('parseAppConfig (API)', () => {
  it('aplica os padrões quando só o obrigatório é informado', () => {
    expect(parseAppConfig({ ...BASE, APP_ENV: 'local' }, VERSION)).toEqual({
      appEnv: 'local',
      port: DEFAULT_PORT,
      logLevel: DEFAULT_LOG_LEVEL,
      version: VERSION,
      commit: LOCAL_COMMIT,
      databaseUrlApp: DB_URL,
      databaseUrlAuth: AUTH_URL,
      publicBaseUrl: 'http://localhost:3000',
      oauthJwks: { keys: [KEY] },
      oauthAccessTokenTtlSeconds: DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
      valkeyUrl: VALKEY_URL,
      rateLimits: {
        tenantPerMin: 600,
        tokenPerMin: 120,
        oauthTokenClientPerMin: 20,
        oauthTokenIpPerMin: 60,
      },
    });
    expect(DEFAULT_RATE_LIMITS).toEqual({
      tenantPerMin: 600,
      tokenPerMin: 120,
      oauthTokenClientPerMin: 20,
      oauthTokenIpPerMin: 60,
    });
  });

  it('lê os valores informados', () => {
    const config = parseAppConfig(
      {
        ...BASE,
        APP_ENV: 'staging',
        PORT: '8080',
        LOG_LEVEL: 'debug',
        GIT_COMMIT_SHA: 'ABCDEF1234567890ABCDEF1234567890ABCDEF12',
        DATABASE_URL_APP: 'postgres://u:p@db.internal:6543/pontocerto',
        PUBLIC_BASE_URL: 'https://api.pontocerto.example/',
        OAUTH_JWKS: JSON.stringify({ keys: [testJwk('prod-2026-11')] }),
        OAUTH_ACCESS_TOKEN_TTL_SECONDS: '600',
        VALKEY_URL: 'rediss://cache.internal:6379',
        RATE_LIMIT_TENANT_PER_MIN: '1000',
        RATE_LIMIT_TOKEN_PER_MIN: ' 1 ',
        RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN: '100000',
        RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN: '30',
      },
      VERSION,
    );
    expect(config).toMatchObject({
      appEnv: 'staging',
      port: 8080,
      logLevel: 'debug',
      commit: 'abcdef1234567890abcdef1234567890abcdef12',
      databaseUrlApp: 'postgres://u:p@db.internal:6543/pontocerto',
      publicBaseUrl: 'https://api.pontocerto.example',
      oauthAccessTokenTtlSeconds: 600,
      valkeyUrl: 'rediss://cache.internal:6379',
      rateLimits: {
        tenantPerMin: 1000,
        tokenPerMin: 1,
        oauthTokenClientPerMin: 100000,
        oauthTokenIpPerMin: 30,
      },
    });
  });

  it('trata GIT_COMMIT_SHA vazia como "local"', () => {
    expect(parseAppConfig({ ...BASE, APP_ENV: 'test', GIT_COMMIT_SHA: '  ' }, VERSION).commit).toBe(
      LOCAL_COMMIT,
    );
  });

  it('não lê DATABASE_URL_OPS (só a CLI; D4)', () => {
    const config = parseAppConfig(
      { ...BASE, APP_ENV: 'local', DATABASE_URL_OPS: OPS_URL },
      VERSION,
    );
    expect(JSON.stringify(config)).not.toContain('pontocerto_ops');
  });

  it('rejeita APP_ENV ausente', () => {
    expect(() => parseAppConfig({ ...BASE }, VERSION)).toThrow(AppConfigError);
  });

  it.each([
    [{ ...BASE, APP_ENV: 'dev' }, 'APP_ENV'],
    [{ ...BASE, APP_ENV: 'local', PORT: '0' }, 'PORT'],
    [{ ...BASE, APP_ENV: 'local', PORT: '70000' }, 'PORT'],
    [{ ...BASE, APP_ENV: 'local', PORT: '3000abc' }, 'PORT'],
    [{ ...BASE, APP_ENV: 'local', PORT: '30.5' }, 'PORT'],
    [{ ...BASE, APP_ENV: 'local', LOG_LEVEL: 'verbose' }, 'LOG_LEVEL'],
    [{ ...BASE, APP_ENV: 'local', GIT_COMMIT_SHA: 'not-a-sha' }, 'GIT_COMMIT_SHA'],
    [{ ...BASE, APP_ENV: 'local', DATABASE_URL_APP: undefined }, 'DATABASE_URL_APP'],
    [{ ...BASE, APP_ENV: 'local', DATABASE_URL_APP: '  ' }, 'DATABASE_URL_APP'],
    [{ ...BASE, APP_ENV: 'local', DATABASE_URL_APP: 'mysql://u:p@h/db' }, 'DATABASE_URL_APP'],
    [{ ...BASE, APP_ENV: 'local', DATABASE_URL_APP: 'not a url' }, 'DATABASE_URL_APP'],
    [{ ...BASE, APP_ENV: 'local', DATABASE_URL_AUTH: undefined }, 'DATABASE_URL_AUTH'],
    [{ ...BASE, APP_ENV: 'local', PUBLIC_BASE_URL: undefined }, 'PUBLIC_BASE_URL'],
    [{ ...BASE, APP_ENV: 'local', PUBLIC_BASE_URL: 'ftp://x' }, 'PUBLIC_BASE_URL'],
    [{ ...BASE, APP_ENV: 'local', PUBLIC_BASE_URL: 'http://x/api' }, 'PUBLIC_BASE_URL'],
    [{ ...BASE, APP_ENV: 'local', PUBLIC_BASE_URL: 'http://u:p@x' }, 'PUBLIC_BASE_URL'],
    [{ ...BASE, APP_ENV: 'local', PUBLIC_BASE_URL: 'not a url' }, 'PUBLIC_BASE_URL'],
    [{ ...BASE, APP_ENV: 'local', OAUTH_JWKS: undefined }, 'OAUTH_JWKS'],
    [{ ...BASE, APP_ENV: 'local', OAUTH_JWKS: '{' }, 'OAUTH_JWKS'],
    [{ ...BASE, APP_ENV: 'local', OAUTH_ACCESS_TOKEN_TTL_SECONDS: '59' }, 'OAUTH_ACCESS_TOKEN_TTL'],
    [
      { ...BASE, APP_ENV: 'local', OAUTH_ACCESS_TOKEN_TTL_SECONDS: '3601' },
      'OAUTH_ACCESS_TOKEN_TTL',
    ],
    [
      { ...BASE, APP_ENV: 'local', OAUTH_ACCESS_TOKEN_TTL_SECONDS: '1e3' },
      'OAUTH_ACCESS_TOKEN_TTL',
    ],
    [{ ...BASE, APP_ENV: 'local', VALKEY_URL: undefined }, 'VALKEY_URL é obrigatória'],
    [{ ...BASE, APP_ENV: 'local', VALKEY_URL: ' ' }, 'VALKEY_URL é obrigatória'],
    [{ ...BASE, APP_ENV: 'local', VALKEY_URL: 'http://localhost:6379' }, 'VALKEY_URL inválida'],
    [{ ...BASE, APP_ENV: 'local', VALKEY_URL: 'not a url' }, 'VALKEY_URL inválida'],
    [{ ...BASE, APP_ENV: 'local', VALKEY_URL: 'redis://' }, 'VALKEY_URL inválida'],
    [{ ...BASE, APP_ENV: 'local', RATE_LIMIT_TENANT_PER_MIN: '0' }, 'RATE_LIMIT_TENANT_PER_MIN'],
    [{ ...BASE, APP_ENV: 'local', RATE_LIMIT_TOKEN_PER_MIN: '100001' }, 'RATE_LIMIT_TOKEN_PER_MIN'],
    [
      { ...BASE, APP_ENV: 'local', RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN: '2.5' },
      'RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN',
    ],
    [
      { ...BASE, APP_ENV: 'local', RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN: '-1' },
      'RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN',
    ],
  ])('rejeita configuração inválida (caso %#)', (env, variable) => {
    expect(() => parseAppConfig(env, VERSION)).toThrow(variable);
  });

  it.each(['staging', 'production'])('recusa chave local- com APP_ENV=%s (D2)', (appEnv) => {
    const env = {
      ...BASE,
      APP_ENV: appEnv,
      OAUTH_JWKS: JSON.stringify({ keys: [testJwk('local-20261117-abc123')] }),
    };
    expect(() => parseAppConfig(env, VERSION)).toThrow(/chave local/);
    expect(() => parseAppConfig({ ...env, APP_ENV: 'local' }, VERSION)).not.toThrow();
  });

  it.each(['staging', 'production'])('exige rediss: (TLS) com APP_ENV=%s (T11)', (appEnv) => {
    const env = {
      ...BASE,
      APP_ENV: appEnv,
      OAUTH_JWKS: JSON.stringify({ keys: [testJwk('k-1')] }),
    };
    expect(() => parseAppConfig(env, VERSION)).toThrow(/VALKEY_URL deve usar rediss:/);
    expect(() =>
      parseAppConfig({ ...env, VALKEY_URL: 'rediss://cache.internal:6379' }, VERSION),
    ).not.toThrow();
  });

  it('nunca ecoa VALKEY_URL (pode conter senha) na mensagem de erro (T11)', () => {
    for (const env of [
      { ...BASE, APP_ENV: 'production', VALKEY_URL: VALKEY_URL_WITH_PASSWORD },
      { ...BASE, APP_ENV: 'local', VALKEY_URL: 'http://:s3nh4-n40-ec04@valkey.internal' },
    ]) {
      let caught: unknown;
      try {
        parseAppConfig(env, VERSION);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AppConfigError);
      expect((caught as Error).message).not.toMatch(/s3nh4|valkey\.internal/);
    }
  });

  it('reúne todos os problemas na mesma falha', () => {
    let caught: unknown;
    try {
      parseAppConfig({ APP_ENV: 'x', PORT: 'y', LOG_LEVEL: 'z' }, VERSION);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppConfigError);
    // APP_ENV, PORT, LOG_LEVEL, DATABASE_URL_APP, DATABASE_URL_AUTH, PUBLIC_BASE_URL, OAUTH_JWKS,
    // VALKEY_URL
    expect((caught as AppConfigError).problems).toHaveLength(8);
  });

  it('rejeita versão vazia do package.json', () => {
    expect(() => parseAppConfig({ ...BASE, APP_ENV: 'local' }, ' ')).toThrow('versão');
  });
});

describe('parseCliConfig (CLI de provisionamento; D4)', () => {
  const CLI = {
    APP_ENV: 'local',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    DATABASE_URL_OPS: OPS_URL,
  };

  it('exige só APP_ENV, PUBLIC_BASE_URL e DATABASE_URL_OPS', () => {
    expect(parseCliConfig(CLI, VERSION)).toEqual({
      appEnv: 'local',
      version: VERSION,
      publicBaseUrl: 'http://localhost:3000',
      databaseUrlOps: OPS_URL,
    });
  });

  it('reúne os problemas (sem exigir as variáveis da API)', () => {
    let caught: unknown;
    try {
      parseCliConfig({}, '');
    } catch (error) {
      caught = error;
    }
    expect((caught as AppConfigError).problems).toHaveLength(4);
    expect((caught as AppConfigError).message).toContain('DATABASE_URL_OPS');
    expect((caught as AppConfigError).message).not.toContain('DATABASE_URL_APP');
  });

  it('CliConfig é imutável', () => {
    const config = CliConfig.fromEnvironment(CLI);
    expect(Object.isFrozen(config)).toBe(true);
    expect(config.databaseUrlOps).toBe(OPS_URL);
  });

  it('appEnvFromEnvironment lê só APP_ENV', () => {
    expect(appEnvFromEnvironment({ APP_ENV: 'production' })).toBe('production');
    expect(() => appEnvFromEnvironment({})).toThrow(AppConfigError);
  });
});

describe('AppConfig', () => {
  const config = (): AppConfig => AppConfig.fromEnvironment({ ...BASE, APP_ENV: 'test' });

  it('usa a versão de apps/api/package.json', () => {
    expect(config().version).toBe(readPackageVersion());
    expect(config().version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('é imutável', () => {
    expect(Object.isFrozen(config())).toBe(true);
  });

  it('deriva issuer, audiência e a parte pública do JWKS (sem d)', () => {
    const c = config();
    expect(c.oauthIssuer).toBe('http://localhost:3000/oauth');
    expect(c.oauthAudience).toBe('http://localhost:3000/v1');
    expect(c.oauthPublicJwks.keys).toEqual([
      { kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig', kid: 'test-1', x: KEY.x, y: KEY.y },
    ]);
  });
});
