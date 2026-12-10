import { Module } from '@nestjs/common';

import { EmployeesController } from '#modules/employees/employees.controller.js';
import { EmployeesRepository } from '#modules/employees/employees.repository.js';
import { EmployeesService } from '#modules/employees/employees.service.js';
import { UnitsModule } from '#modules/units/units.module.js';
import { Clock } from '#platform/clock/clock.js';

/**
 * Colaboradores (Story 1.7; components.md). Importa `UnitsModule` só pelo `UnitsService`
 * público (C12). Exporta só o `EmployeesService`, cujas entradas públicas para outros módulos
 * são `findById(id)` e `findByIdForUpdate(id)` (1.8, 1.11, 1.12, 1.14; E7). O repositório não
 * é exportado.
 */
@Module({
  imports: [UnitsModule],
  controllers: [EmployeesController],
  providers: [EmployeesService, EmployeesRepository, Clock],
  exports: [EmployeesService],
})
export class EmployeesModule {}
