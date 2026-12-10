import { Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';

import {
  InvalidTenantIdError,
  RequestContextInactiveError,
  RequestContextAlreadyBoundError,
  TenantContextMissingError,
} from '#platform/request-context/tenant-context.errors.js';

const TENANT_ID = Symbol('pontocerto.tenantId');
const TENANT_TX = Symbol('pontocerto.tenantTx');
const PRINCIPAL = Symbol('pontocerto.principal');

/** Tipo do ator autenticado (`actor_type` do token; `access_logs.actor_type`, ADR-007). */
export type ActorType = 'client' | 'user';

/** Quem fez a requisição, derivado do access token validado (ADR-002 Adendo A, D6). */
export interface Actor {
  readonly type: ActorType;
  /** `sub` do token (em client credentials, o próprio `client_id`). */
  readonly subject: string;
  readonly clientId: string;
}

/** Ator e scopes da requisição autenticada. */
export interface Principal {
  readonly actor: Actor;
  readonly scopes: readonly string[];
}

/** UUID canônico (qualquer versão; o Prisma gera UUIDv7). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Contexto da requisição sobre CLS (`nestjs-cls`, AsyncLocalStorage).
 *
 * Pontos de escrita do `tenantId` (ADR-001, Adendo A1), e só estes dois:
 * `runInTenant` (fora de HTTP: harness, CLI, worker) e `bindTenant` (HTTP, chamado só pelo
 * `JwtAuthGuard` com o claim `tid`). O `tenantId` nunca vem de header, path ou body.
 * Gravar o tenant por outro meio (`cls.set` fora daqui) é proibido por lint.
 */
@Injectable()
export class RequestContext {
  constructor(private readonly cls: ClsService) {}

  /**
   * Executa `fn` em um contexto CLS **novo e isolado** com o tenant informado; nada é
   * herdado do contexto externo e o contexto termina com `fn`. Caminho de tudo que
   * não é requisição HTTP (harness, CLI, worker). Quem chama obtém o `tenantId` de
   * fonte confiável, nunca de entrada de cliente HTTP.
   */
  runInTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    if (!UUID_PATTERN.test(tenantId)) {
      return Promise.reject(new InvalidTenantIdError());
    }
    // `await` dentro do contexto: PrismaPromise é preguiçosa e só executa no `then`;
    // devolver a promise sem aguardar a executaria fora do contexto do tenant.
    return this.cls.runWith({ [TENANT_ID]: tenantId.toLowerCase() }, async () => await fn());
  }

  /**
   * Grava o tenant da requisição HTTP a partir do token validado (único setter HTTP; só o
   * `JwtAuthGuard` chama). Exige o contexto CLS aberto pelo middleware da requisição;
   * imutável: lança se o tenant já estiver definido. Valida UUID como `runInTenant`.
   */
  bindTenant(tenantId: string): void {
    if (!this.cls.isActive()) throw new RequestContextInactiveError();
    if (this.cls.get(TENANT_ID) !== undefined) throw new RequestContextAlreadyBoundError('tenant');
    if (!UUID_PATTERN.test(tenantId)) throw new InvalidTenantIdError();
    this.cls.set(TENANT_ID, tenantId.toLowerCase());
  }

  /** Grava ator e scopes do token validado (só o `JwtAuthGuard`); imutável por requisição. */
  bindPrincipal(principal: Principal): void {
    if (!this.cls.isActive()) throw new RequestContextInactiveError();
    if (this.cls.get(PRINCIPAL) !== undefined) {
      throw new RequestContextAlreadyBoundError('principal');
    }
    this.cls.set(
      PRINCIPAL,
      Object.freeze({
        actor: Object.freeze({ ...principal.actor }),
        scopes: Object.freeze([...principal.scopes]),
      }),
    );
  }

  /** Ator autenticado da requisição, ou `undefined` (rota pública / fora de HTTP). */
  actor(): Actor | undefined {
    return this.principal()?.actor;
  }

  /** Scopes do token da requisição (vazio sem autenticação). */
  scopes(): readonly string[] {
    return this.principal()?.scopes ?? [];
  }

  /** Id da requisição HTTP (também no header `X-Request-Id`), ou `undefined` fora de HTTP. */
  requestId(): string | undefined {
    return this.cls.isActive() ? this.cls.getId() : undefined;
  }

  private principal(): Principal | undefined {
    return this.cls.isActive() ? (this.cls.get(PRINCIPAL) as Principal | undefined) : undefined;
  }

  /** Tenant do contexto atual, ou `undefined` fora de contexto de tenant. */
  tenantId(): string | undefined {
    return this.cls.isActive() ? (this.cls.get(TENANT_ID) as string | undefined) : undefined;
  }

  /** Tenant do contexto atual; sem tenant lança `TenantContextMissingError`. */
  tenantIdOrThrow(): string {
    const tenantId = this.tenantId();
    if (tenantId === undefined) {
      throw new TenantContextMissingError();
    }
    return tenantId;
  }

  /** Se o código corre dentro de `tenantTx()` (evita transação aninhada na extensão). */
  inTenantTx(): boolean {
    return this.currentTenantTx() !== undefined;
  }

  /**
   * Uso interno de `platform/database`: transação interativa de tenant ativa
   * (reutilizada por `tenantTx()` aninhado).
   */
  currentTenantTx<Tx>(): Tx | undefined {
    return this.cls.isActive() ? (this.cls.get(TENANT_TX) as Tx | undefined) : undefined;
  }

  /**
   * Uso interno de `platform/database`: executa `fn` marcando a transação de tenant
   * ativa em um contexto filho (herda o tenant; a marcação não vaza para o pai).
   */
  withinTenantTx<Tx, T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
    const tenantId = this.tenantIdOrThrow();
    return this.cls.runWith(
      { ...this.cls.get(), [TENANT_ID]: tenantId, [TENANT_TX]: tx },
      async () => await fn(),
    );
  }
}
