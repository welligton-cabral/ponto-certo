import { Controller, Get, Inject, Query, Req } from '@nestjs/common';

import { AccessLogsService } from '#modules/access-logs/access-logs.service.js';
import { ListAccessLogsQueryDto } from '#modules/access-logs/dto/list-access-logs.query.dto.js';
import type { AccessLogPage } from '#platform/access-log/access-log.types.js';
import { RequireScopes } from '#platform/auth-guard/auth.decorators.js';
// Chaves da query string crua (QA REQ-002 da 1.4): extração movida para `platform/pagination`
// na 1.6 (ADR-013, C1), para que os recursos de domínio a reaproveitem em vez de duplicá-la.
import { rawQueryKeys } from '#platform/pagination/pagination.js';

/**
 * `GET /v1/access-logs` (ADR-007 + Adendo A, L7): registros de acesso do tenant do token,
 * só para o admin do tenant (`access-logs:read`). Filtros `from`, `to`, `actorId`,
 * `resourceType`, `resourceId`; paginação por cursor (`limit` 1–200, padrão 50). Itens sem
 * `tenantId`, `ip` e `userAgent` (OQ-29). A própria consulta gera registro (L4), pelo
 * interceptor global — nenhum código de log aqui.
 */
@Controller({ path: 'access-logs', version: '1' })
export class AccessLogsController {
  constructor(@Inject(AccessLogsService) private readonly accessLogs: AccessLogsService) {}

  @Get()
  @RequireScopes('access-logs:read')
  list(
    @Query() query: ListAccessLogsQueryDto,
    @Req() request: { readonly originalUrl: string },
  ): Promise<AccessLogPage> {
    return this.accessLogs.list(query, rawQueryKeys(request.originalUrl));
  }
}
