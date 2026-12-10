import { describe, expect, it, vi } from 'vitest';

import type { CreateUnitDto } from '#modules/units/dto/create-unit.dto.js';
import type { ListUnitsQueryDto } from '#modules/units/dto/list-units.query.dto.js';
import { unitLocation } from '#modules/units/units.controller.js';
import { EMPTY_UNIT_PATCH } from '#modules/units/units.errors.js';
import type { UnitListQuery, UnitRow, UnitsRepository } from '#modules/units/units.repository.js';
import {
  parseListUnitsQuery,
  toUnit,
  toUnitStatus,
  unitChanges,
  UnitsService,
} from '#modules/units/units.service.js';
import type { Clock } from '#platform/clock/clock.js';
import {
  ConflictError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '#platform/errors/domain-error.js';
import { decodeCursor, encodeCursor } from '#platform/pagination/pagination.js';

/**
 * Serviço de unidades sem I/O (Story 1.6 Task 3.8): o repositório falso existe só aqui; o
 * caminho real (PostgreSQL, RLS, `tenantTx`) é provado na suíte de isolamento.
 */

const NOW = new Date('2026-11-25T12:00:00.000Z');
const EARLIER = new Date('2026-11-20T08:30:00.000Z');
const ID = '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0b';
const ID2 = '0190f0b6-1c2d-7e3f-8a4b-5c6d7e8f9a0c';

const row = (overrides: Partial<UnitRow> = {}): UnitRow => ({
  id: ID,
  name: 'Matriz',
  externalId: 'A1',
  status: 'active',
  inactivatedAt: null,
  createdAt: EARLIER,
  updatedAt: EARLIER,
  ...overrides,
});

const clock: Clock = { now: () => NOW };

/** Repositório falso em memória com o mesmo contrato (só para os testes unitários). */
function fakeRepository(initial: UnitRow[] = []) {
  const rows = new Map(initial.map((r) => [r.id, r]));
  const writes: string[] = [];
  const repository = {
    findById: vi.fn(async (id: string) => rows.get(id) ?? null),
    list: vi.fn(async (query: UnitListQuery) =>
      [...rows.values()]
        .filter((r) => query.status === undefined || r.status === query.status)
        .filter((r) => query.afterId === undefined || r.id > query.afterId)
        .sort((x, y) => x.id.localeCompare(y.id))
        .slice(0, query.take),
    ),
    create: vi.fn(async (data: Omit<UnitRow, 'id' | 'status' | 'inactivatedAt'>) => {
      writes.push('create');
      const created = row({ ...data, id: ID2 });
      rows.set(created.id, created);
      return created;
    }),
    update: vi.fn(
      async (
        id: string,
        diff: (current: UnitRow, now: Date) => object | undefined,
        now: () => Date,
      ) => {
        const current = rows.get(id);
        if (current === undefined) return null;
        const changes = diff(current, now());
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
  };
  return {
    repository,
    writes,
    service: new UnitsService(repository as unknown as UnitsRepository, clock),
  };
}

const listDto = (value: Partial<Record<keyof ListUnitsQueryDto, unknown>>): ListUnitsQueryDto =>
  value as ListUnitsQueryDto;

describe('toUnit / toUnitStatus (C8)', () => {
  it('mapeia a linha para o contrato com datas ISO 8601 UTC e sem tenantId', () => {
    expect(toUnit(row({ status: 'inactive', inactivatedAt: NOW }))).toEqual({
      id: ID,
      name: 'Matriz',
      externalId: 'A1',
      status: 'inactive',
      inactivatedAt: '2026-11-25T12:00:00.000Z',
      createdAt: '2026-11-20T08:30:00.000Z',
      updatedAt: '2026-11-20T08:30:00.000Z',
    });
    expect(Object.keys(toUnit(row())).sort()).toEqual(
      ['createdAt', 'externalId', 'id', 'inactivatedAt', 'name', 'status', 'updatedAt'].sort(),
    );
  });

  it('status inesperado no banco => erro (500), nunca valor inventado', () => {
    expect(toUnitStatus('active')).toBe('active');
    expect(() => toUnitStatus('archived')).toThrow('status de unidade inesperado');
    expect(() => toUnit(row({ status: 'ACTIVE' }))).toThrow();
  });
});

describe('parseListUnitsQuery (C1)', () => {
  it('sem parâmetros: limit 50, sem status nem cursor', () => {
    expect(parseListUnitsQuery(listDto({}), '/v1/units')).toEqual({ limit: 50 });
  });

  it('status, limit e cursor válidos', () => {
    const cursor = encodeCursor(ID);
    expect(
      parseListUnitsQuery(
        listDto({ status: 'inactive', limit: '2', cursor }),
        `/v1/units?status=inactive&limit=2&cursor=${cursor}`,
      ),
    ).toEqual({ status: 'inactive', limit: 2, afterId: ID });
  });

  it('todos os problemas num único 422, com códigos estáveis', () => {
    let caught: unknown;
    try {
      parseListUnitsQuery(
        listDto({ status: 'deleted', limit: '0', cursor: 'x' }),
        '/v1/units?status=deleted&limit=0&cursor=x&__proto__=1',
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ValidationFailedError);
    expect((caught as ValidationFailedError).errors.map((e) => `${e.field}:${e.code}`)).toEqual([
      '__proto__:unknownParameter',
      'status:enum',
      'limit:range',
      'cursor:invalidCursor',
    ]);
  });

  it('valor repetido => notString (uma vez), mesmo vindo como array do parser', () => {
    expect(() =>
      parseListUnitsQuery(listDto({ status: ['a', 'b'] }), '/v1/units?status=a&status=b'),
    ).toThrow(ValidationFailedError);
    try {
      parseListUnitsQuery(listDto({ status: ['a', 'b'] }), '/v1/units?status=a&status=b');
    } catch (error) {
      expect((error as ValidationFailedError).errors).toEqual([
        { field: 'status', code: 'notString', message: 'status deve ser um único valor de texto' },
      ]);
    }
  });
});

describe('unitChanges (C4)', () => {
  it('sem diferença => undefined (sem escrita, updatedAt intacto)', () => {
    expect(unitChanges(row(), { name: 'Matriz' }, NOW)).toBeUndefined();
    expect(unitChanges(row(), { externalId: 'A1' }, NOW)).toBeUndefined();
    expect(unitChanges(row({ externalId: null }), { externalId: null }, NOW)).toBeUndefined();
  });

  it('só os campos que mudam, mais updatedAt', () => {
    expect(unitChanges(row(), { name: 'Filial', externalId: 'A1' }, NOW)).toEqual({
      name: 'Filial',
      updatedAt: NOW,
    });
    expect(unitChanges(row(), { externalId: null }, NOW)).toEqual({
      externalId: null,
      updatedAt: NOW,
    });
    expect(unitChanges(row(), { externalId: 'a1' }, NOW)).toEqual({
      externalId: 'a1',
      updatedAt: NOW,
    });
  });
});

describe('UnitsService', () => {
  it('create: createdAt = updatedAt = um instante do Clock; externalId ausente => null', async () => {
    const { service, repository } = fakeRepository();
    const unit = await service.create({ name: 'Matriz' } as CreateUnitDto);
    expect(repository.create).toHaveBeenCalledWith({
      name: 'Matriz',
      externalId: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(unit.createdAt).toBe(NOW.toISOString());
    expect(unit.updatedAt).toBe(unit.createdAt);
    expect(unitLocation(unit.id)).toBe(`/v1/units/${ID2}`);
  });

  it('get / findById: ausente => 404 (get) ou null (findById)', async () => {
    const { service } = fakeRepository([row()]);
    await expect(service.get(ID)).resolves.toMatchObject({ id: ID });
    await expect(service.findById(ID2)).resolves.toBeNull();
    await expect(service.get(ID2)).rejects.toBeInstanceOf(ResourceNotFoundError);
  });

  it('list: página com nextCursor e última página com null', async () => {
    const { service } = fakeRepository([
      row(),
      row({ id: ID2, status: 'inactive', inactivatedAt: NOW }),
    ]);
    const first = await service.list(listDto({ limit: '1' }), '/v1/units?limit=1');
    expect(first.data.map((u) => u.id)).toEqual([ID]);
    expect(decodeCursor(first.nextCursor ?? '')).toBe(ID);
    const second = await service.list(
      listDto({ limit: '1', cursor: first.nextCursor ?? '' }),
      `/v1/units?limit=1&cursor=${first.nextCursor ?? ''}`,
    );
    expect(second).toEqual({ data: [expect.objectContaining({ id: ID2 })], nextCursor: null });
    const inactive = await service.list(
      listDto({ status: 'inactive' }),
      '/v1/units?status=inactive',
    );
    expect(inactive.data.map((u) => u.id)).toEqual([ID2]);
  });

  it('update: {} => 422 minProperties sem tocar o repositório', async () => {
    const { service, repository } = fakeRepository([row()]);
    const error = await service.update(ID, {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationFailedError);
    expect((error as ValidationFailedError).errors).toEqual([EMPTY_UNIT_PATCH]);
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('update: sem diferença => recurso atual sem escrita; com diferença => updatedAt do Clock', async () => {
    const { service, writes } = fakeRepository([row()]);
    const same = await service.update(ID, { name: 'Matriz', externalId: 'A1' });
    expect(same.updatedAt).toBe(EARLIER.toISOString());
    expect(writes).toEqual([]);
    const changed = await service.update(ID, { externalId: null });
    expect(changed).toMatchObject({ externalId: null, updatedAt: NOW.toISOString() });
    expect(writes).toEqual(['update']);
  });

  it('update / inactivate de ausente => 404', async () => {
    const { service } = fakeRepository();
    await expect(service.update(ID, { name: 'x' })).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(service.inactivate(ID)).rejects.toBeInstanceOf(ResourceNotFoundError);
  });

  it('inactivate: idempotente (segunda chamada sem escrita, inactivatedAt inalterado)', async () => {
    const { service, writes } = fakeRepository([row()]);
    const first = await service.inactivate(ID);
    expect(first).toMatchObject({
      status: 'inactive',
      inactivatedAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
    const second = await service.inactivate(ID);
    expect(second).toEqual(first);
    expect(writes).toEqual(['inactivate']);
  });

  it('erro de conflito do repositório chega intacto ao chamador', async () => {
    const { service, repository } = fakeRepository();
    repository.create.mockRejectedValueOnce(new ConflictError('externalId'));
    await expect(service.create({ name: 'x', externalId: 'A1' })).rejects.toBeInstanceOf(
      ConflictError,
    );
  });
});
