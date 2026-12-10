# Ponto Certo

[![CI](https://github.com/WellDev-php/ponto-certo/actions/workflows/ci.yml/badge.svg)](https://github.com/WellDev-php/ponto-certo/actions/workflows/ci.yml)

API de **ponto eletrônico por aplicativo (REP-P)** para empresas brasileiras, pensada para a
**Portaria 671/2021** e para a **LGPD** desde a primeira linha: cada empresa cliente (tenant) é
isolada no próprio banco de dados, o acesso é por OAuth2 e todo acesso a dado pessoal fica
registrado.

> Projeto em desenvolvimento. Esta é a **fundação técnica**: multi-tenancy, autenticação,
> registro de acessos, limites de requisição, unidades e colaboradores. A marcação de ponto,
> o comprovante e os arquivos da fiscalização (AFD/AEJ) vêm nos próximos marcos.

## O que já está pronto

- **Isolamento entre empresas no PostgreSQL** com Row Level Security: o tenant vem só do token,
  e cada papel de banco (`app`, `auth`, `worker`, `ops`, `migrator`) tem privilégios mínimos.
  Uma suíte própria tenta ler e alterar dados de outro tenant em todas as rotas e tabelas.
- **OAuth2 client credentials** (`oidc-provider`, JWT ES256 de 15 minutos) com escopos por
  recurso; tenants e clientes de integração só são criados pela CLI interna.
- **Registro de acesso a dados pessoais** (quem leu ou alterou o quê, quando), particionado
  por mês.
- **Rate limit** por tenant e por token (Valkey), com override por tenant.
- **API REST `/v1`** com erros em `application/problem+json`, paginação por cursor e validação
  estrita de entrada.
- **Unidades e colaboradores** (`/v1/units`, `/v1/employees`), incluindo desligamento,
  inativação e as regras de privacidade do cadastro.
- **CI** no GitHub Actions: lint, typecheck, testes unitários, E2E e a suíte de isolamento
  contra PostgreSQL real.

## Stack

| Parte        | Tecnologia                                                  |
| ------------ | ----------------------------------------------------------- |
| API          | Node.js 24, NestJS, Prisma 7, PostgreSQL 17 (RLS), Valkey 8 |
| Autenticação | OAuth2 / OpenID (`oidc-provider`), JWT ES256                |
| Testes       | Vitest (unitário, E2E e isolamento entre tenants)           |
| Painel e app | React + Vite e Expo (esqueletos, por enquanto)              |
| Monorepo     | pnpm workspaces, TypeScript estrito, ESLint, Prettier       |

| Caminho                      | Pacote                           | Conteúdo                                                  |
| ---------------------------- | -------------------------------- | --------------------------------------------------------- |
| `apps/api`                   | `@ponto-certo/api`               | API NestJS + Prisma + PostgreSQL, prefixo `/v1`           |
| `apps/web`                   | `@ponto-certo/web`               | Esqueleto do painel (React + Vite), sem funcionalidade    |
| `apps/mobile`                | `@ponto-certo/mobile`            | Esqueleto do app (Expo + Expo Router), sem funcionalidade |
| `packages/config-typescript` | `@ponto-certo/config-typescript` | tsconfig compartilhados (ESM, NodeNext)                   |
| `packages/config-eslint`     | `@ponto-certo/config-eslint`     | Flat config ESLint + typescript-eslint + Prettier         |

Arquitetura e decisões (ADRs): [`docs/architecture/`](docs/architecture/index.md).

## Pré-requisitos

```bash
node --version   # v24.x (ver .nvmrc)
corepack enable  # ativa o pnpm fixado em package.json#packageManager (10.x)
docker --version # Docker Desktop / Engine com Compose v2
```

## Setup inicial

```bash
pnpm install
cp .env.example .env   # se já existir um .env, acrescente a ele a seção "Ponto Certo API" do .env.example
pnpm dev:up            # docker compose up -d (PostgreSQL 17 + Valkey 8; cria os papéis pontocerto_*)
pnpm db:migrate        # prisma migrate deploy como pontocerto_migrator (schemas app e auth, RLS, privilégios)
                       # + db:partitions (partições mensais de app.access_logs: mês corrente + 3)
pnpm --filter @ponto-certo/api db:generate  # gera o client Prisma (apps/api/src/generated, fora do git)
pnpm --filter @ponto-certo/api build        # a CLI (pnpm --filter @ponto-certo/api cli ...) roda sobre o build
pnpm --filter @ponto-certo/api cli oauth:generate-jwks   # imprime OAUTH_JWKS: cole a linha no .env
```

A chave de assinatura local (`OAUTH_JWKS`) é gerada na sua máquina e fica só no `.env` (fora do git);
nenhuma chave é versionada. O `kid` começa com `local-` e a API recusa essas chaves com `APP_ENV`
`staging`/`production`.

## Rodar a API

Comando único (depois do setup):

```bash
pnpm dev:up && pnpm dev
```

A API sobe em watch em `http://localhost:3000/v1`. Health-check:

```bash
curl http://localhost:3000/v1/health
# {"status":"ok","version":"0.1.0","commit":"local"}
```

Para parar as dependências: `pnpm dev:down` (os dados do PostgreSQL ficam no volume `pontocerto_postgres-data`;
use `docker compose down -v` para recriar o banco e reexecutar `docker/postgres/init/`).

Outros apps (esqueletos): `pnpm --filter @ponto-certo/web dev` e `pnpm --filter @ponto-certo/mobile dev`.

## Autenticação local: tenant, cliente de integração e token

O servidor de autorização (`oidc-provider`) fica em `/oauth` (issuer `${PUBLIC_BASE_URL}/oauth`) e
emite access tokens JWT (ES256, 15 min) pelo fluxo OAuth2 **client credentials**
(`client_secret_basic`). Rotas `/v1` protegidas exigem `Authorization: Bearer <token>`; o tenant
vem só do claim `tid` do token (ADR-002 e Adendo A em `docs/architecture/architecture-decisions.md`).

Tenants e credenciais são criados só pela CLI interna (sem endpoint HTTP), que usa o papel `pontocerto_ops`
(`DATABASE_URL_OPS`). Os comandos imprimem o segredo do cliente e o link de definição de senha **uma
única vez** e são recusados com `APP_ENV` `staging`/`production`. Com a API buildada
(`pnpm --filter @ponto-certo/api build`) e o banco migrado:

```bash
# 1. Tenant + primeiro admin (link de uso único, 24 h; a página de senha chega na Story 1.3b)
#    + cliente de integração opcional
pnpm --filter @ponto-certo/api cli tenant:create --name "Empresa Local" --slug empresa-local   --admin-email admin@empresa.local --client-name "ERP local" --client-scopes units:read,employees:read

# 2. Outro cliente de integração para um tenant existente (id ou slug; --scopes é obrigatório;
#    access-logs:read é exclusivo do admin)
pnpm --filter @ponto-certo/api cli client:create --tenant empresa-local --name "Outro ERP" --scopes punches:write

# 3. Token (client credentials; scope omitido = todos os atribuídos ao cliente)
curl -s -u "<client_id>:<client_secret>" -d grant_type=client_credentials   http://localhost:3000/oauth/token
# {"access_token":"eyJ...","expires_in":900,"scope":"units:read employees:read","token_type":"Bearer"}

# 4. Chamada autenticada: sem token (ou com token inválido) toda rota /v1 protegida responde 401
#    application/problem+json; /v1/health é pública. Rotas protegidas de produção:
#    GET /v1/access-logs (Story 1.4, exclusiva do admin do tenant), /v1/units (Story 1.6) e
#    /v1/employees (Story 1.7).
curl -s -H "Authorization: Bearer <access_token>" http://localhost:3000/v1/...
```

Códigos de saída da CLI: `0` ok, `1` falha (ex.: slug ou e-mail já existente; nada é gravado),
`2` uso inválido. Segredo perdido = criar outro cliente (rotação de cliente não está no M1).

## Registros de acesso (log de acesso a dados de clientes)

Toda resposta a uma requisição autenticada a uma rota `/v1` grava **um** registro em
`app.access_logs` (Story 1.4; ADR-007 e Adendo A em `docs/architecture/architecture-decisions.md`),
sem código por endpoint: o `AccessLogInterceptor` global grava no sucesso e o `ProblemDetailsFilter`
grava nas respostas de erro (inclusive 403 e 422). Não geram registro: 401 (sem token válido), rota
inexistente, rotas `@Public()` (`/v1/health`) e 429.

- **O que é registrado:** tenant (do token), data/hora, `requestId`, `actorType`/`actorId`/`clientId`,
  método, rota **template** (`/v1/employees/:id`, nunca a URL crua), `resourceType`, `resourceId`
  (parâmetro `:id` UUID), ação (`read`/`create`/`update`/`delete`/`export`), status final, IP do
  socket e user agent (até 256 caracteres).
- **O que nunca é registrado:** corpo de requisição ou resposta, query string, token, dado biométrico.
- **Imutável:** `pontocerto_app` só tem `SELECT`/`INSERT`; triggers recusam `UPDATE`/`DELETE`/`TRUNCATE`.
- **Falha fechada:** se o registro não puder ser gravado (ex.: mês sem partição), a requisição responde
  `500 INTERNAL_ERROR` e o log técnico traz `access_log.write_failed` (só ids).
- **Retenção:** partições mensais (UTC) em `app_partitions`, mantidas por `pnpm --filter @ponto-certo/api
db:partitions` (encadeado em `pnpm db:migrate`): cria o mês corrente + 3 e remove as partições com
  mais de 12 meses (cada registro fica de 12 a ~13 meses).

**Consulta pelo admin do tenant** — `GET /v1/access-logs` (scope `access-logs:read`, só
`tenant_admin`; integrações recebem 403). Filtros `from` (inclusivo) e `to` (exclusivo) em ISO 8601
com fuso, `actorId`, `resourceType`, `resourceId`; paginação `limit` (1–200, padrão 50) e `cursor`
(o `nextCursor` da página anterior). A resposta não traz `ip`, `userAgent` nem `tenantId`; parâmetro
desconhecido (inclusive `tenantId`) responde `422 VALIDATION_FAILED`. O token de admin vem do login
por authorization code + PKCE (Story 1.3b); até lá a rota é exercitada pelos testes com tokens
assinados pelo JWKS de teste.

```bash
curl -s -H "Authorization: Bearer <token_de_admin>" \
  "http://localhost:3000/v1/access-logs?resourceType=employees&from=2026-11-01T00:00:00Z&limit=50"
# {"data":[{"id":"...","occurredAt":"2026-11-17T12:00:00.000Z","requestId":"...","actorType":"client",
#   "actorId":"kci_...","clientId":"kci_...","method":"GET","route":"/v1/employees/:id",
#   "resourceType":"employees","resourceId":"...","action":"read","statusCode":200}],"nextCursor":null}
```

**Consulta pelo time Ponto Certo** — CLI `access-logs:query` (papel `pontocerto_ops`, `DATABASE_URL_OPS`), com os
mesmos filtros (`--from`, `--to`, `--actor-id`, `--resource-type`, `--resource-id`, `--limit`,
`--cursor`). `--operator` é obrigatório (pseudônimo, sem e-mail): a própria execução grava um registro
`actorType: "platform"` no tenant consultado, visível ao admin dele em `GET /v1/access-logs`. A saída
(JSON `{ requestId, data, nextCursor }`) inclui `ip` e `userAgent`; por isso o comando é recusado com
`APP_ENV` `staging`/`production` até a Story 1.15/1.19a definir o canal em AWS.

```bash
pnpm --filter @ponto-certo/api cli access-logs:query --tenant empresa-local --operator ops.ana --limit 20
```

## Unidades (`/v1/units`)

Unidades da empresa cliente (Story 1.6; OQ-08, OQ-27; convenções de recurso da ADR-013 em
`docs/architecture/architecture-decisions.md`). O tenant vem só do token; `units:read` e
`units:write` são independentes (a escrita devolve o recurso mesmo sem `units:read`). Toda chamada
gera um registro de acesso e passa pelo rate limit.

| Método e rota                    | Scope         | Sucesso                                      |
| -------------------------------- | ------------- | -------------------------------------------- |
| `POST /v1/units`                 | `units:write` | `201` + `Location: /v1/units/{id}` + unidade |
| `GET /v1/units`                  | `units:read`  | `200 { data, nextCursor }`                   |
| `GET /v1/units/{id}`             | `units:read`  | `200` unidade                                |
| `PATCH /v1/units/{id}`           | `units:write` | `200` unidade                                |
| `POST /v1/units/{id}/inactivate` | `units:write` | `200` unidade (corpo vazio)                  |

- **Campos:** `id` (UUIDv7), `name` (obrigatório, 1–200 caracteres, não único), `externalId` (opcional,
  1–100, único no tenant entre unidades ativas **e** inativas, sensível a maiúsculas), `status`
  (`active` | `inactive`), `inactivatedAt`, `createdAt`, `updatedAt` (ISO 8601 UTC). `name` e
  `externalId` são gravados sem os espaços das pontas; caracteres de controle, controles de direção
  do texto (`U+202A`–`U+202E`, `U+2066`–`U+2069`) e texto sem nenhum caractere visível (ex.: só
  `U+200B`) são recusados (`422`, códigos `controlCharacters`/`safeText`). Corpo com as chaves
  `__proto__`, `constructor` ou `prototype`, em qualquer nível, responde `422`. No
  `POST`, `"externalId": null` equivale a omitir o campo (unidade sem `externalId`).
- **Sem exclusão física.** A inativação é **irreversível pela API no M1** e idempotente: inativar uma
  unidade já inativa responde `200` com o recurso inalterado. Unidade inativa continua editável e
  continua reservando o seu `externalId` (para liberá-lo, `PATCH` com `"externalId": null`).
- **`PATCH`:** merge parcial; campo ausente fica como está; `externalId: null` limpa; `{}` ⇒ `422`
  (`minProperties`); `id`, `status`, `tenantId` e datas ⇒ `422`. Um `PATCH` que não muda nada responde
  `200` sem gravar (o `updatedAt` não muda). Vence a última escrita: escritas concorrentes na mesma
  unidade são serializadas por lock da linha, e o `updatedAt` nunca anda para trás.
- **Listagem:** `?status=active|inactive` (sem `status`, traz ativas e inativas), `?limit=` de 1 a 200
  (padrão 50) e `?cursor=` (o `nextCursor` da página anterior; `null` na última). Ordem por `id`
  crescente (aproximadamente a ordem de criação). Percorrer todas as páginas não repete nem perde
  unidade que exista durante todo o percurso; unidade criada durante o percurso pode ou não aparecer, e,
  com `?status=`, unidade que muda de status no meio pode aparecer ou sumir.
- **Erros** (`application/problem+json`): `422 VALIDATION_FAILED` com `errors[]` (`field`, `code`,
  `message`; nunca ecoa o valor), inclusive `:id` que não é UUID (`code: uuid`) e query inválida
  (`unknownParameter` para parâmetro desconhecido, inclusive `tenantId`; `notString`, `range`,
  `invalidCursor`, `enum`); `409 CONFLICT` para
  `externalId` repetido no tenant (`errors[{ field: 'externalId', code: 'unique' }]`);
  `404 RESOURCE_NOT_FOUND` para unidade inexistente **ou de outro tenant** (mesma resposta); `401`,
  `403`, `429`; JSON malformado ⇒ `400 BAD_REQUEST`.

```bash
# Cliente com os scopes de unidade e token (ver "Autenticação local")
pnpm --filter @ponto-certo/api cli client:create --tenant empresa-local --name "ERP unidades" --scopes units:read,units:write
TOKEN=$(curl -s -u "<client_id>:<client_secret>" -d grant_type=client_credentials http://localhost:3000/oauth/token | node -pe 'JSON.parse(require("fs").readFileSync(0)).access_token')

curl -si -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Matriz","externalId":"MTZ-01"}' http://localhost:3000/v1/units
# HTTP/1.1 201 Created
# Location: /v1/units/0193...
# {"id":"0193...","name":"Matriz","externalId":"MTZ-01","status":"active","inactivatedAt":null,...}

curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:3000/v1/units?status=active&limit=50"
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Matriz SP"}' http://localhost:3000/v1/units/<id>
curl -s -X POST -H "Authorization: Bearer $TOKEN" http://localhost:3000/v1/units/<id>/inactivate
```

## Colaboradores (`/v1/employees`)

Colaboradores do tenant (Story 1.7; OQ-08, OQ-27, OQ-52 a OQ-61; ADR-013 e Adendo A, E1–E9). Mesmas
convenções das unidades (tenant só do token, scopes `employees:read`/`employees:write` independentes,
um registro de acesso por chamada, rate limit, `404` idêntico para inexistente e outro tenant,
paginação com a mesma garantia).

| Método e rota                           | Scope             | Sucesso                                              |
| --------------------------------------- | ----------------- | ---------------------------------------------------- |
| `POST /v1/employees`                    | `employees:write` | `201` + `Location: /v1/employees/{id}` + colaborador |
| `GET /v1/employees`                     | `employees:read`  | `200 { data, nextCursor }`                           |
| `GET /v1/employees/{id}`                | `employees:read`  | `200` colaborador                                    |
| `PATCH /v1/employees/{id}`              | `employees:write` | `200` colaborador                                    |
| `POST /v1/employees/{id}/inactivate`    | `employees:write` | `200` colaborador (corpo vazio)                      |
| `PUT /v1/employees/{id}/termination`    | `employees:write` | `200` colaborador (corpo `{ "terminationDate" }`)    |
| `DELETE /v1/employees/{id}/termination` | `employees:write` | `200` colaborador (sem corpo)                        |

- **Campos:** `id` (UUIDv7), `unitId` (obrigatório; unidade **ativa** do mesmo tenant), `fullName`
  (obrigatório, 1–200, não único: homônimos são aceitos), `externalId` (opcional, 1–100, único no
  tenant entre ativos e inativos), `admissionDate` e `terminationDate` (`YYYY-MM-DD`, data de
  calendário sem fuso), `status` (`active` | `inactive`), `inactivatedAt`, `createdAt`, `updatedAt`
  (ISO 8601 UTC). Mesmas regras de texto das unidades (`trim`, controles e invisíveis recusados). No
  `POST`, `null` em `externalId`/`admissionDate` equivale a omitir.
- **Unidade:** `unitId` inexistente, inativo ou de outro tenant ⇒ `422 EMPLOYEE_UNIT_INVALID`, com a
  mesma resposta nos três casos. Colaborador cuja unidade foi inativada depois continua cadastrado,
  listável e editável; transferência (`PATCH` de `unitId`) só para unidade ativa.
- **`terminationDate` só pelas rotas de desligamento:** em `POST`/`PATCH` (como `status`,
  `inactivatedAt`, `tenantId` e `id`) responde `422`. Colaborador já desligado é cadastrado em dois
  passos (`POST` e depois `PUT .../termination`).
- **`PATCH`:** `unitId`, `fullName`, `externalId`, `admissionDate`; `externalId: null` e
  `admissionDate: null` limpam; `{}` ⇒ `422 minProperties`; sem diferença ⇒ `200` sem gravar.
  `admissionDate` posterior ao desligamento gravado ⇒ `422` (`afterTermination`).
- **Inativação** (`POST .../inactivate`): idempotente, irreversível no M1 (sem reativação;
  recontratação = novo cadastro), não altera `terminationDate`. Colaborador inativo continua editável.
- **Desligamento** (`PUT .../termination`): registra ou substitui a data (passada ou futura); a mesma
  data ⇒ `200` sem gravar; data anterior à admissão ⇒ `422` (`beforeAdmission`). Não altera
  `status`. `DELETE .../termination` remove a data; sem desligamento registrado ⇒ `200` sem gravar.
  Não reativa o colaborador.
- **Listagem:** `?unitId=<uuid>` (unidade inexistente ou de outro tenant ⇒ página vazia),
  `?status=active|inactive` (sem `status`, todos), `?limit=`, `?cursor=`. **Não há** filtro por nome
  nem por `externalId`: dado pessoal não vai para query string.
- **Erros:** os das unidades, mais `422 EMPLOYEE_UNIT_INVALID` e os códigos `date`,
  `beforeAdmission` e `afterTermination` em `errors[]`.

### Privacidade (LGPD)

- **Dado pessoal:** `fullName` e `externalId` (e as datas do vínculo). Nunca aparecem em log técnico,
  em `detail`/`errors[].message`, em query string nem no registro de acesso (que guarda só
  `resourceType: employees` e o id).
- **Minimização (OQ-52):** não há CPF, PIS, e-mail, telefone, data de nascimento nem foto no M1;
  qualquer campo fora da lista responde `422`. Identificadores legais da Portaria 671 são do M2 e
  exigirão decisão própria de LGPD.
- **`terminationDate` é o único gatilho da retenção de biometria (OQ-53). Inativar não dispara a
  retenção:** um colaborador só inativado mantém a biometria. Para desligar, use `PUT .../termination`.
- **Janela de reversão (OQ-55, E9):** a biometria só é excluída (job da Story 1.13) depois da carência
  do tenant (0 a 30 dias, padrão 0) contada da `terminationDate` **e** de um resfriamento de 72 h
  contado do **registro** do desligamento (instante interno gravado pelo `PUT`, renovado a cada
  substituição). Um `DELETE .../termination` dentro dessa janela evita a exclusão, inclusive quando a
  data enviada por engano é retroativa. Reverter depois da exclusão não restaura o template: é preciso
  novo cadastro biométrico (OQ-13).
- **Retificação (LGPD art. 18, III):** correções de cadastro por `PATCH`; a data de desligamento,
  pelas rotas de desligamento.
- **Cadastro mantido:** colaborador desligado ou inativo permanece cadastrado no M1 (OQ-59; a
  anonimização após o desligamento é item de backlog). O Ponto Certo registra só a base legal do tratamento
  biométrico (Story 1.11; OQ-60); o tenant é o controlador do cadastro.

```bash
pnpm --filter @ponto-certo/api cli client:create --tenant empresa-local --name "ERP RH" \
  --scopes units:read,units:write,employees:read,employees:write

curl -si -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"unitId":"<unit_id>","fullName":"Ana Souza","externalId":"MAT-001","admissionDate":"2024-03-01"}' \
  http://localhost:3000/v1/employees
# HTTP/1.1 201 Created
# Location: /v1/employees/0193...

curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"terminationDate":"2026-11-30"}' http://localhost:3000/v1/employees/<id>/termination
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" http://localhost:3000/v1/employees/<id>/termination
```

## Rate limit (limites de requisição)

A API limita requisições por token e por tenant no `/v1` e por `client_id` e por IP em
`POST /oauth/token` (Story 1.5; ADR-003 e Adendo A em `docs/architecture/architecture-decisions.md`).
Os contadores ficam no Valkey (`VALKEY_URL`), em **janela fixa de 60 s** por chave (rajada de até 2× na
virada da janela).

| Limite                               | Variável                                | Padrão | Override por tenant |
| ------------------------------------ | --------------------------------------- | ------ | ------------------- |
| `/v1`, agregado por tenant           | `RATE_LIMIT_TENANT_PER_MIN`             | 600    | sim                 |
| `/v1`, por token (por `client_id`)   | `RATE_LIMIT_TOKEN_PER_MIN`              | 120    | sim                 |
| `POST /oauth/token`, por `client_id` | `RATE_LIMIT_OAUTH_TOKEN_CLIENT_PER_MIN` | 20     | não                 |
| `POST /oauth/token`, por IP          | `RATE_LIMIT_OAUTH_TOKEN_IP_PER_MIN`     | 60     | não                 |

- **Mudar sem código:** pelas variáveis (inteiros de 1 a 100 000; a API não sobe com valor inválido) ou,
  para os dois limites do `/v1`, por tenant com a CLI interna (papel `pontocerto_ops`). `default` volta ao
  valor do ambiente; a mudança vale em até ~60 s (cache por processo). O comando não imprime segredo e
  também roda com `APP_ENV` `staging`/`production`.

  ```bash
  pnpm --filter @ponto-certo/api cli tenant:set-rate-limit --tenant empresa-local --operator ops.ana \
    --tenant-per-min 1200 --token-per-min default
  # {"tenantId":"...","before":{"tenantPerMin":null,"tokenPerMin":null},"after":{"tenantPerMin":1200,"tokenPerMin":null}}
  ```

- **"Por token"** é por cliente de integração (`client_id`; para usuários, a partir da 1.3b, por
  `sub` + `client_id`): renovar o token não muda o balde. O consumo é sequencial (token, depois
  tenant); a recusa pelo limite do token não gasta a cota do tenant.
- **Resposta no `/v1`:** `429` `application/problem+json` com `code: "RATE_LIMITED"` e cabeçalhos
  `Retry-After` (segundos), `RateLimit-Limit` (o limite que recusou), `RateLimit-Remaining: 0` e
  `RateLimit-Reset` (= `Retry-After`). Esses cabeçalhos saem **só no 429**, nunca em 2xx. O limite
  roda depois da autenticação e antes da checagem de scope (acima do limite, 429 em vez de 403). O 429
  **não** gera registro de acesso. `GET /v1/health` e `/docs` não são limitados pela aplicação (ficam
  com o WAF da Story 1.15).
- **`POST /oauth/token`:** limitado por middleware antes do servidor de autorização, então a recusa não
  chega à verificação do segredo (`scrypt`). Resposta no formato de erro OAuth: `429`,
  `{"error":"temporarily_unavailable","error_description":"rate limit exceeded"}`,
  `Cache-Control: no-store`, `X-Request-Id` e os mesmos `Retry-After`/`RateLimit-*`. O `client_id` vem
  só do `Authorization: Basic`, lido exatamente como o servidor de autorização o lê (toda requisição
  que pode chegar à verificação do segredo conta no balde do `client_id`; ids fora da forma dos ids
  Ponto Certo entram por hash); só o cabeçalho que o servidor recusa antes de procurar o cliente (ausente,
  outro esquema, base64 inválido) conta apenas no limite por IP. O IP é o do socket (`req.ip`, sem
  `trust proxy`; `X-Forwarded-For` nunca é lido); IPv6 é agrupado por /64.
  **Atrás de proxy/ALB o limite por IP só fica correto depois que a Story 1.15 configurar
  `trust proxy`** com o número de saltos (antes disso todos os clientes teriam o IP do balanceador).
- **Valkey fora do ar:** a API continua servindo (_fail-open_) com um limitador em memória por processo
  com os mesmos limites (o teto efetivo vai a até N× com N tarefas) e volta ao Valkey quando ele
  responder; o boot não espera o Valkey.
- **Log técnico:** `rate_limit.exceeded` (`info`; `requestId`, `limiter`, `tenantId`, `clientId`,
  `route`; uma linha por chave, janela e processo) e `rate_limit.store_unavailable` (`warn`; `limiter`,
  `errorName`, `suppressed`; no máximo um por limitador a cada 10 s, base do alarme da 1.15). Nunca IP,
  token, `Authorization` nem `VALKEY_URL`. A CLI grava `tenant_settings.rate_limit_updated` (JSON no
  stderr, com `operator` e os valores antes/depois).

## Lint, typecheck, testes e build

Os mesmos comandos que o CI (`.github/workflows/ci.yml`) executa:

```bash
pnpm install --frozen-lockfile
pnpm --filter @ponto-certo/api db:generate   # client Prisma (precisa de DATABASE_URL_MIGRATOR; não conecta)
pnpm lint        # Prettier (--check) + ESLint em todos os workspaces
pnpm typecheck   # tsc em todos os workspaces
pnpm test        # unitários de todo o monorepo (Vitest; node:test em config-eslint)
pnpm test:e2e    # e2e da API (supertest, app Nest em processo, sem banco)
pnpm test:isolation  # isolamento e rate limit contra PostgreSQL 17 e Valkey 8 reais (Testcontainers; requer Docker)
pnpm test:coverage   # API: unit + e2e + isolation com cobertura; falha se platform/** < 90% (linhas/branches)
pnpm build       # api (nest build), web (vite build), mobile (expo export --platform android)
```

Para um único workspace: `pnpm --filter @ponto-certo/api test`. Para corrigir a formatação: `pnpm format`.

## Teste de isolamento entre tenants

`pnpm test:isolation` (job `tenant-isolation` do CI) sobe um PostgreSQL 17 descartável pelo
Testcontainers (não usa o `docker compose` nem a porta 5432), cria os papéis `pontocerto_*` com
`docker/postgres/init/01-roles.sql`, aplica as migrações como `pontocerto_migrator` num banco-template e
clona um banco por worker do Vitest. Sobe também um Valkey 8 descartável (`--databases 64`), com um
banco lógico por worker. Só exige o Docker em execução. A suíte (`apps/api/test/isolation/`) cobre:

- **catálogo**: toda tabela fora de `global-tables.ts` tem `tenant_id NOT NULL`, RLS `ENABLE` +
  `FORCE` e política `tenant_isolation TO pontocerto_app, pontocerto_worker`; só `pontocerto_migrator` tem `BYPASSRLS`;
- **cobertura**: todo model Prisma com `tenantId` tem fixture registrada;
- **matriz por model**: no contexto do tenant A, leituras/updates/deletes/creates forjados nunca
  alcançam o tenant B — tanto como `pontocerto_app` (ORM + RLS) quanto só com a extensão (sem RLS);
- **papel do runtime**: a API conecta como `pontocerto_app`; com `DATABASE_URL_APP` de papel SUPERUSER ou
  BYPASSRLS o bootstrap falha (`UnsafeDatabaseRoleError`);
- **sem contexto**: client estendido lança `TenantContextMissingError`; SQL cru como `pontocerto_app` falha
  com `KT001`;
- **RLS sem o ORM**: SQL cru como `pontocerto_app` com `app.tenant_id` = A não lê/altera B e o `WITH CHECK`
  barra escrita para B;
- **autenticação (1.3a)**: tokens de A e B emitidos pelo próprio `oidc-provider` (clientes criados
  pelo caminho da CLI, `test/setup/token-factory.ts`); o contexto de tenant vem do `tid`, `tenantId`
  forjado em header/query/body é ignorado, a leitura com token de A nunca alcança B, e `/v1` sem
  token válido responde 401 (rota só de teste `test/support/test-probe.controller.ts`); privilégios do
  schema `auth` e de `pontocerto_auth`/`pontocerto_ops`; CLI de provisionamento como `pontocerto_ops`;
- **registros de acesso (1.4)**: primeiro teste HTTP de isolamento de rota de dados real
  (`GET /v1/access-logs` com token de A nunca contém registros de B; `access-logs-http.spec.ts`, com
  token de admin assinado pelo JWKS de teste, `signTenantAdminToken`); "1 registro por chamada" em
  toda rota `/v1` (`access-log-transversal.spec.ts`); gravação, falha fechada e status
  (`access-log-recording.spec.ts`); partições, imutabilidade e privilégios
  (`access-log-partitions.spec.ts`); CLI `access-logs:query` como `pontocerto_ops`. A fixture de
  `AccessLog` é `appendOnly`: na matriz, toda mutação deve falhar; partições (`app_partitions`) têm
  verificação própria no meta-teste de catálogo;
- **rate limit (1.5)**: estouro por token e por tenant (outro tenant não afetado), ordem dos guards
  (429 antes de 403), 429 sem registro de acesso, cabeçalhos só no 429, override por tenant pela CLI
  `tenant:set-rate-limit` e o seguro em memória com o Valkey fora (`rate-limit.spec.ts`); estouro de
  `POST /oauth/token` por `client_id` e por IP sem chamar a verificação do segredo
  (`oauth-token-rate-limit.spec.ts`). As demais suítes sobem a app com limites altos (10 000);
- **unidades (1.6)**: primeiro CRUD de domínio e primeira rota por id (`units-http.spec.ts`):
  operações, validação, `409` pela constraint (inclusive em corrida), `404` idêntico para unidade
  inexistente e de outro tenant, scopes, 1 registro de acesso por chamada, rate limit, privilégios de
  `pontocerto_app` (sem `DELETE`/`TRUNCATE`, `UPDATE` só por coluna) e `UnitsService.findById` dentro de um
  `tenantTx` aberto. A fixture de `Unit` é `noDelete`: na matriz, como `pontocerto_app`, toda exclusão deve
  falhar, e os controles positivos de update continuam.

**Tabela nova com `tenant_id` (Stories 1.6+):** na mesma migração, `tenant_id uuid NOT NULL DEFAULT
app.current_tenant_id()`, `ENABLE`/`FORCE ROW LEVEL SECURITY`, política `tenant_isolation`, `GRANT`
explícito e FKs compostas `(tenant_id, x_id)`; depois registre uma fixture em
`apps/api/test/isolation/fixtures/` (veja `tenant-settings.fixture.ts`; tabela sem exclusão
física: `unit.fixture.ts` com `noDelete`) e acrescente-a a `MODEL_FIXTURES` em `registry.ts`. Os
meta-testes falham se algo faltar. Repositório de domínio acessa o banco só por
`TenantPrismaService.tenantTx(fn)` (ADR-013 Adendo A, E5).

Código fora de requisição HTTP entra no contexto de um tenant com
`RequestContext.runInTenant(tenantId, fn)`; acesso a dados de cliente só por `TenantPrismaService`
(`client` e `tenantTx()`).

## Variáveis de ambiente

Lidas do `.env` da raiz (ver `.env.example`). Na API, apenas `src/platform/config` (`AppConfig` da API e
`CliConfig` da CLI) acessa `process.env`; a aplicação não sobe se a configuração for inválida.

| Variável                         | Uso                                                                              | Padrão         |
| -------------------------------- | -------------------------------------------------------------------------------- | -------------- |
| `APP_ENV`                        | `local` \| `test` \| `staging` \| `production` (obrigatória)                     | —              |
| `PORT`                           | Porta HTTP da API                                                                | `3000`         |
| `LOG_LEVEL`                      | Nível do pino (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`)     | `info`         |
| `GIT_COMMIT_SHA`                 | SHA exibido em `GET /v1/health` (opcional; o deploy injeta)                      | `local`        |
| `DATABASE_URL_APP`               | Conexão da API (papel `pontocerto_app`, sujeito a RLS; obrigatória)              | —              |
| `DATABASE_URL_AUTH`              | Conexão do servidor de autorização (papel `pontocerto_auth`; obrigatória na API) | —              |
| `PUBLIC_BASE_URL`                | Origem pública da API: issuer `/oauth`, audiência `/v1` (obrigatória)            | —              |
| `OAUTH_JWKS`                     | JWKS privado ES256 (local: `cli oauth:generate-jwks`; obrigatória na API)        | —              |
| `OAUTH_ACCESS_TOKEN_TTL_SECONDS` | TTL do access token (60–3600)                                                    | `900`          |
| `DATABASE_URL_OPS`               | Só a CLI de provisionamento (papel `pontocerto_ops`); a API não lê               | —              |
| `DATABASE_URL_MIGRATOR`          | Conexão do `pnpm db:migrate` e do `db:generate` (papel `pontocerto_migrator`)    | —              |
| `VALKEY_URL`                     | Valkey do rate limit (obrigatória na API; `rediss://` em staging/produção)       | —              |
| `RATE_LIMIT_*_PER_MIN`           | Limites por janela de 60 s (seção "Rate limit"; 1 a 100 000)                     | 600/120/20/60  |
| `DATABASE_URL_WORKER`            | Reservada para a Story 1.9                                                       | —              |
| `POSTGRES_PORT`, `VALKEY_PORT`   | Portas do `docker compose` no host (só em `127.0.0.1`, sem expor na rede)        | `5432`, `6379` |

As senhas do `.env.example` são valores locais de desenvolvimento (definidos em
`docker/postgres/init/01-roles.sql`); nunca coloque segredos reais em arquivos versionados.
