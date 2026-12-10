/**
 * Catálogo de códigos de erro (docs/architecture/error-handling.md). `platform/errors` nasce
 * na 1.3a com o mínimo (ADR-002 Adendo A, D8); os demais códigos chegam com as histórias
 * que os usam. `RESOURCE_NOT_FOUND`, `VALIDATION_FAILED`, `CONFLICT` e `RATE_LIMITED`
 * aparecem aqui só para mapear `HttpException` do Nest (ex.: rota inexistente => 404).
 *
 * `BAD_REQUEST` (ratificado na 1.4 no catálogo de error-handling.md; QA MNT-001 da 1.3a): 4xx
 * genérico do Nest sem código próprio (400 de JSON malformado, 403 que não veio do
 * `ScopesGuard`, 405, 413, 415), mantendo o status original. Não é `VALIDATION_FAILED` (422:
 * DTO, filtro de query ou cursor inválido; `ValidationPipe` global, 1.4) nem
 * `INSUFFICIENT_SCOPE`.
 */
export const ERROR_CATALOG = {
  BAD_REQUEST: { status: 400, title: 'Requisição recusada' },
  UNAUTHENTICATED: { status: 401, title: 'Autenticação necessária' },
  INSUFFICIENT_SCOPE: { status: 403, title: 'Scope insuficiente' },
  RESOURCE_NOT_FOUND: { status: 404, title: 'Recurso não encontrado' },
  CONFLICT: { status: 409, title: 'Conflito' },
  VALIDATION_FAILED: { status: 422, title: 'Requisição inválida' },
  /** Colaborador com unidade ausente, inativa ou de outro tenant (Story 1.7; ADR-013 Adendo A, E5). */
  EMPLOYEE_UNIT_INVALID: { status: 422, title: 'Unidade inválida para o colaborador' },
  RATE_LIMITED: { status: 429, title: 'Limite de requisições excedido' },
  INTERNAL_ERROR: { status: 500, title: 'Erro interno' },
} as const satisfies Record<string, { status: number; title: string }>;

export type ErrorCode = keyof typeof ERROR_CATALOG;

/**
 * Cabeçalhos de resposta que um `DomainError` pode pedir ao `ProblemDetailsFilter`; o filtro
 * só emite nomes de uma allowlist (`PROBLEM_RESPONSE_HEADERS`; ADR-003 Adendo A, T10).
 */
export type ProblemResponseHeaders = Readonly<Record<string, string>>;

/** Base dos erros com código do catálogo; o `ProblemDetailsFilter` os traduz (RFC 9457). */
export class DomainError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    /** Detalhe da ocorrência, sem dado interno (vai para o cliente). */
    readonly detail?: string,
    /**
     * Cabeçalhos da resposta de erro (ex.: `Retry-After` do 429). Preenchidos só por código
     * de plataforma (`platform/rate-limit`); o filtro descarta o que não estiver na allowlist.
     */
    readonly headers?: ProblemResponseHeaders,
    /**
     * Itens de `errors[]` da resposta (ADR-013, C2): emitidos pelo filtro para qualquer
     * `DomainError` (422 de validação, 409 de unicidade). Nunca ecoam valor recebido.
     */
    readonly errors?: readonly FieldError[],
  ) {
    super(detail ?? ERROR_CATALOG[code].title);
    this.name = 'DomainError';
    this.status = ERROR_CATALOG[code].status;
  }
}

/**
 * Token ausente, malformado, com assinatura/`aud`/`iss` inválidos ou expirado (401). A
 * resposta leva `WWW-Authenticate: Bearer` (RFC 6750); `invalid_token` quando havia token.
 */
export class UnauthenticatedError extends DomainError {
  constructor(readonly tokenPresented: boolean) {
    super('UNAUTHENTICATED', tokenPresented ? 'token inválido ou expirado' : 'token ausente');
    this.name = 'UnauthenticatedError';
  }
}

/** O token é válido mas não tem os scopes exigidos pela rota (403). */
export class InsufficientScopeError extends DomainError {
  constructor(readonly required: readonly string[]) {
    super('INSUFFICIENT_SCOPE', `scope exigido: ${required.join(' ')}`);
    this.name = 'InsufficientScopeError';
  }
}

/** Campo inválido no `errors[]` do `VALIDATION_FAILED` (error-handling.md). */
export interface FieldError {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

/**
 * DTO, filtro de query ou cursor inválido (422 `VALIDATION_FAILED`, com `errors[]`). Lançado
 * pelo `ValidationPipe` global e pelos módulos (ex.: filtros de `GET /v1/access-logs`).
 * As mensagens descrevem a regra, nunca ecoam o valor recebido.
 */
export class ValidationFailedError extends DomainError {
  declare readonly errors: readonly FieldError[];

  constructor(errors: readonly FieldError[]) {
    super('VALIDATION_FAILED', 'parâmetros inválidos', undefined, errors);
    this.name = 'ValidationFailedError';
  }
}

/** `detail` fixo do 404 de domínio: sem id, sem pista de existência (ADR-013, C2). */
export const RESOURCE_NOT_FOUND_DETAIL = 'recurso não encontrado';

/**
 * Recurso inexistente **ou de outro tenant** (404 `RESOURCE_NOT_FOUND`; ADR-001 Adendo A, A7;
 * ADR-013, C2). O corpo é idêntico nos dois casos: não há oráculo de existência entre tenants.
 */
export class ResourceNotFoundError extends DomainError {
  constructor() {
    super('RESOURCE_NOT_FOUND', RESOURCE_NOT_FOUND_DETAIL);
    this.name = 'ResourceNotFoundError';
  }
}

/**
 * Valor já em uso no tenant (409 `CONFLICT`; ADR-013, C2), com
 * `errors: [{ field, code: 'unique', message }]`. Não ecoa o valor recebido nem dado da linha
 * existente. Só nasce da constraint única do banco (que inclui `tenant_id`), traduzida depois
 * que a transação rejeita.
 */
export class ConflictError extends DomainError {
  constructor(readonly field: string) {
    const message = `o valor de ${field} já está em uso neste tenant`;
    super('CONFLICT', message, undefined, [{ field, code: 'unique', message }]);
    this.name = 'ConflictError';
  }
}
