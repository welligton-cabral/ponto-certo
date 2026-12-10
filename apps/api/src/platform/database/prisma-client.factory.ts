import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '#generated/prisma/client.js';

export interface PrismaClientOptions {
  /** URL do papel (`pontocerto_app`, `pontocerto_worker`, ...). Vem do AppConfig ou do harness de testes. */
  readonly connectionString: string;
  /** Tamanho máximo do pool (security.md: api 10, worker 5). */
  readonly maxConnections?: number;
}

/** Client Prisma sem extensões (um por papel/URL). */
export type BasePrismaClient = PrismaClient;

/**
 * Fábrica única de clients Prisma: único lugar com `new PrismaClient()` (regra
 * [BLOQUEANTE], imposta por lint). Clients para outros papéis/URLs — inclusive os do
 * harness de testes — vêm daqui (ADR-001, Adendo A6).
 */
export function createPrismaClient(options: PrismaClientOptions): BasePrismaClient {
  const adapter = new PrismaPg({
    connectionString: options.connectionString,
    max: options.maxConnections ?? 10,
  });
  return new PrismaClient({ adapter });
}
