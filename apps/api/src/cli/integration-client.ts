import { CliUsageError } from './cli-errors.js';
import {
  generateClientId,
  generateClientSecret,
  hashClientSecret,
} from '#modules/auth/client-secret.js';
import { isIntegrationScope, isScope, type Scope } from '#platform/auth-guard/scopes.js';
import type { ProvisioningClient } from '#platform/database/ops-prisma.service.js';

/**
 * Cliente de integração (papel `integration`; ADR-002 Adendo A, D1/D5), compartilhado por
 * `tenant:create --client-*` e `client:create`.
 */

/** Credenciais geradas; o segredo em claro só existe aqui e na saída única (D1, D9). */
export interface IssuedClientCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly secretHash: string;
}

const MAX_NAME_LENGTH = 200;

/**
 * `--scopes` (separados por vírgula ou espaço): obrigatório e explícito (sem default).
 * Lista vazia, scope desconhecido ou exclusivo do `tenant_admin` => erro de uso (D5).
 */
export function parseIntegrationScopes(raw: string | undefined): Scope[] {
  const scopes = [...new Set((raw ?? '').split(/[\s,]+/).filter(Boolean))];
  if (scopes.length === 0) {
    throw new CliUsageError('--scopes é obrigatório (ex.: --scopes units:read,employees:read)');
  }
  for (const scope of scopes) {
    if (!isScope(scope)) throw new CliUsageError(`scope desconhecido: ${scope}`);
    if (!isIntegrationScope(scope)) {
      throw new CliUsageError(`scope ${scope} é exclusivo do tenant_admin`);
    }
  }
  return scopes as Scope[];
}

/** Nome legível obrigatório (até 200 caracteres). */
export function parseName(raw: string | undefined, option: string): string {
  const name = raw?.trim() ?? '';
  if (name === '') throw new CliUsageError(`${option} é obrigatório`);
  if (name.length > MAX_NAME_LENGTH) {
    throw new CliUsageError(`${option}: no máximo ${String(MAX_NAME_LENGTH)} caracteres`);
  }
  return name;
}

/** Gera `client_id`, segredo e hash scrypt **antes** de abrir a transação. */
export async function issueClientCredentials(): Promise<IssuedClientCredentials> {
  const clientSecret = generateClientSecret();
  return {
    clientId: generateClientId(),
    clientSecret,
    secretHash: await hashClientSecret(clientSecret),
  };
}

/** Grava o cliente `confidential` + `client_credentials` no tenant informado. */
export async function insertIntegrationClient(
  client: ProvisioningClient,
  input: {
    readonly tenantId: string;
    readonly name: string;
    readonly scopes: readonly Scope[];
    readonly credentials: IssuedClientCredentials;
  },
): Promise<void> {
  await client.oAuthClient.create({
    data: {
      clientId: input.credentials.clientId,
      ownerTenantId: input.tenantId,
      name: input.name,
      kind: 'confidential',
      secretHash: input.credentials.secretHash,
      grantTypes: ['client_credentials'],
      scopes: [...input.scopes],
    },
  });
}
