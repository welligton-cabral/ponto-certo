import { describe, expect, it, vi } from 'vitest';

import { employeeLocation } from '#modules/employees/employees.controller.js';
import {
  ADMISSION_AFTER_TERMINATION,
  EMPLOYEE_UNIT_INVALID_DETAIL,
  EMPLOYEE_UNIT_INVALID_ERROR,
  EMPTY_EMPLOYEE_PATCH,
  EmployeeUnitInvalidError,
  TERMINATION_BEFORE_ADMISSION,
} from '#modules/employees/employees.errors.js';
import type {
  EmployeeChanges,
  EmployeeListQuery,
  EmployeeRow,
  EmployeesRepository,
  NewEmployee,
} from '#modules/employees/employees.repository.js';
import {
  admissionAfter,
  employeeChanges,
  EmployeesService,
  parseListEmployeesQuery,
  terminationWrite,
  toEmployee,
  toEmployeeStatus,
} from '#modules/employees/employees.service.js';
import type { ListEmployeesQueryDto } from '#modules/employees/dto/list-employees.query.dto.js';
import type { Unit } from '#modules/units/dto/unit.response.js';
import type { UnitsService } from '#modules/units/units.service.js';
import type { Clock } from '#platform/clock/clock.js';
import {
  ConflictError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '#platform/errors/domain-error.js';
import { decodeCursor, encodeCursor } from '#platform/pagination/pagination.js';

/**
 * Serviço de colaboradores sem I/O (Story 1.7 Task 3.10): repositório e `UnitsService` falsos
 * existem só aqui; o caminho real (PostgreSQL, RLS, lock, escrita condicional) é provado na
 * suíte de isolamento.
 */

const NOW = new Date('2026-11-25T12:00:00.000Z');
const LATER = new Date('2026-11-25T13:00:00.000Z');
const EARLIER = new Date('2026-11-20T08:30:00.000Z');
const ID = '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0b';
const ID2 = '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0c';
const UNIT = '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a01';
const UNIT2 = '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a02';
const INACTIVE_UNIT = '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a03';
const day = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

const row = (overrides: Partial<EmployeeRow> = {}): EmployeeRow => ({
  id: ID,
  unitId: UNIT,
  fullName: 'Ana Souza',
  externalId: 'A1',
  admissionDate: day('2026-01-10'),
  terminationDate: null,
  status: 'active',
  inactivatedAt: null,
  createdAt: EARLIER,
  updatedAt: EARLIER,
  ...overrides,
});

const unit = (id: string, status: 'active' | 'inactive'): Unit => ({
  id,
  name: 'U',
  externalId: null,
  status,
  inactivatedAt: status === 'inactive' ? EARLIER.toISOString() : null,
  createdAt: EARLIER.toISOString(),
  updatedAt: EARLIER.toISOString(),
});

interface FakeRow extends EmployeeRow {
  readonly terminationRecordedAt?: Date | null;
}

/** Repositório falso em memória com o mesmo contrato (só para os testes unitários). */
function fakeRepository(initial: FakeRow[] = [], clockValues: Date[] = [NOW]) {
  const rows = new Map<string, FakeRow>(initial.map((r) => [r.id, r]));
  const writes: string[] = [];
  let tick = 0;
  const clock: Clock = { now: () => clockValues[Math.min(tick++, clockValues.length - 1)] ?? NOW };
  const units = {
    findById: vi.fn(async (id: string) =>
      id === UNIT || id === UNIT2
        ? unit(id, 'active')
        : id === INACTIVE_UNIT
          ? unit(id, 'inactive')
          : null,
    ),
  };
  const repository = {
    findById: vi.fn(async (id: string) => rows.get(id) ?? null),
    findByIdForUpdate: vi.fn(async (id: string) => rows.get(id) ?? null),
    list: vi.fn(async (query: EmployeeListQuery) =>
      [...rows.values()]
        .filter((r) => query.unitId === undefined || r.unitId === query.unitId)
        .filter((r) => query.status === undefined || r.status === query.status)
        .filter((r) => query.afterId === undefined || r.id > query.afterId)
        .sort((x, y) => x.id.localeCompare(y.id))
        .slice(0, query.take),
    ),
    create: vi.fn(async (data: NewEmployee, beforeInsert: () => Promise<void>) => {
      await beforeInsert();
      writes.push('create');
      const created = row({ ...data, id: ID2 });
      rows.set(created.id, created);
      return created;
    }),
    update: vi.fn(
      async (
        id: string,
        decide: (current: EmployeeRow, now: Date) => Promise<EmployeeChanges | undefined>,
        now: () => Date,
      ) => {
        const current = rows.get(id);
        if (current === undefined) return null;
        const changes = await decide(current, now());
        if (changes === undefined) return current;
        writes.push('update');
        const next = { ...current, ...changes };
        rows.set(id, next);
        return next;
      },
    ),
    inactivate: vi.fn(async (id: string, now: () => Date) => {
      const current = rows.get(id);
      if (current === undefined) return null;
      if (current.status === 'active') {
        writes.push('inactivate');
        const at = now();
        rows.set(id, { ...current, status: 'inactive', inactivatedAt: at, updatedAt: at });
      }
      return rows.get(id) ?? null;
    }),
    setTermination: vi.fn(
      async (
        id: string,
        terminationDate: Date,
        decide: (current: EmployeeRow) => boolean,
        now: () => Date,
      ) => {
        const current = rows.get(id);
        if (current === undefined) return null;
        if (!decide(current)) return current;
        writes.push('setTermination');
        const at = now();
        rows.set(id, { ...current, terminationDate, terminationRecordedAt: at, updatedAt: at });
        return rows.get(id) ?? null;
      },
    ),
    clearTermination: vi.fn(async (id: string, now: () => Date) => {
      const current = rows.get(id);
      if (current === undefined || current.terminationDate === null) return current ?? null;
      writes.push('clearTermination');
      rows.set(id, {
        ...current,
        terminationDate: null,
        terminationRecordedAt: null,
        updatedAt: now(),
      });
      return rows.get(id) ?? null;
    }),
  };
  return {
    rows,
    units,
    repository,
    writes,
    service: new EmployeesService(
      repository as unknown as EmployeesRepository,
      units as unknown as UnitsService,
      clock,
    ),
  };
}

const listDto = (value: Partial<Record<keyof ListEmployeesQueryDto, unknown>>) =>
  value as ListEmployeesQueryDto;

const caught = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

describe('toEmployee / toEmployeeStatus (C8, E2)', () => {
  it('mapeia a linha para o contrato: instantes ISO UTC, datas YYYY-MM-DD, sem tenantId/terminationRecordedAt', () => {
    const employee = toEmployee({
      ...row({ terminationDate: day('2026-12-31'), status: 'inactive', inactivatedAt: NOW }),
      terminationRecordedAt: NOW,
      tenantId: 'x',
    } as EmployeeRow);
    expect(employee).toEqual({
      id: ID,
      unitId: UNIT,
      fullName: 'Ana Souza',
      externalId: 'A1',
      admissionDate: '2026-01-10',
      terminationDate: '2026-12-31',
      status: 'inactive',
      inactivatedAt: NOW.toISOString(),
      createdAt: EARLIER.toISOString(),
      updatedAt: EARLIER.toISOString(),
    });
    expect(toEmployee(row({ admissionDate: null }))).toMatchObject({
      admissionDate: null,
      terminationDate: null,
      inactivatedAt: null,
    });
  });

  it('status inesperado no banco => erro (500), nunca valor inventado', () => {
    expect(toEmployeeStatus('inactive')).toBe('inactive');
    expect(() => toEmployeeStatus('terminated')).toThrow('status de colaborador inesperado');
  });
});

describe('parseListEmployeesQuery (C1, C13)', () => {
  it('sem parâmetros: limit 50', () => {
    expect(parseListEmployeesQuery(listDto({}), '/v1/employees')).toEqual({ limit: 50 });
  });

  it('unitId (normalizado), status, limit e cursor válidos', () => {
    const cursor = encodeCursor(ID);
    expect(
      parseListEmployeesQuery(
        listDto({ unitId: UNIT.toUpperCase(), status: 'active', limit: '2', cursor }),
        `/v1/employees?unitId=${UNIT.toUpperCase()}&status=active&limit=2&cursor=${cursor}`,
      ),
    ).toEqual({ unitId: UNIT, status: 'active', limit: 2, afterId: ID });
  });

  it('todos os problemas de valor num único 422, com códigos estáveis', () => {
    let error: unknown;
    try {
      parseListEmployeesQuery(
        listDto({ unitId: 'x', status: 'gone', limit: '0', cursor: 'x' }),
        '/v1/employees?unitId=x&status=gone&limit=0&cursor=x&constructor=1',
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationFailedError);
    expect((error as ValidationFailedError).errors.map((e) => `${e.field}:${e.code}`)).toEqual([
      'constructor:unknownParameter',
      'unitId:uuid',
      'status:enum',
      'limit:range',
      'cursor:invalidCursor',
    ]);
  });

  it('unitId repetido => notString', () => {
    expect(() =>
      parseListEmployeesQuery(
        listDto({ unitId: [UNIT, UNIT2] }),
        `/v1/employees?unitId=a&unitId=b`,
      ),
    ).toThrow(ValidationFailedError);
  });
});

describe('employeeChanges (C4)', () => {
  it('sem diferença => undefined (sem escrita)', () => {
    const current = row();
    expect(
      employeeChanges(
        current,
        { unitId: UNIT, fullName: 'Ana Souza', externalId: 'A1', admissionDate: '2026-01-10' },
        NOW,
      ),
    ).toBeUndefined();
    expect(employeeChanges(row({ admissionDate: null }), { admissionDate: null }, NOW)).toBe(
      undefined,
    );
  });

  it('só os campos que mudam, mais updatedAt; null limpa externalId e admissionDate', () => {
    expect(employeeChanges(row(), { fullName: 'Ana S.', externalId: 'A1' }, NOW)).toEqual({
      fullName: 'Ana S.',
      updatedAt: NOW,
    });
    expect(employeeChanges(row(), { externalId: null, admissionDate: null }, NOW)).toEqual({
      externalId: null,
      admissionDate: null,
      updatedAt: NOW,
    });
    expect(employeeChanges(row(), { unitId: UNIT2, admissionDate: '2026-02-01' }, NOW)).toEqual({
      unitId: UNIT2,
      admissionDate: day('2026-02-01'),
      updatedAt: NOW,
    });
  });

  it('ordem das datas e decisão do PUT termination (OQ-54)', () => {
    expect(admissionAfter(day('2026-02-01'), day('2026-01-31'))).toBe(true);
    expect(admissionAfter(day('2026-02-01'), day('2026-02-01'))).toBe(false);
    expect(admissionAfter(null, day('2026-01-31'))).toBe(false);
    expect(admissionAfter(day('2026-02-01'), null)).toBe(false);
    const terminated = row({ terminationDate: day('2026-06-30') });
    expect(terminationWrite(terminated, day('2026-06-30'))).toBe(false);
    expect(terminationWrite(terminated, day('2026-07-31'))).toBe(true);
    expect(terminationWrite(row(), day('2026-01-10'))).toBe(true);
    expect(() => terminationWrite(row(), day('2026-01-09'))).toThrow(ValidationFailedError);
  });
});

describe('EmployeesService', () => {
  it('create: unidade conferida antes do INSERT; createdAt = updatedAt do Clock; opcionais null', async () => {
    const { service, repository, units } = fakeRepository();
    const employee = await service.create({ unitId: UNIT, fullName: 'Ana', externalId: null });
    expect(units.findById).toHaveBeenCalledWith(UNIT);
    expect(repository.create).toHaveBeenCalledWith(
      {
        unitId: UNIT,
        fullName: 'Ana',
        externalId: null,
        admissionDate: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
      expect.any(Function),
    );
    expect(employee).toMatchObject({ createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
    expect(employeeLocation(employee.id)).toBe(`/v1/employees/${ID2}`);
    await service.create({ unitId: UNIT, fullName: 'B', admissionDate: '2026-03-01' });
    expect(repository.create.mock.calls[1]?.[0]).toMatchObject({
      admissionDate: day('2026-03-01'),
    });
  });

  it.each([
    ['inexistente', '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9aff'],
    ['inativa', INACTIVE_UNIT],
  ])(
    'create com unidade %s => EMPLOYEE_UNIT_INVALID (corpo fixo) e nada gravado',
    async (_l, unitId) => {
      const { service, writes } = fakeRepository();
      const error = await caught(service.create({ unitId, fullName: 'Ana' }));
      expect(error).toBeInstanceOf(EmployeeUnitInvalidError);
      const invalid = error as EmployeeUnitInvalidError;
      expect(invalid).toMatchObject({
        status: 422,
        code: 'EMPLOYEE_UNIT_INVALID',
        detail: EMPLOYEE_UNIT_INVALID_DETAIL,
        errors: [EMPLOYEE_UNIT_INVALID_ERROR],
      });
      expect(JSON.stringify(invalid.errors)).not.toContain(unitId);
      expect(writes).toEqual([]);
    },
  );

  it('get / findById / findByIdForUpdate: ausente => 404 (get) ou null', async () => {
    const { service } = fakeRepository([row()]);
    await expect(service.get(ID)).resolves.toMatchObject({ id: ID });
    await expect(service.findById(ID2)).resolves.toBeNull();
    await expect(service.findByIdForUpdate(ID)).resolves.toMatchObject({ id: ID });
    await expect(service.findByIdForUpdate(ID2)).resolves.toBeNull();
    await expect(service.get(ID2)).rejects.toBeInstanceOf(ResourceNotFoundError);
  });

  it('list: filtros, página com nextCursor e última página com null', async () => {
    const { service } = fakeRepository([
      row(),
      row({ id: ID2, unitId: UNIT2, status: 'inactive', inactivatedAt: NOW }),
    ]);
    const first = await service.list(listDto({ limit: '1' }), '/v1/employees?limit=1');
    expect(first.data.map((e) => e.id)).toEqual([ID]);
    expect(decodeCursor(first.nextCursor ?? '')).toBe(ID);
    const byUnit = await service.list(listDto({ unitId: UNIT2 }), `/v1/employees?unitId=${UNIT2}`);
    expect(byUnit).toEqual({ data: [expect.objectContaining({ id: ID2 })], nextCursor: null });
    const active = await service.list(listDto({ status: 'active' }), '/v1/employees?status=active');
    expect(active.data.map((e) => e.id)).toEqual([ID]);
  });

  it('update: {} => 422 minProperties sem tocar o repositório', async () => {
    const { service, repository } = fakeRepository([row()]);
    const error = await caught(service.update(ID, {}));
    expect((error as ValidationFailedError).errors).toEqual([EMPTY_EMPLOYEE_PATCH]);
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('update: sem diferença => sem escrita e sem consultar a unidade; com diferença => updatedAt do Clock', async () => {
    const { service, writes, units } = fakeRepository([row({ unitId: INACTIVE_UNIT })]);
    const same = await service.update(ID, { fullName: 'Ana Souza', unitId: INACTIVE_UNIT });
    expect(same.updatedAt).toBe(EARLIER.toISOString());
    expect(writes).toEqual([]);
    // Colaborador em unidade inativa continua editável: a unidade só é validada quando muda.
    const renamed = await service.update(ID, { fullName: 'Ana Maria' });
    expect(renamed).toMatchObject({ fullName: 'Ana Maria', updatedAt: NOW.toISOString() });
    expect(units.findById).not.toHaveBeenCalled();
  });

  it('update: transferência só para unidade ativa (OQ-57)', async () => {
    const { service, units, writes } = fakeRepository([row()]);
    await expect(service.update(ID, { unitId: UNIT2 })).resolves.toMatchObject({ unitId: UNIT2 });
    expect(units.findById).toHaveBeenCalledWith(UNIT2);
    await expect(service.update(ID, { unitId: INACTIVE_UNIT })).rejects.toBeInstanceOf(
      EmployeeUnitInvalidError,
    );
    expect(writes).toEqual(['update']);
  });

  it('update: admissionDate depois do desligamento gravado => 422 afterTermination, sem escrita', async () => {
    const { service, writes } = fakeRepository([row({ terminationDate: day('2026-06-30') })]);
    const error = await caught(service.update(ID, { admissionDate: '2026-07-01' }));
    expect((error as ValidationFailedError).errors).toEqual([ADMISSION_AFTER_TERMINATION]);
    await expect(service.update(ID, { admissionDate: '2026-06-30' })).resolves.toMatchObject({
      admissionDate: '2026-06-30',
    });
    expect(writes).toEqual(['update']);
  });

  it('update / inactivate / termination de ausente => 404', async () => {
    const { service } = fakeRepository();
    await expect(service.update(ID, { fullName: 'x' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    );
    await expect(service.inactivate(ID)).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(
      service.setTermination(ID, { terminationDate: '2026-01-01' }),
    ).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(service.clearTermination(ID)).rejects.toBeInstanceOf(ResourceNotFoundError);
  });

  it('inactivate: idempotente (segunda chamada sem escrita, inactivatedAt preservado) e não mexe no desligamento', async () => {
    const { service, writes } = fakeRepository(
      [row({ terminationDate: day('2026-06-30') })],
      [NOW, LATER],
    );
    const first = await service.inactivate(ID);
    expect(first).toMatchObject({
      status: 'inactive',
      inactivatedAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      terminationDate: '2026-06-30',
    });
    await expect(service.inactivate(ID)).resolves.toEqual(first);
    expect(writes).toEqual(['inactivate']);
  });

  it('termination: grava, mesma data sem escrita, substitui renovando termination_recorded_at, limpa', async () => {
    const { service, writes, rows } = fakeRepository([row()], [NOW, LATER, LATER]);
    const set = await service.setTermination(ID, { terminationDate: '2026-06-30' });
    expect(set).toMatchObject({
      terminationDate: '2026-06-30',
      status: 'active',
      updatedAt: NOW.toISOString(),
    });
    expect(set).not.toHaveProperty('terminationRecordedAt');
    expect(rows.get(ID)?.terminationRecordedAt).toEqual(NOW);

    await expect(service.setTermination(ID, { terminationDate: '2026-06-30' })).resolves.toEqual(
      set,
    );
    expect(writes).toEqual(['setTermination']);

    const replaced = await service
      .setTermination(ID, { terminationDate: '2025-12-31' })
      .catch((e: unknown) => e);
    expect((replaced as ValidationFailedError).errors).toEqual([TERMINATION_BEFORE_ADMISSION]);

    await service.setTermination(ID, { terminationDate: '2026-07-31' });
    expect(rows.get(ID)?.terminationRecordedAt).toEqual(LATER);

    const cleared = await service.clearTermination(ID);
    expect(cleared).toMatchObject({ terminationDate: null, status: 'active' });
    expect(rows.get(ID)?.terminationRecordedAt).toBeNull();
    await expect(service.clearTermination(ID)).resolves.toEqual(cleared);
    expect(writes).toEqual(['setTermination', 'setTermination', 'clearTermination']);
  });

  it('erro de conflito do repositório chega intacto ao chamador', async () => {
    const { service, repository } = fakeRepository();
    repository.create.mockRejectedValueOnce(new ConflictError('externalId'));
    await expect(
      service.create({ unitId: UNIT, fullName: 'x', externalId: 'A1' }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
