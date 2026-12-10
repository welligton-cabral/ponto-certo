import type { ActorType } from '#platform/request-context/request-context.js';

/**
 * `actor_type` do registro (ADR-007 Adendo A, L6): os tipos do token (`user` | `client`)
 * mais `platform`, que só a CLI interna grava. `ActorType` do `RequestContext` **não**
 * ganha `platform`: o verificador de JWT aceita os valores daquele tipo, e ampliá-lo
 * deixaria passar um token com `actor_type=platform`.
 */
export type AccessLogActorType = ActorType | 'platform';

/** Ações aceitas pela coluna `action` (CHECK da migração). */
export const ACCESS_LOG_ACTIONS = ['read', 'create', 'update', 'delete', 'export'] as const;

export type AccessLogAction = (typeof ACCESS_LOG_ACTIONS)[number];

/** Item exposto pela consulta (L7): sem `tenantId`, `ip` e `userAgent` (OQ-29). */
export interface AccessLogItem {
  readonly id: string;
  readonly occurredAt: string;
  readonly requestId: string;
  readonly actorType: AccessLogActorType;
  readonly actorId: string;
  readonly clientId: string | null;
  readonly method: string;
  readonly route: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly action: AccessLogAction;
  readonly statusCode: number;
}

/** Item da CLI interna (L6): o da API mais `ip` e `userAgent`. */
export interface InternalAccessLogItem extends AccessLogItem {
  readonly ip: string | null;
  readonly userAgent: string | null;
}

/** Página de registros (`{ data, nextCursor }`; L7). */
export interface AccessLogPage<T extends AccessLogItem = AccessLogItem> {
  readonly data: readonly T[];
  readonly nextCursor: string | null;
}
