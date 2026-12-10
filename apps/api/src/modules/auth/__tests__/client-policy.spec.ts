import { describe, expect, it } from 'vitest';

import {
  clientCredentialsClaims,
  type ClientRow,
  resolveClientCredentialsScope,
  ScopeNotAssignedError,
  TENANT_METADATA,
  toProviderClientMetadata,
} from '#modules/auth/client-policy.js';

const TENANT = '0195f3a0-0000-7000-8000-00000000000a';
const row = (overrides: Partial<ClientRow> = {}): ClientRow => ({
  clientId: 'kci_a',
  ownerTenantId: TENANT,
  secretHash: 'scrypt$v=1$ln=14,r=8,p=1$s$h',
  grantTypes: ['client_credentials'],
  scopes: ['units:read', 'employees:read'],
  ...overrides,
});

describe('toProviderClientMetadata (mapeamento cliente -> provider; D1/D11)', () => {
  it('cliente confidencial de client credentials', () => {
    expect(toProviderClientMetadata(row())).toEqual({
      client_id: 'kci_a',
      client_secret: 'scrypt$v=1$ln=14,r=8,p=1$s$h',
      token_endpoint_auth_method: 'client_secret_basic',
      grant_types: ['client_credentials'],
      response_types: [],
      redirect_uris: [],
      scope: 'units:read employees:read',
      [TENANT_METADATA]: TENANT,
    });
  });

  it('só client_credentials vai ao provider, mesmo com outros grants na linha', () => {
    expect(
      toProviderClientMetadata(row({ grantTypes: ['authorization_code', 'client_credentials'] }))
        ?.grant_types,
    ).toEqual(['client_credentials']);
  });

  it('descarta scope fora do catálogo gravado na linha', () => {
    expect(toProviderClientMetadata(row({ scopes: ['units:read', 'legacy:x'] }))?.scope).toBe(
      'units:read',
    );
  });

  it('descarta scope exclusivo do admin (access-logs:read) gravado direto na linha (D5)', () => {
    expect(
      toProviderClientMetadata(row({ scopes: ['access-logs:read', 'units:read'] }))?.scope,
    ).toBe('units:read');
    expect(toProviderClientMetadata(row({ scopes: ['access-logs:read'] }))?.scope).toBe('');
  });

  it.each([
    ['sem hash de segredo', row({ secretHash: null })],
    ['sem o grant client_credentials', row({ grantTypes: ['authorization_code'] })],
  ])('%s => undefined (invalid_client)', (_label, value) => {
    expect(toProviderClientMetadata(value)).toBeUndefined();
  });
});

describe('clientCredentialsClaims (D6)', () => {
  it('tid da linha do cliente e actor_type client', () => {
    expect(clientCredentialsClaims(TENANT)).toEqual({ tid: TENANT, actor_type: 'client' });
  });

  it.each([undefined, '', 1])('sem tenant dono (%j) => erro', (value) => {
    expect(() => clientCredentialsClaims(value)).toThrow(/tenant dono/);
  });
});

describe('resolveClientCredentialsScope (D5)', () => {
  const assigned = 'units:read employees:read';

  it('omitido ou vazio => todos os atribuídos', () => {
    expect(resolveClientCredentialsScope(undefined, assigned)).toBe(assigned);
    expect(resolveClientCredentialsScope('  ', assigned)).toBe(assigned);
  });

  it('subconjunto => só ele (sem duplicatas)', () => {
    expect(resolveClientCredentialsScope('employees:read employees:read', assigned)).toBe(
      'employees:read',
    );
  });

  it.each(['units:write', 'foo:bar', 'units:read access-logs:read'])(
    '%s fora do atribuído => ScopeNotAssignedError',
    (requested) => {
      expect(() => resolveClientCredentialsScope(requested, assigned)).toThrow(
        ScopeNotAssignedError,
      );
    },
  );

  it('cliente sem scopes atribuídos: omitido => vazio; qualquer pedido => erro', () => {
    expect(resolveClientCredentialsScope(undefined, undefined)).toBe('');
    expect(() => resolveClientCredentialsScope('units:read', undefined)).toThrow(
      ScopeNotAssignedError,
    );
  });
});
