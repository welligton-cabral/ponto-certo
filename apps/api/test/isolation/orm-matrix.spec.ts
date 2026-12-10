import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createIsolationHarness,
  type IsolationHarness,
  type SeededTenant,
} from '../setup/isolation-harness.js';
import {
  MODEL_FIXTURES,
  type ModelFixture,
  type TenantRow,
  uniqueWhereOf,
} from './fixtures/registry.js';
import {
  TenantScopeViolationError,
  TenantTxClientMisuseError,
} from '#platform/database/tenant-scope.errors.js';
import type { TenantPrismaService } from '#platform/database/tenant-prisma.service.js';

/**
 * Matriz de isolamento por model (Story 1.2 AC3): com dados em A e B, operações no
 * contexto de A nunca alcançam B. Roda duas vezes:
 * - `pontocerto_app` (ORM + RLS): o caminho real da aplicação;
 * - `ORM sem RLS` (mesma extensão sobre pontocerto_migrator, BYPASSRLS): prova que o filtro
 *   do ORM sozinho isola — se a extensão perder o filtro, esta variante falha.
 *
 * Fixtures `appendOnly` (Story 1.4, `access_logs`; ADR-007 Adendo A, L9): leituras,
 * `count`/`aggregate`/`groupBy`, `findUnique` de B e `create` forjado continuam; toda
 * mutação (do próprio tenant e mirando B) deve **falhar** nas duas variantes (privilégio de
 * `pontocerto_app`; trigger de imutabilidade contra o dono) e B fica intacto.
 *
 * Fixtures `noDelete` (Story 1.6, `units`; ADR-013, C7): na variante `pontocerto_app`,
 * `delete`/`deleteMany` (do próprio tenant e mirando B) devem falhar por privilégio e B fica
 * intacto; os controles positivos de `update` continuam. Na variante do dono não há privilégio a
 * provar, só o filtro do ORM.
 */

const h = { current: undefined as IsolationHarness | undefined };
const harness = (): IsolationHarness => {
  if (h.current === undefined) throw new Error('harness não iniciado');
  return h.current;
};

beforeAll(async () => {
  h.current = await createIsolationHarness();
});

afterAll(async () => {
  await h.current?.close();
});

type Variant = {
  label: string;
  service: (hx: IsolationHarness) => TenantPrismaService;
  /** Papel de runtime sujeito aos privilégios da migração (`pontocerto_app`), não o dono. */
  runtimePrivileges: boolean;
};

const VARIANTS: Variant[] = [
  {
    label: 'pontocerto_app (ORM + RLS)',
    service: (hx) => hx.tenantPrisma,
    runtimePrivileges: true,
  },
  {
    label: 'ORM sem RLS (pontocerto_migrator, BYPASSRLS)',
    service: (hx) => hx.ormOnly,
    runtimePrivileges: false,
  },
];

const byId = (rows: readonly TenantRow[]): TenantRow[] =>
  [...rows].sort((x, y) => x.id.localeCompare(y.id));

describe.each(MODEL_FIXTURES.flatMap((fixture) => VARIANTS.map((v) => ({ fixture, v }))))(
  'matriz $fixture.model — $v.label',
  ({ fixture, v }: { fixture: ModelFixture; v: Variant }) => {
    let a: SeededTenant;
    let b: SeededTenant;
    let rowA: TenantRow;
    let rowB: TenantRow;
    let snapshotB: TenantRow[];

    const service = (): TenantPrismaService => v.service(harness());
    const appendOnly = fixture.appendOnly === true;
    /** `noDelete` (ADR-013, C7): exclusão recusada por privilégio, só para o papel de runtime. */
    const deleteRefused = appendOnly || (fixture.noDelete === true && v.runtimePrivileges);
    const unique = (row: TenantRow): Record<string, unknown> => uniqueWhereOf(fixture, row);
    const delegate = () => fixture.delegate(service().client);
    const inA = <T>(fn: () => Promise<T>): Promise<T> => harness().ctx.runInTenant(a.id, fn);
    /** Linhas reais do tenant (leitura privilegiada, fora da extensão e da RLS). */
    const rowsOf = (tenantId: string): Promise<TenantRow[]> =>
      fixture.delegate(harness().migrator).findMany({ where: { tenantId } }).then(byId);

    beforeAll(async () => {
      a = await harness().createTenant('a');
      b = await harness().createTenant('b');
      rowA = await harness().ctx.runInTenant(a.id, () => fixture.seed(service().client));
      rowB = await harness().ctx.runInTenant(b.id, () => fixture.seed(service().client));
      snapshotB = await rowsOf(b.id);
    });

    it('create sem declarar tenantId grava no tenant do contexto', () => {
      expect(rowA.tenantId).toBe(a.id);
      expect(rowB.tenantId).toBe(b.id);
      expect(snapshotB.map((row) => row.id)).toEqual([rowB.id]);
    });

    it('findMany só devolve linhas de A (mesmo pedindo tenantId de B)', async () => {
      const all = await inA(() => delegate().findMany());
      expect(all.length).toBeGreaterThan(0);
      expect(all.every((row) => row.tenantId === a.id)).toBe(true);
      await expect(inA(() => delegate().findMany({ where: { tenantId: b.id } }))).resolves.toEqual(
        [],
      );
      await expect(inA(() => delegate().findMany({ where: { id: rowB.id } }))).resolves.toEqual([]);
    });

    it('findFirst / findUnique por id de B => null; findUniqueOrThrow => erro', async () => {
      await expect(inA(() => delegate().findFirst({ where: { id: rowB.id } }))).resolves.toBeNull();
      await expect(inA(() => delegate().findUnique({ where: unique(rowB) }))).resolves.toBeNull();
      await expect(
        inA(() => delegate().findUniqueOrThrow({ where: unique(rowB) })),
      ).rejects.toThrow();
      await expect(
        inA(() => delegate().findUnique({ where: unique(rowA) })),
      ).resolves.toMatchObject({ id: rowA.id, tenantId: a.id });
    });

    it('count / aggregate / groupBy não enxergam B', async () => {
      const countA = (await rowsOf(a.id)).length;
      await expect(inA(() => delegate().count())).resolves.toBe(countA);
      await expect(inA(() => delegate().count({ where: { id: rowB.id } }))).resolves.toBe(0);
      const aggregate = await inA(() =>
        delegate().aggregate({ where: { tenantId: b.id }, _count: { _all: true } }),
      );
      expect(aggregate._count._all).toBe(0);
      const groups = await inA(() =>
        delegate().groupBy({ by: ['tenantId'], _count: { _all: true } }),
      );
      expect(groups.map((g) => g.tenantId)).toEqual([a.id]);
    });

    it('update / updateMany mirando B => erro ou 0 linhas (append-only: sempre erro)', async () => {
      await expect(
        inA(() => delegate().update({ where: unique(rowB), data: fixture.updateData() })),
      ).rejects.toThrow();
      if (appendOnly) {
        await expect(
          inA(() => delegate().updateMany({ where: { id: rowB.id }, data: fixture.updateData() })),
        ).rejects.toThrow();
        await expect(
          inA(() =>
            delegate().updateMany({ where: { tenantId: b.id }, data: fixture.updateData() }),
          ),
        ).rejects.toThrow();
        return;
      }
      await expect(
        inA(() => delegate().updateMany({ where: { id: rowB.id }, data: fixture.updateData() })),
      ).resolves.toEqual({ count: 0 });
      await expect(
        inA(() => delegate().updateMany({ where: { tenantId: b.id }, data: fixture.updateData() })),
      ).resolves.toEqual({ count: 0 });
    });

    it('escrita com tenantId forjado de B => TenantScopeViolationError', async () => {
      await expect(
        inA(() => delegate().create({ data: { ...fixture.createData(), tenantId: b.id } })),
      ).rejects.toThrow(TenantScopeViolationError);
      await expect(
        inA(() => delegate().createMany({ data: [{ ...fixture.createData(), tenantId: b.id }] })),
      ).rejects.toThrow(TenantScopeViolationError);
      await expect(
        inA(() =>
          delegate().create({
            data: { ...fixture.createData(), tenant: { connect: { id: b.id } } },
          }),
        ),
      ).rejects.toThrow(TenantScopeViolationError);
      await expect(
        inA(() => delegate().update({ where: unique(rowA), data: { tenantId: b.id } })),
      ).rejects.toThrow(TenantScopeViolationError);
      await expect(inA(() => delegate().updateMany({ data: { tenantId: b.id } }))).rejects.toThrow(
        TenantScopeViolationError,
      );
    });

    it('updateMany sem where altera só A (append-only: recusado, A intacto)', async () => {
      const countA = (await rowsOf(a.id)).length;
      if (appendOnly) {
        const before = await rowsOf(a.id);
        await expect(
          inA(() => delegate().updateMany({ data: fixture.updateData() })),
        ).rejects.toThrow();
        await expect(rowsOf(a.id)).resolves.toEqual(before);
        return;
      }
      await expect(
        inA(() => delegate().updateMany({ data: fixture.updateData() })),
      ).resolves.toEqual({ count: countA });
      const after = await rowsOf(a.id);
      for (const row of after) expect(row).toMatchObject(fixture.updateData());
    });

    it('delete / deleteMany mirando B => erro ou 0 linhas (append-only/noDelete: sempre erro)', async () => {
      await expect(inA(() => delegate().delete({ where: unique(rowB) }))).rejects.toThrow();
      if (deleteRefused) {
        await expect(
          inA(() => delegate().deleteMany({ where: { id: rowB.id } })),
        ).rejects.toThrow();
        await expect(
          inA(() => delegate().deleteMany({ where: { tenantId: b.id } })),
        ).rejects.toThrow();
        return;
      }
      await expect(inA(() => delegate().deleteMany({ where: { id: rowB.id } }))).resolves.toEqual({
        count: 0,
      });
      await expect(
        inA(() => delegate().deleteMany({ where: { tenantId: b.id } })),
      ).resolves.toEqual({ count: 0 });
    });

    it('tenantTx: leituras e escritas na transação também ficam em A', async () => {
      if (appendOnly) {
        const rows = await inA(() =>
          service().tenantTx(async (tx) => {
            const found = await fixture.delegate(tx).findMany();
            const nested = await service().tenantTx(async (inner) =>
              fixture.delegate(inner).count(),
            );
            expect(nested).toBe(found.length);
            return found;
          }),
        );
        expect(rows.every((row) => row.tenantId === a.id)).toBe(true);
        await expect(
          inA(() =>
            service().tenantTx(async (tx) =>
              fixture
                .delegate(tx)
                .updateMany({ where: { id: rowB.id }, data: fixture.updateData() }),
            ),
          ),
        ).rejects.toThrow();
        return;
      }
      const result = await inA(() =>
        service().tenantTx(async (tx) => {
          const txDelegate = fixture.delegate(tx);
          return {
            rows: await txDelegate.findMany(),
            targetB: await txDelegate.updateMany({
              where: { id: rowB.id },
              data: fixture.updateData(),
            }),
            nested: await service().tenantTx(async (inner) => fixture.delegate(inner).count()),
          };
        }),
      );
      expect(result.rows.every((row) => row.tenantId === a.id)).toBe(true);
      expect(result.targetB).toEqual({ count: 0 });
      expect(result.nested).toBe(result.rows.length);
    });

    it('tenantTx: client raiz dentro da transação => TenantTxClientMisuseError (MNT-001)', async () => {
      await expect(
        inA(() => service().tenantTx(async () => delegate().findMany())),
      ).rejects.toThrow(TenantTxClientMisuseError);
      await expect(
        inA(() => service().tenantTx(async () => service().client.$queryRaw`SELECT 1`)),
      ).rejects.toThrow(TenantTxClientMisuseError);
      // Fora da transação o client raiz volta a funcionar normalmente.
      await expect(inA(() => delegate().count())).resolves.toBe((await rowsOf(a.id)).length);
    });

    it('deleteMany sem where remove só A (append-only/noDelete: recusado, A intacto)', async () => {
      const countA = (await rowsOf(a.id)).length;
      if (deleteRefused) {
        await expect(inA(() => delegate().deleteMany())).rejects.toThrow();
        if (fixture.noDelete === true) {
          // Exclusão da própria linha também é recusada (privilégio, não filtro de tenant).
          await expect(inA(() => delegate().delete({ where: unique(rowA) }))).rejects.toThrow(
            /permission denied/i,
          );
        }
        await expect(rowsOf(a.id)).resolves.toHaveLength(countA);
        return;
      }
      await expect(inA(() => delegate().deleteMany())).resolves.toEqual({ count: countA });
      await expect(rowsOf(a.id)).resolves.toEqual([]);
    });

    it('dados de B continuam intactos depois de toda a matriz', async () => {
      await expect(rowsOf(b.id)).resolves.toEqual(snapshotB);
    });
  },
);
