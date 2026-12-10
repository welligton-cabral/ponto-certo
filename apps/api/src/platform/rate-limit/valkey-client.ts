import { Redis } from 'ioredis';

import { VALKEY_CLIENT_OPTIONS } from '#platform/rate-limit/rate-limit.constants.js';

/**
 * Fábrica única do cliente Valkey (`ioredis` 5.11.1; ADR-003 Adendo A, T5/T9/T11). Cliente
 * de falha rápida (`VALKEY_CLIENT_OPTIONS`); a conexão começa em segundo plano e o boot não
 * a espera (a API sobe no seguro em memória). Todo evento `error` vai para `onError` — sem
 * ouvinte, o `ioredis` imprimiria o erro (com host e porta) no stderr. Em AWS, se o
 * ElastiCache Serverless exigir modo cluster (`Redis.Cluster`), a troca é só aqui (1.15).
 */
export function createValkeyClient(url: string, onError: (error: Error) => void): Redis {
  const client = new Redis(url, { ...VALKEY_CLIENT_OPTIONS });
  client.on('error', onError);
  return client;
}
