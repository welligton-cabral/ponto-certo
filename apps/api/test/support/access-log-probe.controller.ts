import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  Module,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { IsString } from 'class-validator';

import { AccessLogAction } from '#platform/access-log/access-log.decorators.js';
import { Public, RequireScopes } from '#platform/auth-guard/auth.decorators.js';
import { DomainError } from '#platform/errors/domain-error.js';

/** DTO da sonda (422 pelo `ValidationPipe` global). */
export class ProbeRecordDto {
  @IsString()
  name!: string;
}

/**
 * Rotas **só de teste** (nunca em `src/`) para os cenários do registro de acesso (Story 1.4
 * AC1/AC4; ADR-007 Adendo A, L1/L3/L4). Nenhuma delas tem código de log: provam que o
 * mecanismo é transversal (controle positivo do AC4) e cobrem sucesso, 404/422/5xx do
 * handler/pipe, rota de ação, `@Public()` e 429.
 */
@Controller({ path: 'test-records', version: '1' })
export class AccessLogProbeController {
  @Get(':id')
  @RequireScopes('units:read')
  read(@Param('id') id: string): { id: string } {
    if (id === 'missing') throw new DomainError('RESOURCE_NOT_FOUND');
    return { id };
  }

  @Post()
  @RequireScopes('units:read')
  create(@Body() dto: ProbeRecordDto): { name: string } {
    return { name: dto.name };
  }

  @Patch(':id')
  @RequireScopes('units:read')
  update(@Param('id') id: string): { id: string } {
    return { id };
  }

  @Delete(':id')
  @RequireScopes('units:read')
  remove(@Param('id') id: string): { id: string } {
    return { id };
  }

  @Post(':id/export')
  @RequireScopes('units:read')
  @AccessLogAction('export')
  exportOne(@Param('id') id: string): { id: string } {
    return { id };
  }

  @Get(':id/boom')
  @RequireScopes('units:read')
  boom(): never {
    throw new Error('falha interna com dado sensível 10.0.0.1');
  }

  @Get(':id/limited')
  @RequireScopes('units:read')
  limited(): never {
    throw new HttpException('limite', 429);
  }

  @Get(':id/public')
  @Public()
  open(@Param('id') id: string): { id: string } {
    return { id };
  }
}

/** Módulo registrado só na app de teste (isolamento). */
@Module({ controllers: [AccessLogProbeController] })
export class AccessLogProbeModule {}
