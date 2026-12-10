import { VersioningType } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';

import { AuthServer, OAUTH_MOUNT_PATH } from '#modules/auth/auth-server.js';
import { OAuthTokenRateLimiter } from '#platform/rate-limit/oauth-token-rate-limit.js';

/**
 * Configuração HTTP compartilhada por `main.api.ts` e pelos testes e2e, para que os
 * testes exercitem exatamente o mesmo roteamento (versionamento por URI: `/v1/...`).
 * O `oidc-provider` é montado em `/oauth` aqui, antes do `init()`: assim fica à frente
 * dos body parsers do Nest (registrados no `init`) e lê o corpo da requisição sozinho.
 * Antes dele, o limite de `POST /oauth/token` (Story 1.5 AC5; ADR-003 Adendo A, T1–T4):
 * os guards do Nest não alcançam o provider, então o limitador é middleware Express e
 * recusa sem chegar à verificação do segredo.
 */
export function configureHttpApp(app: NestExpressApplication): NestExpressApplication {
  app.useLogger(app.get(Logger));
  app.disable('x-powered-by');
  app.use(OAUTH_MOUNT_PATH, app.get(OAuthTokenRateLimiter).middleware());
  app.use(OAUTH_MOUNT_PATH, app.get(AuthServer).callback());
  app.enableVersioning({ type: VersioningType.URI });
  app.enableShutdownHooks();
  return app;
}
