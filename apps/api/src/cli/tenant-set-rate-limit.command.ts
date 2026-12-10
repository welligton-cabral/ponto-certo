import { Inject, Injectable } from '@nestjs/common';

import { CliCommandError, CliUsageError } from './cli-errors.js';
import { CliOutput } from './cli-output.js';
import { MAX_RATE_LIMIT_PER_MIN, MIN_RATE_LIMIT_PER_MIN } from '#platform/config/app-config.js';
import { OpsPrismaService } from '#platform/database/ops-prisma.service.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Pseudônimo do operador (mesmo padrão de `access-logs:query`, L6): sem `@`. */
const OPERATOR_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LIMIT_PATTERN = /^\d{1,6}$/;
/** Valor que volta o limite ao default do ambiente (grava `NULL`). */
export const DEFAULT_LIMIT_KEYWORD = 'default';

/** Override de um limite: número (1 a 100 000) ou `null` (= default do ambiente). */
export type RateLimitOverride = number | null;

export interface TenantSetRateLimitInput {
  /** Id (UUID) ou slug do tenant. */
  readonly tenant: string;
  /** Pseudônimo do operador (vai para o log técnico). */
  readonly operator: string;
  /** `--tenant-per-min`; ausente = não muda. */
  readonly tenantPerMin?: RateLimitOverride;
  /** `--token-per-min`; ausente = não muda. */
  readonly tokenPerMin?: RateLimitOverride;
}

/** Valores das duas colunas de override (`NULL` = default do ambiente). */
export interface RateLimitOverrides {
  readonly tenantPerMin: RateLimitOverride;
  readonly tokenPerMin: RateLimitOverride;
}

export interface TenantSetRateLimitResult {
  readonly tenantId: string;
  readonly before: RateLimitOverrides;
  readonly after: RateLimitOverrides;
}

export const TENANT_SET_RATE_LIMIT_OPTIONS = {
  tenant: { type: 'string' },
  operator: { type: 'string' },
  'tenant-per-min': { type: 'string' },
  'token-per-min': { type: 'string' },
} as const;

export const TENANT_SET_RATE_LIMIT_USAGE =
  'tenant:set-rate-limit --tenant <id|slug> --operator <pseudônimo> ' +
  '[--tenant-per-min <1-100000|default>] [--token-per-min <1-100000|default>]';

function parseOverride(option: string, value: unknown): RateLimitOverride | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === DEFAULT_LIMIT_KEYWORD) return null;
  const parsed = LIMIT_PATTERN.test(text) ? Number(text) : Number.NaN;
  if (
    !Number.isInteger(parsed) ||
    parsed < MIN_RATE_LIMIT_PER_MIN ||
    parsed > MAX_RATE_LIMIT_PER_MIN
  ) {
    throw new CliUsageError(
      `--${option}: inteiro de ${String(MIN_RATE_LIMIT_PER_MIN)} a ` +
        `${String(MAX_RATE_LIMIT_PER_MIN)} ou "${DEFAULT_LIMIT_KEYWORD}"`,
    );
  }
  return parsed;
}

/** Valida os argumentos de `tenant:set-rate-limit` (função pura). */
export function parseTenantSetRateLimitInput(
  values: Readonly<Record<string, string | boolean | undefined>>,
): TenantSetRateLimitInput {
  const tenant = typeof values.tenant === 'string' ? values.tenant.trim() : '';
  if (tenant === '') throw new CliUsageError('--tenant é obrigatório (id ou slug)');
  const operator = typeof values.operator === 'string' ? values.operator.trim() : '';
  if (!OPERATOR_PATTERN.test(operator)) {
    throw new CliUsageError(
      '--operator é obrigatório: pseudônimo ^[a-z0-9][a-z0-9._-]{0,63}$ (sem e-mail)',
    );
  }
  const tenantPerMin = parseOverride('tenant-per-min', values['tenant-per-min']);
  const tokenPerMin = parseOverride('token-per-min', values['token-per-min']);
  if (tenantPerMin === undefined && tokenPerMin === undefined) {
    throw new CliUsageError('informe ao menos um de --tenant-per-min e --token-per-min');
  }
  return {
    tenant,
    operator,
    ...(tenantPerMin === undefined ? {} : { tenantPerMin }),
    ...(tokenPerMin === undefined ? {} : { tokenPerMin }),
  };
}

const ROW_SELECT = { rateLimitTenantPerMin: true, rateLimitTokenPerMin: true } as const;

const toOverrides = (row: {
  rateLimitTenantPerMin: number | null;
  rateLimitTokenPerMin: number | null;
}): RateLimitOverrides => ({
  tenantPerMin: row.rateLimitTenantPerMin,
  tokenPerMin: row.rateLimitTokenPerMin,
});

/**
 * `tenant:set-rate-limit` (Story 1.5 AC3; ADR-003 Adendo A, T7; OQ-34): override por tenant
 * dos dois limites do `/v1`, pelo time Ponto Certo, com `OpsPrismaService` (`pontocerto_ops`; `UPDATE`
 * concedido só nas duas colunas de limite, migração `20261125120000_tenant_rate_limit_ops_update`).
 * Em **uma** transação: resolve o tenant, `enterTenant` (política `ops_provision`), lê os
 * valores atuais e faz o `UPDATE` só das colunas informadas. A API passa a usar o valor novo
 * quando o cache de 60 s de cada processo expira. Não imprime segredo nem dado pessoal, então
 * não é recusado em staging/production (diferente de D9/L6).
 */
@Injectable()
export class TenantSetRateLimitCommand {
  constructor(
    @Inject(OpsPrismaService) private readonly ops: OpsPrismaService,
    @Inject(CliOutput) private readonly output: CliOutput,
  ) {}

  async run(input: TenantSetRateLimitInput): Promise<TenantSetRateLimitResult> {
    const where = UUID_PATTERN.test(input.tenant)
      ? { id: input.tenant.toLowerCase() }
      : { slug: input.tenant };

    const result = await this.ops.provisioningTx(async (tx) => {
      const tenant = await tx.client.tenant.findUnique({ where, select: { id: true } });
      if (tenant === null) throw new CliCommandError(`tenant inexistente: ${input.tenant}`);
      await tx.enterTenant(tenant.id);
      const current = await tx.client.tenantSettings.findUnique({
        where: { tenantId: tenant.id },
        select: ROW_SELECT,
      });
      if (current === null) {
        throw new CliCommandError(`tenant sem tenant_settings: ${input.tenant}`);
      }
      const updated = await tx.client.tenantSettings.update({
        where: { tenantId: tenant.id },
        data: {
          ...(input.tenantPerMin === undefined
            ? {}
            : { rateLimitTenantPerMin: input.tenantPerMin }),
          ...(input.tokenPerMin === undefined ? {} : { rateLimitTokenPerMin: input.tokenPerMin }),
        },
        select: ROW_SELECT,
      });
      return { tenantId: tenant.id, before: toOverrides(current), after: toOverrides(updated) };
    });

    const { tenantPerMin, tokenPerMin } = result.after;
    if (tenantPerMin !== null && tokenPerMin !== null && tokenPerMin > tenantPerMin) {
      this.output.error(
        'aviso: o limite por token é maior que o do tenant; o limite do tenant domina',
      );
    }
    this.output.event({
      event: 'tenant_settings.rate_limit_updated',
      tenantId: result.tenantId,
      operator: input.operator,
      before: result.before,
      after: result.after,
    });
    this.output.line(JSON.stringify(result, null, 2));
    return result;
  }
}
