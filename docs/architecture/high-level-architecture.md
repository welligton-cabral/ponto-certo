# Arquitetura de Alto Nível


## Resumo técnico

O Ponto Certo é um **monólito modular em NestJS** (TypeScript, ESM) que expõe uma única API REST versionada em `/v1` para o app (Expo), o painel web (React + Vite) e parceiros, e embute um **servidor de autorização OAuth2** (biblioteca `oidc-provider`) para os fluxos authorization code + PKCE (admins do tenant) e client credentials (integrações). Os dados ficam em **PostgreSQL (Amazon RDS, Multi-AZ, `sa-east-1`)** acessado via **Prisma**, com isolamento de tenant em três camadas: filtro obrigatório injetado por uma *client extension* do Prisma, **Row-Level Security** no PostgreSQL e chaves estrangeiras compostas com `tenant_id`. A mesma imagem de contêiner roda como **API** e como **worker** (entrega de webhooks por outbox transacional) em **ECS Fargate** atrás de um ALB com TLS 1.2+, com jobs agendados (retenção de biometria) disparados pelo **EventBridge Scheduler**. Templates biométricos são cifrados com **envelope encryption** usando uma chave **AWS KMS dedicada** por ambiente; rate limit usa **Valkey (ElastiCache Serverless)**. A infraestrutura é código em **AWS CDK (TypeScript)** e o CI/CD roda em **GitHub Actions** com federação OIDC para a AWS — staging a cada merge na `main`, produção por tag de release com aprovação manual. Isso entrega diretamente os DoDs do M1: isolamento comprovado por teste no CI, API e webhooks documentados, segurança base, biometria por desenho e ambientes em região Brasil.

## Escolha de plataforma e infraestrutura

A plataforma foi decidida pelo product owner (OQ-01: AWS `sa-east-1`, multi-AZ; OQ-02: AWS KMS). As opções avaliadas aqui são de **serviços dentro da AWS**:

| Opção de compute | Prós | Contras | Veredito |
|---|---|---|---|
| **A. ECS Fargate + ALB** | Contêiner padrão (mesma imagem local/CI/prod); sem servidores para gerenciar; processos longos (worker de webhooks) e tarefas avulsas (migrações, jobs, CLI) com o mesmo artefato; circuit breaker com rollback automático de deploy | Custo fixo mínimo por tarefa; requer VPC/ALB | **Escolhida** |
| B. Lambda + API Gateway | Custo por uso; zero ocioso | Cold start do NestJS; worker de longa duração e conexões PostgreSQL ruins em Lambda; segundo modelo de execução para jobs | Rejeitada |
| C. EKS | Flexibilidade máxima | Operação de cluster desproporcional para um SaaS em estágio inicial | Rejeitada |

| Opção de banco | Prós | Contras | Veredito |
|---|---|---|---|
| **A. RDS for PostgreSQL Multi-AZ** | Simples, previsível, PITR até 35 dias, criptografia KMS, standby síncrono em outra AZ | Escala vertical | **Escolhida** |
| B. Aurora PostgreSQL (Serverless v2) | Escala automática, storage replicado em 3 AZs | Custo maior no volume inicial; OQ-20 sem volume definido | Reavaliar após baseline (OQ-20) |

**Plataforma:** AWS (contas separadas por ambiente via AWS Organizations).
**Serviços principais:** ECS Fargate, Application Load Balancer + ACM + AWS WAF, Amazon RDS for PostgreSQL, ElastiCache Serverless (Valkey), AWS KMS, AWS Secrets Manager, SSM Parameter Store, ECR, EventBridge Scheduler, CloudWatch Logs/Metrics/Alarms, CloudTrail, GuardDuty, Route 53, IAM Identity Center (acesso humano; IdP depende da OQ-03).
**Região e zonas:** `sa-east-1` (São Paulo); produção distribuída em 2 AZs (API e RDS Multi-AZ); dados e backups não saem da região (OQ-04).

## Estrutura do repositório

**Estrutura:** monorepo único (CON-1).
**Ferramenta de monorepo:** pnpm workspaces (sem Nx/Turborepo no M1).
**Organização de pacotes:** `apps/*` para aplicações implantáveis (`api`, `web`, `mobile`), `packages/*` para código compartilhado sem efeito colateral (`contracts`, `api-client`, `config-*`), `infra/` para o app AWS CDK. Detalhes em [Source Tree](./source-tree.md).

## Diagrama de alto nível

```mermaid
graph TB
  subgraph Clientes
    ADM[Admin do tenant<br/>navegador / Swagger UI<br/>auth code + PKCE]
    PAR[Integração de parceiro<br/>client credentials]
    WEB[apps/web React+Vite<br/>esqueleto no M1]
    MOB[apps/mobile Expo<br/>esqueleto no M1]
    RCV[Receptor de webhook<br/>do parceiro]
  end

  subgraph AWS sa-east-1 - conta do ambiente
    WAF[AWS WAF] --> ALB[ALB TLS 1.2+<br/>ACM]
    subgraph VPC
      subgraph Subnets privadas
        API[ECS Fargate: api<br/>NestJS /v1 + /oauth + /docs]
        WRK[ECS Fargate: worker<br/>entrega de webhooks]
        JOB[ECS RunTask: jobs/CLI<br/>retenção, migrações, provisionamento]
      end
      subgraph Subnets isoladas
        RDS[(RDS PostgreSQL<br/>Multi-AZ, KMS)]
        VK[(ElastiCache Serverless<br/>Valkey - rate limit)]
      end
    end
    KMS[AWS KMS<br/>chave de dados, chave de segredos,<br/>chave dedicada de biometria]
    SM[Secrets Manager]
    SCH[EventBridge Scheduler]
    CW[CloudWatch Logs/Alarms]
  end

  ADM --> WAF
  PAR --> WAF
  WEB -.M2.-> WAF
  MOB -.M2.-> WAF
  ALB --> API
  API --> RDS
  API --> VK
  API --> KMS
  WRK --> RDS
  WRK -->|HTTPS + HMAC-SHA256| RCV
  SCH --> JOB
  JOB --> RDS
  API --> SM
  API --> CW
  WRK --> CW

  GH[GitHub Actions<br/>OIDC -> IAM] -->|imagem| ECR[ECR]
  GH -->|cdk deploy / ecs deploy| ALB
```

## Padrões arquiteturais

- **Monólito modular (NestJS):** um processo, módulos por domínio (`units`, `employees`, `punches`, `webhooks`, `privacy`, `biometrics`, `access-logs`, `auth`) com fronteiras explícitas; cada módulo expõe um *service* público e esconde persistência. — _Rationale:_ PRD (Premissas Técnicas) e card C-INFRA ("app, web e parceiros consumam os mesmos serviços"); microsserviços não são exigidos por nenhum card e multiplicariam o custo de isolamento de tenant.
- **Uma imagem, vários papéis de processo:** `api`, `worker` e `cli` são entrypoints do mesmo build de `apps/api`. — _Rationale:_ o código de tenancy, criptografia e auditoria é idêntico em todos os caminhos de dados; um único artefato é promovido de staging para produção.
- **Tenancy em defesa em profundidade:** contexto de tenant derivado do token → *client extension* do Prisma (filtro obrigatório) → RLS no PostgreSQL → FKs compostas. — _Rationale:_ FR1/FR2 e o risco "vazamento entre tenants" classificado como crítico no Épico 1. Ver ADR-001.
- **Transactional outbox:** eventos de domínio e entregas de webhook são gravados na mesma transação do dado que os origina. — _Rationale:_ Story 1.8 AC3 e 1.9 AC3 (evento consumível, status de cada entrega registrado) sem perder eventos nem adicionar fila externa. Ver ADR-004.
- **Ports & adapters nas bordas sensíveis:** `KeyProvider` (KMS × chave local), `Clock`, `WebhookHttpClient`. — _Rationale:_ Story 1.12 AC5 exige trocar a fonte local da chave pela KMS sem mudar o código de domínio.
- **Contrato gerado do código (code-first OpenAPI):** DTOs anotados geram a especificação; o cliente TypeScript de `web`/`mobile` é gerado da especificação. — _Rationale:_ Story 1.10 AC1/AC5 e a estabilidade do contrato `/v1` como requisito de negócio (Lista de Épicos). Ver ADR-006.
- **Front-ends como clientes da API pública:** `web` e `mobile` não têm back-end próprio (sem BFF no M1). — _Rationale:_ a API `/v1` é única por desenho (C-INFRA); BFF pode surgir no M2 se o painel exigir sessões por cookie.
