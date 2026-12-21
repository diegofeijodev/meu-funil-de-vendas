# Aviso de vencimento do token da Meta — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** O Meu Funil pergunta à Meta, ao salvar e uma vez por dia, quando o token de cada empresa vence e se ele pode publicar no Instagram. Ele avisa na faixa do topo a partir de 7 dias antes e mostra a validade no cartão da Meta.

**Architecture:**
- Método novo `MetaGraphClient.debugToken` (a única porta de rede da Meta).
- Serviço `MetaTokenCheckService` grava o resultado em `meta_token_checks` e roda no job diário `instagram-account-daily` e ao salvar credenciais.
- Função pura `metaTokenAlert` decide a faixa; o `HealthAlertsService` a expõe em `meta_token`.
- O web ganha a faixa nova e a linha de validade no cartão.

**Tech Stack:** NestJS + Prisma (api, npm, jest com MemTable), Next 15 (web, yarn, vitest), `api/scripts/fake-graph.mjs`, smoke e browser-check.

**Spec:** `docs/superpowers/specs/2026-12-21-aviso-token-meta-design.md`

## Global Constraints

- Contrato primeiro: `docs/api-contract.md` §30 (health-alerts) e §23 (`meta-ads-status` / `meta-ads-save-credentials`) mudam antes do código de cada tarefa.
- A conferência só lê. Nunca publica, nunca pausa planos, nunca abre o bloqueio nem cancela jobs.
- O token nunca vai para log, resposta da API, coluna fora do cofre ou mensagem de erro gravada.
- Nenhum teste faz rede: os fakes ficam no `META_FETCH` e no `graph.debugToken`.
- Faixa a partir de **7 dias**: `expires_at - agora <= 7 × 86400e3`. Dias na tela = `Math.ceil((expires_at - agora) / 86400e3)`. Vermelha quando dias ≤ 1 ou vencido.
- Permissões exigidas para publicar: `instagram_basic` e `instagram_content_publish`.
- Datas na tela em Brasília, `DD/MM`.
- Regras de baixo consumo do `CLAUDE.md`:
  - todo jest, tsc, lint, smoke e browser-check vai por `scripts/run-capped.sh`, um por vez;
  - `npm run typecheck` uma vez, no fim;
  - nunca `npm run build` nem `next build`.
- Wire em snake_case. Erro `{ error: { code, message } }`.

## Review Focus

1. **App id não confere com o token, como na empresa "Freela" (#100, `error` de topo).** Não aparece faixa nenhuma. O check fica `valid = null` com o erro gravado. Teste na Task 1.
2. **Token renovado, mas o Instagram ainda não foi reconectado (bloqueio `token` aberto).** Só a faixa vermelha de publicação aparece; `meta_token` fica `null`. Teste na Task 3.
3. **Empresa sem conta do Instagram (Chopp e Espeto) e token sem `instagram_content_publish`.** Sem faixa. Teste na Task 3.
4. **Credenciais apagadas ou empresa sem token depois de um "venceu".** A linha some no próximo `checkAll`, para a faixa não ficar velha. Teste na Task 1.
5. **Fronteira dos 7 dias.** Com 7 d + 1 min, sem faixa; com exatamente 7 d, `expiring`. Com 0,4 d, a tela diz "1 dia" e a faixa é vermelha. Testes nas Tasks 3 e 4.

---

### Task 1: Migração, `debugToken` e `MetaTokenCheckService`

**Files:**
- Create: `api/prisma/migrations/20261221120000_meta_token_checks/migration.sql`
- Modify: `api/prisma/schema.prisma` (modelo `meta_token_checks` + relação em `workspaces`)
- Modify: `api/src/modules/instagram/meta-graph.ts` (método `debugToken`)
- Create: `api/src/modules/instagram/meta-token.ts` (tipos, constantes, `metaTokenAlert` pura; usada nas Tasks 3 e 4)
- Create: `api/src/modules/instagram/meta-token-check.service.ts`
- Modify: `api/src/modules/instagram/instagram.module.ts` (provider + export `MetaTokenCheckService`)
- Test: `api/src/modules/instagram/__tests__/meta-token.spec.ts`

**Interfaces:**
- Produces:
  ```ts
  // meta-graph.ts
  export type DebugTokenResult =
    | { kind: 'ok'; valid: boolean; neverExpires: boolean; expiresAt: Date | null; scopes: string[]; errorCode: number | null; error: string | null }
    | { kind: 'unknown'; errorCode: number | null; error: string }
    | { kind: 'no_credentials' };
  MetaGraphClient.debugToken(workspaceId: string): Promise<DebugTokenResult>
  // meta-token.ts
  export const META_TOKEN_WARN_MS = 7 * 86400e3;
  export const PUBLISH_SCOPES = ['instagram_basic', 'instagram_content_publish'] as const;
  export type MetaTokenCheck = { workspace_id: string; checked_at: Date; valid: boolean | null; never_expires: boolean; expires_at: Date | null; scopes: string[]; error_code: number | null; error: string | null };
  export type MetaTokenAlert = { state: 'expiring' | 'expired' | 'missing_permission'; expires_at: Date | null; missing_scopes: string[]; checked_at: Date };
  export function missingPublishScopes(scopes: string[]): string[];
  export function metaTokenAlert(c: MetaTokenCheck | null, hasInstagram: boolean, now: Date): MetaTokenAlert | null;
  // meta-token-check.service.ts
  MetaTokenCheckService.check(workspaceId: string, now?: Date): Promise<MetaTokenCheck | null>
  MetaTokenCheckService.checkAll(now?: Date): Promise<{ checked: number; valid: number; expiring: number; expired: number; unknown: number }>
  MetaTokenCheckService.get(workspaceId: string): Promise<MetaTokenCheck | null>
  ```

- [ ] **Step 1: Migração e modelo.**
  - Tabela `meta_token_checks` com:
    - `workspace_id uuid PK REFERENCES workspaces(id) ON DELETE CASCADE`
    - `checked_at timestamptz NOT NULL`
    - `valid boolean`
    - `never_expires boolean NOT NULL DEFAULT false`
    - `expires_at timestamptz`
    - `scopes text[] NOT NULL DEFAULT '{}'`
    - `error_code integer`
    - `error text`
    - `created_at` / `updated_at timestamptz NOT NULL DEFAULT now()`
  - Gatilho `touch_updated_at` igual ao das tabelas vizinhas.
  - Modelo Prisma com os mesmos nomes.
  - Rodar: `cd api && ../scripts/run-capped.sh 1500 npx prisma migrate dev --name meta_token_checks` contra o Postgres local. Se pendurar, conferir com `prisma migrate status` e matar pelo PID.
  - Esperado: migração aplicada e `prisma generate` ok.

- [ ] **Step 2: Testes que falham** (`meta-token.spec.ts`).
  - `debugToken`: o `MetaGraphClient` é montado com um `MetaConfigService` falso (`{ appId: '111', appSecret: 'sec', token: 'TOKEN-SECRETO' }`) e um `META_FETCH` falso que grava as URLs.

  ```ts
  it('chama GET {base}/debug_token com input_token e access_token=<app>|<secret>, sem appsecret_proof', ...)
    // url.pathname termina em '/debug_token'; params: input_token='TOKEN-SECRETO', access_token='111|sec'; sem 'appsecret_proof'
  it('is_valid true e expires_at 0 → { kind:"ok", valid:true, neverExpires:true, expiresAt:null, scopes }', ...)
  it('is_valid true com expires_at 1766957690 → expiresAt = new Date(1766957690e3), neverExpires:false', ...)
  it('is_valid false com data.error {code:190} → { kind:"ok", valid:false, errorCode:190, error: <message> }', ...)
  it('HTTP 400 com error de topo (#100 app não confere) → kind "unknown", errorCode 100', ...)
  it('fetch rejeita (rede) → kind "unknown"', ...)
  it('sem token, app id ou secret → kind "no_credentials" e nenhum fetch', ...)
  it('o erro devolvido nunca contém o token (mesmo se a Meta ecoar o input_token na mensagem)', ...)
    // resposta falsa com message 'bad TOKEN-SECRETO' → error não contém 'TOKEN-SECRETO' (trocar por '***')
  ```

  - `metaTokenAlert`, com `now = 2026-12-21T12:00:00Z`:

  ```ts
  it('sem linha ou valid null → null')
  it('valid false → expired (expires_at mantido)')
  it('expires_at <= now → expired')
  it('expira em exatamente 7 d → expiring; 7 d + 1 min → null')
  it('valid, não vence, com Instagram e sem instagram_content_publish → missing_permission com missing_scopes ["instagram_content_publish"]')
  it('mesma falta de permissão SEM Instagram → null')
  it('vencendo E sem permissão → expiring (vencimento ganha)')
  ```

  - `MetaTokenCheckService`, com MemTable para `meta_token_checks`, `app_credentials` e `instagram_accounts` e `graph.debugToken` falso por empresa:

  ```ts
  it('check grava a linha (upsert) com checked_at = now e os campos do resultado')
  it('check com valid false e expiresAt null mantém o expires_at que já estava gravado')
  it('check com no_credentials apaga a linha da empresa')
  it('checkAll confere empresas com META_SYSTEM_USER_TOKEN no cofre da empresa ∪ com instagram_accounts ∪ com linha antiga; devolve a contagem')
  it('checkAll: erro de uma empresa não impede as outras (conta em unknown)')
  ```

- [ ] **Step 3: Rodar e ver falhar.**
  - Comando: `cd api && ../scripts/run-capped.sh 1500 npx jest src/modules/instagram/__tests__/meta-token.spec.ts`
  - Esperado: FAIL (módulos não existem).

- [ ] **Step 4: Implementar.**
  - **`debugToken`** usa `this.cfg.config(ws)` e `this.http` com `AbortSignal.timeout(15_000)`.
    - `expires_at > 0` → `Date`; `0` → `neverExpires`.
    - Troca toda ocorrência do token por `***` na mensagem e corta em 300.
    - Não loga a URL; se logar, só `[meta-graph] debug_token <ws> <status>`.
  - **`check`**: upsert por `workspace_id`.
    - `unknown` grava `valid = null`, `error` e `error_code`, e mantém `expires_at` / `never_expires` / `scopes` anteriores.
  - **`checkAll`**: sequencial, um `try/catch` por empresa e `logger.warn` sem dados sensíveis.
    - Contagem pelo `metaTokenAlert` com `hasInstagram = true`: `expiring` e `expired` saem do estado; `valid` = `valid === true`; `unknown` = `valid === null` ou exceção.

- [ ] **Step 5: Rodar e ver passar.** Mesmo comando. Esperado: PASS.

- [ ] **Step 6: Commit.** `feat(meta-token): conferência da validade do token da Meta (debug_token) e tabela meta_token_checks`

---

### Task 2: Ligar a conferência (job diário, salvar credenciais, login com Facebook, status)

**Files:**
- Modify: `docs/api-contract.md` §22.4 (heartbeat da tarefa `account`) e §23 (`meta-ads-save-credentials`, `meta-ads-status`)
- Modify: `api/src/modules/instagram/instagram-cron.service.ts`
- Modify: `api/src/modules/ads/meta-ads.service.ts` (`saveCredentials`, `status`)
- Modify: `api/src/modules/ads/meta-oauth.service.ts` (`handleCallback`)
- Test: `api/src/modules/instagram/__tests__/cron.spec.ts`, `api/src/modules/ads/__tests__/meta-ads.spec.ts`, `api/src/modules/ads/__tests__/cron-oauth.spec.ts`

**Interfaces:**
- Consumes: `MetaTokenCheckService.check/checkAll/get`, `missingPublishScopes` (Task 1).
- Produces (wire):
  - `meta-ads-save-credentials` → `{ ok, configured, missing[], token: TokenSummary | null }`
  - `meta-ads-status` → `{ …de hoje, tokenCheck: (TokenSummary & { checked_at }) | null }`
  - Onde `TokenSummary = { valid: boolean | null; never_expires: boolean; expires_at: ISO | null; missing_scopes: string[] }`.

- [ ] **Step 1: Contrato.** Escrever as duas respostas acima e: "a tarefa `account` do cron (job `instagram-account-daily`) também roda a conferência do token: `{ metaToken: { checked, valid, expiring, expired, unknown }, account }`".
- [ ] **Step 2: Testes que falham.**

  ```ts
  // cron.spec.ts
  it('tarefa account roda checkAll antes das métricas da conta e devolve { metaToken, account }')
  it('erro no checkAll vira { metaToken: { error } } e não impede account')
  // meta-ads.spec.ts
  it('saveCredentials confere o token logo depois de gravar e devolve token { valid, never_expires, expires_at, missing_scopes }')
  it('saveCredentials: falha da conferência não derruba o salvamento (token null, ok true)')
  it('status devolve tokenCheck da linha gravada (null sem linha) e não chama a Meta')
  // cron-oauth.spec.ts
  it('handleCallback confere o token depois de gravar no cofre (falha ignorada)')
  ```

- [ ] **Step 3: Rodar e ver falhar.** Comando: `../scripts/run-capped.sh 1500 npx jest <os 3 specs>`.
- [ ] **Step 4: Implementar.**
  - No `run('account')`, `metaToken` vem **primeiro** no objeto, porque o heartbeat corta em 300 letras.
  - `MetaTokenCheckService` é injetado em `MetaAdsService` e em `MetaOAuthService`; os harnesses dos testes ganham o fake.
  - `status` só lê a linha (`get`) e não chama a Meta.
- [ ] **Step 5: Rodar e ver passar.**
- [ ] **Step 6: Commit.** `feat(meta-token): conferência diária e ao salvar credenciais; validade no status da Meta`

---

### Task 3: `meta_token` nos avisos e o conserto da contagem de vagas

**Files:**
- Modify: `docs/api-contract.md` §30
- Modify: `api/src/modules/vacancy-stories/vacancy-reasons.ts` (move `NO_ACCOUNT_WAIT` para cá; `vacancy-generator.service.ts` reexporta para não quebrar imports)
- Modify: `api/src/modules/health-alerts/health-alerts.service.ts`
- Test: `api/src/modules/health-alerts/__tests__/health-alerts.spec.ts`

**Interfaces:**
- Consumes: `metaTokenAlert`, `MetaTokenCheck`, `MetaTokenAlert` (Task 1).
- Produces (wire): `meta_token: null | { state, expires_at, missing_scopes, checked_at }` em `GET …/health-alerts`.

- [ ] **Step 1: Contrato §30.**
  - Novo campo `meta_token` com as regras do desenho.
  - Fica `null` quando `publishing != null`.
  - `waiting.vacancies` conta `wait_reason` ∈ {`PUBLISH_BLOCKED_WAIT`, `NO_ACCOUNT_WAIT`}.
- [ ] **Step 2: Testes que falham** (o `setup` ganha `meta_token_checks: new MemTable()`):

  ```ts
  it('meta_token: token vencendo em 3 d com Instagram → { state:"expiring", expires_at, missing_scopes:[], checked_at }')
  it('meta_token null com o bloqueio de publicação aberto (o vermelho de hoje já manda reconectar)')
  it('meta_token null: falta instagram_content_publish mas a empresa não tem linha em instagram_accounts')
  it('meta_token null: valid null (não deu para conferir)')
  it('isolamento: a linha de B nunca aparece em A')
  it('bloqueio por token: waiting.vacancies conta as linhas "Esperando o Instagram ser reconectado para criar a arte." (antes dava 0)')
  ```

- [ ] **Step 3: Rodar e ver falhar.**
- [ ] **Step 4: Implementar.**
  - `get` lê a linha de `meta_token_checks` junto com a conta.
  - `meta_token = publishing ? null : metaTokenAlert(row, !!account, now)`.
  - A contagem usa `wait_reason: { in: [...] }`.
- [ ] **Step 5: Rodar e ver passar** (inclusive os specs de `vacancy-stories` que importam `NO_ACCOUNT_WAIT`: `npx jest src/modules/vacancy-stories src/modules/health-alerts`).
- [ ] **Step 6: Commit.** `feat(meta-token): aviso do token da Meta nos avisos da empresa; conta as vagas esperando a reconexão`

---

### Task 4: Faixa no web

**Files:**
- Modify: `web/src/lib/health-alerts.ts` (tipo `MetaTokenAlert`, `HealthAlerts.meta_token?`, `metaTokenAlertText`; extrair os passos de gerar token de `publishingAlertText` para `TOKEN_STEPS(who)` e reusar)
- Modify: `web/src/components/health-alerts-banner.tsx` (`MetaTokenBanner` depois de `PublishingBanner`; condição de "nada a mostrar" inclui `meta_token`)
- Test: `web/src/lib/health-alerts.test.ts`

**Interfaces:**
- Consumes: wire `meta_token` (Task 3).
- Produces: `metaTokenAlertText(a: MetaTokenAlert, now: Date): { tone: 'warning' | 'danger'; title: string; body: string; intro: string; steps: string[] }`

- [ ] **Step 1: Testes que falham.** Textos fixados pelo desenho, com `now = 2026-12-21T15:00:00Z`:

  ```ts
  it('expiring 7 d → warning; body "O token da Meta desta empresa vence em 7 dias (28/12). Depois disso o Instagram para de publicar sozinho. Gere um novo com validade “Nunca” e reconecte."')
  it('expiring 0,4 d → danger e "vence em 1 dia (21/12)"')
  it('expired com data → danger "O token da Meta desta empresa venceu em 08/12. O Instagram não publica até um token novo ser salvo e o Instagram reconectado."')
  it('expired sem data → "O token da Meta desta empresa deixou de valer. …" (mesma 2ª frase)')
  it('missing_permission → warning "O token da Meta não tem permissão para publicar no Instagram (falta: instagram_content_publish)."')
  it('steps = os mesmos passos de gerar token da faixa de publicação (TOKEN_STEPS) e terminam com "Instagram → Visão geral → Reconectar o Instagram"')
  it('publishingAlertText continua igual (snapshot dos passos de hoje)')
  ```

- [ ] **Step 2: Rodar e ver falhar.** `cd web && ../scripts/run-capped.sh 1500 yarn vitest run src/lib/health-alerts.test.ts`
- [ ] **Step 3: Implementar.**
  - O texto e a faixa reusam o `Shell` com `tone`, o mesmo [Ver como] com abre e fecha da faixa vermelha e nenhum botão de teste.
  - Data `DD/MM` em `America/Sao_Paulo`.
- [ ] **Step 4: Rodar e ver passar.**
- [ ] **Step 5: Commit.** `feat(meta-token): faixa de vencimento do token da Meta`

---

### Task 5: Cartão da Meta em Integrações

**Files:**
- Modify: `web/src/lib/meta-ads.functions.ts` (tipos de `metaAdsStatus.tokenCheck` e `metaAdsSaveCredentials.token`)
- Create: `web/src/lib/meta-token.ts` (`tokenCheckLine`, `savedTokenWarning`) + `web/src/lib/meta-token.test.ts`
- Modify: `web/src/components/meta-ads-card.tsx`

**Interfaces:**
- Consumes: wire da Task 2.
- Produces:
  - `tokenCheckLine(c, now): { tone: 'muted' | 'warning' | 'danger'; text: string }`
  - `savedTokenWarning(t, now): string | null`

- [ ] **Step 1: Testes que falham.**

  ```ts
  it('não vence → muted "Token conferido na Meta: não vence."')
  it('vence em 40 d → muted "Token vence em 40 dias (DD/MM)."; 15 d → warning; 7 d → danger')
  it('valid false → danger "Token venceu em 08/12: gere um novo com validade Nunca." (sem data: "Token não vale mais: gere um novo com validade Nunca.")')
  it('valid null → muted "Não deu para conferir a validade agora. Tentamos de novo amanhã."')
  it('savedTokenWarning: com validade → "Credenciais salvas. Atenção: este token vence em 60 dias (19/02); gere com validade Nunca para não parar."; não vence ou null → null')
  ```

- [ ] **Step 2: Rodar e ver falhar.** `yarn vitest run src/lib/meta-token.test.ts`
- [ ] **Step 3: Implementar.**
  - Com `tokenCheck`, o cartão mostra `tokenCheckLine`; sem ele, mantém o `TokenExpiry` de hoje (login com Facebook).
  - O `runSave` usa `toast.warning(savedTokenWarning(...))` quando houver; senão, mantém o toast de hoje.
- [ ] **Step 4: Rodar e ver passar.**
- [ ] **Step 5: Commit.** `feat(meta-token): validade do token no cartão da Meta e aviso ao salvar`

---

### Task 6: Graph falsa, smoke, browser-check e conferência final

**Files:**
- Modify: `api/scripts/fake-graph.mjs` (rota `/debug_token`)
- Modify: `api/scripts/smoke.sh`
- Modify: `web/scripts/browser-check.mjs` (grupo dos avisos, perto da linha 1711)
- Modify: `CLAUDE.md` (uma linha na seção Instagram)

- [ ] **Step 1: `/debug_token` na Graph falsa.**
  - Atende **antes** da conferência do `appsecret_proof`.
  - Exige `access_token === '<qualquer app>|' + SECRET`; senão, erro 190.
  - Respostas por `input_token`:
    - contém `expira-3d`: `is_valid` true e `expires_at = agora + 3 d`;
    - contém `vencido`: `is_valid` false com `error.code` 190;
    - qualquer outro: `is_valid` true, `expires_at` 0 e `scopes` com `instagram_basic` e `instagram_content_publish`.
- [ ] **Step 2: Smoke.**
  - Depois do `meta-ads-save-credentials` de hoje, `meta-ads-status.tokenCheck.never_expires == true` e `health-alerts.meta_token == null`.
  - Salvar de novo com um token contendo `expira-3d`: a resposta traz `token.expires_at` e `health-alerts.meta_token.state == "expiring"` **só** se a empresa tiver Instagram; senão `null`. Conferir os dois casos com as empresas que o smoke já tem.
  - Restaurar o token normal no fim.
- [ ] **Step 3: Browser-check.** Com o token `expira-3d` salvo pela API, a faixa amarela aparece com "vence em 3 dias" e o cartão da Meta mostra "Token vence em 3 dias". Restaurar.
- [ ] **Step 4: Rodar.**
  - `../scripts/run-capped.sh 1300 api/scripts/smoke-capped.sh`
  - Depois, o grupo dos avisos: `BC_ONLY=<grupo> web/scripts/browser-check-sections.sh`
  - Esperado: 0 falhas.
- [ ] **Step 5: Conferência final, um por vez.**
  - `cd api && ../scripts/run-capped.sh 1500 npm run typecheck`
  - `../scripts/run-capped.sh 1500 npm run lint`
  - `cd web && ../scripts/run-capped.sh 1500 yarn typecheck`
  - jest dos módulos tocados: `instagram`, `ads`, `health-alerts`, `vacancy-stories`.
  - Esperado: tudo limpo.
- [ ] **Step 6: Commit.** `test(meta-token): Graph falsa com debug_token, smoke e browser-check da faixa`
