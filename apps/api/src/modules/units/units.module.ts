import { Module } from '@nestjs/common';

import { UnitsController } from '#modules/units/units.controller.js';
import { UnitsRepository } from '#modules/units/units.repository.js';
import { UnitsService } from '#modules/units/units.service.js';
import { Clock } from '#platform/clock/clock.js';

/**
 * Unidades (Story 1.6; components.md). Exporta só o `UnitsService`, cuja entrada pública para
 * outros módulos é `findById(id)` (colaboradores, 1.7; ADR-013, C12). O repositório não é
 * exportado.
 */
@Module({
  controllers: [UnitsController],
  providers: [UnitsService, UnitsRepository, Clock],
  exports: [UnitsService],
})
export class UnitsModule {}
