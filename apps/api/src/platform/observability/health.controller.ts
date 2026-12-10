import { Controller, Get } from '@nestjs/common';

import { SkipAccessLog } from '#platform/access-log/access-log.decorators.js';
import { Public } from '#platform/auth-guard/auth.decorators.js';
import { AppConfig } from '#platform/config/app-config.js';

export interface HealthResponse {
  readonly status: 'ok';
  readonly version: string;
  readonly commit: string;
}

/**
 * `GET /v1/health` — público. Na Story 1.1 a resposta é sempre rasa: o parâmetro
 * `deep` é ignorado (checagem de banco/Valkey fica para história posterior, Resolução G4).
 * Sem registro de acesso (`@SkipAccessLog()`; opt-out previsto só para `health` e `docs`,
 * ADR-007): rota pública, sem identidade nem dado de cliente.
 */
@Public()
@SkipAccessLog()
@Controller({ path: 'health', version: '1' })
export class HealthController {
  constructor(private readonly config: AppConfig) {}

  @Get()
  check(): HealthResponse {
    return { status: 'ok', version: this.config.version, commit: this.config.commit };
  }
}
