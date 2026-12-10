import { DomainError } from '#platform/errors/domain-error.js';
import type { RateLimitRefused } from '#platform/rate-limit/rate-limiter.service.js';

/**
 * Cabeçalhos do 429 (ADR-003 Adendo A, T10), do limitador que recusou: `Retry-After`
 * (RFC 9110 §10.2.3) e os informativos `RateLimit-Limit`, `RateLimit-Remaining` (`0`) e
 * `RateLimit-Reset` (= `Retry-After`). Só no 429; nunca em 2xx (OQ-39). Usados pelo
 * `ProblemDetailsFilter` (`/v1`) e pelo middleware de `POST /oauth/token`.
 */
export function rateLimitHeaders(refusal: RateLimitRefused): Readonly<Record<string, string>> {
  const retryAfter = String(refusal.retryAfterSeconds);
  return {
    'Retry-After': retryAfter,
    'RateLimit-Limit': String(refusal.limit),
    'RateLimit-Remaining': '0',
    'RateLimit-Reset': retryAfter,
  };
}

/** 429 `RATE_LIMITED` do `/v1` (`problem+json`; T1, T10). */
export class RateLimitedError extends DomainError {
  constructor(refusal: RateLimitRefused) {
    super(
      'RATE_LIMITED',
      'limite de requisições excedido; tente de novo depois de Retry-After segundos',
      rateLimitHeaders(refusal),
    );
    this.name = 'RateLimitedError';
  }
}
