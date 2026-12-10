/**
 * Escrita com `tenantId` explícito diferente do tenant do contexto (ADR-001, Adendo A2):
 * a extensão rejeita, nunca sobrescreve. Vira `INTERNAL_ERROR` (500), como
 * `TenantContextMissingError`.
 */
export class TenantScopeViolationError extends Error {
  constructor(
    readonly model: string,
    readonly operation: string,
    reason: string,
  ) {
    super(`tenant scope violation em ${model}.${operation}: ${reason}`);
    this.name = 'TenantScopeViolationError';
  }
}

/**
 * Dentro de `tenantTx()`, o código usou `tenantPrisma.client` em vez do client da
 * transação (`tx`): a operação rodaria fora da transação (QA MNT-001).
 */
export class TenantTxClientMisuseError extends Error {
  constructor(readonly member: string) {
    super(`dentro de tenantTx() use o client da transação (tx.${member}), não tenantPrisma.client`);
    this.name = 'TenantTxClientMisuseError';
  }
}
