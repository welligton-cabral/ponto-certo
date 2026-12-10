# Arquitetura de Frontend


> **Fora do escopo funcional do M1** (PRD: "M1 não tem requisitos de interface"). Esta seção fixa apenas as convenções dos esqueletos (OQ-16, default aceito) para evitar retrabalho no M2. Biblioteca de UI, CSS, acessibilidade e identidade visual dependem da OQ-22.

## Organização (`apps/web`)

```text
apps/web/src/
├── app/            # bootstrap, providers (QueryClient), roteador
├── features/       # uma pasta por funcionalidade (M2+): components/, hooks/, api.ts
├── shared/         # componentes e utilitários sem regra de negócio
└── main.tsx
```

## Organização (`apps/mobile`)

```text
apps/mobile/
├── app/            # rotas (Expo Router)
├── src/features/   # idem web
└── src/shared/
```

## Padrões (a valer quando houver funcionalidade)

- Toda chamada à API via `packages/api-client` (`openapi-fetch`) envolvida por hooks do TanStack Query; nenhum `fetch` direto em componente.
- Estado de servidor no TanStack Query; estado local no componente; store global só com justificativa em ADR.
- Autenticação do painel e do app: authorization code + PKCE (clientes públicos); armazenamento de tokens definido no M2 (web: avaliar BFF com cookie `HttpOnly` vs. token em memória; mobile: `expo-secure-store`). Colaborador não tem login no M1 (OQ-05).
- Componentes funcionais, `PascalCase.tsx`, hooks `useX.ts`, exports nomeados.
