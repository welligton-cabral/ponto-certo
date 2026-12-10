import { Prisma } from '#generated/prisma/client.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Constraint violada por um erro de unicidade do Prisma (ADR-013, C2), ou `undefined` se o
 * erro não for um `P2002` com forma conhecida.
 *
 * No Prisma 7.10.1 com `@prisma/adapter-pg` o `P2002` **não traz `meta.target`**: o adapter
 * mapeia o SQLSTATE `23505` para `meta.driverAdapterError.cause.constraint`, que é
 * `{ index: '<nome da constraint>' }` ou, quando o PostgreSQL não informa o nome,
 * `{ fields: ['<coluna>', ...] }` (conferido em `@prisma/adapter-pg` `dist/index.mjs` e
 * `@prisma/client` `runtime/client.js`). Devolve o nome da constraint na primeira forma e as
 * colunas unidas por vírgula na segunda (`'tenant_id,external_id'`). Quem chama traduz só a
 * constraint que conhece e relança o resto (500, falha fechada).
 */
export function uniqueViolationOf(error: unknown): string | undefined {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return undefined;
  }
  const adapterError = error.meta?.driverAdapterError;
  const cause = isRecord(adapterError) ? adapterError.cause : undefined;
  const constraint = isRecord(cause) ? cause.constraint : undefined;
  if (!isRecord(constraint)) return undefined;
  if (typeof constraint.index === 'string' && constraint.index !== '') return constraint.index;
  const { fields } = constraint;
  if (
    Array.isArray(fields) &&
    fields.length > 0 &&
    fields.every((field) => typeof field === 'string' && field !== '')
  ) {
    return fields.join(',');
  }
  return undefined;
}
