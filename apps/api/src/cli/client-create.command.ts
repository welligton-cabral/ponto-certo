import { Inject, Injectable } from '@nestjs/common';

import { CliCommandError, CliUsageError } from './cli-errors.js';
import { CliOutput } from './cli-output.js';
import {
  insertIntegrationClient,
  issueClientCredentials,
  parseIntegrationScopes,
  parseName,
} from './integration-client.js';
import type { Scope } from '#platform/auth-guard/scopes.js';
import { OpsPrismaService } from '#platform/database/ops-prisma.service.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClientCreateInput {
  /** Id (UUID) ou slug do tenant existente. */
  readonly tenant: string;
  readonly name: string;
  readonly scopes: readonly Scope[];
}

export interface ClientCreateResult {
  readonly tenantId: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scopes: readonly Scope[];
}

export const CLIENT_CREATE_OPTIONS = {
  tenant: { type: 'string' },
  name: { type: 'string' },
  scopes: { type: 'string' },
} as const;

export const CLIENT_CREATE_USAGE =
  'client:create --tenant <id|slug> --name <nome> --scopes <scope,...>';

/** Valida os argumentos de `client:create` (função pura). */
export function parseClientCreateInput(
  values: Readonly<Record<string, string | boolean | undefined>>,
): ClientCreateInput {
  const tenant = typeof values.tenant === 'string' ? values.tenant.trim() : '';
  if (tenant === '') throw new CliUsageError('--tenant é obrigatório (id ou slug)');
  const name = parseName(typeof values.name === 'string' ? values.name : undefined, '--name');
  const scopes = parseIntegrationScopes(
    typeof values.scopes === 'string' ? values.scopes : undefined,
  );
  return { tenant, name, scopes };
}

/**
 * `client:create` (AC4; ADR-002 Adendo A, D1/D5): cria cliente `integration`
 * (`confidential`, client credentials) para um tenant existente, com os scopes explícitos.
 * Segredo gerado, exibido **uma única vez** e persistido só como hash scrypt.
 */
@Injectable()
export class ClientCreateCommand {
  constructor(
    @Inject(OpsPrismaService) private readonly ops: OpsPrismaService,
    @Inject(CliOutput) private readonly output: CliOutput,
  ) {}

  async run(input: ClientCreateInput): Promise<ClientCreateResult> {
    const credentials = await issueClientCredentials();
    const where = UUID_PATTERN.test(input.tenant)
      ? { id: input.tenant.toLowerCase() }
      : { slug: input.tenant };

    const tenantId = await this.ops.provisioningTx(async (tx) => {
      const tenant = await tx.client.tenant.findUnique({ where, select: { id: true } });
      if (tenant === null) throw new CliCommandError(`tenant inexistente: ${input.tenant}`);
      await insertIntegrationClient(tx.client, {
        tenantId: tenant.id,
        name: input.name,
        scopes: input.scopes,
        credentials,
      });
      return tenant.id;
    });

    this.output.line('Cliente de integração criado (o segredo não é exibido de novo):');
    this.output.field('tenant_id', tenantId);
    this.output.field('client_id', credentials.clientId);
    this.output.field('client_secret', credentials.clientSecret);
    this.output.field('scopes', input.scopes.join(' '));
    return {
      tenantId,
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      scopes: input.scopes,
    };
  }
}
