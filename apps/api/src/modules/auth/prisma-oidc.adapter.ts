import type { Adapter, AdapterPayload } from 'oidc-provider';

import { Prisma } from '#generated/prisma/client.js';
import { toProviderClientMetadata } from '#modules/auth/client-policy.js';
import type { Clock } from '#platform/clock/clock.js';
import type { AuthPrismaService } from '#platform/database/auth-prisma.service.js';

/** Model `Client` do `oidc-provider`: lido de `auth.oauth_clients` (+ `app.tenants`). */
export const CLIENT_MODEL = 'Client';

/** Escrita de cliente pelo provider (registro dinâmico) não existe na 1.3a (D11). */
export class ReadOnlyClientStoreError extends Error {
  constructor(operation: string) {
    super(`clientes OAuth são somente leitura no servidor de autorização (${operation})`);
    this.name = 'ReadOnlyClientStoreError';
  }
}

/**
 * Clientes (D7, D11): só `confidential`, `active`, de tenant `active`. Cliente ou tenant
 * inativo é tratado como inexistente => `invalid_client` genérico (sem revelar o motivo).
 */
class ClientAdapter implements Adapter {
  constructor(private readonly prisma: AuthPrismaService) {}

  async find(id: string): Promise<AdapterPayload | undefined> {
    const row = await this.prisma.client.oAuthClient.findFirst({
      where: {
        clientId: id,
        kind: 'confidential',
        status: 'active',
        tenant: { status: 'active' },
      },
      select: {
        clientId: true,
        ownerTenantId: true,
        secretHash: true,
        grantTypes: true,
        scopes: true,
      },
    });
    if (row === null) return undefined;
    const metadata = toProviderClientMetadata(row);
    return metadata === undefined ? undefined : (metadata as unknown as AdapterPayload);
  }

  upsert(): Promise<void> {
    return Promise.reject(new ReadOnlyClientStoreError('upsert'));
  }

  findByUserCode(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  findByUid(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  consume(): Promise<void> {
    return Promise.reject(new ReadOnlyClientStoreError('consume'));
  }

  destroy(): Promise<void> {
    return Promise.reject(new ReadOnlyClientStoreError('destroy'));
  }

  revokeByGrantId(): Promise<void> {
    return Promise.reject(new ReadOnlyClientStoreError('revokeByGrantId'));
  }
}

/**
 * Armazenamento genérico do `oidc-provider` em `auth.oidc_payloads` (uma linha por
 * `kind` + `id`, com `expiresAt` para a limpeza da 1.3b). Na 1.3a nada é persistido em
 * client credentials (JWT não é gravado; D6), mas o contrato do adapter fica completo.
 */
class PayloadAdapter implements Adapter {
  constructor(
    private readonly kind: string,
    private readonly prisma: AuthPrismaService,
    private readonly clock: Clock,
  ) {}

  async upsert(id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> {
    const expiresAt =
      expiresIn === undefined ? null : new Date(this.clock.now().getTime() + expiresIn * 1000);
    const data = {
      payload: payload as unknown as Prisma.InputJsonValue,
      grantId: payload.grantId ?? null,
      userCode: payload.userCode ?? null,
      uid: payload.uid ?? null,
      expiresAt,
    };
    await this.prisma.client.oidcPayload.upsert({
      where: { kind_id: { kind: this.kind, id } },
      create: { kind: this.kind, id, ...data },
      update: { ...data, consumedAt: null },
    });
  }

  find(id: string): Promise<AdapterPayload | undefined> {
    return this.findOne({ kind: this.kind, id });
  }

  findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
    return this.findOne({ kind: this.kind, userCode });
  }

  findByUid(uid: string): Promise<AdapterPayload | undefined> {
    return this.findOne({ kind: this.kind, uid });
  }

  async consume(id: string): Promise<void> {
    await this.prisma.client.oidcPayload.updateMany({
      where: { kind: this.kind, id },
      data: { consumedAt: this.clock.now() },
    });
  }

  async destroy(id: string): Promise<void> {
    await this.prisma.client.oidcPayload.deleteMany({ where: { kind: this.kind, id } });
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    await this.prisma.client.oidcPayload.deleteMany({ where: { grantId } });
  }

  private async findOne(where: Prisma.OidcPayloadWhereInput): Promise<AdapterPayload | undefined> {
    const row = await this.prisma.client.oidcPayload.findFirst({
      where: { ...where, OR: [{ expiresAt: null }, { expiresAt: { gt: this.clock.now() } }] },
    });
    if (row === null) return undefined;
    const payload = row.payload as unknown as AdapterPayload;
    return row.consumedAt === null
      ? payload
      : { ...payload, consumed: Math.floor(row.consumedAt.getTime() / 1000) };
  }
}

/** Fábrica de adapters por model do `oidc-provider` (papel `pontocerto_auth`). */
export function createPrismaAdapterFactory(
  prisma: AuthPrismaService,
  clock: Clock,
): (name: string) => Adapter {
  return (name: string): Adapter =>
    name === CLIENT_MODEL ? new ClientAdapter(prisma) : new PayloadAdapter(name, prisma, clock);
}
