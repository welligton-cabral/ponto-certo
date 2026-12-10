import { createHash, randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { CliCommandError, CliUsageError } from './cli-errors.js';
import { CliOutput } from './cli-output.js';
import {
  insertIntegrationClient,
  issueClientCredentials,
  type IssuedClientCredentials,
  parseIntegrationScopes,
  parseName,
} from './integration-client.js';
import { Prisma } from '#generated/prisma/client.js';
import type { Scope } from '#platform/auth-guard/scopes.js';
import { Clock } from '#platform/clock/clock.js';
import { CliConfig } from '#platform/config/app-config.js';
import { OpsPrismaService } from '#platform/database/ops-prisma.service.js';

/** Validade do link de definição de senha do primeiro admin (D10). */
export const PASSWORD_SETUP_TTL_MS = 24 * 60 * 60 * 1000;
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;

export interface TenantCreateInput {
  readonly name: string;
  readonly slug: string;
  readonly adminEmail: string;
  readonly client?: { readonly name: string; readonly scopes: readonly Scope[] };
}

export interface TenantCreateResult {
  readonly tenantId: string;
  readonly slug: string;
  readonly adminEmail: string;
  readonly passwordSetupLink: string;
  readonly passwordSetupExpiresAt: Date;
  readonly client?: { readonly clientId: string; readonly clientSecret: string };
}

/** Opções de `tenant:create` (`node:util` `parseArgs`). */
export const TENANT_CREATE_OPTIONS = {
  name: { type: 'string' },
  slug: { type: 'string' },
  'admin-email': { type: 'string' },
  'client-name': { type: 'string' },
  'client-scopes': { type: 'string' },
} as const;

export const TENANT_CREATE_USAGE =
  'tenant:create --name <nome> --slug <slug> --admin-email <email> ' +
  '[--client-name <nome> --client-scopes <scope,...>]';

/** Valida os argumentos de `tenant:create` (função pura). */
export function parseTenantCreateInput(
  values: Readonly<Record<string, string | boolean | undefined>>,
): TenantCreateInput {
  const text = (key: string): string | undefined => {
    const value = values[key];
    return typeof value === 'string' ? value : undefined;
  };
  const name = parseName(text('name'), '--name');
  const slug = text('slug')?.trim() ?? '';
  if (!SLUG_PATTERN.test(slug)) {
    throw new CliUsageError('--slug inválido: minúsculas, dígitos e hífens (até 63 caracteres)');
  }
  const adminEmail = text('admin-email')?.trim().toLowerCase() ?? '';
  if (adminEmail.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(adminEmail)) {
    throw new CliUsageError('--admin-email inválido');
  }
  const clientName = text('client-name');
  const clientScopes = text('client-scopes');
  if ((clientName === undefined) !== (clientScopes === undefined)) {
    throw new CliUsageError('--client-name e --client-scopes andam juntos');
  }
  const client =
    clientName === undefined
      ? undefined
      : {
          name: parseName(clientName, '--client-name'),
          scopes: parseIntegrationScopes(clientScopes),
        };
  return { name, slug, adminEmail, ...(client === undefined ? {} : { client }) };
}

/**
 * `tenant:create` (AC4; ADR-002 Adendo A, D4/D10): em **uma** transação de
 * `OpsPrismaService.provisioningTx` cria o tenant, `tenant_settings`, o primeiro admin
 * (`invited`, token de definição de senha de uso único válido 24 h, guardado só como
 * SHA-256) e, opcionalmente, um cliente de integração. Falha em qualquer passo => nada
 * persiste. Imprime o link e o segredo uma única vez.
 */
@Injectable()
export class TenantCreateCommand {
  constructor(
    @Inject(OpsPrismaService) private readonly ops: OpsPrismaService,
    @Inject(CliConfig) private readonly config: CliConfig,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(CliOutput) private readonly output: CliOutput,
  ) {}

  async run(input: TenantCreateInput): Promise<TenantCreateResult> {
    const setupToken = randomBytes(32).toString('base64url');
    const passwordSetupTokenHash = createHash('sha256').update(setupToken).digest('hex');
    const passwordSetupExpiresAt = new Date(this.clock.now().getTime() + PASSWORD_SETUP_TTL_MS);
    const credentials: IssuedClientCredentials | undefined =
      input.client === undefined ? undefined : await issueClientCredentials();

    let tenantId: string;
    try {
      tenantId = await this.ops.provisioningTx(async (tx) => {
        if ((await tx.client.tenant.findUnique({ where: { slug: input.slug } })) !== null) {
          throw new CliCommandError(`já existe tenant com o slug "${input.slug}"`);
        }
        if (
          (await tx.client.userAccount.findUnique({ where: { email: input.adminEmail } })) !== null
        ) {
          throw new CliCommandError('já existe conta com esse e-mail');
        }
        const tenant = await tx.client.tenant.create({
          data: { name: input.name, slug: input.slug },
          select: { id: true },
        });
        await tx.enterTenant(tenant.id);
        await tx.client.tenantSettings.create({ data: { tenantId: tenant.id } });
        await tx.client.userAccount.create({
          data: {
            ownerTenantId: tenant.id,
            email: input.adminEmail,
            role: 'tenant_admin',
            status: 'invited',
            passwordSetupTokenHash,
            passwordSetupExpiresAt,
          },
        });
        if (input.client !== undefined && credentials !== undefined) {
          await insertIntegrationClient(tx.client, {
            tenantId: tenant.id,
            name: input.client.name,
            scopes: input.client.scopes,
            credentials,
          });
        }
        return tenant.id;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new CliCommandError('slug, e-mail ou client_id já existente (nada foi gravado)');
      }
      throw error;
    }

    // Token no fragmento: não chega a logs de acesso, ALB nem Referer (D10; página: 1.3b).
    const passwordSetupLink = `${this.config.publicBaseUrl}/oauth/password-setup#token=${setupToken}`;
    const result: TenantCreateResult = {
      tenantId,
      slug: input.slug,
      adminEmail: input.adminEmail,
      passwordSetupLink,
      passwordSetupExpiresAt,
      ...(credentials === undefined
        ? {}
        : { client: { clientId: credentials.clientId, clientSecret: credentials.clientSecret } }),
    };
    this.print(result);
    return result;
  }

  private print(result: TenantCreateResult): void {
    this.output.line('Tenant criado.');
    this.output.field('tenant_id', result.tenantId);
    this.output.field('slug', result.slug);
    this.output.field('admin', result.adminEmail);
    this.output.line(
      'Link de definição de senha (uso único; entregue fora de banda; não é exibido de novo):',
    );
    this.output.field('link', result.passwordSetupLink);
    this.output.field('expira_em', result.passwordSetupExpiresAt.toISOString());
    if (result.client !== undefined) {
      this.output.line('Cliente de integração (o segredo não é exibido de novo):');
      this.output.field('client_id', result.client.clientId);
      this.output.field('client_secret', result.client.clientSecret);
    }
  }
}
