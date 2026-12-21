# Aviso de vencimento do token da Meta (21/12/2026)

Aprovado pelo Denner em 21/12/2026 ("sim").

## Por quê

Os stories das vagas da Freela App pararam em 08/12/2026 às 12h05 e ninguém percebeu por 13 dias. Cerca de 400 stories venceram sem sair.
Causa: o token do usuário do sistema "funil api" foi gerado em 09/10 com validade de **60 dias**, não "Nunca". A Meta confirmou por `debug_token`:
"The token has expired on 08-Dec-26 06:33:38 PST".
A faixa vermelha (`health-alerts.publishing`) já aparecia em todas as telas, mas ninguém abre o Meu Funil enquanto o piloto automático roda.
O cofre grava `META_TOKEN_EXPIRES_AT = ''` para token colado à mão, então o sistema não sabia da validade.

Decisão do Denner: **só aviso dentro do Meu Funil**, sem WhatsApp nem e-mail.
Por isso o aviso precisa aparecer **antes** de travar, com dias de folga até alguém abrir o sistema.

## Objetivos

1. Saber a validade real do token de cada empresa (perguntando à Meta), inclusive dos já salvos (Frutá Frozen vence em 28/12/2026).
2. Faixa em todas as telas a partir de 7 dias antes do vencimento:
   - amarela até o penúltimo dia;
   - vermelha no último dia e depois de vencido.
3. Faixa quando o token não tem permissão de publicar no Instagram e a empresa tem conta do Instagram (caso da Frutá em 21/12).
4. Cartão da Meta em Integrações mostra "Vence em DD/MM (N dias)", "Não vence" ou "Venceu em DD/MM".
   Ao salvar um token com validade, avisa na hora: "Este token vence em N dias; gere com validade Nunca".
5. Conserto: com bloqueio por `token`, a faixa vermelha conta 0 vagas esperando.
   O gerador grava `NO_ACCOUNT_WAIT` (conta em `error`), mas a contagem só olha `PUBLISH_BLOCKED_WAIT`.

## Não objetivos e anti-objetivos

- Fora do escopo: WhatsApp, e-mail ou qualquer aviso fora do Meu Funil.
- A conferência **não muda o que o sistema faz** quando o token cai:
  - não pausa planos;
  - não abre o bloqueio;
  - não cancela jobs (isso continua sendo feito pela recusa real da Meta).
- Falha: a conferência nunca pode publicar nada nem gastar o limite de publicações. Só lê.
- Falha: o token nunca vai para log, resposta da API ou banco fora do cofre.
- Falha: faixa falsa. Se a consulta der erro de rede ou "app não confere" (#100), não aparece faixa nenhuma. Grava o erro e tenta no dia seguinte.
- Falha: duas faixas vermelhas para o mesmo problema. Com o bloqueio de publicação já aberto, a faixa nova não aparece; vale a vermelha de hoje.

## Abordagens consideradas

1. **Perguntar à Meta (`GET /debug_token`) ao salvar e uma vez por dia — ESCOLHIDA.**
   - Dá a data exata, as permissões e se o token foi invalidado.
   - Usa a chave do app (`<app_id>|<app_secret>`) como `access_token`, então funciona mesmo com o token já vencido e devolve a data.
2. **Calcular "data de salvar + 60 dias":** descartada. Avisaria à toa quem gerou com validade Nunca e não pega token invalidado.
3. **Conferir só ao salvar:** descartada. Não pega os tokens já salvos (Frutá vence em 28/12) nem os invalidados depois.

## Desenho

### Dados

Tabela nova `meta_token_checks`, uma linha por empresa, migração aditiva:

| Coluna | Significado |
|---|---|
| `workspace_id` | PK, FK `workspaces`, cascade |
| `checked_at` | quando conferiu |
| `valid` | `boolean`, null = não deu para conferir |
| `expires_at` | null = não vence ou desconhecido; distinguir por `valid` e `never_expires` |
| `never_expires` | `boolean` |
| `scopes` | `text[]` |
| `error_code` | `int` |
| `error` | `text`, até 300 letras, sem o token |
| `created_at`, `updated_at` | |

### Conferência (`MetaTokenCheckService`, módulo instagram, exportado)

- **`check(workspaceId)`:** lê as credenciais efetivas pelo `MetaConfigService` e chama `GET {base}/debug_token?input_token=<token>&access_token=<appId>|<appSecret>` pela porta `META_FETCH`. Fica sem `appsecret_proof`, que é para token de usuário. O resultado vai em upsert na linha:
  - `data.is_valid` true: `valid = true`. Com `expires_at = 0`, `never_expires = true`; senão grava a data.
  - `data.is_valid` false com `data.error`: `valid = false`, grava `error_code` e `error`. A data sai do próprio `data.expires_at` quando vier (> 0).
  - Erro HTTP, `error` de topo (ex.: #100 app não confere) ou rede: `valid = null` e grava o erro. Não gera faixa.
  - Empresa sem token, app id ou chave secreta: apaga a linha (nada a conferir).
- **`checkAll()`:** confere as empresas com `META_SYSTEM_USER_TOKEN` no cofre da empresa ou com linha em `instagram_accounts`. Vai em sequência e cada erro fica isolado.
- **Rodadas:** o job diário `instagram-account-daily` (10h25 UTC) passa a rodar também `checkAll()`. O resultado entra no heartbeat como `metaToken: { checked, valid, expiring, expired, unknown }`.
- **Ao salvar** credenciais (`MetaAdsService.saveCredentials`) e no retorno do login com Facebook (`MetaOAuthService.handleCallback`): `check(ws)` logo depois de gravar no cofre. A falha não derruba o salvamento.

### Avisos (`GET …/health-alerts`, contrato §30)

Campo novo `meta_token`, com `null` quando não há o que avisar:

```ts
meta_token: null | {
  state: 'expiring' | 'expired' | 'missing_permission';
  expires_at: Date | null;
  missing_scopes: string[];
  checked_at: Date;
}
```

Os dias restantes são calculados na tela, com o mesmo arredondamento do cartão (`Math.ceil`).

Regras, na ordem:

1. Sem linha, ou `valid = null`: `null`.
2. `valid = false`, ou `expires_at <= agora`: `expired`.
3. `expires_at` em até 7 dias: `expiring`.
4. Empresa com linha em `instagram_accounts` e faltando `instagram_basic` ou `instagram_content_publish` em `scopes`: `missing_permission`.

Com o bloqueio de publicação aberto (`publishing != null`), `meta_token = null`: a faixa vermelha de hoje já manda reconectar.

### Telas

- **Faixa nova em `HealthAlertsBanner`**, no mesmo `Shell`, sempre abaixo da de publicação:
  - `expiring`: amarela até o penúltimo dia e vermelha no último. Texto: "O token da Meta desta empresa vence em N dias (DD/MM). Depois disso o Instagram para de publicar sozinho. Gere um novo com validade "Nunca" e reconecte." O botão [Ver como] abre os mesmos passos de geração de token que já existem em `web/src/lib/health-alerts.ts`.
  - `expired`: vermelha. "O token da Meta desta empresa venceu em DD/MM. O Instagram não publica até um token novo ser salvo e o Instagram reconectado."
  - `missing_permission`: amarela. "O token da Meta não tem permissão para publicar no Instagram (falta: …)." Mesmo [Ver como].
- **Cartão Meta Ads** (`meta-ads-card.tsx`): o `status` passa a devolver também `tokenCheck` (`{ valid, expires_at, never_expires, checked_at, missing_scopes }`).
  - A linha de validade usa `tokenCheck` quando houver: "Não vence", "Vence em DD/MM (N dias)" ou "Venceu em DD/MM". Sem `tokenCheck`, usa a de hoje (login com Facebook).
  - Ao salvar, se a conferência disser que vence, o aviso de sucesso vira: "Credenciais salvas. Atenção: este token vence em N dias (DD/MM); gere com validade Nunca para não parar."

### Conserto da contagem

`HealthAlertsService.publishing` conta as vagas com `wait_reason in (PUBLISH_BLOCKED_WAIT, NO_ACCOUNT_WAIT)`.

## Restrições

- Contrato primeiro (`docs/api-contract.md` §30 e §23 do status da Meta).
- Nenhum teste faz rede: fake no `META_FETCH`. A Graph falsa do smoke/browser-check ganha `/debug_token`.
- Segredos só pelo cofre: o token só aparece dentro da URL da chamada à Meta e nunca no log. O `logger.warn` do `MetaGraphClient` não pode ser usado com a URL.
- Uma instância só da API (o job diário não duplica).

## Deixado para quem constrói

Nomes internos, textos finais dentro do tom das faixas de hoje, a forma do heartbeat e a disposição dos testes.
