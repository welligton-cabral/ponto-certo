import { SetMetadata } from '@nestjs/common';

import type { AccessLogAction as AccessLogActionName } from '#platform/access-log/access-log.types.js';

export const SKIP_ACCESS_LOG_KEY = 'pontocerto:skipAccessLog';
export const ACCESS_LOG_ACTION_KEY = 'pontocerto:accessLogAction';

/**
 * Rota sem registro de acesso (ADR-007). Opt-out previsto só para rotas `@Public()`
 * (`health`, `docs`), que já não têm identidade; o teste transversal falha se uma rota
 * **não** pública tiver este decorator (Adendo A, L4).
 */
export const SkipAccessLog = (): MethodDecorator & ClassDecorator =>
  SetMetadata(SKIP_ACCESS_LOG_KEY, true);

/**
 * Sobrescreve a ação derivada do método HTTP (`GET`→`read`, `POST`→`create`,
 * `PATCH`/`PUT`→`update`, `DELETE`→`delete`). Obrigatório em `POST` com parâmetro na rota
 * (rota de ação, ex.: `/employees/:id/data-export` ⇒ `export`; L4). É declaração de
 * metadado, não código de log por endpoint (AC4).
 */
export const AccessLogAction = (action: AccessLogActionName): MethodDecorator & ClassDecorator =>
  SetMetadata(ACCESS_LOG_ACTION_KEY, action);
