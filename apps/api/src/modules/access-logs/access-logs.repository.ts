import { Inject, Injectable } from '@nestjs/common';

import {
  ACCESS_LOG_ITEM_SELECT,
  type AccessLogQuery,
  type AccessLogRow,
  buildAccessLogFindArgs,
} from '#platform/access-log/access-log-query.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';

/**
 * Único lugar com Prisma do módulo: lê `app.access_logs` pelo `TenantPrismaService`
 * (`pontocerto_app`; filtro de tenant da extensão + RLS). Só leitura: registros de auditoria são
 * imutáveis (sem update/delete) e a gravação é do `AccessLogRecorder`.
 */
@Injectable()
export class AccessLogsRepository {
  constructor(@Inject(TenantPrismaService) private readonly prisma: TenantPrismaService) {}

  /** `limit + 1` linhas na ordem `occurredAt DESC, id DESC`, sem `ip`/`userAgent`. */
  find(query: AccessLogQuery): Promise<AccessLogRow[]> {
    return this.prisma.client.accessLog.findMany({
      ...buildAccessLogFindArgs(query),
      select: ACCESS_LOG_ITEM_SELECT,
    });
  }
}
