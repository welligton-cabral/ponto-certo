/**
 * Catálogo único de scopes do M1 (ADR-002; Adendo A, D5). Usado por `@RequireScopes()`
 * (tipado), pela CLI (`client:create --scopes`) e pela configuração `scopes` do
 * `oidc-provider`. Scope novo entra aqui e na ADR.
 */
export const SCOPES = [
  'units:read',
  'units:write',
  'employees:read',
  'employees:write',
  'punches:read',
  'punches:write',
  'webhooks:manage',
  'privacy:read',
  'privacy:write',
  'biometrics:write',
  'access-logs:read',
] as const;

export type Scope = (typeof SCOPES)[number];

/** Scopes exclusivos do papel `tenant_admin` (nunca atribuíveis a integração; D5). */
export const TENANT_ADMIN_ONLY_SCOPES: readonly Scope[] = ['access-logs:read'];

/** Scopes que o papel `integration` pode receber: o catálogo menos os exclusivos de admin. */
export const INTEGRATION_SCOPES: readonly Scope[] = SCOPES.filter(
  (scope) => !TENANT_ADMIN_ONLY_SCOPES.includes(scope),
);

export const isScope = (value: string): value is Scope =>
  (SCOPES as readonly string[]).includes(value);

export const isIntegrationScope = (value: string): value is Scope =>
  (INTEGRATION_SCOPES as readonly string[]).includes(value);
