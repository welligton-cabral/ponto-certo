/**
 * Tabelas globais permitidas (sem `tenant_id`) — ADR-001 item 6.
 * ACRÉSCIMO EXIGE REVISÃO DO @architect (e ADR): toda outra tabela fora destas é
 * tratada pelo meta-teste de catálogo como dado de cliente.
 */
export interface GlobalTable {
  readonly schema: string;
  readonly table: string;
  /** Exige RLS ENABLE + FORCE e política `tenant_isolation` (Adendo A3). */
  readonly requiresRls: boolean;
}

export const GLOBAL_TABLES: readonly GlobalTable[] = [
  { schema: 'app', table: 'tenants', requiresRls: true },
  { schema: 'public', table: '_prisma_migrations', requiresRls: false },
];

/** Schemas inteiros globais: `auth` (servidor de autorização, só `pontocerto_auth`; 1.3a). */
export const GLOBAL_SCHEMAS: readonly string[] = ['auth'];

export const isGlobalTable = (schema: string, table: string): boolean =>
  GLOBAL_SCHEMAS.includes(schema) ||
  GLOBAL_TABLES.some((global) => global.schema === schema && global.table === table);
