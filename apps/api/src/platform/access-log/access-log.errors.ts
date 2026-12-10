/**
 * Falha ao gravar o registro de acesso (ADR-007 Adendo A, L3; OQ-31): falha **fechada** —
 * a resposta vira `500 INTERNAL_ERROR` (o dado não é entregue) e o log técnico
 * `access_log.write_failed` leva só ids. A causa (erro do banco) não vai ao cliente.
 */
export class AccessLogWriteFailedError extends Error {
  constructor(options?: ErrorOptions) {
    super('falha ao gravar o registro de acesso', options);
    this.name = 'AccessLogWriteFailedError';
  }
}

/** Problema de validação de um filtro/cursor (vira `errors[]` do `VALIDATION_FAILED`). */
export interface AccessLogQueryProblem {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

/**
 * Filtros/cursor inválidos da consulta de registros (L7). A rota converte em
 * `422 VALIDATION_FAILED`; a CLI, em uso inválido (exit 2).
 */
export class AccessLogQueryInvalidError extends Error {
  constructor(readonly problems: readonly AccessLogQueryProblem[]) {
    super(`consulta inválida: ${problems.map((p) => `${p.field}: ${p.message}`).join('; ')}`);
    this.name = 'AccessLogQueryInvalidError';
  }
}
