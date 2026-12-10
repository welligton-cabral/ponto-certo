import { Inject, Injectable } from '@nestjs/common';

import {
  accessLogsAdminOnly,
  invalidAccessLogQuery,
} from '#modules/access-logs/access-logs.errors.js';
import { AccessLogsRepository } from '#modules/access-logs/access-logs.repository.js';
import type { ListAccessLogsQueryDto } from '#modules/access-logs/dto/list-access-logs.query.dto.js';
import {
  ACCESS_LOG_QUERY_FIELDS,
  parseAccessLogQuery,
  toAccessLogItem,
  toAccessLogPage,
} from '#platform/access-log/access-log-query.js';
import { AccessLogQueryInvalidError } from '#platform/access-log/access-log.errors.js';
import type { AccessLogPage } from '#platform/access-log/access-log.types.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/**
 * Consulta dos registros de acesso do tenant do contexto (Story 1.4 AC2/AC3). O tenant
 * nunca é parâmetro: vem do token (`JwtAuthGuard`), e registros de outro tenant
 * simplesmente não aparecem (extensão + RLS).
 */
@Injectable()
export class AccessLogsService {
  constructor(
    @Inject(AccessLogsRepository) private readonly repository: AccessLogsRepository,
    @Inject(RequestContext) private readonly ctx: RequestContext,
  ) {}

  /**
   * `rawKeys`: chaves da query string crua (QA REQ-002 da 1.4). O `class-transformer` não
   * copia `__proto__` para o DTO, então o `forbidNonWhitelisted` não a vê; aqui toda chave
   * desconhecida da query crua também vira 422 `VALIDATION_FAILED` (ADR-007 Adendo A, L7).
   */
  async list(input: ListAccessLogsQueryDto, rawKeys: readonly string[]): Promise<AccessLogPage> {
    if (this.ctx.actor()?.type !== 'user') throw accessLogsAdminOnly();
    // Objeto sem protótipo: `__proto__` vira chave própria e é vista por parseAccessLogQuery.
    const raw = Object.assign(Object.create(null) as Record<string, unknown>, input);
    for (const key of rawKeys) {
      if (!(ACCESS_LOG_QUERY_FIELDS as readonly string[]).includes(key)) raw[key] = '';
    }
    let query;
    try {
      query = parseAccessLogQuery(raw);
    } catch (error) {
      if (error instanceof AccessLogQueryInvalidError) throw invalidAccessLogQuery(error);
      throw error;
    }
    const rows = await this.repository.find(query);
    return toAccessLogPage(rows, query.limit, toAccessLogItem);
  }
}
