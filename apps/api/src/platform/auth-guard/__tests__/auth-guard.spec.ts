import { AsyncLocalStorage } from 'node:async_hooks';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';

import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { importJWK, SignJWT } from 'jose';
import { ClsService } from 'nestjs-cls';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  AccessTokenVerifier,
  InvalidAccessTokenError,
  toVerifiedAccessToken,
} from '#platform/auth-guard/access-token-verifier.js';
import { Public, RequireScopes } from '#platform/auth-guard/auth.decorators.js';
import { extractBearerToken, JwtAuthGuard } from '#platform/auth-guard/jwt-auth.guard.js';
import {
  INTEGRATION_SCOPES,
  isIntegrationScope,
  isScope,
  SCOPES,
} from '#platform/auth-guard/scopes.js';
import { ScopesGuard } from '#platform/auth-guard/scopes.guard.js';
import { AppConfig, parseAppConfig } from '#platform/config/app-config.js';
import { InsufficientScopeError, UnauthenticatedError } from '#platform/errors/domain-error.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/** Testes unitários do resource server (Story 1.3a Task 6.4; ADR-002 Adendo A, D5/D6). */

const BASE_URL = 'http://api.pontocerto.test';
const TENANT = '0195f3a0-0000-7000-8000-00000000000a';
const OTHER_TENANT = '0195f3a0-0000-7000-8000-00000000000b';

const ecJwk = (kid: string) => {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    format: 'jwk',
  });
  return {
    kty: 'EC',
    crv: 'P-256',
    alg: 'ES256',
    use: 'sig',
    kid,
    x: jwk.x!,
    y: jwk.y!,
    d: jwk.d!,
  };
};

const signingKey = ecJwk('k1');
const rotatedKey = ecJwk('k2');
const foreignKey = ecJwk('k1');

const config = new AppConfig(
  parseAppConfig(
    {
      APP_ENV: 'test',
      DATABASE_URL_APP: 'postgresql://u:p@127.0.0.1:1/pontocerto',
      DATABASE_URL_AUTH: 'postgresql://u:p@127.0.0.1:1/pontocerto',
      PUBLIC_BASE_URL: BASE_URL,
      OAUTH_JWKS: JSON.stringify({ keys: [signingKey, rotatedKey] }),
      VALKEY_URL: 'redis://127.0.0.1:1',
    },
    '0.0.0',
  ),
);

const now = (): number => Math.floor(Date.now() / 1000);
const claims = (overrides: Record<string, unknown> = {}) => ({
  iss: `${BASE_URL}/oauth`,
  aud: `${BASE_URL}/v1`,
  sub: 'kci_a',
  client_id: 'kci_a',
  jti: 'j1',
  tid: TENANT,
  scope: 'units:read employees:read',
  actor_type: 'client',
  iat: now(),
  exp: now() + 300,
  ...overrides,
});

const sign = async (
  key: ReturnType<typeof ecJwk>,
  payload: Record<string, unknown>,
  header: Record<string, unknown> = {},
) =>
  new SignJWT(payload)
    .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: key.kid, ...header })
    .sign(await importJWK(key, 'ES256'));

const publicJwk = ({ d: _d, ...rest }: ReturnType<typeof ecJwk>) => rest;

const publicPem = (key: ReturnType<typeof ecJwk>): string =>
  createPublicKey({ key: publicJwk(key), format: 'jwk' })
    .export({ type: 'spki', format: 'pem' })
    .toString();

const signHs256 = (secret: Uint8Array) =>
  new SignJWT(claims())
    .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt', kid: signingKey.kid })
    .sign(secret);

let verifier: AccessTokenVerifier;

beforeAll(() => {
  verifier = new AccessTokenVerifier(config);
});

describe('AccessTokenVerifier (D6)', () => {
  it('aceita token válido e devolve tenant, ator e scopes', async () => {
    await expect(verifier.verify(await sign(signingKey, claims()))).resolves.toEqual({
      tenantId: TENANT,
      jti: 'j1',
      actor: { type: 'client', subject: 'kci_a', clientId: 'kci_a' },
      scopes: ['units:read', 'employees:read'],
    });
  });

  it('aceita qualquer chave publicada do conjunto (rotação)', async () => {
    await expect(verifier.verify(await sign(rotatedKey, claims()))).resolves.toMatchObject({
      tenantId: TENANT,
    });
  });

  it('aceita até 30 s de relógio adiantado/atrasado', async () => {
    await expect(
      verifier.verify(await sign(signingKey, claims({ exp: now() - 20 }))),
    ).resolves.toBeDefined();
  });

  const invalid: [string, () => Promise<string>][] = [
    [
      'alg none',
      async () => {
        const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
        return `${enc({ alg: 'none', typ: 'at+jwt' })}.${enc(claims())}.`;
      },
    ],
    [
      'alg HS256',
      async () =>
        new SignJWT(claims())
          .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
          .sign(new TextEncoder().encode('x'.repeat(32))),
    ],
    ['assinatura de outra chave com o mesmo kid', () => sign(foreignKey, claims())],
    ['kid desconhecido', () => sign(signingKey, claims(), { kid: 'nope' })],
    ['typ JWT', () => sign(signingKey, claims(), { typ: 'JWT' })],
    ['aud errado', () => sign(signingKey, claims({ aud: `${BASE_URL}/oauth` }))],
    ['iss errado', () => sign(signingKey, claims({ iss: 'http://evil/oauth' }))],
    ['expirado', () => sign(signingKey, claims({ exp: now() - 120 }))],
    ['sem scope', () => sign(signingKey, claims({ scope: undefined }))],
    ['sem client_id', () => sign(signingKey, claims({ client_id: undefined }))],
    // QA TEST-001: nbf no futuro além da tolerância de 30 s.
    ['nbf no futuro', () => sign(signingKey, claims({ nbf: now() + 120 }))],
    // QA TEST-001: só o JWKS local vale; chave embutida/remota no header é ignorada.
    [
      'chave atacante embutida no header jwk',
      () => sign(foreignKey, claims(), { jwk: publicJwk(foreignKey) }),
    ],
    [
      'chave atacante via header jku',
      () => sign(foreignKey, claims(), { jku: 'https://evil.example/jwks.json' }),
    ],
    [
      'chave atacante via header x5u',
      () => sign(foreignKey, claims(), { x5u: 'https://evil.example/cert.pem' }),
    ],
    // QA TEST-001: confusão de algoritmo (HS256 com a chave pública publicada como segredo).
    [
      'HS256 com o JWK público como segredo HMAC',
      () => signHs256(new TextEncoder().encode(JSON.stringify(publicJwk(signingKey)))),
    ],
    [
      'HS256 com o PEM público como segredo HMAC',
      () => signHs256(new TextEncoder().encode(publicPem(signingKey))),
    ],
  ];

  it.each(invalid)('%s => InvalidAccessTokenError', async (_label, build) => {
    await expect(verifier.verify(await build())).rejects.toThrow(InvalidAccessTokenError);
  });

  it.each([
    [{ tid: 'abc' }, /tid/],
    [{ tid: 42 }, /tid/],
    [{ actor_type: 'robot' }, /actor_type/],
    [{ actor_type: undefined }, /actor_type/],
    [{ client_id: '' }, /client_id/],
    [{ scope: 1 }, /scope/],
  ])('toVerifiedAccessToken rejeita %o', (override, message) => {
    expect(() => toVerifiedAccessToken({ ...claims(), ...override })).toThrow(message);
  });

  it('actor_type user é aceito (1.3b) e scope vazio vira lista vazia', () => {
    expect(toVerifiedAccessToken({ ...claims(), actor_type: 'user', scope: '' })).toMatchObject({
      actor: { type: 'user' },
      scopes: [],
    });
  });
});

describe('extractBearerToken', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['Bearer abc.def.ghi', 'abc.def.ghi'],
    ['bearer abc', 'abc'],
    ['Bearer  abc', 'abc'],
    ['Basic abc', null],
    ['Bearer', null],
    ['Bearer a b', null],
    [['Bearer a', 'Bearer b'], null],
  ])('%j => %j', (header, expected) => {
    expect(extractBearerToken(header as string | string[] | undefined)).toBe(expected);
  });
});

/** Contexto HTTP mínimo para os guards. */
const httpContext = (
  handler: () => unknown,
  controller: object,
  request: { headers: Record<string, unknown>; query?: unknown; body?: unknown },
): ExecutionContext =>
  ({
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  }) as unknown as ExecutionContext;

class ProbeController {
  @RequireScopes('units:read')
  scoped(): void {}

  @RequireScopes('units:read', 'units:write')
  both(): void {}

  @Public()
  open(): void {}

  undecided(): void {}
}

@Public()
class PublicController {
  any(): void {}
}

const handler = (name: keyof ProbeController) => ProbeController.prototype[name];

describe('JwtAuthGuard', () => {
  const setup = () => {
    const cls = new ClsService(new AsyncLocalStorage());
    const ctx = new RequestContext(cls);
    return { cls, ctx, guard: new JwtAuthGuard(new Reflector(), verifier, ctx) };
  };

  it('@Public(): passa sem token (no handler ou no controller)', async () => {
    const { guard } = setup();
    await expect(
      guard.canActivate(httpContext(handler('open'), ProbeController, { headers: {} })),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(
        httpContext(PublicController.prototype.any, PublicController, { headers: {} }),
      ),
    ).resolves.toBe(true);
  });

  it('sem token => UnauthenticatedError (sem invalid_token)', async () => {
    const { cls, guard } = setup();
    await cls.run(async () => {
      const error = await guard
        .canActivate(httpContext(handler('scoped'), ProbeController, { headers: {} }))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnauthenticatedError);
      expect((error as UnauthenticatedError).tokenPresented).toBe(false);
    });
  });

  it.each(['Basic x', 'Bearer not-a-jwt'])(
    '%s => UnauthenticatedError(invalid_token)',
    async (header) => {
      const { cls, guard } = setup();
      await cls.run(async () => {
        const error = await guard
          .canActivate(
            httpContext(handler('scoped'), ProbeController, { headers: { authorization: header } }),
          )
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(UnauthenticatedError);
        expect((error as UnauthenticatedError).tokenPresented).toBe(true);
      });
    },
  );

  it('token válido: tenant do tid; tenantId de header/query/body é ignorado (AC2)', async () => {
    const { cls, ctx, guard } = setup();
    const token = await sign(signingKey, claims());
    await cls.run(async () => {
      await guard.canActivate(
        httpContext(handler('scoped'), ProbeController, {
          headers: { authorization: `Bearer ${token}`, 'x-tenant-id': OTHER_TENANT },
          query: { tenantId: OTHER_TENANT },
          body: { tenantId: OTHER_TENANT },
        }),
      );
      expect(ctx.tenantIdOrThrow()).toBe(TENANT);
      expect(ctx.actor()).toEqual({ type: 'client', subject: 'kci_a', clientId: 'kci_a' });
      expect(ctx.scopes()).toEqual(['units:read', 'employees:read']);
    });
  });
});

describe('ScopesGuard (D5)', () => {
  const run = async (name: keyof ProbeController, scopes: string[]) => {
    const cls = new ClsService(new AsyncLocalStorage());
    const ctx = new RequestContext(cls);
    const guard = new ScopesGuard(new Reflector(), ctx);
    return cls.run(() => {
      ctx.bindPrincipal({ actor: { type: 'client', subject: 's', clientId: 'c' }, scopes });
      return guard.canActivate(httpContext(handler(name), ProbeController, { headers: {} }));
    });
  };

  it('scope presente => passa; todos os exigidos precisam estar presentes', async () => {
    await expect(run('scoped', ['units:read'])).resolves.toBe(true);
    await expect(run('both', ['units:read', 'units:write'])).resolves.toBe(true);
    await expect(run('both', ['units:read'])).rejects.toThrow(InsufficientScopeError);
  });

  it('scope ausente => InsufficientScopeError', async () => {
    await expect(run('scoped', ['employees:read'])).rejects.toThrow(InsufficientScopeError);
  });

  it('@Public() passa; rota sem decisão falha fechada (403)', async () => {
    await expect(run('open', [])).resolves.toBe(true);
    await expect(run('undecided', ['units:read'])).rejects.toThrow(InsufficientScopeError);
  });
});

describe('catálogo de scopes (D5)', () => {
  it('integration recebe tudo menos access-logs:read', () => {
    expect(SCOPES).toContain('access-logs:read');
    expect(INTEGRATION_SCOPES).not.toContain('access-logs:read');
    expect(INTEGRATION_SCOPES).toHaveLength(SCOPES.length - 1);
    expect(isScope('units:read')).toBe(true);
    expect(isScope('units:delete')).toBe(false);
    expect(isIntegrationScope('access-logs:read')).toBe(false);
    expect(isIntegrationScope('punches:write')).toBe(true);
  });
});
