import { randomUUID } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { CliCommandError, CliUsageError } from './cli-errors.js';
import { CliOutput } from './cli-output.js';
import {
  type AccessLogQuery,
  buildAccessLogFindArgs,
  INTERNAL_ACCESS_LOG_ITEM_SELECT,
  parseAccessLogQuery,
  toAccessLogPage,
  toInternalAccessLogItem,
} from '#platform/access-log/access-log-query.js';
import { AccessLogQueryInvalidError } from '#platform/access-log/access-log.errors.js';
import type {
  AccessLogPage,
  InternalAccessLogItem,
} from '#platform/access-log/access-log.types.js';
import { Clock } from '#platform/clock/clock.js';
import { OpsPrismaService } from '#platform/database/ops-prisma.service.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Pseudônimo do operador (L6): sem `@`, para nunca gravar e-mail em `actor_id`. */
const OPERATOR_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Constantes do registro `platform` da própria execução (ADR-007 Adendo A, L6). */
export const PLATFORM_ACCESS_LOG = {
  actorType: 'platform',
  method: 'CLI',
  route: 'cli:access-logs:query',
  resourceType: 'access-logs',
  action: 'read',
  statusCode: 200,
} as const;

export interface AccessLogsQueryInput {
  /** Id (UUID) ou slug do tenant consultado. */
  readonly tenant: string;
  /** Pseudônimo do operador (vira `actor_id` do registro `platform`). */
  readonly operator: string;
  readonly query: AccessLogQuery;
}

/** Saída: um documento JSON por execução (com `ip`/`userAgent`; uso interno). */
export interface AccessLogsQueryResult extends AccessLogPage<InternalAccessLogItem> {
  /** `request_id` do registro `platform` desta execução. */
  readonly requestId: string;
}

export const ACCESS_LOGS_QUERY_OPTIONS = {
  tenant: { type: 'string' },
  operator: { type: 'string' },
  from: { type: 'string' },
  to: { type: 'string' },
  'actor-id': { type: 'string' },
  'resource-type': { type: 'string' },
  'resource-id': { type: 'string' },
  limit: { type: 'string' },
  cursor: { type: 'string' },
} as const;

export const ACCESS_LOGS_QUERY_USAGE =
  'access-logs:query --tenant <id|slug> --operator <pseudônimo> [--from <ISO>] [--to <ISO>] ' +
  '[--actor-id <id>] [--resource-type <tipo>] [--resource-id <uuid>] [--limit <1-200>] ' +
  '[--cursor <cursor>]';

/** Opção kebab-case da CLI => parâmetro camelCase da consulta (mesmas regras da rota). */
const FILTER_OPTIONS: Readonly<Record<string, string>> = {
  from: 'from',
  to: 'to',
  'actor-id': 'actorId',
  'resource-type': 'resourceType',
  'resource-id': 'resourceId',
  limit: 'limit',
  cursor: 'cursor',
};

/** Valida os argumentos de `access-logs:query` (função pura). */
export function parseAccessLogsQueryInput(
  values: Readonly<Record<string, string | boolean | undefined>>,
): AccessLogsQueryInput {
  const tenant = typeof values.tenant === 'string' ? values.tenant.trim() : '';
  if (tenant === '') throw new CliUsageError('--tenant é obrigatório (id ou slug)');
  const operator = typeof values.operator === 'string' ? values.operator.trim() : '';
  if (!OPERATOR_PATTERN.test(operator)) {
    throw new CliUsageError(
      '--operator é obrigatório: pseudônimo ^[a-z0-9][a-z0-9._-]{0,63}$ (sem e-mail)',
    );
  }
  const raw: Record<string, unknown> = {};
  for (const [option, field] of Object.entries(FILTER_OPTIONS)) {
    if (values[option] !== undefined) raw[field] = values[option];
  }
  try {
    return { tenant, operator, query: parseAccessLogQuery(raw) };
  } catch (error) {
    if (error instanceof AccessLogQueryInvalidError) {
      const option = (field: string): string =>
        Object.entries(FILTER_OPTIONS).find(([, name]) => name === field)?.[0] ?? field;
      throw new CliUsageError(
        error.problems.map((p) => `--${option(p.field)}: ${p.message}`).join('; '),
      );
    }
    throw error;
  }
}

/**
 * `access-logs:query` (Story 1.4 AC2; ADR-007 Adendo A, L6): consulta interna do time Ponto Certo
 * (papel `pontocerto_ops`, sem `BYPASSRLS`). Em **uma** transação de `OpsPrismaService`: resolve
 * o tenant, `enterTenant` (política `ops_query`), grava **primeiro** o registro `platform`
 * da própria execução — visível ao admin do tenant em `GET /v1/access-logs` (OQ-30) — e
 * depois consulta. Falha em qualquer passo ⇒ nada é gravado nem impresso (falha fechada).
 * Saída: um documento JSON `{ requestId, data, nextCursor }` com `ip`/`userAgent`.
 */
@Injectable()
export class AccessLogsQueryCommand {
  constructor(
    @Inject(OpsPrismaService) private readonly ops: OpsPrismaService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(CliOutput) private readonly output: CliOutput,
  ) {}

  async run(input: AccessLogsQueryInput): Promise<AccessLogsQueryResult> {
    const requestId = randomUUID();
    const where = UUID_PATTERN.test(input.tenant)
      ? { id: input.tenant.toLowerCase() }
      : { slug: input.tenant };

    const rows = await this.ops.provisioningTx(async (tx) => {
      const tenant = await tx.client.tenant.findUnique({ where, select: { id: true } });
      if (tenant === null) throw new CliCommandError(`tenant inexistente: ${input.tenant}`);
      await tx.enterTenant(tenant.id);
      await tx.client.accessLog.create({
        data: {
          ...PLATFORM_ACCESS_LOG,
          tenantId: tenant.id,
          occurredAt: this.clock.now(),
          requestId,
          actorId: input.operator,
          clientId: null,
          resourceId: null,
          ip: null,
          userAgent: null,
        },
        select: { id: true },
      });
      // Filtro explícito pelo tenant resolvido, além da política ops_query (RLS): o client de
      // pontocerto_ops não tem a extensão de tenant.
      const args = buildAccessLogFindArgs(input.query);
      return tx.client.accessLog.findMany({
        ...args,
        where: { AND: [{ tenantId: tenant.id }, args.where] },
        select: INTERNAL_ACCESS_LOG_ITEM_SELECT,
      });
    });

    const page = toAccessLogPage(rows, input.query.limit, toInternalAccessLogItem);
    const result: AccessLogsQueryResult = { requestId, ...page };
    this.output.line(JSON.stringify(result, null, 2));
    return result;
  }
}
