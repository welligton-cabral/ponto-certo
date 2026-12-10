import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';

import { CreateUnitDto } from '#modules/units/dto/create-unit.dto.js';
import { InactivateUnitDto } from '#modules/units/dto/inactivate-unit.dto.js';
import { ListUnitsQueryDto } from '#modules/units/dto/list-units.query.dto.js';
import { UnitPageResponse, UnitResponse } from '#modules/units/dto/unit.response.js';
import { UpdateUnitDto } from '#modules/units/dto/update-unit.dto.js';
import { UnitsService } from '#modules/units/units.service.js';
import { AccessLogAction } from '#platform/access-log/access-log.decorators.js';
import { RequireScopes } from '#platform/auth-guard/auth.decorators.js';
import { ResourceIdPipe } from '#platform/errors/resource-id.pipe.js';

/** Caminho absoluto, sem host, do recurso criado (ADR-013, C10; OQ-51). */
export const unitLocation = (id: string): string => `/v1/units/${id}`;

/**
 * `/v1/units` (Story 1.6; OQ-08; ADR-013). Autenticação, scope, rate limit, isolamento e log de
 * acesso são transversais (guards, interceptor e filtro globais, `TenantPrismaService` + RLS):
 * aqui só há o scope de cada rota e o metadado de ação da rota de inativação. Escopos
 * independentes (C9): a escrita devolve o recurso mesmo sem `units:read`.
 */
@Controller({ path: 'units', version: '1' })
export class UnitsController {
  constructor(@Inject(UnitsService) private readonly units: UnitsService) {}

  /** Cria a unidade: `201` com o recurso e `Location: /v1/units/{id}` (C10). */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('units:write')
  async create(
    @Body() body: CreateUnitDto,
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<UnitResponse> {
    const unit = await this.units.create(body);
    response.setHeader('Location', unitLocation(unit.id));
    return unit;
  }

  /** Lista em ordem `id` crescente, com filtro `status` e cursor (C1). */
  @Get()
  @RequireScopes('units:read')
  list(
    @Query() query: ListUnitsQueryDto,
    @Req() request: { readonly originalUrl: string },
  ): Promise<UnitPageResponse> {
    return this.units.list(query, request.originalUrl);
  }

  /** Consulta; inexistente ou de outro tenant ⇒ 404 idêntico (C2). */
  @Get(':id')
  @RequireScopes('units:read')
  get(@Param('id', ResourceIdPipe) id: string): Promise<UnitResponse> {
    return this.units.get(id);
  }

  /** Atualização parcial (C4). */
  @Patch(':id')
  @RequireScopes('units:write')
  update(
    @Param('id', ResourceIdPipe) id: string,
    @Body() body: UpdateUnitDto,
  ): Promise<UnitResponse> {
    return this.units.update(id, body);
  }

  /** Inativação idempotente, irreversível pela API no M1 (C5; OQ-41, OQ-43). */
  @Post(':id/inactivate')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('units:write')
  @AccessLogAction('update')
  inactivate(
    @Param('id', ResourceIdPipe) id: string,
    @Body() _body: InactivateUnitDto,
  ): Promise<UnitResponse> {
    return this.units.inactivate(id);
  }
}
