import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';

import { CreateEmployeeDto } from '#modules/employees/dto/create-employee.dto.js';
import {
  EmployeePageResponse,
  EmployeeResponse,
} from '#modules/employees/dto/employee.response.js';
import { InactivateEmployeeDto } from '#modules/employees/dto/inactivate-employee.dto.js';
import { ListEmployeesQueryDto } from '#modules/employees/dto/list-employees.query.dto.js';
import { SetTerminationDto } from '#modules/employees/dto/set-termination.dto.js';
import { UpdateEmployeeDto } from '#modules/employees/dto/update-employee.dto.js';
import { EmployeesService } from '#modules/employees/employees.service.js';
import { AccessLogAction } from '#platform/access-log/access-log.decorators.js';
import { RequireScopes } from '#platform/auth-guard/auth.decorators.js';
import { ResourceIdPipe } from '#platform/errors/resource-id.pipe.js';

/** Caminho absoluto, sem host, do recurso criado (ADR-013, C10; OQ-51). */
export const employeeLocation = (id: string): string => `/v1/employees/${id}`;

/**
 * `/v1/employees` (Story 1.7; OQ-08; ADR-013 e Adendo A). Autenticação, scope, rate limit,
 * isolamento e log de acesso são transversais (guards, interceptor e filtro globais,
 * `TenantPrismaService` + RLS): aqui só há o scope de cada rota e o metadado de ação das rotas
 * de ação (E6). Escopos independentes (C9). Nenhum handler registra corpo, parâmetros ou o
 * colaborador em log (dado pessoal; E8).
 */
@Controller({ path: 'employees', version: '1' })
export class EmployeesController {
  constructor(@Inject(EmployeesService) private readonly employees: EmployeesService) {}

  /** Cria o colaborador: `201` com o recurso e `Location: /v1/employees/{id}` (C10). */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('employees:write')
  async create(
    @Body() body: CreateEmployeeDto,
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<EmployeeResponse> {
    const employee = await this.employees.create(body);
    response.setHeader('Location', employeeLocation(employee.id));
    return employee;
  }

  /** Lista em ordem `id` crescente, com filtros `unitId` e `status` e cursor (C1). */
  @Get()
  @RequireScopes('employees:read')
  list(
    @Query() query: ListEmployeesQueryDto,
    @Req() request: { readonly originalUrl: string },
  ): Promise<EmployeePageResponse> {
    return this.employees.list(query, request.originalUrl);
  }

  /** Consulta; inexistente ou de outro tenant ⇒ 404 idêntico (C2). */
  @Get(':id')
  @RequireScopes('employees:read')
  get(@Param('id', ResourceIdPipe) id: string): Promise<EmployeeResponse> {
    return this.employees.get(id);
  }

  /** Atualização parcial (C4). */
  @Patch(':id')
  @RequireScopes('employees:write')
  update(
    @Param('id', ResourceIdPipe) id: string,
    @Body() body: UpdateEmployeeDto,
  ): Promise<EmployeeResponse> {
    return this.employees.update(id, body);
  }

  /** Inativação idempotente, irreversível pela API no M1 (C5; OQ-56). Não é desligamento. */
  @Post(':id/inactivate')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('employees:write')
  @AccessLogAction('update')
  inactivate(
    @Param('id', ResourceIdPipe) id: string,
    @Body() _body: InactivateEmployeeDto,
  ): Promise<EmployeeResponse> {
    return this.employees.inactivate(id);
  }

  /** Registra ou substitui o desligamento: `200` com o colaborador (E3, E9; C10 não se aplica). */
  @Put(':id/termination')
  @RequireScopes('employees:write')
  @AccessLogAction('update')
  setTermination(
    @Param('id', ResourceIdPipe) id: string,
    @Body() body: SetTerminationDto,
  ): Promise<EmployeeResponse> {
    return this.employees.setTermination(id, body);
  }

  /**
   * Reverte o desligamento: `200` com o colaborador (não `204`; C13). Ação `update` no log de
   * acesso, porque a rota limpa um campo e não apaga o titular (E6).
   */
  @Delete(':id/termination')
  @RequireScopes('employees:write')
  @AccessLogAction('update')
  clearTermination(@Param('id', ResourceIdPipe) id: string): Promise<EmployeeResponse> {
    return this.employees.clearTermination(id);
  }
}
