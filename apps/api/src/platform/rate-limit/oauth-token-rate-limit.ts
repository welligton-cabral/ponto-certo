import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';

import { Inject, Injectable } from '@nestjs/common';

import { normalizeIp } from '#platform/access-log/access-log-entry.js';
import { AppConfig } from '#platform/config/app-config.js';
import { rateLimitHeaders } from '#platform/rate-limit/rate-limit.errors.js';
import { RateLimitEvents } from '#platform/rate-limit/rate-limit.events.js';
import {
  type RateLimitRefused,
  RateLimiterService,
} from '#platform/rate-limit/rate-limiter.service.js';
import { REQUEST_ID_HEADER } from '#platform/request-context/request-context.module.js';

/**
 * Forma dos `client_id` usada direto na chave (subconjunto de VSCHAR; T3). Ids fora dela que
 * o provider aceite entram na chave por hash (QA SEC-001), nunca ficam sem balde.
 */
export const CLIENT_ID_KEY_PATTERN = /^[A-Za-z0-9._~-]{1,64}$/;
/** Balde único para IP ausente ou inválido (T4). */
export const UNKNOWN_IP_BUCKET = 'unknown';
/** Rota registrada no `rate_limit.exceeded` do endpoint de token. */
export const OAUTH_TOKEN_ROUTE = '/oauth/token';

/** Corpo do 429 no formato de erro OAuth (RFC 6749 §5.2; ADR-003 Adendo A, T1). */
export const OAUTH_RATE_LIMITED_BODY = JSON.stringify({
  error: 'temporarily_unavailable',
  error_description: 'rate limit exceeded',
});

const PROVIDER_BASE64 = /^([A-Za-z0-9+/]*)(={0,2})$/;
const IPV6_GROUPS = 8;
const IPV6_PREFIX_GROUPS = 4;

/**
 * `POST` cujo caminho sob `/oauth` (o middleware é montado em `OAUTH_MOUNT_PATH`, que o
 * Express retira de `req.url`) seja `/token`, sem diferenciar maiúsculas, ignorando barra
 * final e percent-encoding (T3): casar a mais é inofensivo (o provider responde 404); casar a
 * menos seria contorno.
 */
export function isTokenEndpointRequest(
  method: string | undefined,
  url: string | undefined,
): boolean {
  if ((method ?? '').toUpperCase() !== 'POST') return false;
  let path = (url ?? '').split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    // percent-encoding inválido: compara o caminho cru
  }
  return path.toLowerCase().replace(/\/+$/, '') === '/token';
}

/**
 * Gramática de base64 do `oidc-provider` 9.15.0 (`lib/shared/client_auth.js`,
 * `isValidBase64`), reproduzida à risca: alfabeto padrão, padding opcional mas coerente com o
 * tamanho, e bits finais não canônicos aceitos (o `Buffer` os decodifica).
 */
function isProviderBase64(input: string): boolean {
  const match = PROVIDER_BASE64.exec(input);
  const body = match?.[1];
  if (body === undefined || body === '') return false;
  const padding = match?.[2] ?? '';
  const remainder = body.length % 4;
  if (padding === '') return remainder !== 1;
  return (body.length + padding.length) % 4 === 0 && padding.length === 4 - remainder;
}

/** Balde por `client_id` de uma requisição ao endpoint de token. */
export interface ClientBucket {
  /** Sufixo da chave `rl:otk:cid:{key}`. */
  readonly key: string;
  /** O `client_id`, só quando tem a forma dos ids Ponto Certo (vai para o log técnico). */
  readonly clientId?: string;
}

/**
 * Balde por `client_id` do `Authorization: Basic` (único método habilitado, D1; T3; QA SEC-001
 * da 1.5). **Invariante:** toda requisição que o `oidc-provider` 9.15.0 pode levar a
 * `compareClientSecret` (`scrypt`) para o cliente X consome `rl:otk:cid:X`. Por isso o
 * cabeçalho é lido exatamente como o provider o lê (`lib/shared/client_auth.js`): `split(/ +/)`
 * com exatamente 2 partes, esquema `basic` sem diferenciar maiúsculas, a gramática de base64
 * do provider (bits finais não canônicos aceitos), decodificação UTF-8 do `Buffer`, corte no
 * primeiro `:` e o id decodificado como `x-www-form-urlencoded` (`+` ⇒ espaço;
 * RFC 6749 §2.3.1), **sem limite de tamanho** (o provider não tem; o Node limita os
 * cabeçalhos a 16 KB). `undefined` só quando o provider também recusa o cabeçalho com
 * `invalid_request` antes de procurar o cliente (logo, sem `scrypt`): ausente, outro
 * esquema, partes ≠ 2, base64 inválido, sem `:` ou percent-encoding inválido no id.
 *
 * Chave: o próprio id quando casa `CLIENT_ID_KEY_PATTERN` (os ids gerados pela CLI,
 * `kci_` + 22 caracteres base64url, casam); qualquer outro id que o provider aceite vira
 * `sha256:<base64url>` (tamanho fixo, sem caractere arbitrário na chave) — nunca "só IP".
 * O corpo nunca é lido (`client_secret` no corpo não é parâmetro aceito: só
 * `client_secret_basic` está habilitado). A parte do segredo é descartada sem ser guardada,
 * logada ou usada em chave.
 */
export function basicClientBucket(header: string | string[] | undefined): ClientBucket | undefined {
  if (typeof header !== 'string') return undefined;
  const parts = header.split(/ +/);
  const [scheme, encoded] = parts;
  if (parts.length !== 2 || scheme?.toLowerCase() !== 'basic' || encoded === undefined) {
    return undefined;
  }
  if (!isProviderBase64(encoded)) return undefined;
  const text = Buffer.from(encoded, 'base64').toString('utf8');
  const separator = text.indexOf(':');
  if (separator === -1) return undefined;
  let clientId: string;
  try {
    clientId = decodeURIComponent(text.slice(0, separator).replace(/\+/g, '%20'));
  } catch {
    return undefined;
  }
  if (CLIENT_ID_KEY_PATTERN.test(clientId)) return { key: clientId, clientId };
  return { key: `sha256:${createHash('sha256').update(clientId).digest('base64url')}` };
}

/** Os 8 grupos de um IPv6 válido (sem zona), expandidos com 4 dígitos minúsculos. */
function expandIpv6(ip: string): string[] {
  const [head = '', tail] = ip.split('::');
  const groupsOf = (part: string): string[] =>
    part === ''
      ? []
      : part.split(':').flatMap((group) => (group.includes('.') ? ['0', '0'] : [group]));
  const left = groupsOf(head);
  const right = tail === undefined ? [] : groupsOf(tail);
  const zeros = Array.from({ length: IPV6_GROUPS - left.length - right.length }, () => '0');
  return [...left, ...zeros, ...right].map((group) => group.toLowerCase().padStart(4, '0'));
}

/**
 * Balde por IP (T4): `req.ip` do Express com `trust proxy` desligado (endereço do socket;
 * `X-Forwarded-For`/`Forwarded` nunca são lidos), normalizado por `normalizeIp` (IPv4
 * mapeado ⇒ IPv4). IPv4 pelo endereço completo; IPv6 pelo prefixo /64 (4 primeiros grupos
 * expandidos, ex.: `2001:0db8:0000:0001::/64`); ausente ou inválido ⇒ `unknown`.
 */
export function ipBucket(raw: string | undefined): string {
  const ip = normalizeIp(raw);
  if (ip === null) return UNKNOWN_IP_BUCKET;
  if (isIP(ip) === 4) return ip;
  const address = ip.split('%')[0] ?? '';
  if (isIP(address) !== 6) return UNKNOWN_IP_BUCKET;
  return `${expandIpv6(address).slice(0, IPV6_PREFIX_GROUPS).join(':')}::/64`;
}

type TokenRequest = IncomingMessage & { readonly ip?: string };
type Next = (error?: unknown) => void;

/**
 * Limite de `POST /oauth/token` (Story 1.5 AC5; ADR-003 Adendo A, T1–T5): middleware Express
 * montado por `configureHttpApp` em `OAUTH_MOUNT_PATH` **antes** do `oidc-provider`, que fica
 * fora do alcance dos guards do Nest. Chaves `rl:otk:ip:{ip}` e `rl:otk:cid:{client_id}`,
 * nessa ordem (recusa por IP não toca o balde do `client_id`); limites só por ambiente (T2).
 * Sucesso também conta (sem `reward`; risco aceito OQ-37).
 *
 * Recusa (T1): responde direto, **sem `next()`** — o provider não vê a requisição (nenhum
 * `scrypt`) e não há registro de acesso — com 429 no formato OAuth, `Cache-Control:
 * no-store`, `X-Request-Id` gerado só na recusa (nunca o do cliente) e os cabeçalhos de T10.
 */
@Injectable()
export class OAuthTokenRateLimiter {
  constructor(
    @Inject(RateLimiterService) private readonly limiter: RateLimiterService,
    @Inject(AppConfig) private readonly config: AppConfig,
    @Inject(RateLimitEvents) private readonly events: RateLimitEvents,
  ) {}

  /** Handler a montar com `app.use(OAUTH_MOUNT_PATH, ...)` antes do provider. */
  middleware(): (req: TokenRequest, res: ServerResponse, next: Next) => void {
    return (req, res, next) => {
      if (!isTokenEndpointRequest(req.method, req.url)) {
        next();
        return;
      }
      this.check(req, res).then((passed) => {
        if (passed) next();
      }, next);
    };
  }

  /** `true` se a requisição segue para o provider; `false` se já foi recusada (429). */
  private async check(req: TokenRequest, res: ServerResponse): Promise<boolean> {
    const limits = this.config.rateLimits;
    const bucket = basicClientBucket(req.headers.authorization);
    const clientId = bucket?.clientId;

    const byIp = await this.limiter.consume(
      'oauth_ip',
      `otk:ip:${ipBucket(req.ip)}`,
      limits.oauthTokenIpPerMin,
    );
    if (!byIp.allowed) {
      this.refuse(res, byIp, 'oauth_ip', clientId);
      return false;
    }
    if (bucket === undefined) return true;
    const byClient = await this.limiter.consume(
      'oauth_client',
      `otk:cid:${bucket.key}`,
      limits.oauthTokenClientPerMin,
    );
    if (!byClient.allowed) {
      this.refuse(res, byClient, 'oauth_client', clientId);
      return false;
    }
    return true;
  }

  private refuse(
    res: ServerResponse,
    refusal: RateLimitRefused,
    limiter: 'oauth_ip' | 'oauth_client',
    clientId: string | undefined,
  ): void {
    const requestId = randomUUID();
    if (refusal.confirmed) {
      this.events.exceeded({
        requestId,
        limiter,
        route: OAUTH_TOKEN_ROUTE,
        ...(clientId === undefined ? {} : { clientId }),
      });
    }
    res.statusCode = 429;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(REQUEST_ID_HEADER, requestId);
    for (const [name, value] of Object.entries(rateLimitHeaders(refusal))) {
      res.setHeader(name, value);
    }
    res.end(OAUTH_RATE_LIMITED_BODY);
  }
}
