# Monitoramento e Observabilidade


## Stack

- **Back-end:** logs JSON (pino) no CloudWatch Logs com `requestId`, `tenantId`, `actorType`, `route`, `status`, `durationMs`; Container Insights; métricas customizadas via Embedded Metric Format (sem agente extra).
- **Rastreamento de erros:** logs de erro + alarmes no CloudWatch no M1 (ferramenta dedicada a decidir no M2).
- **Front-end:** M2+.
- **Retenção:** CloudWatch Logs técnicos 30 dias em staging e 180 dias em produção [AUTO-DECISION] (motivo: logs técnicos não são o log de acesso de negócio, que fica 12 meses no PostgreSQL — ADR-007; 180 dias cobre o mínimo de 6 meses do Marco Civil citado na OQ-11 para registros técnicos com IP).

## Métricas e alarmes

| Sinal | Alarme |
|---|---|
| Taxa de 5xx da API | > 1% em 5 min |
| Latência p95 por rota | registrar baseline (OQ-20); alarme só após meta definida |
| `tenant_context_missing` (erro KT001) | **qualquer ocorrência** em produção — indica bug de tenancy |
| Entregas de webhook `failed` e idade da entrega pendente mais antiga (EMF do worker a cada 60 s a partir de `app.webhook_queue_stats()`, só agregados; ADR-013, Adendo C, W11) | idade > 30 min |
| Job de retenção | métrica `retention.run.success` ausente por > 26 h |
| Erros de Valkey (rate limit em fail-open; evento `rate_limit.store_unavailable` — ADR-003, Adendo A, T5) | > 0 por 5 min |
| Erros KMS | > 0 por 5 min |
| Falha de gravação do log de acesso (`access_log.write_failed`, inclui partição ausente) | **qualquer ocorrência** em produção (ADR-007, Adendo A, L2 e L3) |
| Falhas de login (`auth.login_failed` por 5 min, sem dimensão de IP; por conta só pelo `accountId`; ADR-002, Adendo B, D22) | pico acima da linha de base |
| RDS: CPU, conexões, armazenamento livre, lag de réplica | limites padrão |
| Tarefas ECS saudáveis | < desejado por 5 min |
