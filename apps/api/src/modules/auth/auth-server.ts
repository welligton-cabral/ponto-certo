import type { IncomingMessage, ServerResponse } from 'node:http';

import { Injectable, Logger } from '@nestjs/common';
import Provider, { type Configuration, errors, type KoaContextWithOIDC } from 'oidc-provider';

import {
  clientCredentialsClaims,
  resolveClientCredentialsScope,
  ScopeNotAssignedError,
  TENANT_METADATA,
} from '#modules/auth/client-policy.js';
import { verifyClientSecret } from '#modules/auth/client-secret.js';
import { createPrismaAdapterFactory } from '#modules/auth/prisma-oidc.adapter.js';
import { SCOPES } from '#platform/auth-guard/scopes.js';
import { Clock } from '#platform/clock/clock.js';
import { AppConfig } from '#platform/config/app-config.js';
import { AuthPrismaService } from '#platform/database/auth-prisma.service.js';

/** Caminho em que o `oidc-provider` é montado (issuer `${PUBLIC_BASE_URL}/oauth`). */
export const OAUTH_MOUNT_PATH = '/oauth';

type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

/** Cliente carregado pelo provider (metadado próprio mantido como veio do adapter). */
type LoadedClient = { readonly clientSecret?: string; readonly [TENANT_METADATA]?: unknown };

/** Só ES256 em todo algoritmo de assinatura: nenhum `HS*` usa o hash como chave (D1). */
const ES256_ONLY = ['ES256'] as const;

/**
 * Configuração do `oidc-provider` 9.15.0 para a 1.3a (ADR-002 Adendo A, D1/D5/D6/D7/D11).
 * Exportada para teste; o `AuthServer` a instancia uma vez por processo.
 */
export function buildProviderConfiguration(
  config: AppConfig,
  prisma: AuthPrismaService,
  clock: Clock,
): Configuration {
  const audience = config.oauthAudience;
  const accessTokenTTL = config.oauthAccessTokenTtlSeconds;

  return {
    adapter: createPrismaAdapterFactory(prisma, clock),
    jwks: { keys: config.oauthJwks.keys.map((key) => ({ ...key })) },
    clients: [],
    scopes: [...SCOPES],
    clientAuthMethods: ['client_secret_basic'],
    clientDefaults: {
      grant_types: ['client_credentials'],
      response_types: [],
      token_endpoint_auth_method: 'client_secret_basic',
      id_token_signed_response_alg: 'ES256',
    },
    enabledJWA: {
      clientAuthSigningAlgValues: ES256_ONLY,
      idTokenSigningAlgValues: ES256_ONLY,
      requestObjectSigningAlgValues: ES256_ONLY,
      userinfoSigningAlgValues: ES256_ONLY,
      introspectionSigningAlgValues: ES256_ONLY,
      authorizationSigningAlgValues: ES256_ONLY,
    },
    responseTypes: ['none'],
    extraClientMetadata: { properties: [TENANT_METADATA] },
    // `tid` sai da linha do cliente (nunca da requisição); a biblioteca aplica os claims
    // padrão depois dos extras, então nada aqui sobrescreve sub/aud/iss (D6).
    extraTokenClaims: (ctx: KoaContextWithOIDC) =>
      clientCredentialsClaims((ctx.oidc.client as LoadedClient | undefined)?.[TENANT_METADATA]),
    ttl: { ClientCredentials: accessTokenTTL },
    features: {
      clientCredentials: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => audience,
        useGrantedResource: () => true,
        getResourceServerInfo: (ctx: KoaContextWithOIDC, resourceIndicator: string) => {
          if (resourceIndicator !== audience) throw new errors.InvalidTarget();
          // Política de scope (D5), aplicada aqui por ser o ponto em que o cliente já foi
          // autenticado e o pedido ainda não foi validado: omitido => todos os atribuídos;
          // fora do atribuído => invalid_scope.
          try {
            ctx.oidc.params!.scope = resolveClientCredentialsScope(
              ctx.oidc.params?.scope as string | undefined,
              ctx.oidc.client?.scope,
            );
          } catch (error) {
            if (error instanceof ScopeNotAssignedError) {
              throw new errors.InvalidScope('requested scope is not allowed', error.scope);
            }
            throw error;
          }
          return {
            audience,
            scope: SCOPES.join(' '),
            accessTokenTTL,
            accessTokenFormat: 'jwt',
            jwt: { sign: { alg: 'ES256' } },
          };
        },
      },
      // D11: desligados explicitamente na 1.3a (devInteractions vem ligado por padrão).
      devInteractions: { enabled: false },
      introspection: { enabled: false },
      revocation: { enabled: false },
      registration: { enabled: false },
      userinfo: { enabled: false },
    },
  };
}

/**
 * Servidor de autorização embutido (ADR-002, decisão B): `oidc-provider` montado em
 * `/oauth` com adapter Prisma no schema `auth` (papel `pontocerto_auth`). Só client credentials
 * na 1.3a. O resource server (`platform/auth-guard`) não importa nada daqui.
 */
@Injectable()
export class AuthServer {
  private readonly logger = new Logger(AuthServer.name);
  readonly provider: Provider;

  constructor(config: AppConfig, prisma: AuthPrismaService, clock: Clock) {
    this.provider = new Provider(
      config.oauthIssuer,
      buildProviderConfiguration(config, prisma, clock),
    );
    installClientSecretVerification(this.provider);
    this.provider.on('server_error', (_ctx: unknown, error: Error) => {
      this.logger.error({ err: error }, 'oidc-provider server_error');
    });
  }

  /** Handler Node/Express a montar em `OAUTH_MOUNT_PATH`. */
  callback(): RequestHandler {
    return this.provider.callback() as RequestHandler;
  }
}

/**
 * D1: o metadado do cliente traz o **hash** scrypt como `client_secret`; a comparação
 * padrão (igualdade em tempo constante) é trocada por verificação scrypt assíncrona.
 * Ponto de extensão **não documentado** do `oidc-provider` (`lib/shared/client_auth.js`
 * chama `await client.compareClientSecret(secret)`), verificado na 9.15.0 — versão fixada
 * exata e coberta por teste de integração obrigatório (`test/isolation/oauth-token.spec.ts`,
 * "compareClientSecret substituído (D1)": o próprio hash enviado como segredo => 401).
 */
export function installClientSecretVerification(provider: Provider): void {
  const prototype = provider.Client.prototype as unknown as {
    compareClientSecret: (this: LoadedClient, actual: string) => Promise<boolean>;
  };
  prototype.compareClientSecret = function compareClientSecret(
    this: LoadedClient,
    actual: string,
  ): Promise<boolean> {
    return verifyClientSecret(actual, this.clientSecret);
  };
}
