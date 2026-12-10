import { Body, Controller, Get, Module, Post } from '@nestjs/common';

import { RequireScopes } from '#platform/auth-guard/auth.decorators.js';
import { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';
import { RequestContext } from '#platform/request-context/request-context.js';

/** Resposta da sonda: o que o contexto da requisição enxerga. */
export interface TestProbeResponse {
  readonly tenantId: string | undefined;
  readonly actor: unknown;
  readonly scopes: readonly string[];
  /** `tenant_settings` lidas pelo `TenantPrismaService` (filtro do ORM + RLS). */
  readonly settingsTenantIds: readonly string[];
  readonly body?: unknown;
}

/**
 * Rota protegida **só de teste** (ADR-002 Adendo A, D5): nunca em `src/`, nunca no contrato
 * `/v1`. Devolve o tenant, o ator e os scopes do contexto e lê `tenant_settings` pelo
 * `TenantPrismaService`, provando que o tenant vem do token (AC2) e que a leitura não
 * alcança outro tenant. Aceita `tenantId` em query/header/body só para provar que é ignorado.
 */
@Controller({ path: 'test-probe', version: '1' })
export class TestProbeController {
  constructor(
    private readonly ctx: RequestContext,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  @Get()
  @RequireScopes('units:read')
  read(): Promise<TestProbeResponse> {
    return this.describe();
  }

  @Post()
  @RequireScopes('units:read')
  write(@Body() body: unknown): Promise<TestProbeResponse> {
    return this.describe(body);
  }

  private async describe(body?: unknown): Promise<TestProbeResponse> {
    const settings = await this.tenantPrisma.client.tenantSettings.findMany({
      select: { tenantId: true },
    });
    return {
      tenantId: this.ctx.tenantId(),
      actor: this.ctx.actor(),
      scopes: this.ctx.scopes(),
      settingsTenantIds: settings.map((row) => row.tenantId),
      ...(body === undefined ? {} : { body }),
    };
  }
}

/** Módulo registrado só na app de teste (e2e/isolamento). */
@Module({ controllers: [TestProbeController] })
export class TestProbeModule {}
