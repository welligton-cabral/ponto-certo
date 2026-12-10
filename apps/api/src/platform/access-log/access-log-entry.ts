import { isIP } from 'node:net';

import type { AccessLogAction } from '#platform/access-log/access-log.types.js';

/**
 * Derivação dos campos do registro a partir da requisição (funções puras; ADR-007
 * Adendo A, L4/L5). Nunca lê corpo nem query string.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_SEGMENT = /^v\d+$/;
/** Tamanho máximo do `user_agent` gravado (CHECK da migração; L5). */
export const USER_AGENT_MAX_LENGTH = 256;
const IPV4_MAPPED_PREFIX = '::ffff:';
// Caracteres de controle C0, DEL e C1 (o CHECK da coluna recusa [[:cntrl:]]).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

const METHOD_ACTIONS: Readonly<Record<string, AccessLogAction>> = {
  GET: 'read',
  HEAD: 'read',
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
};

/** Erro de derivação: rota/método fora do que o registro sabe representar (falha fechada). */
export class AccessLogDerivationError extends Error {
  constructor(reason: string) {
    super(`registro de acesso não derivável: ${reason}`);
    this.name = 'AccessLogDerivationError';
  }
}

/** Ação pelo método HTTP; `override` (`@AccessLogAction()`) tem precedência. */
export function actionFor(method: string, override?: AccessLogAction): AccessLogAction {
  if (override !== undefined) return override;
  const action = METHOD_ACTIONS[method.toUpperCase()];
  if (action === undefined) throw new AccessLogDerivationError(`método ${method} sem ação`);
  return action;
}

/**
 * `resource_type` = primeiro segmento estático depois do segmento de versão (`/v1`), como
 * na URL (`/v1/employees/:id/legal-bases` ⇒ `employees`). `undefined` se não houver.
 */
export function resourceTypeOf(routeTemplate: string): string | undefined {
  const segments = routeTemplate.split('/').filter(Boolean);
  const rest = VERSION_SEGMENT.test(segments[0] ?? '') ? segments.slice(1) : segments;
  const first = rest[0];
  if (first === undefined || first.startsWith(':') || first.includes('*')) return undefined;
  return first;
}

/** `resource_id` = parâmetro de rota `id` quando for UUID válido; senão `null` (L4). */
export function resourceIdOf(params: Readonly<Record<string, unknown>> | undefined): string | null {
  const id = params?.id;
  return typeof id === 'string' && UUID_PATTERN.test(id) ? id.toLowerCase() : null;
}

/**
 * `ip` = `req.ip` do Express com `trust proxy` desligado (endereço do socket; L5).
 * IPv4 mapeado em IPv6 é normalizado; valor inválido ⇒ `null`.
 */
export function normalizeIp(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  const candidate = raw.toLowerCase().startsWith(IPV4_MAPPED_PREFIX)
    ? raw.slice(IPV4_MAPPED_PREFIX.length)
    : raw;
  if (isIP(candidate) !== 0) return candidate;
  return isIP(raw) !== 0 ? raw : null;
}

/** `user_agent` sem caracteres de controle e truncado em 256; vazio ⇒ `null` (L5). */
export function sanitizeUserAgent(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const clean = [...raw.replace(CONTROL_CHARACTERS, '')].slice(0, USER_AGENT_MAX_LENGTH).join('');
  return clean.trim() === '' ? null : clean;
}
