/**
 * Operação de dados de cliente sem tenant no contexto (ADR-001: falha fechada).
 * Nunca deve ser engolido: vira `INTERNAL_ERROR` (500) no filtro RFC 9457 e dispara
 * o alarme `tenant_context_missing` (error-handling.md, monitoring.md).
 */
export class TenantContextMissingError extends Error {
  constructor(message = 'tenant context missing') {
    super(message);
    this.name = 'TenantContextMissingError';
  }
}

/** `runInTenant` recebeu um valor que não é UUID (ADR-001, Adendo A1). */
export class InvalidTenantIdError extends Error {
  constructor() {
    super('tenantId inválido: esperado UUID');
    this.name = 'InvalidTenantIdError';
  }
}

/** `bindTenant`/`bindPrincipal` fora de um contexto CLS de requisição. */
export class RequestContextInactiveError extends Error {
  constructor() {
    super('contexto de requisição inativo (middleware CLS não montado?)');
    this.name = 'RequestContextInactiveError';
  }
}

/** Segunda gravação do tenant/principal na mesma requisição (imutável; Adendo A1). */
export class RequestContextAlreadyBoundError extends Error {
  constructor(readonly field: 'tenant' | 'principal') {
    super(`${field} já definido nesta requisição (imutável)`);
    this.name = 'RequestContextAlreadyBoundError';
  }
}
