import { isIntegrationScope } from '#platform/auth-guard/scopes.js';

/**
 * Regras puras do servidor de autorização da 1.3a (ADR-002 Adendo A, D5/D6/D7/D11):
 * mapeamento linha `auth.oauth_clients` -> metadado do `oidc-provider`, claims extras do
 * token e política de scope em client credentials.
 */

/** Único grant habilitado na 1.3a (D11). */
export const CLIENT_CREDENTIALS = 'client_credentials';
/** Metadado próprio do cliente que carrega o tenant dono (vira o claim `tid`). */
export const TENANT_METADATA = 'pontocerto_tenant_id';

/** Campos da linha do cliente usados pelo servidor de autorização. */
export interface ClientRow {
  readonly clientId: string;
  readonly ownerTenantId: string;
  readonly secretHash: string | null;
  readonly grantTypes: readonly string[];
  readonly scopes: readonly string[];
}

/** Metadado de cliente entregue ao `oidc-provider` (snake_case, RFC 7591). */
export interface ProviderClientMetadata {
  readonly client_id: string;
  /** O hash scrypt, nunca o segredo; comparado pelo `compareClientSecret` substituído (D1). */
  readonly client_secret: string;
  readonly token_endpoint_auth_method: 'client_secret_basic';
  readonly grant_types: readonly string[];
  readonly response_types: readonly string[];
  readonly redirect_uris: readonly string[];
  readonly scope: string;
  readonly [TENANT_METADATA]: string;
}

/**
 * Linha -> metadado. `undefined` (=> `invalid_client` genérico) quando o cliente não pode
 * usar client credentials na 1.3a: sem hash de segredo ou sem o grant atribuído. Status de
 * cliente/tenant já foi filtrado na consulta (D7).
 *
 * O scope entregue ao provider passa pela política de integração (D5), não só pela CLI:
 * scope exclusivo do admin do tenant (`access-logs:read`) ou fora do catálogo gravado direto
 * no banco é descartado na emissão (defesa em profundidade).
 */
export function toProviderClientMetadata(row: ClientRow): ProviderClientMetadata | undefined {
  if (row.secretHash === null || !row.grantTypes.includes(CLIENT_CREDENTIALS)) return undefined;
  return {
    client_id: row.clientId,
    client_secret: row.secretHash,
    token_endpoint_auth_method: 'client_secret_basic',
    grant_types: [CLIENT_CREDENTIALS],
    response_types: [],
    redirect_uris: [],
    scope: row.scopes.filter(isIntegrationScope).join(' '),
    [TENANT_METADATA]: row.ownerTenantId,
  };
}

/** Claims extras do access token de client credentials (D6): `tid` e `actor_type`. */
export function clientCredentialsClaims(tenantId: unknown): {
  readonly tid: string;
  readonly actor_type: 'client';
} {
  if (typeof tenantId !== 'string' || tenantId === '') {
    throw new Error('cliente sem tenant dono (pontocerto_tenant_id ausente)');
  }
  return { tid: tenantId, actor_type: 'client' };
}

/** Pedido de scope fora do atribuído ao cliente. */
export class ScopeNotAssignedError extends Error {
  constructor(readonly scope: string) {
    super(`scope não atribuído ao cliente: ${scope}`);
    this.name = 'ScopeNotAssignedError';
  }
}

/**
 * Scope efetivo de um pedido de client credentials (D5): omitido => todos os atribuídos;
 * qualquer scope pedido fora do atribuído (inclusive desconhecido) => `ScopeNotAssignedError`.
 */
export function resolveClientCredentialsScope(
  requested: string | undefined,
  assigned: string | undefined,
): string {
  const allowed = new Set((assigned ?? '').split(' ').filter(Boolean));
  const wanted = (requested ?? '').split(' ').filter(Boolean);
  if (wanted.length === 0) return [...allowed].join(' ');
  for (const scope of wanted) {
    if (!allowed.has(scope)) throw new ScopeNotAssignedError(scope);
  }
  return [...new Set(wanted)].join(' ');
}
