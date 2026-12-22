# Contrato da API — Meu Funil

Contrato canônico. **Mudou rota? Atualize este arquivo primeiro.** Base local: `http://localhost:3015`.
Cada tarefa do port acrescenta as suas seções no fim (§N+1…).

## 1. Convenções

### 1.1 Formato
- JSON, UTF-8. **Wire snake_case** espelhando o banco (mesmos nomes de coluna que o Supabase devolvia).
- `numeric` e `bigint` saem como **number**; timestamps como ISO-8601 UTC (`2026-10-02T03:04:05.000Z`);
  colunas `date` (só-dia: `date`, `start_date`, `end_date`, `week_start`) como `"YYYY-MM-DD"`.
  Feito por um interceptor global (`common/http/wire.ts`) — controllers devolvem o resultado do Prisma direto.
- "Hoje"/datas de agenda: America/Sao_Paulo (`todaySp()` em `common/time/dates.ts`), nunca `toISOString()`.

### 1.2 Erros
Toda resposta de erro é `{ "error": { "code": "…", "message": "…" } }`. A `message` é a MESMA do protótipo (pt-BR) ou, no auth,
a string do GoTrue que a tela já mapeia. Status: 400, 401, 403, 404, 409, 422, 429, 502.

| status | code (exemplos) | quando |
|---|---|---|
| 400 | `VALIDATION_ERROR`, `BAD_REQUEST`, `INVALID_CREDENTIALS` | corpo inválido (campo desconhecido também), login errado |
| 401 | `UNAUTHORIZED`, `INVALID_REFRESH_TOKEN` | sem/ruim token |
| 403 | `FORBIDDEN` | não é membro / papel insuficiente / link de arquivo inválido |
| 404 | `NOT_FOUND` | recurso inexistente **ou id da URL malformado** (`isUuid`) |
| 422 | `USER_ALREADY_EXISTS`, `WEAK_PASSWORD`, `EMAIL_ADDRESS_INVALID` | cadastro |
| 429 | `TOO_MANY_REQUESTS` | throttle (300/min por IP; auth tem teto próprio) |
| 502 | `AI_ERROR`, `AI_NOT_CONFIGURED` | falha de provedor de IA |
| 503 | `GOOGLE_NOT_CONFIGURED` | login Google sem credenciais |

Funções que no protótipo DEVOLVIAM `{ ok:false, error }` continuam devolvendo isso (HTTP 200) — regra das tarefas seguintes;
os helpers de IA lançam `AiError` (502) e o handler da ação o converte quando for o caso.

### 1.3 Autenticação
`Authorization: Bearer <access_token>` em toda rota, exceto as marcadas **(pública)**. Mensagens do guard:
`Unauthorized: No authorization header provided` · `…Only Bearer tokens are supported` · `…No token provided` · `…Invalid token`.
O workspace **nunca** vem do token: é sempre o `:workspaceId` da URL (ou o workspace de onde a entidade foi resolvida).

### 1.4 Autorização (substitui o RLS)
`WorkspaceAccessService.require(userId, workspaceId, level)`:

| nível | quem | uso |
|---|---|---|
| `read` | qualquer membro (inclui `viewer`) | GET |
| `write` | owner · admin · marketing (**viewer só lê**) | POST/PATCH/DELETE comuns |
| `manage` | owner · admin | aprovar decisão, aprovar/ativar campanha, conectar contas, chaves de IA, renomear workspace |

Erros: não membro → `403 "Você não tem acesso a esta empresa."`; papel insuficiente → `403 "Seu perfil não tem permissão para esta ação."`;
`workspaceId` malformado → `404`. Em controllers de `/v1/workspaces/:workspaceId/**` use `@UseGuards(WorkspaceAccessGuard)`
(+ `@RequireAccess('manage')`; sem decorator, GET = read e o resto = write). **Toda id recebida no corpo/URL deve ser conferida
contra o workspace** (sem vazamento entre workspaces).

### 1.5 Ids, validação e ordem de rotas
- Id da URL passa por `ParseUuidPipe` (404 se malformado). `ValidationPipe` global com `whitelist + forbidNonWhitelisted`:
  todo campo aceito tem decorator no DTO; mandar a linha inteira de um GET num PATCH dá 400.
- Rotas estáticas antes das `:id` no controller.

### 1.6a Base pública dos retornos de OAuth (`PUBLIC_URL`)
Todo `redirect_uri` de OAuth/registro que a API envia a um provedor (Meta, Google/TikTok Ads, Canva, MCP, login Google) sai de **`PUBLIC_URL`** + caminho. `PUBLIC_URL` é a origem pública da PRÓPRIA API, alcançável pelo navegador/provedor tanto em `/v1/files/**` (links assinados) quanto em `/api/public/**` (a API serve esse caminho direto; o rewrite do Next é só uma via alternativa). Um único valor atende os dois; em dev, `http://localhost:3015`. `APP_URL` fica só para onde o navegador VOLTA (`/integrations?…`) e para links que o usuário abre (descadastro, embed). Os cartões da tela Integrações NÃO calculam a URL no navegador: mostram o `redirectUri` devolvido pelas rotas de status (`meta-ads-status`, `ads-channels-status`, `canva-get-status`), idêntico ao enviado no login. Overrides de provedor falso (`AI_OPENAI_BASE_URL`, `AI_GEMINI_BASE_URL`, `META_GRAPH_BASE_URL`, `RESEND_API_URL`, `CALCOM_API_URL`) só valem com `NODE_ENV=development|test` (lista de permissão: ausente ou outro valor = ignorados).
**Boot em produção:** fora de `NODE_ENV=development|test`, `PUBLIC_URL` e `APP_URL` precisam ser definidas e não podem apontar para localhost/loopback (o default de dev é localhost, então "não definida" também falha): `validateEnv` derruba a API na largada com a mensagem da chave.


### 1.6 Rotas públicas
`/api/public/**` do protótipo vivem **na API com o mesmo caminho** (o Next faz `rewrites`). Marcadas com `@Public()`.
Nesta tarefa só existem `GET /health`, o download de arquivo assinado e o início/callback do Google.

## 2. Auth — `POST /v1/auth/*`

Sessão (`SessionView`): `{ access_token, refresh_token, token_type: "bearer", expires_in, expires_at, user: { id, email } }`.
Access token HS256 (`typ: "access"`, claim `ver` = `users.token_version`, vida `ACCESS_TOKEN_TTL`, padrão 1 h). Refresh token stateless (`typ: "refresh"`, segredo derivado,
vida `REFRESH_TOKEN_TTL`, padrão 30 d), revogado por `users.token_version`.

| rota | corpo | resposta |
|---|---|---|
| `POST /v1/auth/signup` **(pública)** | `{ email, password, full_name?, company_name? }` | `201` `SessionView` |
| `POST /v1/auth/login` **(pública)** | `{ email, password }` | `200` `SessionView` |
| `POST /v1/auth/refresh` **(pública)** | `{ refresh_token }` | `200` `SessionView` (token novo) |
| `POST /v1/auth/logout` | — | `204`; incrementa `token_version`: invalida TODOS os refresh tokens **e os access tokens** já emitidos (o guard compara `ver` com o banco) |
| `GET /v1/auth/me` | — | `{ user: { id, email, created_at }, profile: { id, email, full_name, avatar_url, created_at } }` |
| `GET /v1/auth/google?redirect_uri=` **(pública)** | — | `302` para o Google; `503 GOOGLE_NOT_CONFIGURED` sem `GOOGLE_CLIENT_ID/SECRET` |
| `GET /v1/auth/google/callback` **(pública)** | query do Google | `302` para `redirect_uri#access_token=…&refresh_token=…&token_type=bearer&expires_in=…` (ou `#error=…`) |

Mensagens (iguais às do GoTrue que `routes/auth.tsx` mapeia):

| situação | status | `error.message` |
|---|---|---|
| e-mail já cadastrado | 422 | `User already registered` |
| senha < 6 caracteres | 422 | `Password should be at least 6 characters.` |
| senha comum | 422 | `Password is known to be weak and easy to guess, please choose a different one.` |
| e-mail inválido | 422 | `Unable to validate email address: invalid format` |
| senha ausente | 400 | `Signup requires a valid password` |
| login errado / conta só-Google | **400** | `Invalid login credentials` (400 como o GoTrue, para o cliente HTTP não tentar refresh) |
| refresh inválido/revogado | 401 | `Invalid Refresh Token: Refresh Token Not Found` |

**Signup** faz o que o trigger `on_auth_user_created → handle_new_user()` fazia, numa transação: `users` + `profiles`
(mesmo `id`; `full_name` = `full_name` ou parte local do e-mail) + `workspaces` (`name` = `company_name` ou "Meu Workspace";
`slug` = `ws-` + 10 primeiros hex do id do usuário; `owner_id`) + `workspace_members(role='owner')`. A versão final do trigger
**não** semeia dados de demonstração (db.md §4/§8). Diferença deliberada: o signup já devolve a sessão (o protótipo fazia
`signUp` + `signInWithPassword`). E-mail é normalizado (trim + minúsculas).

**Google**: exige `email_verified === true`; ao vincular a um usuário existente por e-mail, a senha dele é apagada e as sessões caem (anti pre-hijack). Senha > 72 bytes → 422 `Password should be at most 72 bytes.`. `redirect_uri` precisa ser da origem de `APP_URL` ou de `CORS_ORIGINS`. A sessão volta no fragmento (`#`), como o fluxo implícito do Supabase.

## 3. Workspaces e perfil — `/v1/workspaces`, `/v1/profiles`

| rota | nível | resposta |
|---|---|---|
| `GET /v1/workspaces` | — (os meus) | `[{ workspace_id, role, workspaces: { id, name, slug, plan } }]`, mais antigo primeiro (mesmo formato de `workspace_members(workspaces(...))` do protótipo) |
| `POST /v1/workspaces` `{ name }` | — | `201` `{ id }` — equivalente a `create_workspace(_name)`: nome vazio → `400 "nome obrigatório"`; `slug` = `ws-` + 12 hex; criador vira `owner` |
| `GET /v1/workspaces/:workspaceId` | read | linha de `workspaces` |
| `PATCH /v1/workspaces/:workspaceId` `{ name }` | manage | linha de `workspaces` |
| `GET /v1/workspaces/:workspaceId/deletion-preview` | **owner** | o que "Apagar empresa" leva junto e o que impede — §31 |
| `DELETE /v1/workspaces/:workspaceId` `{ confirmName }` | **owner** | `204` — apaga a empresa e tudo dela (§31) |
| `GET /v1/workspaces/:workspaceId/geo/search?q=` | read | **Fatia 2 (29/10)**. `{ items: [{ meta_key, name, uf, region }] }` — até 8 cidades do BR pela busca `adgeolocation` da Meta (UF tirada do `region`, "São Paulo (state)" → SP); `q` < 2 letras → `{ items: [] }`. Sem Meta conectada: `200 { error: { code: 'META_NOT_CONNECTED', message: "Conecte a Meta em Integrações para buscar a cidade. Até lá, escreva cidade e estado." } }` (a tela salva só o nome; o publicar resolve). Erro da Meta → `502 META_ERROR` |
| `GET /v1/workspaces/:workspaceId/features` | read | `{ campaign_intake, campaign_pilot, style_refs_pinterest, style_library, vacancy_stories }` (booleanos): fonte única do "liberado para a empresa". `campaign_intake` = empresa em `CAMPAIGN_INTAKE_WORKSPACE_IDS`; `vacancy_stories` = `VACANCY_STORIES_WORKSPACE_IDS`; piloto e Pinterest ligam nas fatias deles (29/10); `style_library` = `STYLE_LIBRARY_ENABLED` **e** `STYLE_REFS_PINTEREST_ENABLED` (a Seleção só existe pelo RSS; igual para toda empresa) |
| `GET /v1/workspaces/:workspaceId/members` | read | `{ members: workspace_members[], profiles: profiles[] }` — perfis dos membros (no Supabase o RLS só devolvia o próprio; aqui qualquer membro vê os colegas do MESMO workspace) |
| `GET /v1/profiles/me` | — | linha de `profiles` |
| `PATCH /v1/profiles/me` `{ full_name?, avatar_url? }` | — | linha de `profiles` |

Não há convite de membros nesta fase (igual ao protótipo: só o criador é `owner`).

## 4. Arquivos — `/v1/files`, `/v1/workspaces/:workspaceId/files`

Disco local em `UPLOADS_DIR/<bucket>/<chave>`; buckets `creative-assets` (privado) e `ig-media`. Chave com `..`, `.`, vazia, absoluta,
com `\` ou `\0` → `400`; o caminho resolvido precisa ficar dentro do bucket. O banco guarda **a URL assinada** (como o protótipo
guardava as URLs de 1–5 anos) e/ou a `storage_path`.

| rota | nível | descrição |
|---|---|---|
| `GET /v1/files/:bucket/*?exp=<unix>&sig=<hmac>` **(pública)** | assinatura | stream do arquivo; `Content-Type` pela extensão, `Cache-Control: private, max-age=31536000, immutable`. Assinatura inválida/expirada → `403 "Link inválido ou expirado."`; inexistente → `404` |
| `POST /v1/workspaces/:workspaceId/files?kind=` | write | multipart, campo `file`, 1 arquivo. `kind` ∈ `brands`\|`media`\|`posts`\|`tmp` (padrão `media`). Resposta `{ bucket, key, storage_path, url, mime, size_bytes }`; `key` = `<kind>/<workspaceId>/<uuid>.<ext>`; `url` assinada por 5 anos |
| `DELETE /v1/workspaces/:workspaceId/files?key=` | write | `204`; a chave precisa ser `<kind>/<workspaceId>/…` (senão `400`) |

Tipos aceitos: `image/png|jpeg|webp|gif` (≤ 20 MB), `video/mp4|quicktime|webm` (≤ 100 MB), `application/pdf` (≤ 10 MB).
**Só com `kind=brands`** (400 `Tipo de arquivo não suportado.` nos outros): `image/svg+xml` e fontes `.ttf`/`.otf` (≤ 20 MB). A fonte é reconhecida pela extensão
(navegadores mandam `octet-stream`/`x-font-*`) e o conteúdo é conferido (assinatura sfnt/`OTTO`/`true`/`ttcf`; SVG precisa conter `<svg`) — senão `400 "O conteúdo do arquivo não corresponde ao tipo."`.
O download de SVG sai com `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` (scripts do SVG não rodam).
Assinatura: `HMAC-SHA256(key = HKDF(FILES_SIGNING_SECRET || JWT_SECRET), "<bucket>\n<key>\n<exp>")`, hex. Arquivos gerados no servidor
usam `YYYY-MM-DD/<uuid>.<ext>` (`FilesService.newGeneratedKey`).

## 5. Cofre de credenciais (interno, sem rotas)

`VaultService` (`modules/vault`) espelha `credentials.server.ts`: tabela `app_credentials`; `workspaceId = null` = global. Valores sempre
cifrados com AES-256-GCM, chave HKDF de `CREDENTIALS_ENCRYPTION_KEY` (obrigatória em produção; em dev usa chave de desenvolvimento).
Formato `enc:v2:<iv>:<ciphertext>:<tag>` (base64). Texto sem prefixo (legado) é lido como está. Chave errada/adulteração → `null` + log (sem lançar).
API: `get(ws|null, key)`, `has`, `set(ws|null, {k:v})`, `delete`, `listMasked(ws|null)` (valor mascarado `••••1234`).
As chaves BYO de IA ficam no cofre **global** com o id do workspace no nome: `AI_OPENAI_KEY:<wsId>` / `AI_GEMINI_KEY:<wsId>` (herança por `workspaces.ai_inherit_from`, 1 nível).
O Prisma não faz upsert com `workspace_id` nulo, então a escrita é `INSERT … ON CONFLICT (workspace_id, key)` sobre o índice `UNIQUE NULLS NOT DISTINCT`.

## 6. IA (interno, sem rotas)

`AiService` (`modules/ai`) — única porta de rede: o token `AI_FETCH` (nos testes entra um fake).
Ordem em texto/JSON (igual ao protótipo): chave OpenAI do workspace → chave Gemini do workspace → gateway do app.
O gateway é **opcional** (27/10/2026: em produção ele fica vazio e cada empresa usa a própria chave). Sem gateway, quando as chaves próprias
falham o erro final é o motivo real delas (`502 AI_ERROR`; uma falha = a frase completa do caso; as duas = uma frase só, ex.: "Nenhuma IA funcionou:
a chave do ChatGPT (OpenAI) foi recusada e a conta do Gemini (Google) está sem créditos. Confira as chaves em Integrações."; o corpo cru do provedor só
vai para o log, redigido); sem chave própria nenhuma → `502 AI_NOT_CONFIGURED "Nenhuma IA disponível: cadastre a chave do ChatGPT (OpenAI) ou do Gemini em Integrações."`.
Opção `ownKeysOnly` do `json` (`AiJsonRequest.ownKeysOnly`, 17/11/2026): com `true`, depois das chaves próprias o `json` age como se não houvesse gateway (sem chave → `502 AI_NOT_CONFIGURED`; chaves que falharam → `AiKeysFailedError`); sem a opção nada muda. A leitura de referência da Seleção (§28) usa `ownKeysOnly: true`: nunca gasta o gateway do app.
Sem gateway, a falha das chaves próprias sai como `AiKeysFailedError` (subclasse de `AiError`, mesma mensagem) com `failures: [{ vendor, kind }]` — `kind` = caso do vendor-failure ou `format` (resposta fora do formato) ou `other` (outro erro da IA). Vale para `text`, `json`/`vision`, `jsonWithEngine`, `image` e `video`. Frases da chave própria (qualquer rota que use a chave):
401/403 ou 400 de chave inválida (`API_KEY_INVALID`, "API key not valid", "Incorrect API key") → "A chave do ChatGPT (OpenAI) foi recusada. Cole uma chave
nova em Integrações." · falta de saldo DEFINITIVA (todo **402**; ou 429/403/400 cujo corpo prova saldo — `isCreditExhausted` em `ai/vendor-failure.ts`:
`insufficient_quota`, "prepayment credits are depleted", "credit", billing desligado; "billing" sozinho NÃO conta, porque o 429 por minuto do Google e o da
OpenAI também falam de billing) → "Sua conta OpenAI está sem créditos ou no limite de uso. Adicione créditos na OpenAI ou cadastre a chave do Gemini em
Integrações." · cota DIÁRIA (429 com `PerDay`/"per day"/RPD e sem marca de minuto — `isDailyLimit`; no Google e na OpenAI ela é **por modelo**) → "O ChatGPT
(OpenAI) chegou ao limite de uso de hoje. Volta sozinho amanhã, ou antes se você colocar créditos." (trecho: "o ChatGPT (OpenAI) chegou ao limite de uso de
hoje"; pausa a programação do Instagram como antes — `isCreditFailure` reconhece "limite de uso de hoje"); no vídeo, a cota de hoje de um Veo segue para o
modelo de reserva (`VEO_FALLBACK_MODEL`, cota própria) e só a falta de saldo definitiva para o laço · 429 sem prova de saldo (limite por minuto: `rate_limit_exceeded`, `PerMinute`, "rate-limits"; **na dúvida
NÃO é saldo**) → "O ChatGPT (OpenAI) recebeu pedidos demais agora. Tente de novo em alguns minutos." (trecho na frase das duas: "o ChatGPT (OpenAI)
recebeu pedidos demais agora"; não pausa a programação do Instagram, que tenta de novo em 5 min) · 404 ou 400 de modelo → "O modelo M não está disponível na chave do ChatGPT (OpenAI). Confira o acesso da chave em Integrações." · outro 4xx →
"A OpenAI recusou o pedido (erro N)." · 5xx/rede → "A OpenAI não respondeu agora. Tente de novo em alguns minutos."
(Gemini: "A chave do Gemini (Google) foi recusada…", "Sua conta do Gemini (Google) está sem créditos ou no limite de uso. Adicione créditos no Google ou
cadastre a chave do ChatGPT (OpenAI) em Integrações.", "O Gemini (Google) recebeu pedidos demais agora. Tente de novo em alguns minutos.", "O Gemini (Google) não respondeu agora…"). Na cadeia automática de criativos, sem gateway o provedor "Créditos de IA do app" não entra no fim.

**Aviso de créditos — tabela `ai_credit_alerts` (04/11/2026).** Uma linha por (empresa DONA da chave, provedor): `workspace_id`, `vendor` (`openai`\|`gemini`),
`reason` (`no_credit` = falta de saldo definitiva · `daily_limit` = cota de hoje do modelo de texto), `message` (a frase do caso), `first_at` (1ª falha),
`last_at` (a mais recente), `updated_at`. Dona = a empresa onde a chave está guardada (a própria, se ela tem a chave daquele provedor; senão a de
`ai_inherit_from`) — `AiKeysService.resolve`. Toda chamada com chave própria passa por `ownKey` com um escopo: **texto** (`text`, `json`/`vision`,
`jsonWithEngine`, teste da chave) e **mídia** (`image`, `video`/`videoStatus`). Falta de saldo grava em qualquer escopo; cota de hoje grava só no texto (a de
imagem/vídeo é do modelo, não da chave — senão a faixa piscaria com o próximo texto que dá certo). Sucesso de texto apaga a linha; sucesso de mídia apaga só
`no_credit`. Mantém `first_at`. Gravação best-effort (`AiCreditAlertsService`): erro de banco só vai para o log (sem a chave) e nunca derruba a chamada de IA.
Caminho feliz sem banco: cache em memória "sem aviso" por (escopo, empresa que chamou, provedor, impressão sha256 da chave), invalidado por toda gravação de
aviso da mesma chave (de qualquer empresa que a use) e protegido por versão contra sucesso que termina depois de uma falha mais nova; vale porque a API roda em
UMA instância. O botão "Testar" (§27) também grava (sem saldo/limite de hoje) ou apaga (ok); salvar ou remover a chave apaga a linha daquela empresa/provedor.
Leitura: §30.

- `text(ws, { prompt, system?, model? })`, `json(ws, { prompt, schema, name, images?, model? })` (JSON estrito; o gateway usa `json_schema` strict
  em `chat/completions`; sempre passa pelo parser tolerante `{…}`), `vision(...)` = `json` com imagens. A chave OpenAI própria também aceita imagens
  (chat completions em modo `json_object`, imagens como `image_url` em data URI; antes era pulada com imagens).
- `image(ws, { prompt, aspectRatio, referenceImages?, vendor: 'openai'|'gemini', strict?, appOnly? })` → `{ bytes, mime, ext, cost, note }`. Com fotos de referência o gateway (ChatGPT **e** Gemini) usa `/images/edits` (multipart `image[]`; sem `quality` no Gemini); `400\|404\|415\|422` na edição → gera só com o texto e devolve `note "Gateway sem suporte a referência; gerado sem foto da marca."` (vai para o log de geração).
- `video(ws, { prompt, aspectRatio, referenceImages?, maxWaitMs?, audio? })` → `{ status:'ready', bytes… }` ou `{ status:'pending', jobId }`; `videoStatus(ws, jobId)` para o cron. Veo com `durationSeconds: 8`, `generateAudio: audio !== false` e a 1ª referência como `instances[0].image` (primeiro quadro). Chave própria do Gemini: `AI_MODEL_VIDEO` (padrão `veo-3.1-fast-generate-preview`) e, sem acesso, `veo-3.0-fast-generate-preview`; modelo que recusa o flag de áudio (400/422) recebe o pedido sem ele. Higgsfield (`kling2_6`, 10 s): `sound: audio !== false`.
- `AiKeysService`: `get/set/test(vendor, key)`. Erros: `AiError` (HTTP 502, `AI_ERROR`; `AI_NOT_CONFIGURED` = "Nenhuma IA disponível: cadastre a chave do ChatGPT (OpenAI) ou do Gemini em Integrações." — antes de 27/10/2026 era "IA do app não configurada.") com as mensagens do protótipo.
- **Gateway** = API compatível com OpenAI em `AI_GATEWAY_URL` (base com `/v1`): `/chat/completions`, `/images/generations`, `/images/edits`, `/videos`.
- **Mapa de modelos** (`AI_MODEL_*`): `openai/gpt-6-astra`→`AI_MODEL_TEXT`, `openai/gpt-image-2.5-sunburst`→`AI_MODEL_IMAGE_OPENAI`,
  `google/gemini-3.1-flash-image`→`AI_MODEL_IMAGE_GEMINI`, `google/veo-3.1-fast`→`AI_MODEL_VIDEO`, `google/gemini-3.1-flash`→`AI_MODEL_GEMINI_FLASH`,
  `google/gemini-3.1-pro`→`AI_MODEL_GEMINI_PRO`; id desconhecido passa como está. O valor gravado em `crm_sdr_agents.model` continua sendo o id do protótipo.
- **Imagem Gemini** (16/11/2026): o `gemini-2.5-flash-image` é o modelo legado da série (o Google desliga em 15/03/2027). Padrão `AI_MODEL_IMAGE_GEMINI=gemini-nano-banana-2.1`; se ele falhar por motivo do MODELO, a geração com chave própria tenta `AI_MODEL_IMAGE_GEMINI_FALLBACK=gemini-2.5-flash-image` (mesma regra `canTryOtherImageModel` da OpenAI; mesmo corpo `generateContent` + `generationConfig.imageConfig.aspectRatio`). Resposta 200 do principal sem imagem, ou com imagem em formato que o sistema não abre (só PNG e JPEG), também vai para a reserva; recusa de conteúdo (`promptFeedback.blockReason` ou `finishReason` de segurança) não. O diagnóstico aceita qualquer um dos dois.
- **Imagem OpenAI** (05/11/2026): `gpt-image-1` foi desligado pela OpenAI em 23/10/2026. Padrão `AI_MODEL_IMAGE_OPENAI=gpt-image-2.5-sunburst`; se ele falhar por motivo do MODELO (indisponível, 403 que cita modelo/verificação, cota do dia, parâmetro recusado, 5xx), a geração tenta `AI_MODEL_IMAGE_OPENAI_FALLBACK=gpt-image-2.5-flare` (chave própria e gateway). Chave recusada, falta de saldo, limite por minuto e recusa de conteúdo NÃO tentam a alternativa (`canTryOtherImageModel`, `vendor-failure.ts`). O diagnóstico aceita qualquer um dos dois.

## 7. Agendador (interno)

`SchedulerService.register({ name, cron (UTC), heartbeat?, handler })`; só liga com `SCHEDULER_ENABLED=true` (UMA instância). Cada execução grava
`cron_heartbeats(name, last_run_at, last_status, last_detail)` e não se sobrepõe a si mesma. `JOB_SCHEDULES` (`modules/scheduler/job-schedules.ts`) é a
fonte única de nome/cron/heartbeat; os módulos só acrescentam o `handler`. O teste `scheduler/__tests__/job-list.spec.ts` trava a lista inteira.

**Agenda (UTC; BRT = UTC−3)** — os 10 jobs do pg_cron do protótipo (db.md §6) + 2 extras do port:

| job | cron (UTC) | heartbeat | módulo que registra | rota HTTP equivalente |
|---|---|---|---|---|
| `crm-cadences-5min` | `*/5 * * * *` | `crm-cadences` | `crm-channels` (`CrmCronService`) | `POST /api/public/cron/crm-cadences` |
| `instagram-queue-5min` | `*/5 * * * *` | `instagram-queue` | `instagram` (`InstagramCronService`) | `POST /api/public/cron/instagram` `{task:"queue"}` |
| `instagram-media-5min` | `*/5 * * * *` | `instagram-media` | `instagram` | idem `{task:"media"}` |
| `instagram-metrics-5min` | `*/5 * * * *` | `instagram-metrics` | `instagram` | idem `{task:"metrics"}` |
| `instagram-autopilot-weekly` | `0 21 * * 0` (dom 18:00 BRT) | `instagram-weekly` | `instagram` | idem `{task:"weekly"}` |
| `instagram-optimizer-monday` | `0 12 * * 1` (seg 09:00 BRT) | `instagram-optimize` | `instagram` | idem `{task:"optimize"}` |
| `instagram-account-daily` | `25 10 * * *` | `instagram-account` | `instagram` | idem `{task:"account"}` |
| `ads-insights-3h` | `17 */3 * * *` | `ads-sync` | `ads` (`AdsCronService`) | `POST /api/public/cron/ads` `{task:"sync"}` |
| `ads-rules-daily` | `40 12 * * *` | `ads-rules` | `ads` | idem `{task:"rules"}` |
| `crm-daily` | `10 9 * * *` (06:10 BRT) | `crm-daily` | `crm-channels` | `POST /api/public/cron/crm-daily` |
| `creative-poll-5min` *(extra)* | `*/5 * * * *` | `creative` | `creative` (`CreativePollJob`) | — (sem rota) |
| `exports-cleanup-hourly` *(extra)* | `47 * * * *` | `exports_cleanup` | `integrations` (`ExportsCleanupService`) | — (sem rota) |

O "o que falta configurar" (`setup`) confere a frescura dos heartbeats `crm-cadences` ≤ 20 min, `instagram-queue` ≤ 20 min, `ads-sync` ≤ 4 h e
`crm-daily` ≤ 26 h; esses nomes são exatamente os gravados pelos jobs acima (e pelas rotas HTTP).

**Sem agendamento duplo.** Há UMA forma de agendar por implantação: ou o agendador em processo (`SCHEDULER_ENABLED=true`, recomendado em produção, uma
instância) **ou** um cron externo chamando as rotas `/api/public/cron/*` com `SCHEDULER_ENABLED=false`. As rotas HTTP não substituem nem repetem os
jobs: servem a esse cron externo e a disparos manuais (smoke/browser-check). Ligar os dois ao mesmo tempo não duplica o trabalho na mesma instância: as rotas HTTP passam pela mesma trava por job dos ticks (`SchedulerService.runExclusive`) e, se o job já está rodando, respondem 200 `{ "skipped": "em execução" }`. Em várias instâncias a trava é só do processo, então continue com UMA forma de agendar. As regras automáticas de anúncios reservam a ação (linha `source='rule'`, com advisory lock por campanha) antes de chamar a Meta, então rodadas sobrepostas não escalam a verba duas vezes.

## 8. Padrões do CRM (interno)

`CrmDefaultsService.ensure(workspaceId)` — chamar no início de TODA leitura de CRM. Cria, uma vez e de forma idempotente (advisory lock por workspace;
`crm_settings` é o marcador), o que a migração do protótipo só inseriu para workspaces já existentes: funil "Funil Padrão" (`is_default`) com 8 etapas
(Novo Lead 1h · Contato Iniciado (SDR IA) 4h · Qualificado 24h · Reunião Agendada 48h · Reunião Realizada 48h · Proposta 72h · Ganho 72h `is_won` · Perdido 72h `is_lost`),
5 motivos de perda, 4 tags e `crm_settings(distribution='round_robin')`. Não cria leads/tarefas de demonstração.

## 9. Saúde

`GET /health` **(pública)** → `{ status: "ok", time }` (faz `SELECT 1`).

## 10. Marcas (Brand Kit) — `/v1/workspaces/:workspaceId/brands`

Telas `/brands` e `/brands/$id`. GET = `read`; POST/PATCH/DELETE = `write` (viewer só lê). Todo `:brandId`/`:id` é conferido contra o workspace da URL
(marca/filho de outro workspace → `404`). Estáticas antes das `:id`. Atividade gravada no servidor (`activity_logs`): `brand.created {name}`,
`brand.updated {brand_id}` (não grava quando só `visual_style` muda, como o protótipo), `brand.deleted {name}`.

| rota | corpo | resposta |
|---|---|---|
| `GET /brands` | — | `brands[]` por `created_at`, cada uma com `campaigns: [{count}]` e `products: [{count}]` (embeds do PostgREST) |
| `POST /brands` | `{ name, segment? }` (`name` não vazio, ≤ 200) | `201` linha de `brands`; atividade `brand.created` |
| `GET /brands/:brandId` | — | linha de `brands`; `404 "Marca não encontrada."` |
| `PATCH /brands/:brandId` | qualquer de `name, website, segment, region, description, differentials, target_audience, competitors, tone_of_voice, past_campaigns, primary_color, secondary_color, typography, logo_url` (strings), `style_library_enabled` (bool), `style_library_segment` (ramo do catálogo `style-refs/selection-catalog.ts` — `equipe_vagas`, `acai_sorvete`, `comida_hamburguer`, `comida_churrasco`, `bebida_bar`, `ambiente` — ou `none`; outro id (ex.: `beleza`) → `400`; `null` volta ao automático; `style_library_enabled: null` → `400`), `preferred_words[]`, `banned_words[]`, `visual_style` (objeto jsonb ≤ 50 000 caracteres) | linha de `brands` (traz `style_library_enabled` e `style_library_segment`). Quando o corpo traz `segment`, `style_library_enabled` ou `style_library_segment` (valor diferente de `undefined`), o MESMO `update` grava `style_library_checked_at = null` e, depois dele, a Seleção da marca entra na fila de reconciliação (§28) **em segundo plano**: o `PATCH` nunca espera nem falha por causa dela (erro vai para o log). `name` em branco → `400 "Informe o nome da marca."`; campo desconhecido → `400 VALIDATION_ERROR` |
| `DELETE /brands/:brandId` | — | `204`; o cascade (campanhas, produtos, criativos…) vem das FKs |
| `GET /brands/:brandId/products` | — | `products[]` por `created_at` |
| `POST /brands/:brandId/products` | `{ name, description?, price?, margin_percent? }` (números; padrão 0) | `201` linha |
| `PATCH /brands/:brandId/products/:id` | `{ name?, description?, price?, margin_percent? }` | linha |
| `DELETE /brands/:brandId/products/:id` | — | `204` |
| `GET\|POST /brands/:brandId/personas`, `PATCH\|DELETE …/personas/:id` | `{ name, age_range?, location?, interests?, pains?, desires?, segment_type? }` (`segment_type` padrão do banco `B2C`) | linha / `204` |
| `GET /brands/:brandId/learnings` | — | `brand_learnings[]` por `score` desc (somente leitura) |
| `GET /brands/:brandId/assets` | — | `brand_assets[]` por `created_at` |
| `POST /brands/:brandId/assets` | `{ kind: logo\|identity\|reference\|font\|photo, name, storage_path, tag?: produto\|ambiente\|equipe }` | `201` linha de `brand_assets`. **Fluxo de envio**: o navegador manda o arquivo para `POST /v1/workspaces/:ws/files?kind=brands` (§4) e registra aqui a `key` devolvida como `storage_path`. A API exige chave `brands/<workspaceId>/…` existente (senão `400 "Chave de arquivo inválida."`) e **gera a `url`** (assinada de 5 anos, mesma forma do protótipo); a `url` NÃO é aceita do cliente (`400 VALIDATION_ERROR`). `tag` só vale para `reference`. `kind=logo` também grava `brands.logo_url` (o protótipo fazia um 2º `update`) |
| `DELETE /brands/:brandId/assets/:id` | — | `204` (só a linha; o arquivo em disco fica) |

### 10.1 `POST /v1/creative/generate-brand-guide` (server fn `generateBrandGuide`)
Corpo `{ brandId }` → `200 { guide, referencias: string[] }`. A IA (`AiService.vision`, schema estrito `brand_guide`) olha até 6 fotos de referência da marca
(`kind` `reference`|`photo`, sem PDF/SVG, produto primeiro, lidas do disco pela `storage_path`) e sugere `estilo_fotografico, iluminacao, paleta_hex[], ambientes[],
elementos_obrigatorios[], elementos_proibidos[], fonte_titulo, fonte_corpo`. Acesso: precisa de `write` no workspace da marca (gasta crédito de IA; a tela esconde o botão do viewer);
marca inexistente **ou de workspace do qual o usuário não é membro** → `404 "Marca não encontrada."`; sem foto → `400 "Envie ao menos uma foto da sua marca (produto, ambiente ou equipe)."`;
IA não configurada/falha → `502 AI_NOT_CONFIGURED`/`AI_ERROR`. Diferença: as fotos vão como estão (≤ 8 MB cada; o protótipo reduzia para 1024 px com Jimp).

## 11. Visão geral — `GET /v1/workspaces/:workspaceId/overview` (read)

As cinco leituras diretas da tela `/overview`, devolvidas juntas (rotas por tabela ficam para as tarefas de campanhas/insights):
`{ performance_daily: [...] (todas as linhas com source ≠ 'demo'), campaigns: [...], campaign_costs: [{ amount }], ai_recommendations: [...] (status 'pending', ordem por severity asc), creatives: [{ id, title }] }`.
KPIs/agrupamentos continuam no navegador (`lib/metrics.ts`).

## 12. Setup — `POST /v1/setup/status` (server fn `setupStatus`)
Corpo `{ workspaceId }` (uuid; senão `400`), qualquer membro (`read`) → `{ items: SetupItem[] }`, `SetupItem = { key, group: "Começo"|"Conexões"|"CRM"|"Agendadores", label, status: "ok"|"pending"|"error"|"optional", detail, link, required }`.
Mesmos itens, textos e regras do protótipo. Chama `CrmDefaultsService.ensure` antes (as etapas do funil nascem na 1ª leitura). Diferenças: "IA do app" testa `AI_GATEWAY_URL` + `AI_GATEWAY_API_KEY`
(era `LOVABLE_API_KEY`) e é opcional: sem gateway e com chave própria OpenAI/Gemini → `optional` (não obrigatório) "Tudo certo: as IAs funcionam com as chaves da sua empresa (OpenAI/Gemini)."; sem gateway e sem chave → `error`
"Nenhuma IA disponível: cadastre a chave do ChatGPT (OpenAI) ou do Gemini em Integrações." e "Contas de IA próprias" vira passo obrigatório (`pending`); IA PARADA (§30 `ai.level = 'stopped'`) → "IA do app" vira `error` (obrigatório) com
"Sua IA está sem créditos: o ChatGPT (OpenAI) e o Gemini (Google) recusaram os pedidos por falta de saldo. Coloque créditos e clique em Testar em Integrações." (só os
provedores afetados; um sem saldo e outro no limite de hoje → "…o ChatGPT (OpenAI) recusou os pedidos por falta de saldo e o Gemini (Google) chegou ao limite de uso de
hoje…"; só limite de hoje → "A IA parou até amanhã: o Gemini (Google) chegou ao limite de uso de hoje. Volta sozinha amanhã, ou antes se você colocar créditos e clicar
em Testar em Integrações."; com herança acrescenta "A IA desta empresa vem da {nome}.") e "Contas de IA próprias" lista "Sem créditos: …" / "No limite de uso de hoje: …"
no detalhe (`error` quando parada); os agendadores usam `cron_heartbeats` (`SCHEDULER_ENABLED=true`). As sondas de Meta/Google/TikTok/Canva/Higgsfield leem o cofre/tabelas com as mesmas chaves do protótipo
(`META_*`, `GOOGLE_ADS_*`, `TIKTOK_*`, `CANVA_TOKENS`, `mcp_connections`), sem chamar os provedores.

## 13. Agência — `POST /v1/agency/*` (sem workspace na URL)
| rota | corpo | resposta / erros |
|---|---|---|
| `POST /v1/agency/overview` | `{}` | `{ workspaces: [{ id, name, role, inheritFrom, spend, adLeads, cpl, roas, activeCampaigns, crmLeads7d, postsWeek, pending }] }` das empresas em que o usuário é membro (qualquer papel), mais antiga primeiro. Gasto/leads/receita dos últimos 30 dias (`source ≠ 'demo'`, data de Brasília); leads CRM e posts em 7 dias; `pending` = `approval_requests` pendentes + `ig_posts` `pending_approval`; `cpl`/`roas` = `null` sem leads/gasto |
| `POST /v1/agency/set-ai-inheritance` | `{ workspaceId, sourceId: uuid\|null }` | `{ ok: true }`. **Segurança (Task 0): o chamador precisa ser owner\|admin da empresa E da origem** — senão qualquer um herdaria as chaves BYO de IA de outro cliente. `403 "Só o dono ou um administrador altera esta empresa."` (empresa) · `403 "Você precisa ser dono ou administrador da empresa de origem."` (origem) · `400 "Escolha outra empresa como origem."` (origem = empresa). Anti-corrente: a origem passa a não herdar de ninguém (mesma transação). `sourceId` é obrigatório (`null` explícito limpa) |
| `POST /v1/agency/apply-ai-inheritance-to-all` | `{ sourceId }` | `{ updated: n }`: aplica a origem às OUTRAS empresas em que o usuário é owner\|admin (a origem fica sem herança). Origem que ele não administra → `403 "Você precisa ser dono ou administrador da empresa de origem."` |

## 14. Configurações e auditoria
A tela `/settings` usa rotas do §3: `GET /v1/workspaces/:id/members` (membros + perfis), `GET /v1/profiles/me`, `GET /v1/workspaces/:id`, `PATCH /v1/workspaces/:id` (manage) e `PATCH /v1/profiles/me`.
`PATCH /v1/workspaces/:id` agora grava `activity_logs` `workspace.updated {name}` (o protótipo gravava no navegador). `ActivityService.log(workspaceId, actorId, action, entityType, metadata)`
(módulo global `modules/activity`) é o ponto único de auditoria para as próximas tarefas: mesmas strings de `action`, falha de auditoria nunca derruba a operação.


## 15. Campanhas — `/v1/workspaces/:workspaceId/campaigns`

Telas `/campaigns`, `/campaigns/new`, `/campaigns/$id`. GET = `read`; POST = `write` (viewer só lê). Toda id é conferida contra o workspace da URL
(campanha/marca de outro workspace → `404`). Estáticas (`performance`) antes das `:id`.

| rota | corpo | resposta |
|---|---|---|
| `GET /campaigns` | — | `campaigns[]` por `created_at` desc, cada uma com `brands: { name }` (embed `brands(name)`) e `pilot_summary` (§29: `{ status, current_step, first_block_code, counts:{done,total}, plan_ready }` da execução mais recente do piloto, ou `null`) |
| `GET /campaigns/performance` | — | `performance_daily[]` do workspace com `source ≠ 'demo'` (KPIs por campanha da lista, calculados no navegador) |
| `POST /campaigns` | `{ brand_id, name, objective, offer_product?, offer_price?, offer_promise?, landing_url?, start_date?, end_date?, audience{}, budget_total?, budget_daily?, goal_leads?, goal_sales?, avg_ticket?, margin_percent?, max_cac?, formats[], intake_text?, offer_terms?, geo_targets? }` (números/datas aceitam `null`; datas `YYYY-MM-DD`; `intake_text` ≤ 4000 = as palavras do dono no "Conte o que você quer"; `offer_terms` = `{ what (1–200), valid_until: YYYY-MM-DD, new_only }` — sem `what` → `400 "Diga o que é grátis ou oferecido."`, data inválida → `400 "Informe até quando a oferta vale."`; os dois vão ao prompt do estrategista como `PEDIDO ORIGINAL DO DONO` e `CONDIÇÕES DA OFERTA (obrigatório)`, e a copy recebe a mesma restrição quando o brief traz `offer_terms`) | `201` linha de `campaigns`. **`status` NÃO é aceito** (`400 VALIDATION_ERROR`): nasce sempre `draft`. Marca de outro workspace → `404 "Marca não encontrada."`; nome em branco → `400 "Informe o nome da campanha."`. Atividade `campaign.created {campaign_id, name}` |
| `POST /campaigns/intake` | `{ brand_id, text (≤ 4000) }` | **Fatia 1 (29/10)**, só empresas em `CAMPAIGN_INTAKE_WORKSPACE_IDS` (fora → `404 "Não encontrado."`); `write` (gasta IA). `200 { summary, days, draft: { name, objective, offer_product, offer_promise, landing_url, start_date, end_date, audience{persona,idade,localizacao,interesses,tipo}, budget_daily, budget_total, goal_leads, formats[], intake_text }, missing: [{ field: 'budget_daily'\|'landing_url'\|'offer_terms', question, suggestion }], assumptions: [{ field, text }] }`. **Nada é gravado** (o "Criar" usa `POST /campaigns`). A IA lê o texto (schema estrito `campaign_intake`); o servidor decide: datas por `todaySp()` (30 dias = hoje..hoje+29; sem período → 30 dias com suposição; teto 180 dias), verba só se o valor em reais estiver escrito ("R$ 30", "30 reais"; só o total → dia = total ÷ dias com a conta na suposição), link só se houver URL no texto. `missing` ≤ 3 nesta ordem: "Quanto gastar por dia no anúncio?" → "Para onde vai quem se interessar?" (`suggestion` = último `landing_url` da empresa) → "O que exatamente é grátis ou oferecido, e até quando?" (só com promessa). Texto vazio → `400 "Conte em uma ou duas frases o que você quer."`; marca de outra empresa → `404 "Marca não encontrada."` |
| `GET /campaigns/:id` | — | linha de `campaigns` + `brands: {…marca inteira}` (`brands(*)`); `404 "Campanha não encontrada."` |
| `GET /campaigns/:id/detail` | — | as seis leituras de `["campaign", id]`: `{ campaign (com brands(*)), strategy (última versão ou null), copy (última versão ou null), creatives[] (created_at desc), perf[] (source ≠ 'demo'), costs[], instagram: { linked, pending_posts } }` (`instagram`: há plano/programação do Instagram ligado à campanha e quantos posts dele ainda não saíram — o diálogo "Encerrar campanha" cita só o que existe) |
| `PATCH /campaigns/:id/budget` | `{ budget_daily, budget_total? }` (reais) | `200` linha de `campaigns`. `budget_daily ≤ 0` → `400 "Informe um valor por dia maior que zero."`; `budget_total < budget_daily` → `400 "O teto do mês não pode ser menor que a verba de um dia."`; `budget_total` ausente = fica o de antes; `null` limpa. Só antes da Meta (`draft`/`pending_approval`/`approved` e sem `meta_campaign_id`) — exceção: verba VAZIA de campanha já na Meta pode ser preenchida (Google/TikTok precisam) —, senão `400 "A campanha já foi publicada: mude direto na Meta."`. Fora de `draft`, só owner\|admin: `403 "Depois do pedido de aprovação, só o dono ou um administrador muda verba e cidade."`. Atividade `campaign.budget_updated {campaign_id, from{daily,total}, to{daily,total}}` (Fatia 0, 29/10) |
| `PATCH /campaigns/:id/geo-targets` | `{ geo_targets: [{ type: 'city', name, uf, meta_key, radius_km }] }` (1–10) | **Fatia 2 (29/10)**. `200` linha de `campaigns` com `geo_targets` (UF maiúscula) e `audience.localizacao` legível ("Jundiaí, SP; Campinas, SP") juntos. `radius_km` `null` = só a cidade, senão 17–80 (`400 "A Meta aceita de 17 a 80 km em volta de uma cidade."`); `meta_key` só dígitos (`400 "Cidade inválida. Escolha de novo na lista."`); vazio → `400 "Escolha pelo menos uma cidade."`; > 10 → `400 "No máximo 10 cidades por campanha."`. Mesma janela e papel da verba. Atividade `campaign.geo_updated {campaign_id, to}`. No publicar: com `geo_targets`, só eles valem (chave vai direto; sem chave resolve por nome+UF; não achou → `400 GEO_UNRESOLVED "A Meta não achou a cidade \"X\". Escolha de novo na região da campanha."`); sem eles, o texto de `audience.localizacao` (Fatia 0). O estrategista recebe `regiao` ("Jundiaí – SP (+20 km)") |
| `PATCH /campaigns/:id/location` | `{ location }` (≤ 200) | `200` linha de `campaigns` com `audience.localizacao` = texto (trim), resto do `audience` igual, e `geo_targets` = `[]` (texto livre volta ao caminho da Fatia 0). Vazio → `400 "Informe a cidade (ex.: Jundiaí, SP)."`; mesma janela e mesmo papel da verba (sem a exceção). Atividade `campaign.location_updated {campaign_id, from, to}` |
| `POST /campaigns/:id/copies` | `{ content }` (objeto `CopyContent`, ≤ 50 000 caracteres) | `201` linha de `copies`; `status` = `draft`, `version` = anterior + 1 (calculada no servidor; `version` no corpo → `400`). Atividade `campaign.copy_generated {campaign_id}` (também para a copy do wizard) |
| `POST /campaigns/:id/request-approval` | `{}` | `201` linha de `approval_requests`. Só de `draft` (`400 "Só campanhas em rascunho podem solicitar aprovação."`). Numa transação: cria o pedido (`entity_type 'campaign'`, `title` `Publicar campanha "X" na Meta`, `summary` `Verba diária de R$…, N criativo(s), objetivo …`, `requested_by` = usuário) e leva a campanha a `pending_approval`. Atividade `campaign.approval_requested {campaign_id}` |
| `POST /campaigns/:id/end` | `{}` | **owner\|admin** (`manage`; viewer/marketing `403 "Seu perfil não tem permissão para esta ação."`; campanha de outra empresa/malformada `404 "Campanha não encontrada."`). `200 { ok: true, status: 'finished', alreadyEnded, channels: [{ channel: 'meta'\|'google'\|'tiktok'\|'instagram', ok, message }], instagram: { cancelledPosts, cancelledJobs, publishingNow } }`. (0) `campaigns.status = 'finished'` ("Encerrada") PRIMEIRO — um "Ativar" que chegue depois é recusado. (1) Pausa em cada canal publicado — Meta (campanha + conjuntos + anúncios conhecidos, `meta_delivery_status=PAUSED`), Google (`google_status=PAUSED`), TikTok (`tiktok_status=DISABLE`); cada canal isolado (falha num não impede os outros; a coluna só muda quando o canal confirma; `message` "Anúncios pausados na Meta." / "no Google Ads" / "no TikTok Ads" ou "Não foi possível pausar na Meta: <motivo>"). (2) Instagram (`IgCampaignService.cancelForCampaign`, numa transação): programações com `ig_auto_runs.campaign_id` (e as semanas recorrentes) → `cancelled` sem recorrência; planos com `ig_content_plans.campaign_id` (gravado por "Criar plano no Instagram") ativos → `paused`; posts dessas programações e dos planos ligados (do plano, só os sem programação ou das programações desta campanha) que não estão `published`/`publishing`/`cancelled` → `cancelled` e os `publishing_jobs` `pending` deles → `cancelled`; publicados ficam; evento `guardrail` por plano "Campanha encerrada: N posts retirados da fila."; `message` "3 posts agendados do Instagram foram cancelados." / "1 post agendado do Instagram foi cancelado." (+ " 1 post já estava sendo publicado e vai sair normalmente."). (3) `ai_recommendations` pendentes da campanha → `dismissed`; `approval_requests` pendentes → `cancelled` (`decided_by` = quem encerrou). (4) Atividade `campaign.ended {campaign_id, already_ended, channels[{channel,ok}], ig_posts_cancelled}`. Idempotente: repetir repete as pausas (é o "Pausar os canais de novo" da tela) e devolve `alreadyEnded: true`. Campanha `finished` → `400 "Campanha encerrada."` em `meta-ads-publish`, `meta-ads-set-status` ACTIVE, `create-external-campaign`, `set-external-campaign-status` ativar, `create-ig-plan-from-strategy` e `apply-recommendation` que não seja `pause_ad` (pausar continua possível). Ativar que corre junto com o encerrar: a gravação é condicional (`status ≠ finished`); se perder, pausa de novo no canal e devolve `400 "Campanha encerrada."` (se a nova pausa falhar, a coluna fica ativa para a tela oferecer a nova pausa). Decidir um pedido de aprovação antigo não a reabre; as regras automáticas só pausam (nunca aumentam verba) e a geração de recomendações a ignora. Na fila do Instagram, post que falha com a programação cancelada ou a campanha encerrada é cancelado (não volta à agenda) |

**Gatilhos de papel (db.md §4) viraram guardas de serviço** (`CampaignGuardsService`, exportado por `CampaignsModule` para as próximas tarefas): campanha virar `approved|active` (vindo de outro estado) e decidir um pedido = owner|admin
(`403 "Só o dono ou um administrador da empresa pode aprovar a campanha."` / `"…pode decidir aprovações."`); `meta_delivery_status` virar `ACTIVE` = owner|admin
(`403 "Só o dono ou um administrador pode ativar a veiculação (gastar verba)."`). Alternar `approved`↔`active` e `PAUSED` são livres. **A tarefa de Meta Ads deve chamar `assertCanSetCampaignStatus`/`assertCanSetDelivery`**
antes de gravar esses campos e registrar a atividade `campaign.published {campaign_id, mode:'live'}` (o navegador não grava mais auditoria).

## 16. Estrategista e Copy Engine — `POST /v1/ai/*`, `POST /v1/copy-ai/*`

Server fns portadas (corpo = o `data` do protótipo). IA só via `AiService` (chave OpenAI do workspace → chave Gemini → gateway do app; schema estrito).

| rota | corpo | resposta / erros |
|---|---|---|
| `POST /v1/ai/generate-campaign-strategy` | `{ campaignId }` | `200 { version, content: FullStrategy }`. Precisa de `write` na empresa da campanha (viewer `403`; campanha de empresa alheia/malformada `404 "Campanha não encontrada."`). Lê campanha+marca, 4 personas, 6 produtos, 10 aprendizados (por `score`) e os resultados de campanhas anteriores da marca (`source ≠ 'demo'`), monta o prompt do protótipo (schema `campaign_strategy`), valida `big_idea` e ≥ 1 ângulo (`502 "A IA não devolveu uma estratégia completa. Tente de novo."`), grava `campaign_strategies {status 'draft', version = max+1}` (a versão é calculada DEPOIS da geração) e a atividade `campaign.strategy_generated {campaign_id, version}`. IA não configurada/falha → `502 AI_NOT_CONFIGURED`/`AI_ERROR` |
| `POST /v1/ai/approve-campaign-strategy` | `{ strategyId }` | `200 { ok: true }`. `write`; as versões `approved` da campanha viram `superseded` e esta vira `approved` (transação). `404 "Estratégia não encontrada."` (inclui empresa alheia). Atividade `campaign.strategy_approved {campaign_id, version}` |
| `POST /v1/ai/create-ig-plan-from-strategy` | `{ campaignId }` | `200 { planId }`: cria `ig_content_plans` em rascunho (`requires_approval true`, `auto_publish false`) a partir da estratégia em vigor (aprovada mais recente, senão a última), com `campaign_id` = a campanha (encerrar a campanha cancela os posts deste plano). `400 "Campanha encerrada."` / `400 "Gere a estratégia da campanha primeiro."` / `400 "Esta versão da estratégia não tem plano do Instagram. Regere a estratégia."` |
| `POST /v1/copy-ai/generate-copy-with-ai` | `{ workspaceId, engine?: 'auto'\|'chatgpt'\|'gemini', brand{}, brief{}, seed?, campaignId?, angle? }` | `200 { content: CopyContent, engine }` com `engine` ∈ `"Sua conta OpenAI"` \| `"Sua conta Gemini"` \| `"IA do app"` \| `"IA do app (sua chave falhou)"`. Precisa de `write` (gasta crédito; o protótipo permitia qualquer membro) — não-membro `403 "Você não tem acesso a esta empresa."`. A estratégia aprovada da campanha (só dentro do workspace) entra no prompt (`big_idea`, `mensagem_principal`, ângulo/ângulos, 4 objeções, direção visual, CTA, vídeo). Briefing + marca ≤ 30 000 caracteres. Erros: `502 "A IA não devolveu a copy no formato esperado."`, `"Créditos de IA esgotados. Conecte sua própria chave em Integrações."`, `"Muitas solicitações agora. Tente em instantes."`, `"Nenhuma IA disponível: cadastre a chave do ChatGPT (OpenAI) ou do Gemini em Integrações."` |

`AiService.jsonWithEngine(ws, { prompt, schema, name, engine })` (novo) serve ao Copy Engine: prompt sem o sufixo "Devolva SOMENTE JSON…", motor escolhido e rótulo de quem respondeu.

## 17. Aprovações — `/v1/workspaces/:workspaceId/{approvals,activity-logs}`, `POST /v1/approvals/*`

| rota | nível | resposta |
|---|---|---|
| `GET /v1/workspaces/:ws/approvals` | read | `approval_requests[]` por `created_at` desc, com `campaigns: { name } \| null` |
| `GET /v1/workspaces/:ws/activity-logs?limit=` | read | `activity_logs[]` por `created_at` desc (`limit` 30 por padrão, 1–200) — o "Audit log" da tela |
| `POST /v1/approvals/decide-approval` `{ approvalId, decision: 'approved'\|'rejected' }` | manage (do workspace do pedido) | `200 { ok: true }`. `404 "Pedido de aprovação não encontrado."` (inclui empresa alheia, sem vazar); `409 "Este pedido já foi decidido."` (também em corrida: o UPDATE é guardado por `status = pending`); `403 "Só o dono ou um administrador da empresa pode aprovar ou rejeitar."` (marketing/viewer). Numa transação: pedido → `decided_*`; `entity_type 'campaign'` → campanha `approved` (rejeitar = `draft`); `'creative'` → criativo recebe o status da decisão (sempre filtrado pelo workspace do pedido). Atividade `approval.<decisão> {request_id, entity_id}` com `entity_type` do pedido |

**Rotas que as telas chamam:** todas existem (nenhum placeholder resta). As ações de Meta (`meta-ads-status|meta-ads-publish|meta-ads-set-status`, `generate-ads-recommendations`, §23) e `creative/canva-create-from-brief` (§20) vieram nas Tasks 6 e 4; `campaign-channels`, `campaign-ads-settings` e `instagram/approvals` (`IgApprovalList`) são componentes reais (§22–§23).

## 18. Biblioteca de mídia — `/v1/workspaces/:workspaceId/{media-assets,copies}` e `POST /v1/media/*`

Tela `/library` (+ `MediaPicker` do Instagram). Toda mídia entra por **um só caminho** (`AssetsService.ingest`): baixa/recebe os bytes, padroniza (imagem: corte "cover" no tamanho do formato de destino, JPEG q92 ou PNG com alfa, miniatura 400 px;
**jimp**, JS puro), valida contra o Instagram (imagem: largura ≥ 320 e proporção 0,56–1,91; vídeo: **só o cabeçalho MP4/MOV** — H.264, AAC, ≥ 720 px, 9:16 p/ Reel/Story, 3 s–15 min / ≤ 60 s, 23–60 fps, ≤ 1 GB; **sem transcodificar**),
grava em `creative-assets` (`media/<workspace>/<dia>/<uuid>.<ext>` + `_thumb.jpg`) e registra em `media_assets` (URL assinada de 5 anos). Todo filtro é por `workspace_id`; id de outro workspace nunca é tocado.

### 18.1 Leituras/escritas diretas (`@UseGuards(WorkspaceAccessGuard)`; GET = read, resto = write)

| rota | corpo / query | resposta |
|---|---|---|
| `GET /media-assets` | `search` (título/prompt, `% , ( )` viram espaço), `brand_id`, `campaign_id`, `kind` (image\|video), `target_format`, `status` (`active` = tudo menos arquivadas; draft\|approved\|rejected\|archived), `tag`, `folder`, `source`, `period` (7\|30\|90 dias), `sort` (new\|old\|title\|size; `size` com nulos por último), `limit` (1–1000, padrão 60) | `{ rows, count }`: `rows` = linhas de `media_assets` com `brands: { name } \| null` e `campaigns: { name } \| null`; `count` = total do filtro (a tela pagina com `limit = páginas × 60`) |
| `GET /media-assets/facets` | — | `[{ tags, folder }]` (até 5000; a tela tira as tags/pastas únicas) |
| `PATCH /media-assets/bulk` | `{ ids[1..500], status?, folder? }` (`folder` `null`/vazio = sem pasta) | `{ updated }` — só ids do workspace |
| `PATCH /media-assets/:id` | `{ tags[] }` (limpa, tira vazios e repetidos) | linha atualizada; `404 "Mídia não encontrada."` |
| `GET /copies` | — | aba "Textos": `copies[]` (`id, version, status, angle, created_at, content`) com `campaigns: { name, brand_id }`, `created_at` desc, até 300 |

### 18.2 Ações — `POST /v1/media/<nome-em-kebab>` (workspace no corpo)

Erros de acesso das funções de `export.functions`: não membro `403 "Você não tem acesso a esta área de trabalho."`; viewer em ação de edição `403 "Seu papel não permite esta ação."`. As de `manage.functions` usam as mensagens padrão (§1.4).

| rota | corpo | resposta / erros |
|---|---|---|
| `download-asset` (qualquer membro) | `{ workspaceId, assetId, format?: original\|png\|jpg }` | `{ url, name }` — link de **10 min** (`…?exp&sig&dl=<nome>`: o download força `Content-Disposition: attachment`). Nome `marca_formato_AAAA-MM-DD.ext`. `404 "Mídia não encontrada."` |
| `export-pdf` (membro) | `{ workspaceId, assetIds[1..100], layout: one_per_page\|contact_sheet }` | `{ url, name }` — **pdf-lib**: uma peça por página no tamanho real (px × 0,75 pt) ou folha de contato A4 2×3 com título/formato/medidas/prompt; vídeo vira caixa "VIDEO" |
| `export-zip` (membro) | `{ workspaceId, assetIds[1..100] }` | `{ url, name, count }` — **jszip** (STORE), nomes `marca_formato_data_<n>.ext`; `400 "Seleção grande demais para um ZIP (limite de 250 MB). Selecione menos itens."` |
| `upload-media` (edição) | **multipart**: `workspaceId`, `target` (padrão `other`), `brandId?`, `file` — um arquivo por chamada | `{ id, igReady, issues[] }`. `400 "<nome>: envie imagem ou vídeo."`, `400 "<nome>: arquivo maior que 100 MB."` (**limite visível ao usuário: 100 MB por arquivo** — o protótipo aceitava 500 MB; o teto é o do `@fastify/multipart` do `main.ts`). Imagem: **no máximo 50 megapixels e 20.000 px por lado**, conferido no cabeçalho ANTES de decodificar (`400 "Imagem grande demais (LxA). O limite é de 50 megapixels e 20.000 px por lado."`); só JPEG/PNG. Vídeo declarado sem cabeçalho `ftyp` → `400 "Arquivo de vídeo inválido: não é um MP4/MOV (falta o cabeçalho ftyp)."`; MP4 truncado → `400 "Arquivo de vídeo inválido ou corrompido."`, `400 "Arquivo ausente."`, `404` marca inexistente no workspace |
| `reformat-media` (edição) | `{ workspaceId, assetId, targets[1..8] }` | `{ ids[] }` — recorta (sem IA) para cada formato, como filhas (`parent_id`) do original; `400 "Vídeos não são recortados no servidor. Gere um novo vídeo neste formato."` |
| `use-media-in-instagram` (edição) | `{ workspaceId, assetIds[1..100] }` | `{ postId, format }` — cria `ig_posts` rascunho (`status 'idea'`; formato da 1ª mídia, `feed_carousel` se > 1; `media[]` até 10; `creative_brief.from_library`) e liga `media_assets.ig_post_id`. `400 "Selecione ao menos uma mídia."` |
| `use-media-in-campaign` (edição) | `{ workspaceId, assetIds[], campaignId }` | `{ count }` — cria `creatives` aprovados (`preview_url` = url da mídia) e liga a mídia; `404 "Campanha não encontrada."` |
| `attach-media-to-post` (edição) | `{ workspaceId, postId, assetIds[] }` | `{ ok: true, items }` — substitui `ig_posts.media` (até 10 no carrossel, senão 1). `400 "Post não encontrado."`; `400 "Mídia não está pronta para o Instagram: <problemas>"` |
| `revalidate-assets` (edição) | `{ workspaceId, assetIds[] }` | `{ total, ready, archived, failed, results[] }` — refaz medidas/validação/miniatura; mídia `mock`/picsum é arquivada |
| `delete-media-assets` (write) | `{ workspaceId, assetIds[1..200] }` | `{ deleted }` — apaga arquivo + miniatura do disco e o registro; versões filhas ficam soltas (`parent_id = null`) |
| `rename-media-tag` (write) | `{ workspaceId, from, to }` (`to` vazio remove a tag) | `{ updated }` |
| `rename-media-folder` (write) | `{ workspaceId, from, to }` (`to` vazio desfaz a pasta) | `{ updated }` |
| `media-ad-results` (read) | `{ workspaceId, creativeId }` | `{ spend, impressions, clicks, leads, conversions, revenue, campaigns[], days }` (soma de `performance_daily` com `source ≠ 'demo'`) |

`GET /v1/files/:bucket/*` ganhou `?dl=<nome>` (cabeçalho `Content-Disposition`; não faz parte da assinatura).

## 19. Creative Studio — `/v1/workspaces/:workspaceId/{creatives,creative-generation-jobs}` e `POST /v1/creative/*`

### 19.1 Leituras/escritas diretas (WorkspaceAccessGuard; GET = read, resto = write)

| rota | resposta |
|---|---|
| `GET /creatives` | `creatives[]` `created_at` desc, com `campaigns: { name } \| null`. `style_refs` (jsonb \| null, 16/11/2026) = `{ own: uuid[], library: uuid[], brand_id }`, as referências de estilo que o diretor seguiu (próprias e da Seleção); `null` = peça anterior ou prompt escrito à mão; gravado só pelo servidor |
| `PATCH /creatives/:id` `{ status: draft\|ready\|approved\|rejected\|published }` | linha atualizada; atividade `creative.<status> {creative_id}` (antes gravada pelo navegador). `404 "Criativo não encontrado."` |
| `GET /creative-generation-jobs?limit=` | jobs `created_at` desc (padrão 12, máx. 100) — "Gerações recentes" |
| `GET /campaigns/:id/brief` | `{ strategies[10], copies[10] }` (`content, status, version`, versão desc) — a tela escolhe a aprovada, senão a primeira |

### 19.2 Ações (`POST /v1/creative/<nome-em-kebab>`) — a IA e o provedor só rodam no servidor

Diferente do protótipo (que só confiava no RLS), **todas exigem papel**: gerar/prévia/retry/nova versão = `write` (viewer `403`); pacote CapCut = qualquer membro. O job/criativo vem da linha (não do corpo): quem não é membro do workspace dela
recebe `404` (`"Job de geração não encontrado."` / `"Criativo não encontrado."`). `campaignId`/`brandId` de outro workspace → `404 "Campanha não encontrada."` / `"Marca não encontrada."` (antes de gastar IA).

| rota | corpo | resposta |
|---|---|---|
| `generate-creative` | `{ workspaceId, campaignId?, brandId?, title?, type?, aspectRatio?, targetFormat?, prompt?, copyText?, provider?: auto\|higgsfield\|chatgpt\|gemini, visualPrompt?(≤4000), artDirection?{}, adjust?(≤300), layout?: limpo\|titulo_topo\|preco_destaque\|cta_rodape, variations?(1–4, padrão 3), headline?(≤120), price?(≤40), cta?(≤40), angle?(≤200), useBrandImage?, coverWithLogo? }` | `{ jobId, creativeId, status: ready\|generating\|failed, assetUrl, provider, sandbox:false, error, artDirection, variations:[{assetId,url,score,winner}] }`. **Erro do provedor VOLTA em `error` (200, `status:'failed'`)**; sem gateway de IA e sem chave própria: `502 AI_NOT_CONFIGURED` (a direção de arte vem antes do job). Atividade `creative.generated {creative_id, provider}` quando `ready` |
| `preview-visual-prompt` | mesmo corpo | `{ artDirection }` — só o diretor de arte (1 chamada de LLM); se vierem `visualPrompt`+`artDirection` e não houver `adjust`, devolve o editado sem chamar a IA |
| `retry-creative-job` | `{ jobId }` | mesmo formato (sem `variations`/`artDirection`); refaz com o `final_prompt` guardado |
| `new-creative-version` | `{ creativeId }` | idem; atualiza o MESMO criativo (`version + 1`, linha em `creative_versions`) |
| `capcut-package` | `{ creativeId }` | `{ url }` — zip (vídeo/imagem, `legendas.srt`, `capa.jpg`, `LEIA-ME.txt` com o roteiro do Reels), link de **10 min** (no protótipo, 5 anos). `400 "Este criativo ainda não tem arquivo."` |
| `generate-brand-guide` | (Task 2) | as fotos de referência agora são reduzidas a ≤ 1024 px JPEG (jimp) antes de ir à IA, como no protótipo |
| `POST /v1/ai-keys/ai-keys-health` `{ workspaceId }` | membro | `{ outOfCredit:[{vendor,error}] }` — só esta ação de chaves de IA mora aqui; as demais ficam em Integrações. Desde 04/11/2026 lê o aviso gravado (`ai_credit_alerts`, §6; só `reason = no_credit` — o limite de hoje é do modelo de texto e não impede as artes; `error` = a frase gravada) em vez de chamar o provedor a cada visita (o "Testar" passou a gastar uma chamada real) |

**Pipeline de imagem** (`PipelineService`): diretor de arte (LLM com schema estrito: sujeito, cena, luz, câmera, paleta… `prompt_final`, `negative`, cenas e tomadas **em português do Brasil** — nomes próprios da marca/produto não são traduzidos; com foto do produto o prompt termina com "Use o produto exatamente como nas imagens de referência"; o texto/preço/logo nunca vão para a imagem, `text_in_image` é `"none"`; a frase enviada ao provedor é `… Não inclua texto, letras nem logotipos na imagem. Cena fisicamente plausível: cada mão segura no máximo um objeto, todo objeto está apoiado ou firme na mão, nada flutua, anatomia e proporções naturais. Evite: …` (16/11/2026: regra de física em frase afirmativa, `PHYSICS_RULE`; o diretor de arte também recebe regras de ação possível para cenas com gente, de aparência de foto real quando o guia visual não pede outro estilo, e de protagonista-pessoa para marca de serviço); prompt editado legado em inglês é descartado e o diretor de arte escreve de novo) → N variações em paralelo (1–4) → cada uma entra na biblioteca (`source = provedor`) e é nota­da pelo **crítico visual**
(visão: primeiro a **inspeção física** — lista `problemas` com cada erro de IA que vê: mão com objeto demais, coisa flutuando, dedos/membros/rosto errados, texto ilegível, cara de banco de imagem —, depois produto, fidelidade, composição, defeitos, paleta; 0–10 cada, total/50; com qualquer problema listado `defeitos` não passa de 6; candidata reduzida a 768 px; resposta sem `defeitos` numérico é perguntada de novo 1× e, se continuar, a arte fica **sem nota** em vez de 0/50 — segue sem inspeção, com aviso no log, como quando o crítico está fora do ar) → **aprovada** = total ≥ 28/50 **e** `defeitos` ≥ 7 (`passes`, `critic.ts`); se a melhor reprovar, **1 nova rodada** com o motivo e os problemas vistos; a escolha é aprovada antes de reprovada, depois menos defeitos, depois o total (`compareScores`); `quality_report.ai_score.problemas` guarda a lista → a vencedora recebe, por cima, **título/preço/chamada e logo**
(`composeCreative`: **jimp + opentype.js**, texto desenhado por varredura com antisserrilhado, zonas seguras do 9:16, faixa com contraste automático; **nunca gerado pela IA**) e vira o criativo final (filha da vencedora). A fonte padrão é a **Archivo Black vendorizada** em `api/assets/fonts/`
(o protótipo a baixava do GitHub a cada partida); fonte `.ttf/.otf` da marca vale se o opentype a entender. **Vídeo**: sem transcodificação; MP4 validado pelo cabeçalho; legendas `.vtt/.srt` (blocos de 6 palavras) e capa composta (logo/título/CTA) opcionais.

**Provedor** (`provider = auto`): chave OpenAI do workspace (estrita) → chave Gemini (estrita) → Higgsfield (MCP, se conectado) → créditos do app (gateway, ignora as chaves do workspace); qualquer erro avança para o próximo e o caminho vai em `creative_generation_jobs.provider_log`. A lista ordenada é **imutável**: cada chamada (cada variação, mesmo em paralelo) percorre TODOS os provedores elegíveis por conta própria — a falha de uma variação não tira o provedor das demais. Resposta `failed`/sem mídia/job sem id conta como falha e o erro REAL do provedor (`raw`/mensagem) fica no log e no `error` do job; `variations` não numérico (o post guarda a lista de imagens anteriores) vira 3.
`chatgpt`/`gemini` escolhidos vão direto; `higgsfield` sem conexão: `400 "Higgsfield não está conectado nesta empresa. Conecte em Integrações."`.

**Vídeo assíncrono — id do job vinculado ao workspace**: o vídeo espera até 25 s na requisição (e usa a foto do produto da marca como 1º quadro, salvo `useBrandImage:false`); passou disso, o job fica `generating` com `external_job_id` (`veo:<id>` / `gveo:<operação>` / UUID do Higgsfield)
**gravado na própria linha do job (workspace_id)** e o agendador (`creative-poll-5min`, heartbeat `creative`) conclui. O poller só consulta ids que (a) têm o **formato válido** (`isValidVideoJobId`; Higgsfield só UUID) e (b) **estão gravados num job do mesmo workspace** — nunca um id/nome vindo de fora;
`AiService.videoStatus` também recusa formato inválido. Passou de 1 h: `failed` ("Tempo esgotado no provedor."). O `options` do job guarda título/ângulo/texto/formato/capa para o poller concluir como o fluxo normal.

## 20. Canva — `POST /v1/creative/canva-*` e `GET /api/public/canva/oauth/callback`

Credenciais por empresa no **cofre** (`app_credentials`, AES-256-GCM): `CANVA_CLIENT_ID`, `CANVA_CLIENT_SECRET` (também valem os globais), `CANVA_TOKENS` (JSON), `CANVA_OAUTH` (state + verifier PKCE, vale 20 min, uso único). Empresas com `ai_inherit_from` usam a conexão da agência.
O redirect cadastrado no app Canva é `<PUBLIC_URL>/api/public/canva/oauth/callback` (o protótipo usava o domínio do site); `canva-get-status` devolve esse valor exato em `redirectUri` e o cartão o exibe; a volta é `302 <APP_URL>/integrations?canva=ok|error[&msg=]`.

| rota | nível | corpo → resposta |
|---|---|---|
| `canva-get-status` | read | `{ workspaceId }` → `{ appSaved, clientIdHint ("abcd••••"), connected, inherited, name, email }` |
| `canva-save-app` | manage | `{ workspaceId, clientId (trim 4–200), clientSecret? (≤500) }` → `{ ok: true }` |
| `canva-o-auth-start` | manage | `{ workspaceId }` → `{ authUrl }` (PKCE S256; `400 "Salve o Client ID e o Client secret do app Canva antes de entrar."`) |
| `canva-test` | read | → `{ name }` |
| `canva-disconnect` | manage | → `{ ok: true }` |
| `canva-send-asset` | write | `{ workspaceId, assetId }` → `{ assetId }` (id do Canva); `404 "Mídia não encontrada."` |
| `canva-create-from-brief` | write | `{ workspaceId, title (1–250), size?: square\|portrait\|story\|landscape (portrait), assetId? }` → `{ designId, editUrl }` |
| `canva-list-designs` | read | `{ workspaceId, query? (≤100) }` → `[{ id, title, thumbnail }]` |
| `canva-import-design` | write | `{ workspaceId, designId (id ou link `…/design/<id>/…`), title?, format?: png\|jpg\|mp4, brandId?, campaignId? }` → `{ id, url }` (1ª mídia; `source 'canva'`, `provider 'canva'`, `prompt 'canva_design_id:<id>'`, sem recorte) |

Erros do Canva: `400 "Canva não está conectado nesta empresa. Entre com Canva em Integrações."`; `400 "Canva: <mensagem>"`; 401 do Canva ou refresh recusado desconecta e pede novo login. O download do arquivo exportado só vai para https público (SSRF).
`GET /api/public/canva/oauth/callback?code&state` **(pública)**: o `state` guardado no cofre é a credencial; qualquer falha → `302` com `canva=error`.

## 21. Conexões MCP (Higgsfield / Meta / Canva) — `POST /v1/mcp/*`

Cliente MCP Streamable-HTTP (JSON-RPC 2.0, `protocolVersion 2025-06-18`, aceita JSON ou SSE, `Mcp-Session-Id`, sessão nova a cada chamada) + OAuth 2.1/PKCE com registro dinâmico (RFC 7591) e descoberta RFC 9728/8414.
**Só https** (`localhost`/127.x só fora de produção); nunca para a rede interna (IPs privados/link-local/única-local, IPv4 embutido em IPv6, `*.internal`, ponto final no host); **guarda de conexão** (`createGuardedFetch`): o DNS é resolvido uma vez, qualquer endereço interno recusa e a conexão é fixada no endereço verificado (sem rebinding) — vale para MCP, downloads de mídia e Canva; redirecionamentos seguidos à mão (≤ 5, cada salto revalidado; sem `Authorization` entre origens); corpo de download lido em streaming e abortado ao passar de 200 MB. `mcp-connect` com `serverUrl` diferente do guardado **não reaproveita** o token (limpa token/OAuth antigos; `serverUrl` ≤ 2048, `label` ≤ 120). `access_token`, `refresh_token`, `oauth_client_secret` e `oauth_code_verifier` ficam
**cifrados** em `mcp_connections` (`enc:v2:`, `VaultService`) — o protótipo os guardava em texto puro; a API nunca devolve essas colunas.

| rota | nível | corpo → resposta |
|---|---|---|
| `POST mcp-connect` | dono/admin (`403 "Só o dono ou um administrador conecta contas."`; não membro `403 "Você não tem acesso a este workspace."`) | `{ workspaceId, provider: higgsfield\|meta\|canva, serverUrl (≥4), accessToken?, label? }` → `{ status, tools[{name,description}], error, needsAuth }` — testa (`initialize` + `tools/list`) e faz upsert por `(workspace_id, provider)`; sem `accessToken`, reaproveita o guardado |
| `POST mcp-o-auth-start` | dono/admin | `{ workspaceId, provider, serverUrl, label? }` → `{ authUrl }` (cliente registrado de novo a cada vez; `redirect_uri = <PUBLIC_URL>/api/public/mcp/callback`); `400 "Este servidor MCP não aceita registro automático de aplicativo. Informe uma chave de acesso manualmente."` |
| `POST mcp-disconnect` | dono/admin | → `{ ok: true }` |
| `POST mcp-run` | **write** (o protótipo deixava qualquer membro; gasta crédito da conta conectada) | `{ workspaceId, provider, keywords?[], toolName?, args? }` → `{ tool, text, mediaUrl, structured }`; `400 "Nenhuma conexão MCP ativa para este provedor."` / `"O servidor MCP não expôs nenhuma ferramenta utilizável."`. Renova o token quando falta < 60 s; sem conexão própria ativa usa a da agência |
| `GET /v1/workspaces/:ws/mcp-connections` | read | `[{ id, provider, label, server_url, status, tools, last_error, connected_at, expires_at }]` (nunca tokens) |
| `GET /v1/mcp/status/:provider` | autenticado | `[{ workspace_id, provider, status }]` das empresas do usuário (cartão "Higgsfield" de Integrações) |
| `GET /api/public/mcp/callback?code&state&error` | **pública** | troca o code, testa as ferramentas e grava os tokens cifrados; devolve **HTML** (mensagem escapada; `postMessage({type:"mcp-oauth",ok})` só para a origem de `APP_URL`). O `state` é de uso único e vale 30 min |

## 22. Instagram — `/v1/workspaces/:workspaceId/{instagram-account,ig-*}`, `POST /v1/instagram/*`, cron e webhook

Orgânico (feed, carrossel, Reels, Stories): plano de conteúdo → calendário (IA) → mídia (pipeline de imagem/vídeo da §19) → aprovação → fila de publicação → métricas. Tudo que fala com a Meta passa por **um** cliente injetável
(`MetaGraphClient`, `https://graph.facebook.com/v24.0`, `access_token` + `appsecret_proof`); credenciais = cofre da empresa → cofre global → env (`META_APP_ID/SECRET`, `META_SYSTEM_USER_TOKEN`, `META_PAGE_ID`).
Os laços do navegador (`drive()` do calendário: ≤ 40 × `fill-auto-calendar`, depois ≤ 12 × `generate-next-auto-media`; "gerar criativos pendentes" um a um) **continuam no navegador**, com os mesmos limites. Fora do navegador, a **produção antecipada** (`ProductionService`, no job `instagram-media-5min`) gera o criativo dos posts de programação em `idea` com horário entre agora − 12 h e agora + `IG_PRODUCTION_WINDOW_HOURS` (48 h): no máximo 1 post por empresa por rodada (rodízio na SQL, `ROW_NUMBER()` por `workspace_id`), até `IG_PRODUCTION_PER_TICK` (4) por rodada, quem está a menos de `IG_PRODUCTION_TARGET_HOURS` (24 h) primeiro; empresa sem Instagram conectado só entra dentro dessas 24 h (sem antecedência) e a programação recorrente dela não renova sozinha até conectar; vídeo espera ~25 s e o poller conclui; pronto → `scheduleAutomated`. O passo de estratégia/lotes do `autoCalendarTick` atende 1 programação por rodada em rodízio (`updated_at` mais antigo, sem trava viva; lote que falhou espera 30 min). No cron, a fila de publicação roda antes do poller de mídia. O piloto por plano (`autopilotTick`) só trata posts com `automation = null`.

### 22.1 Leituras/escritas diretas (`WorkspaceAccessGuard`: GET = read, POST/PATCH = write — viewer só lê)

| rota | resposta |
|---|---|
| `GET /instagram-account` | linha de `instagram_accounts` (sem token — ele nunca é gravado aqui) ou `{}` quando não há conta |
| `POST /instagram-account/publish-check` (write, 24/11/2026; sonda real depois da revisão) | "Já corrigi — testar agora" da faixa de publicação parada (§22.6): roda a sonda na hora (cria um container de story na Meta SEM publicar) → `200 { ok: true, unblocked: boolean, message, next_check_at: "<ISO>" | null }` (`next_check_at` = próxima conferência automática quando continua bloqueado). Sem bloqueio aberto → `{ unblocked: true, message: "A publicação está funcionando.", next_check_at: null }` sem chamar a Meta. Mais de 1 tentativa a cada 60 s por empresa (este botão e o "Publicar agora" com o bloqueio aberto dividem o limite) → `409 { error: { code: "PUBLISH_CHECK_TOO_SOON", message: "Espere um minuto para testar de novo." } }`. Motivo `token` → `422 { error: { code: "PUBLISH_NEEDS_RECONNECT", message: "Reconecte o Instagram em Instagram → Visão geral." } }`. Mensagens: fechou `"A permissão de publicar voltou: as publicações voltaram. Os posts que esperavam saem nos próximos minutos."`; recusada `"A Meta ainda recusa as publicações desta empresa. Confira os passos 2 e 3."`; rede/erro passageiro `"Não conseguimos falar com a Meta agora."` (a web completa com "Testado às {9h12}." antes e "Teste de novo a partir das {9h13}. Próxima conferência automática: {hoje às 10h12}." depois) |
| `GET /ig-posts` | `ig_posts[]` por `scheduled_at` asc (sem data por último). Colunas novas (05/10/2026): `objective_link`, `pillar`, `persona`, `product_id` (FK `products`, `ON DELETE SET NULL`), `funnel_stage`, `review_reason`, `review_score` (number). Produção automática (05/10/2026): `review_attempts` (int, reescritas da IA no modo `publish`) e `failure_kind` (`media\|publish\|null`, CHECK `ig_posts_failure_kind_check`: falha de publicação não refaz a mídia). Status possíveis: `idea\|generating\|ready\|pending_approval\|approved\|scheduled\|publishing\|published\|failed\|cancelled\|needs_review` (CHECK `ig_posts_status_check`). `style_refs` (jsonb \| null, 16/11/2026) = `{ own: uuid[], library: uuid[], brand_id }`, as referências de estilo que o diretor seguiu; `null` = peça anterior, prompt escrito à mão ou mídia trocada pela pessoa (envio ou Biblioteca de mídia, em qualquer post); gravado só pelo servidor |
| `GET /ig-posts/pending-count` | `{ count }` de `pending_approval` **+ `needs_review`** — exceto o `needs_review` do modo `publish` (`automation 'publish'`), que a IA reescreve sozinha — selo do menu (`["ig-pending-badge", ws]`, 120 s) |
| `PATCH /ig-posts/:id` `{ caption?(≤5000), hashtags?[≤30], cta?(≤500), scheduled_at?(ISO com fuso\|null), creative_brief?{} }` | linha atualizada. **Só esses campos** (`status`/`media` não são editáveis → `400 VALIDATION_ERROR`). O `pending_job` de `creative_brief` é do servidor (id do job do provedor): o cliente não o define nem apaga; idem `creative_brief.vacancy` (story de vaga). Story de vaga: `scheduled_at` diferente do atual → `400 "O horário dos stories de vagas segue os Ajustes da aba Vagas."`. `style_refs` também não é aceito (`400 VALIDATION_ERROR`). Post de outra empresa/malformado `404 "Post não encontrado."` |
| `GET /ig-post-metrics` | `ig_post_metrics[]` `collected_at` desc |
| `GET /ig-content-plans[?exclude_archived=true]` | planos `created_at` desc |
| `POST /ig-content-plans` · `PATCH /ig-content-plans/:id` | `{ name, brand_id?, objective?, tone_of_voice?, content_pillars?[string], posting_frequency?{feed_image,feed_carousel,feed,reels,stories: int}, preferred_times?[string], posting_days?[0–6], hashtag_strategy?{notes,audience}, cta_default?, requires_approval?, auto_publish?, status?: draft\|active\|paused }` → linha (`{ id }` basta à tela). `workspace_id` no corpo = `400`. `brand_id` de outra empresa `404 "Marca não encontrada."`; plano alheio `404 "Plano de conteúdo não encontrado."` |
| `GET /ig-autopilot-events[?limit=20]` | eventos `created_at` desc (máx. 100). `kind` ganha, com a produção automática: `strategy_auto_approved`, `post_rewritten`, `post_skipped` e `video_regenerated`; e `retry` (27/10/2026, "Nova tentativa": a Meta não conseguiu baixar a mídia e a publicação tenta de novo sozinha) |
| `GET /ig-auto-runs` | até 8 programações **raiz** `created_at` desc, cada uma com `weeks` (raiz + semanas recorrentes) e `counts { total, media, waiting, scheduled, published, failed, review, produced, producing, queued, rewriting, skipped }` dos posts (`review` = `needs_review` à espera de uma pessoa; `rewriting` = `needs_review` do modo `publish`, que a IA reescreve; `produced` = `ready\|approved\|pending_approval`; `producing` = `generating`; `queued` = `idea`; `skipped` = cancelados com `last_error "Pulado automaticamente: …"`) e `skipped_posts [{ id, theme, scheduled_at, reason }]` (≤ 20, mais recentes primeiro) — o que o protótipo montava com 3 consultas. Traz também `strategy` (jsonb\|null), `strategy_status` (`pending\|review\|approved`) e `paused_reason` (texto\|null) e `video_audio` (jsonb `{ modo, instrucoes }`) |
| `GET /ig-account-insights[?since=YYYY-MM-DD]` | `ig_account_insights[]` por data asc |

Leituras de marcas/campanhas/mídia da tela usam as rotas das §10, §15 e §18 (`GET /brands`, `GET /campaigns`, `GET /media-assets`).

### 22.2 Ações — `POST /v1/instagram/<nome-em-kebab>` (corpo = o `data` do protótipo; HTTP 200)

Autorização no servidor (o protótipo deixava "qualquer membro", inclusive viewer, gerar/agendar): conectar/trocar/desconectar conta, listar Páginas e programação "publica sozinho" = **manage** (dono/admin);
todo o resto que escreve ou gasta crédito = **write** (dono/admin/marketing); `preview-auto-calendar` só exige estar logado. Quem não é da empresa `403 "Você não tem acesso a esta empresa."`; viewer `403 "Seu perfil não tem permissão para esta ação."`;
post/plano/marca/programação de outra empresa `404` (mensagem do protótipo); programação → `404 "Programação não encontrada."` também para quem não é membro (não vaza).

| rota | corpo | resposta / erros |
|---|---|---|
| `connect-instagram-account` | `{ workspaceId, pageId?(≤64) }` | `{ ok:true, username, igUserId }` ou `{ ok:false, error }` (conta fica `status 'error'` + `last_error`): `"Salve as credenciais da Meta em Integrações antes de conectar o Instagram."`, `"ID da Página do Facebook não configurado."`, `"Esta Página não tem uma conta profissional do Instagram vinculada."`. Em caso de sucesso importa o histórico (sem bloquear) |
| `list-instagram-options` | `{ workspaceId }` | `{ ok, options:[{ pageId, pageName, igUserId, username, picture }] }` ou `{ ok:false, error, options:[] }` |
| `sync-instagram-history` | `{ workspaceId }` | `{ ok:true, imported, total, metrics }` — últimos 30 itens; só importa os que faltam (`source 'instagram_import'`, mídia vai para a biblioteca sem normalizar, `approved`) e coleta métricas de todos. `400 "Conecte uma conta do Instagram antes de importar o histórico."` |
| `disconnect-instagram-account` | `{ workspaceId }` | `{ ok:true }` |
| `generate-content-calendar` | `{ workspaceId, planId, weeks?(1–8, 1), engine?: auto\|chatgpt\|gemini }` | `{ created, provider: openai_own\|gemini_own\|lovable_ai }` — cria `ig_posts` `idea` com `creative_brief { prompt, slides, aspect_ratio }`; só os dias do plano; o prompt leva objetivo + DNA da marca + regras de data e o post com expressão incoerente com a data ("sextou" fora de sexta, "bom dia" depois do meio-dia…) entra como `needs_review` com `review_reason`. `404 "Plano de conteúdo não encontrado."`, `400 "Cadastre a marca em Brands antes (e vincule-a ao plano de conteúdo)."`, `502 "A IA não devolveu posts."` |
| `generate-post-assets` · `regenerate-media` | `{ workspaceId, postId, provider?: auto\|higgsfield\|chatgpt\|gemini, adjust?(≤300) }` · `{ …, instructions?(≤1000) }` | `{ ok:true, items, provider, pending? }` ou `{ ok:false, error }` (post `failed` + `last_error`). Imagem única = pipeline da §19 (variações → crítico → composição), com o **contexto completo do post** na direção de arte (produto do post com nome/descrição/preço, pilar, persona com dores/desejos, etapa do funil, objetivo/mensagem central/público/proibições da estratégia da execução, oferta e estratégia aprovada da campanha, data e estação) e a foto do produto como 1ª referência; com `headline` o layout padrão é `titulo_topo` (sem headline, `limpo`; `creative_brief.layout` escolhido no editor vale); `carrossel = 1 imagem por slide (gancho no 1º, CTA no último, logo em todos) com **fio visual único** (paleta/estilo/luz do 1º slide repetidos em todos, `creative_brief.visual_thread`) e **nota do crítico por slide** (reprovado — total < 28/50 ou `defeitos` < 7 — o slide é refeito 1× com o motivo e os problemas vistos, e fica o melhor dos dois pela mesma ordem do pipeline; `media[].score`, `slide_scores` no log); Reels/Story vídeo = **roteiro detalhado** (IA devolve JSON por tomada — gancho 0–2 s, até 3 tomadas cobrindo 0–8 s, câmera/lente/luz/paleta/estilo, áudio, "evitar" — e um montador em código gera o texto final pt-BR de 250–450 palavras, ≤ 3000 caracteres), **primeiro quadro** = foto do produto do post (ou a 1ª referência da marca) em 9:16 com preenchimento na cor dominante, **áudio** do post (`creative_brief.audio`) ou da programação (`video_audio`), espera de ~25 s (o resto pelo poller), **conversão** com ffmpeg quando não está `ig_ready` (H.264 High/yuv420p/30 fps/1080×1920/AAC 48 kHz/+faststart/≤ 60 s; ainda inválido → `failed` + `failure_kind 'media'`), **nota do crítico** (3 quadros, 0–50; abaixo de `MIN_VIDEO_SCORE` refaz 1× com o motivo, fica o de maior nota, evento `video_regenerated`; crítico fora do ar não bloqueia) e capa + legendas com a duração real. Tudo fica em `creative_brief.video_direction { direction, prompt, audio, first_frame_ref, scores[], winner_attempt }`; `visual_prompt_override` (roteiro editado no editor) vai direto ao provedor. Provedor assíncrono grava `creative_brief.pending_job` (post fica `generating`; o job `instagram-queue` conclui, timeout 1 h) |
| `regenerate-caption` | `{ workspaceId, postId, instructions?(≤1000), engine? }` | `{ ok:true }` — atualiza `caption`, `hashtags`, `cta`, `ai_generation_log` |
| `suggest-pillars` | `{ workspaceId, brandId?, objective?, tone?, audience? (≤500) }` | `{ pillars:[≤5] }`; marca alheia `404` |
| `approve-post` | `{ workspaceId, postId }` | `{ ok:true }`. `400 "Gere a mídia antes de aprovar."`. Plano/programação no piloto agenda sozinho (`afterApproval`). Aceita post `needs_review` (que já tenha mídia). Story de vaga (`source='vacancy'`): só em `pending_approval` (condicional ao status), senão `400 "Este story não está esperando aprovação."` sem mudar nada (§26) |
| `reject-post` | `{ workspaceId, postId, reason(1–1000) }` | `{ ok:true }` (`cancelled` + `rejection_reason`) |
| `schedule-post` | `{ workspaceId, postId, scheduledAt (ISO com fuso) }` | `{ ok:true, sandbox }` (`sandbox` = sem conta conectada, job `mode 'mock'`). Cancela o job pendente anterior, cria `publishing_jobs { channel 'instagram_organic', status 'pending', run_at }`, post → `scheduled` (limpa `last_error` e `failure_kind`). `400 "Gere a mídia antes de agendar."` / `"O post precisa estar aprovado para ser agendado."` / `"Este post exige aprovação antes de agendar."` / `"O horário dos stories de vagas segue os Ajustes da aba Vagas."` (post `source 'vacancy'`: o horário vem da agenda dos stories das vagas; "Publicar agora" continua). **Checagem final** (só post com `run_id`): falta objetivo/pilar/persona (só se a programação tem estratégia), expressão incoerente com a data do agendamento, CTA fora dos CTAs da estratégia ou preço `R$` fora do cadastro de produtos da marca → o post vira `needs_review` (`review_reason "Checagem final: …"`, só se ainda estava `approved\|ready\|scheduled\|failed`) e responde `400 "Post enviado para revisão: …"` |
| `publish-instagram-post` | `{ workspaceId, postId }` | `{ ok:true, sandbox:false, permalink }` ou `{ ok:false, sandbox:false, error }` (post `failed` + `failure_kind 'publish'`). Com o bloqueio de publicação aberto (§22.6) vale como TESTE: uma tentativa real por clique, no máximo 1 a cada 60 s por empresa (junto com o `publish-check`; antes disso `{ ok:false, error: "Espere um minuto para testar de novo." }` sem tocar no post); deu certo → fecha o bloqueio; recusa por permissão → o post volta ao estado de antes (status, aviso e jobs da fila), sem virar `failed` e sem gastar tentativa, e `error` = "A Meta ainda recusa as publicações desta empresa. O post voltou para onde estava; veja o aviso vermelho no topo." Guardrails: aprovação, 25/24 h, mídia `ig_ready` e não simulada, URL HTTPS pública, conta conectada |
| `collect-post-metrics` | `{ workspaceId, postId }` | `{ ok:true, values }` (conjunto por formato; se a Meta recusar uma métrica, cai para o essencial). `400 "Post ainda não publicado."` / `"Post antigo do modo simulado: não existe no Instagram."` |
| `collect-account-insights-now` | `{ workspaceId }` | `{ days, followers }` ou `{ skipped:"sem conta conectada" }` |
| `upload-post-media` | **multipart** `workspaceId`, `postId`, `file` | `{ ok:true }`. Imagem/vídeo ≤ 100 MB (`400 "Envie uma imagem ou um vídeo MP4."` / `"Arquivo acima de 100 MB."`); entra na biblioteca; vídeo fora do padrão do Instagram é convertido pelo ffmpeg (se a conversão falhar, fica o original com os avisos); carrossel acrescenta, os demais substituem; `idea`/`failed` → `pending_approval` |
| `create-auto-calendar` | `{ workspaceId, planId?, brandId?, campaignId?, startDate, endDate (YYYY-MM-DD), weekdays[0–6]≥1, times[≤8 "H:MM"], storyTimes[≤10], formats[≥1], focus (**obrigatório**: objetivo do período, ≥ 30 e ≤ 1000 caracteres depois do trim), mode: publish\|approval, recurring?, videoAudio?: { modo: ambiente_trilha\|narracao\|sem_audio, instrucoes?(≤500) }, asap? }` | `{ runId, planId, total, skipped }`. Horários exatos em UTC-3 (nunca pela IA); ≤ 120 posts e ≤ 92 dias; sem plano cria um a partir da marca (pilares sugeridos). `400 "Informe ao menos um horário."` / objetivo curto ou ausente `400 VALIDATION_ERROR "focus: Descreva o objetivo deste período (mínimo de 30 caracteres)."` (a validação do DTO; o serviço repete a regra sem o prefixo) / `"Cadastre a marca em Brands antes."` (sem plano nem marca) / `"Cadastre a marca em Brands antes (e vincule-a ao plano de conteúdo)."` (plano sem `brand_id`) / horários já passados; `404` plano/marca/campanha de outra empresa. A programação nasce com `strategy_status 'pending'` e `video_audio` (padrão `{ modo: 'ambiente_trilha', instrucoes: '' }`) |
| `fill-auto-calendar` | `{ runId }` | `{ filled, total, done, busy, strategyReview }`. **Passo 1 — estratégia**: com `strategy_status 'pending'` (ou sem `strategy`) gera a estratégia do período a partir do objetivo (`ig_run_strategy`: pilares, KPI, público, mensagem central, CTAs, proibições, tema por dia), grava `strategy` + `strategy_status 'review'`, solta o lease e responde `strategyReview:true` **sem gerar posts**; **no modo `publish` (totalmente automático) a estratégia já nasce `approved`** (evento `strategy_auto_approved` "Estratégia do período aprovada automaticamente (modo totalmente automático).") e responde `strategyReview:false` — o próximo fill/tick gera os posts sem clique. **Semana repetida** (filha de uma recorrente): nasce `pending`, sem estratégia, com o `mode`, o `focus` e o `video_audio` da raiz, e gera a estratégia das SUAS datas; o `texto_editado` da raiz entra no prompt como orientação delimitada (≤ 2000 caracteres) e vira o `texto_editado` da filha; enquanto está em `review` o fill só devolve `strategyReview:true` (sem IA) e o tick de 5 min pula a programação. **Passo 2 — posts** (`approved`): lote de 8 horários; cada post é validado (regras de data por código + revisão da IA `ig_post_review`) e os reprovados são refeitos até 2 vezes; o que continua reprovado (ou vazio) entra como `needs_review` com `review_reason`/`review_score`. No modo `publish` esse `needs_review` não espera ninguém: o tick reescreve o post com a IA (motivo + versão reprovada + estratégia + regras de data; até 2 reescritas, `review_attempts`), revalida por código e pelo validador; aprovado volta para `idea` (ou `ready` se já tinha mídia e gancho/headline não mudaram), reprovado na 2ª vira `cancelled` com `last_error "Pulado automaticamente: <motivo>"` e evento `post_skipped`; a checagem final do agendamento cai no mesmo ciclo. Lease otimista de 240 s **renovado antes de cada chamada de IA** (se outro worker o assumiu, o lote é descartado e responde `busy:true`; o avanço final é condicional a `filled` + lease, então uma programação cancelada no meio não é ressuscitada). Falha de IA solta o lease, guarda `last_error` e responde `502`; falta de crédito de IA também grava `paused_reason "Créditos de IA esgotados — programação pausada"` (limpo no próximo sucesso). `400 "Cadastre a marca em Brands antes."` / `"Informe o objetivo deste período na programação."` |
| `approve-auto-strategy` | `{ runId, editedText?(≤4000\|null) }` | `{ ok:true }` — `strategy_status 'approved'` (e `strategy.texto_editado`, que vai ao prompt dos posts como `ajustes_do_cliente`); libera o passo 2. **write**. `400 "A estratégia ainda não foi gerada."`; só programação `planning` (cancelada/concluída não muda) |
| `redo-auto-strategy` | `{ runId }` | `{ ok:true }` — descarta `strategy` e volta a `pending` (só `planning`). **write**. `400 "A estratégia está sendo gerada ou os posts estão em criação agora. Tente de novo em instantes."` enquanto o lease da IA está vivo (diferença do protótipo, que limpava o lock) |
| `generate-next-auto-media` | `{ runId, withinHours?(1–72, 6) }` | `{ done, ok, error?, remaining }` — gera o criativo do próximo post `idea` da programação dentro da janela e agenda (`scheduleAutomated`) |
| `cancel-auto-calendar` | `{ runId }` | `{ cancelled: n }` — programação + semanas recorrentes `cancelled`; posts não publicados `cancelled`; jobs pendentes cancelados |
| `preview-auto-calendar` | `{ startDate, endDate, weekdays, times, storyTimes, formats, asap? }` | `{ ok:true, total, skipped, first, last, slots[≤200] }` ou `{ ok:false, error }` (puro, sem IA) |

### 22.3 Fila de publicação (`publishing_jobs`, `channel = 'instagram_organic'`)

`runPublishingQueue` (a cada 5 min): destrava `running` com `locked_at` > **15 min**; pega até **4** jobs `pending` com `run_at ≤ agora` por `run_at`; **lock otimista** (`UPDATE … WHERE id AND status='pending'`, `attempts+1`); resultado: sucesso → `done` + permalink no `log`;
container ainda processando na Meta (`ContainerPending`) → volta `pending` em 2 min **sem** gastar tentativa (o container criado fica em `ig_posts.ig_creation_id` e a próxima execução só consulta e publica); `Guardrail` ou token 190 → `failed` sem repetir
(190 também marca a conta em erro, pausa os planos ativos e cancela os jobs pendentes); limite diário → repete em 1 h sem contar; demais erros → até **3** tentativas com backoff 5 min · 2^(n-1); o post espelha (`scheduled`/`failed`, `retry_count`, `last_error`). Dentro de cada execução, se a Meta não conseguir baixar a mídia (criação do container: `MetaError` 9004/2207052 ou texto "obter a mídia"/"could not be fetched"/"Media download has failed"; vídeo: `status_code ERROR` com esse texto no polling), aquele container é recriado até 3 vezes (5 s, 15 s, 30 s; teto de 90 s somando o post), sem recriar os filhos do carrossel já criados, com evento `retry`; a fila renova `locked_at` do job junto do lease. Post cuja programação foi cancelada ou cuja campanha foi encerrada é cancelado em vez de voltar à agenda. Falha definitiva marca `failure_kind 'publish'` (o tick só refaz mídia de `failure_kind 'media'`). Post **da programação** (`run_id`) que falha por falta de conta (guardrail "Nenhuma conta do Instagram conectada…") ou token vencido (190) volta para `ready` com `last_error "Conecte o Instagram para publicar."` / `"Token da Meta expirado: reconecte o Instagram para publicar."` (item da resposta `status: 'waiting_account'`); o token vencido também devolve a `ready` os posts da programação que estavam `scheduled`. O agendamento automático (`scheduleAutomated`) nunca cria job simulado para posts da programação: sem conta o post fica `ready` com o aviso e o tick 2 o agenda quando a conta conectar (o tick só olha empresas com conta conectada). Atraso > 12 h no modo `publish` → `cancelled` com `"Pulado automaticamente: o horário passou há mais de 12 h."` + evento `post_skipped` (no modo `approval` continua indo para o dia seguinte).
O poller de **criativos do Studio** (`pollPendingCreatives`) que o protótipo chamava dentro desta fila **não** é chamado aqui: o job `creative-poll-5min` (§19) já o faz.

### 22.4 Cron — `POST /api/public/cron/instagram` (pública, protegida por token) e jobs do agendador

Cabeçalho `x-cron-secret` = `CRM_CRON_SECRET` (env) **ou** `cron_tokens.token` com `name = 'instagram'` (comparação em tempo constante); senão `401 "Unauthorized"`. Corpo `{ task?: queue\|publish\|media\|metrics\|weekly\|optimize\|account }` (outro valor `400`):

| task | faz | resposta |
|---|---|---|
| `queue` (= `publish`) | mídias assíncronas pendentes + fila de publicação | `{ pendingMedia, queue:[{ job, status, error? }] }` |
| `media` | calendário automático (lotes da estrategista — pula programação com estratégia em `review` —, reescrita dos reprovados do modo `publish`, agendar prontos de empresas com conta conectada, nova tentativa só de falhas de mídia, aprovação 10 min antes, recorrentes, concluir) + **produção antecipada** das programações (pulados > 12 h, até 4 posts, 1 por empresa) + piloto dos planos (até 2 mídias, regra das 2 h) | `{ autoCalendar, production: { skipped, started, ready, pending, failed }, autopilot }` |
| `metrics` | janelas 1h/24h/7d (stories 1h/20h) + aprendizado (top 20 % → `brands.visual_style.exemplos_prompt`) | `{ metrics, learning }` |
| `weekly` | recorrentes + semana seguinte dos planos `auto_publish` (reserva `ig_autopilot_weeks`, liberada se falhar) | `{ weekly:[…] }` |
| `optimize` | melhores horários (BRT) e pesos dos pilares dos últimos 14 dias | `{ optimize:[…] }` |
| `account` | seguidores/alcance/visitas/cliques de cada conta conectada | `{ account:[…] }` |
| (sem `task`) | queue + media + metrics | tudo junto |

O heartbeat (`instagram-<task>`, `instagram-all`) é gravado **depois** (o protótipo gravava antes e não provava sucesso). Os mesmos 6 jobs rodam no agendador (`SCHEDULER_ENABLED=true`, UTC, `JOB_SCHEDULES`): `instagram-queue-5min` (heartbeat `instagram-queue`),
`instagram-media-5min` (`instagram-media`), `instagram-metrics-5min` (`instagram-metrics`), `instagram-autopilot-weekly` `0 21 * * 0` (`instagram-weekly`), `instagram-optimizer-monday` `0 12 * * 1` (`instagram-optimize`), `instagram-account-daily` `25 10 * * *` (`instagram-account`).
`revalidateBackfill` (re-validar mídias marcadas `quality_report.backfill`) **não** roda aqui: era só para os dados migrados do Lovable, e não há migração de dados.

### 22.5 Webhook — `GET|POST /api/public/webhooks/instagram/:token` (pública)

`token` = `crm_integrations.webhook_token` com `kind = 'instagram'` (outro tipo = não existe). **GET** (verificação da Meta): `hub.mode=subscribe` + `hub.verify_token` = `verify_token` da integração → devolve o `hub.challenge` (`text/plain`); senão `403 "Forbidden"`.
**POST** (corpo bruto — `rawBody` habilitado no Nest): `404 "Not found"` sem integração · `401 "Invalid signature"` se `x-hub-signature-256` (HMAC-SHA256 do corpo com o App Secret do **env** ou do cofre da empresa/global) não confere · `400 "Bad request"` JSON inválido ·
`200 "ok"` · `500 "retry later"` se algum evento falhou (a Meta reenvia). Eventos: Direct (`entry[].messaging[]`, ignora eco e a própria conta) e comentários (`changes[].field = comments`). Idempotência por `crm_webhook_events (source 'instagram', external_id = mid | comment:<id>)`:
processado/em processamento (< 10 min) não repete; `failed` ou preso > 10 min é reprocessado. Cada evento vira lead (`source instagram_dm|instagram_comment`, `instagram_id`), conversa (`phone = ig:<igsid>`, janela de 24 h), mensagem e interação;
descadastro ("sair", "parar", "descadastrar", "stop") marca `unsubscribed`; palavra-chave de comentário envia DM privada + resposta pública (`crm_integrations.config.keywords`). **Cadências, agente SDR e compreensão de áudio/imagem são da Task 8** — entram pelo ponto de extensão
`CRM_CHANNEL_HOOKS` (`startCadence`, `stopCadences`, `runSdr`, `describeMedia`); sem ele o canal grava tudo e não responde sozinho. `WebhookLedgerService` (`webhooks/`) é o mesmo ledger/assinatura que os webhooks de WhatsApp e Lead Ads usarão.

### 22.6 Bloqueio de publicação (24/11/2026; desenho `2026-11-24-vagas-clt-link-design.md` §2.1)

- **Classificação (R1):** só a criação do container (`POST /{ig}/media`) e o `POST /{ig}/media_publish`, pelo código da Meta: 10 ou 200–299 =
  permissão (`PublishPermissionError`); 190 = token (caminho de sempre). `content_publishing_limit` e `permalink` engolem os erros.
- **Estado (1 por empresa, `instagram_accounts`):** `publish_block_reason` (`permission`\|`token`\|null = publicando), `publish_block_message`,
  `publish_blocked_at` (início do bloqueio aberto ou do último), `publish_block_last_at`, `publish_block_failures`, `publish_next_check_at`,
  `publish_checked_at`, `publish_unblocked_at`, `publish_quota_total` (P1, §22.7), `publish_quota_checked_at`. Aberturas e fechamentos ficam em
  `ig_autopilot_events` (um por abertura: "Publicação parada: a Meta recusou por falta de permissão."; fechamento: "A Meta voltou a aceitar
  publicações ({como})."). Token vencido grava o motivo `token` (sem conferência; só a reconexão fecha).
- **Fila (R3/R4):** recusa por permissão → job `pending` com as mesmas tentativas, `run_at` = próxima conferência entre agora + 5 min e
  agora + 60 min; post volta `scheduled` no mesmo horário com `last_error = "Esperando o Instagram voltar a aceitar as publicações desta
  empresa."`. A recusa de uma tentativa que COMEÇOU antes do último fechamento (`publish_unblocked_at` posterior ao início dela) é ignorada: não
  reabre o bloqueio nem soma falha, e o job volta em 5 min sem gastar tentativa. Empresa bloqueada: os jobs vencidos dela são adiados em lote
  antes de escolher os 4 da rodada (sem chamar a Meta, sem tentativa); post mais de 12 h depois do horário (job sem post ou post sem horário:
  12 h depois da criação do job) → job e post `failed` (`failure_kind 'publish'`) com "Não foi publicado: a Meta recusou as publicações desta
  empresa entre {20/11 às 8h30} e {21/11 às 9h}.". Limite de publicações atingido (`RateLimited`) não é falha do post: o evento é `reschedule`
  (info), sem tentativa.
- **Publicar agora** com o bloqueio aberto é um TESTE manual: uma tentativa real por clique, no máximo 1 a cada 60 s por empresa (o mesmo
  limite do botão; antes disso `{ ok:false, error: "Espere um minuto para testar de novo." }` e nada muda). Deu certo → publica e fecha o
  bloqueio. Recusa por permissão → o post volta ao estado de antes (status, `last_error`, `failure_kind`; os jobs que o clique tirou da fila
  voltam `pending` como estavam, mesmo horário e tentativas — com o bloqueio aberto a fila os adia), sem `failed` e sem tentativa; `error` = "A Meta ainda recusa as publicações desta empresa. O
  post voltou para onde estava; veja o aviso vermelho no topo.".
- **Fechamento (R9):** publicação que deu certo, reconexão (`connect-instagram-account` com sucesso), conferência automática ou botão com a
  sonda aceita. Só publicação e reconexão zeram as falhas. Ao fechar, os jobs pendentes adiados cujo post já passou do horário voltam em
  escalonamento, na ordem do horário do post: 4 agora, os 4 seguintes em 5 min e assim por diante (a vazão da fila).
- **Sonda (R8):** no job `instagram-queue-5min`, antes da fila: empresas com motivo `permission` e `publish_next_check_at` vencida (escada 1 h,
  3 h, 6 h, 12 h, 24 h). Cria um container de story (`POST /{ig}/media` com `media_type=STORIES` e `image_url` = JPEG 1080 × 1920 de uma cor
  servido pela própria API, `creative-assets/system/publish-probe.jpg`, URL assinada de 1 h) e **nunca** chama `media_publish`: nada vai ao ar.
  Criar container exige `instagram_content_publish` e tem limite próprio da Meta (400 em 24 h), separado do limite de publicações. Container
  criado → fecha o bloqueio ("A Meta voltou a aceitar publicações (a conferência automática conseguiu preparar um story de teste)."); recusa
  #10/#200–299 → falha + 1 e a próxima espera; 190 → vira bloqueio de token; erro passageiro (rede, mídia) → +1 h sem contar falha. O resultado
  vai para o log do servidor (sem token). O container sem publicar expira sozinho em 24 h na Meta.
- **Isolamento:** tudo é por empresa; o bloqueio de A nunca adia a fila nem pausa o gerador de B.

### 22.7 Limite de publicações lido da Meta (24/11/2026, P1)

`content_publishing_limit` é pedido com `fields=config,quota_usage`. `config.quota_total` só vale inteiro de 1 a 100 com `quota_duration = 86400`
(a doc da Meta já citou 50 e 100). Número fora disso (ou de outra janela) é dado estranho: vale o 25, o gravado volta ao padrão (NULL) e o log
do servidor registra o número ignorado; resposta sem `config.quota_total` mantém o gravado. Valor aceito fica em
`instagram_accounts.publish_quota_total` (+ `publish_quota_checked_at`), e o log registra quando o número gravado muda para um valor diferente de 25.
Sem ele, o limite é 25. (O CHECK do banco continua 1–1000: rede mais larga.) Vale no
guardrail local (publicados em 24 h), na comparação com `quota_usage` (`RateLimited "Limite de {n} publicações em 24h atingido."`) e no espaço
da agenda das vagas (`igRoom` = limite − 5 de folga − publicados em 24 h − agendados nas próximas 24 h).

## 23. Meta Ads, gestor de tráfego, Google/TikTok Ads, Performance e Insights

Módulo `api/src/modules/ads`. Telas `/performance`, `/insights`, abas "Anúncios e regras" da campanha e (Task 9) o painel de Integrações. Todas as ações são `POST` com o `data` do protótipo no corpo, HTTP 200; `workspaceId`/`campaignId`/`id` são uuid (`400 VALIDATION_ERROR` se não). Erros dos provedores: Meta = `502 META_ERROR`, Google/TikTok = `502 ADS_PROVIDER_ERROR` (mensagem pt-BR do protótipo); falta de credencial = `400`. Todo id que entra em caminho da Graph/GAQL é só dígitos (`act_`+dígitos para a conta); fora disso nunca vira URL. A Graph usa `MetaGraphClient` (Task 5): `access_token` + `appsecret_proof` em toda chamada; `META_GRAPH_BASE_URL` (só testes, ignorada em produção) aponta para a Graph falsa.

### 23.1 Leituras diretas (`WorkspaceAccessGuard`, GET = read)

| rota | resposta |
|---|---|
| `GET /v1/workspaces/:ws/performance-daily` | `performance_daily[]` com `source ≠ 'demo'`, por `date` asc (number/`YYYY-MM-DD`) |
| `GET /v1/workspaces/:ws/campaign-costs` | `campaign_costs[]` |
| `GET /v1/workspaces/:ws/ai-recommendations` | até 200, `created_at` desc, com `campaigns: { name } \| null` |

(`/performance` ainda usa `GET …/campaigns` e `GET …/creatives`; `/insights` usa estas duas leituras.)

### 23.2 Meta — `POST /v1/meta/<kebab>`

Portões locais com as mensagens do protótipo: não-membro `403 "Você não tem acesso a esta área de trabalho."`; viewer em ação de edição `403 "Seu perfil não pode alterar campanhas."`; conexão `403 "Só o dono ou um administrador conecta a Meta."`.

| rota (`server fn`) | acesso | corpo → resposta |
|---|---|---|
| `meta-ads-save-credentials` | **owner\|admin** (o protótipo deixava marketing: corrigido) | `{ workspaceId, appId≥4, appSecret≥8, systemUserToken≥20, adAccountId (act_?dígitos), pageId (dígitos), instagramId? }` → `{ ok, configured, missing[] }`; grava no cofre (cifrado), `META_TOKEN_SOURCE=system_user`, expiração vazia |
| `meta-ads-status` | membro | `{ workspaceId }` → `{ configured, missing[], tokenExpiresAt, tokenSource, redirectUri }` (sem chamar a Meta; `redirectUri` = o `redirect_uri` exato do login) |
| `meta-ads-test` | membro | → `{ ok, missing[], user, account{id,name,status,currency,timezone}, page, instagram, error }` (`ok:false` com HTTP 200) |
| `meta-ads-list` | membro | → `{ campaigns[], adsets[], ads[] }` (limite 50) |
| `meta-ads-insights` | membro | `{ workspaceId, since, until (YYYY-MM-DD), campaignId? }` → `{ spend, impressions, clicks, ctr, cpc, leads, cpl }`; campanha sem `meta_campaign_id` (ou de outro workspace) `400 "Esta campanha ainda não foi publicada na Meta."` |
| `meta-ads-publish` | não-viewer | `{ workspaceId, campaignId }` → `{ campaignId, adsetId, adsetIds[], adIds[], adMap, leadFormId, steps[{key,label,status,detail}] }`. Tudo **PAUSADO**; UTM no destino; falha total → `publishing_jobs failed` + 502; sucesso → grava ids, `meta_delivery_status=PAUSED`, job `done\|partial` e atividade **`campaign.published {campaign_id, mode:'live'}`**. Erros: `404 "Campanha não encontrada."`, `400` "A campanha precisa ser aprovada em Aprovações antes de ir para a Meta." / "Esta campanha já foi enviada para a Meta. Use Ativar/Pausar." / "Preencha a página de destino (URL) da campanha antes de publicar." / "Aprove pelo menos um criativo desta campanha antes de publicar." (este com `code: NO_APPROVED_CREATIVE`, estável: a tela leva à aba Criativos); `409` se a mesma campanha já está sendo enviada (trava em memória: clique duplo). **Fatia 0 (29/10):** sem verba por dia → `400 BUDGET_MISSING` "Defina quanto quer gastar por dia antes de publicar." (antes R$ 20 sem aviso; vale também em `create-external-campaign`); sem cidade → `400 GEO_UNRESOLVED` "Diga em que cidade o anúncio deve aparecer antes de publicar."; cidade que a Meta não acha → `400 GEO_UNRESOLVED` "A Meta não achou a cidade \"X\". Escreva como no mapa (ex.: Jundiaí, SP)." (a cidade é resolvida antes de criar qualquer coisa; "Brasil inteiro" só se escrito de propósito); fim do período antes de hoje (Brasília) → `400 PERIOD_ENDED` "O período desta campanha terminou em DD/MM/AAAA. Crie uma campanha nova para anunciar de novo." (também em `meta-ads-set-status` ACTIVE); fim HOJE → `400 PERIOD_TOO_SHORT` "Esta campanha termina hoje: a Meta pede pelo menos 24 horas de anúncio. Crie uma campanha nova com mais dias." (com verba diária a Meta exige 24 h; ligar no último dia continua possível). Cidade: "Jundiaí, SP", "Jundiaí SP", "Jundiaí - São Paulo" = Jundiaí (a UF/estado escolhe entre homônimas pelo `region` da Meta e nunca vira cidade; estado por extenso sozinho = a capital); erro da Meta na busca da cidade sobe como `502 META_ERROR` (não vira "cidade não achada"); cidade não achada entre várias → `400 GEO_UNRESOLVED` com o nome dela (nunca menos cidades do que o pedido). Com `end_date`, cada conjunto leva `end_time` = `<end_date>T23:59:59-0300` e o passo `end` avisa. Link que já tem `utm_source` não ganha UTM repetida |
| `meta-ads-set-status` | não-viewer; **ACTIVE = owner\|admin** | `{ workspaceId, campaignId, status: ACTIVE\|PAUSED }` → `{ ok }`. Chama `CampaignGuardsService.assertCanSetDelivery/assertCanSetCampaignStatus` antes de qualquer chamada à Meta (`403 "Só o dono ou um administrador pode ativar a veiculação (gastar verba)."`). Ao ativar, anúncios pausados pelo otimizador (`ai_recommendations pause_ad applied`) continuam pausados; campanha ↔ `active`/`approved` |
| `meta-save-app` | owner\|admin | `{ workspaceId, appId, appSecret }` → `{ ok }` |
| `meta-login-url` | owner\|admin | `{ workspaceId, origin }` → `{ url }` (Facebook, 14 escopos). `origin` é **ignorado**: retorno = `PUBLIC_URL`; `state` aleatório de uso único (§23.5) |
| `meta-list-assets` | owner\|admin | → `{ adAccounts[{id,name,active,currency}], pages[{id,name,instagramId,instagramUsername}] }` |
| `meta-save-assets` | owner\|admin | `{ workspaceId, adAccountId, pageId, instagramId? }` → `{ ok }` |

### 23.3 Gestor de tráfego — `POST /v1/meta/<kebab>`

| rota | acesso | corpo → resposta |
|---|---|---|
| `sync-ads-insights-now` | membro | `{ workspaceId }` → `{ campaigns, rows, message? }`: 30 dias da Meta + Google/TikTok → `performance_daily` (upsert em lote por `(campaign_id, meta_ad_id, date)` / `(campaign_id, source, external_id, date)`); `creative_id` só se for criativo deste workspace; carimba `last_insights_sync_at`. **Cooldown de 60 s por empresa** (memória do processo): dentro dele devolve `{ campaigns: 0, rows: 0, message: "Sincronização feita há pouco — aguarde um minuto." }` sem chamar os provedores (falha não consome o cooldown) |
| `generate-ads-recommendations` | editores | `{ workspaceId, campaignId? }` → `{ created, errors[] }` (IA com 14 dias reais; ids da IA validados contra os dados). **Idempotente**: não cria recomendação se já há `pending`/`applying` da mesma campanha + ação + alvo |
| `decide-ads-recommendation` | owner\|admin | `{ id, decision: apply\|dismiss }` → `{ result }`. De outro workspace/inexistente `404 "Recomendação não encontrada."`; já decidida `400 "Esta recomendação já foi decidida."` (reserva atômica `pending→applying`: dois cliques executam uma vez; falha na Meta volta a `pending`; reserva em `applying` com mais de 10 min — `applying_at` — volta a `pending` ao listar/aplicar e no cron). `apply` executa pause/activate/verba (teto +30%); alvo que não é da campanha `400 "Recomendação sem alvo válido."` |
| `save-campaign-ads-settings` | editores | `{ campaignId, adsConfig{}, rules{}, privacyUrl? }` → `{ ok }`. Saneado: só chaves conhecidas, `structure`/`cta`/`placements` válidos, ids de público só dígitos, mínimo 5 / passo 5–30 %; URL só http(s) |
| `list-meta-audiences` | membro | → `[{ id, name, subtype, size }]` |
| `sync-crm-customer-audience` | owner\|admin | `{ workspaceId, onlyWon? }` → `{ id, uploaded }` (até 50 000 leads sem descadastro; e-mail/telefone com SHA-256; id guardado cifrado em `META_AUDIENCE_CRM_WON\|ALL`). `400` "Nenhuma etapa marcada como ganho no funil do CRM." / "Nenhum lead com e-mail ou telefone no CRM." |

### 23.4 Google Ads / TikTok Ads — `POST /v1/ads/<kebab>`

| rota | acesso | corpo → resposta |
|---|---|---|
| `ads-channels-status` | membro | → `{ google: string[], tiktok: string[], redirectUris: { google, tiktok } }` (o que falta + o `redirect_uri` exato de cada login) |
| `save-ads-channel-app` | owner\|admin | `{ workspaceId, channel, values{} }` → `{ ok }`; só as chaves do canal; ids de conta numéricos; `400 "Nada para salvar."` |
| `ads-channel-login-url` | owner\|admin | `{ workspaceId, channel, origin }` → `{ url }` (retorno = `PUBLIC_URL/api/public/ads/oauth/<canal>`; `origin` ignorado) |
| `list-ads-channel-accounts` | owner\|admin | → `[{ id, name }]` |
| `link-external-campaign` | editores | `{ campaignId, channel, externalId }` → `{ ok }` (só dígitos) |
| `create-external-campaign` | editores | `{ campaignId, channel }` → `{ campaignId, steps[] }`: Google Pesquisa PAUSADA (IA escreve títulos ≤30, descrições ≤90, palavras-chave) / TikTok em vídeo DESATIVADO; mensagens do protótipo. **Reserva atômica** por campanha/canal (`campaigns.google_creating_at`/`tiktok_creating_at`, vale entre instâncias): duplo clique/retry → `409 "Esta campanha já está sendo enviada para o Google|TikTok. Aguarde."` (nenhuma 2ª IA/campanha externa); falha libera a reserva; reserva com mais de 10 min é reassumida |
| `set-external-campaign-status` | **ativar = owner\|admin**, pausar = editores | `{ campaignId, channel, active }` → `{ ok }` |

### 23.5 OAuth (públicas) e `state`

`oauth_states` (migração `20261002120000`): `state` = 32 bytes aleatórios, guardado só como hash SHA-256, validade 15 min, **uso único** (consumo por `DELETE`), preso a canal + empresa + usuário que iniciou (no retorno ele ainda precisa ser owner|admin). Tokens vão para o cofre (cifrado).
- `GET /api/public/meta/oauth/callback?code&state` → `302 {APP_URL}/integrations?meta=conectado` ou `?meta_erro=<msg>` (`retorno_incompleto`, "Assinatura do retorno inválida.", "O login expirou. Tente de novo.", mensagem do Facebook).
- `GET /api/public/ads/oauth/:channel` (`google`: `code`; `tiktok`: `auth_code`) → `302 {APP_URL}/integrations?ads=<canal>` ou `?ads_erro=<msg>` (`canal_invalido`, `retorno_incompleto`, …). O destino sai de `APP_URL`, nunca do Host.

### 23.6 Cron — `POST /api/public/cron/ads`

`x-cron-secret` = `CRM_CRON_SECRET` ou `cron_tokens.name='ads'` (tempo constante), senão `401 "Unauthorized"`. Corpo `{ task?: sync\|rules }` (outro valor `400`). `sync` (sempre): 3 dias de cada empresa com campanha em algum canal → `{ sync:[{workspace, rows?, error?}] }`; `rules` acrescenta `{ rules:[{campaign, actions?\|error?}] }` (pausa anúncio caro/sem lead com irmão ativo; escala conjunto barato +passo% até o teto, no máx. 1×/24 h; cada ação vira `ai_recommendations` `source='rule'`). Heartbeat depois: `ads-sync` / `ads-rules`. Jobs do agendador: `ads-insights-3h` `17 */3 * * *` (`ads-sync`) e `ads-rules-daily` `40 12 * * *` (`ads-rules`), UTC.

## 24. CRM núcleo — `/v1/workspaces/:workspaceId/crm/*`, formulário público e descadastro

Módulo `api/src/modules/crm`. Todas as rotas de workspace: membro obrigatório; **GET = leitura (viewer pode), o resto = escrita (owner\|admin\|marketing)**; toda id (lead, etapa, funil, tarefa, responsável) é conferida contra o workspace da URL → outra empresa = `404` ("Lead não encontrado." / "Etapa não encontrada." / "Funil não encontrado." / "Tarefa não encontrada."); responsável precisa ser membro (`400` "Responsável inválido para este workspace."). Cada leitura garante os padrões do CRM (funil de 8 etapas, motivos, tags, `crm_settings`). Linhas em snake_case, datas ISO, `estimated_value` number.

### 24.1 Funis, etapas, usuários

| rota | corpo → resposta |
|---|---|
| `GET /crm/pipelines` | `[{ id, name, is_default }]` (por `created_at`) |
| `GET /crm/stages?pipeline_id=` | `[{ id, name, color, position, sla_hours, is_won, is_lost, pipeline_id }]` por `position` (`pipeline_id` opcional; malformado `400`) |
| `POST /crm/stages` | `{ pipeline_id, name, position?, color?, sla_hours? }` → etapa |
| `PATCH /crm/stages/:id` | `{ name?, color?, position?, sla_hours? }` → etapa |
| `DELETE /crm/stages/:id` | `204`; leads da etapa ficam sem etapa (FK `SET NULL`) |
| `GET /crm/members` | `[{ user_id, role, profiles: { id, full_name, email } \| null }]` |

### 24.2 Leads

| rota | corpo → resposta |
|---|---|
| `GET /crm/leads?pipeline_id=` | todas as colunas de `crm_leads`, `created_at` desc, sem paginação |
| `GET /crm/leads/:id` | lead (`404` se não for do workspace) |
| `POST /crm/leads` | `{ name, pipeline_id?, stage_id?, phone?, email?, city?, source? }` → lead (`400` "Informe o nome do lead.") |
| `POST /crm/leads/import` | `{ pipeline_id?, stage_id?, rows:[{ name, phone?, email?, city? }] }` → `{ imported }`, `source='import'`, um insert só. **Teto 5000 linhas**: `400` "Arquivo grande demais: importe no máximo 5000 leads por vez (o arquivo tem N)." |
| `POST /crm/leads/bulk` | `{ ids[] (≤5000), stage_id? \| owner_id? (null desatribui) \| add_tag? }` → `{ updated }`. Atômico; qualquer id de outro workspace → `404` e nada muda; sem ação `400` "Nada para aplicar.". Mover em massa grava só `stage_id`+`stage_entered_at` (sem histórico, como o protótipo); a tag é união com as do lead |
| `PATCH /crm/leads/:id` | `{ stage_id?, stage_entered_at?, owner_id?, ai_active?, last_interaction_at?, tags? }` (só estes campos; trocar a etapa por aqui **não** grava histórico — comportamento do protótipo) |
| `POST /crm/leads/:id/move` | `{ stage_id }` → `{ moved, lead, stage_name }`. **Uma transação**: lead (`stage_id`, `stage_entered_at`) + `crm_stage_history` (de → para, `moved_by`) + interação `stage_change` "Movido para {etapa}." (`author_id` = usuário). Mesma etapa → `moved:false`, nada gravado |
| `GET /crm/leads/:id/interactions` · `POST` `{ content }` | timeline (desc) · nota (`note`/`user`) + `last_interaction_at`, na mesma transação |
| `POST /crm/leads/:id/ai` | `{ active }` → lead; alterna `ai_active` e grava a nota "Atendimento assumido por humano (IA pausada)." / "Conversa devolvida para a IA." |
| `GET /crm/leads/:id/tasks` · `POST` `{ title, due_at? }` | tarefas por `due_at` · cria (vence em +24 h por padrão) |

### 24.3 Tarefas, Indicadores, configurações

| rota | corpo → resposta |
|---|---|
| `GET /crm/tasks` | `[{ id, title, due_at, status, lead_id, crm_leads: { name } \| null }]` por `due_at` (todas do workspace) |
| `PATCH /crm/tasks/:id` | `{ status: open\|done\|canceled }` |
| `GET /crm/stage-history` | `[{ lead_id, from_stage_id, to_stage_id, created_at }]` (todas, por `created_at`) |
| `GET /crm/interactions` | `[{ lead_id, kind, author_type, created_at }]` (todas) |
| `GET /crm/cadence-options` | `[{ id, name }]` por nome (seletor "Incluir em cadência…") |
| `GET /crm/cadence-metrics` | `{ cadences[{id,name,steps}], events, runs, stages[{id,name}], history, messages[{id,status}] }` (mensagens só dos 1000 primeiros ids dos eventos) |
| `GET /crm/settings` · `PUT` | `crm_settings` · `{ distribution: round_robin\|fixed, default_owner_id? }` (upsert) |
| `GET/POST /crm/loss-reasons` · `DELETE /:id` | `[{ id, name }]` por nome · `{ name }` · `204` |
| `GET/POST /crm/tags` · `DELETE /:id` | `[{ id, name, color }]` · `{ name, color? }` (`409` "Essa tag já existe.") · `204` |

### 24.4 Ação da Meta usada pelo Kanban — `POST /v1/crm-integrations/notify-meta-conversion`

`{ workspaceId, leadId, event: "Qualificado"\|"Ganho" }` → `{ sent: true }` \| `{ sent: false }` (falha da Meta) \| `{ skipped: true }` (sem integração `meta_lead_ads` conectada ou lead que não é do workspace). Acesso: **escrita** (viewer `403`). API de Conversões: `POST /{pixel_id}/events` com e-mail/telefone em SHA-256, `action_source system_generated`, valor em BRL. Vive em `modules/ads` (as demais ações `/v1/crm-integrations/*` e `/v1/crm-cadences/*` são da Task 8).

### 24.5 Rotas públicas (sem JWT; mesmo caminho via rewrite do web)

- `OPTIONS|GET|POST /api/public/forms/:token` — `token` = `crm_integrations.webhook_token` (`kind=site_form`, status ≠ `disconnected`). CORS `*` (preflight liberado só nesse prefixo). `GET`: HTML (`no-store`, embutível em iframe de outros sites). `POST` (JSON, urlencoded ou multipart): `name/nome`, `email`, `phone/telefone/whatsapp/celular`, `message`, `utm_*`, `page`, `_t`, `website`. `200 {ok:true, redirect}`; `303 Location` se não for JSON e houver `redirect_url`; `400 {error:"Dados inválidos."}` / "Informe um e-mail válido ou um telefone."; `404 {error:"Formulário não encontrado."}`; `429 "Muitos envios seguidos. Tente de novo em alguns minutos."`; `500 "Não foi possível enviar agora."`. Anti-spam: honeypot `website` preenchido → `200` sem gravar; `_t` é obrigatório só quando o corpo traz a chave `website` (formulário servido por nós) e, se presente, deve ser numérico, não futuro e ≥ 2,5 s (senão `200` sem gravar); envios externos (RD Station, Typeform, Elementor) sem `website` nem `_t` são aceitos; **5 envios / 10 min por IP** (hash `sha256(integrationId:ip)`; IP = `request.ip` do Fastify — só confia em `X-Forwarded-For` conforme `TRUST_PROXY`: produção = `1` — o rewrite do Next não anexa ao XFF, o peer é o Next, o nginx define o XFF e a porta da API não é pública). Lead novo: origem `site`, LGPD, etapa inicial + histórico + interação, cadência por origem; repetido (telefone/e-mail) só registra a interação. `redirect_url`/`privacy_url` só http(s).
- `GET /api/public/forms/embed/:token` — JavaScript (`public, max-age=300`, CORS `*`) que injeta o iframe apontando para `APP_URL`; token fora de `[A-Za-z0-9_-]{1,200}` → `404`.
- `GET /api/public/unsubscribe/:leadId?t=` — HTML pt-BR "Pronto. Você não receberá mais nossos e-mails." ou "Link inválido ou expirado.". `t` = **HMAC-SHA256 completo (64 hex)** de `unsubscribe:v1:{workspaceId}:{leadId}` com `UNSUBSCRIBE_SECRET` (obrigatória fora de dev/test), comparação em tempo constante, workspace lido do próprio lead (assinatura de outro lead/empresa não vale; lead inexistente = "inválido"). Efeito: `unsubscribed=true`, `ai_active=false`, cadências paradas (`opt_out`) e interação `ai_action` (idempotente). Link = `UnsubscribeLinkService.link(workspaceId, leadId)` (`APP_URL`); a Task 8 usa na e-mail.

## 25. Canais do CRM — WhatsApp, e-mail, agenda, Lead Ads, cadências e agente SDR (Task 8)

Módulo `api/src/modules/crm-channels`. Ações são `POST /v1/<módulo>/<nome-em-kebab>` com o corpo da server function do protótipo (`workspaceId` no corpo, não na URL).
Níveis: **manage** = owner|admin (a mensagem de negação é a do protótipo, ver cada módulo), **write** = owner|admin|marketing, **read** = qualquer membro.
Erros de validação do corpo = `400 VALIDATION_ERROR`; mensagens de uso (pt-BR do protótipo) = `400 BAD_REQUEST`; falha do provedor com texto genérico = `502 PROVIDER_ERROR`.
Todo id recebido (lead, cadência, evento, documento, conversa) é conferido contra o workspace; id de outro workspace = `404` (ou "não tem telefone"/"não encontrado" conforme a mensagem do protótipo) e **nada** é alterado.

### 25.1 `POST /v1/crm-integrations/*`

| rota | nível | corpo → resposta |
|---|---|---|
| `save-integration` | manage | `{ workspaceId, kind: meta_lead_ads\|whatsapp\|instagram\|site_form\|email\|calendar, provider: meta\|whatsapp_cloud\|zapi\|evolution\|site\|resend\|calcom, config?, fieldMapping?, status?: disconnected\|connecting\|connected }` → `{ id, webhook_token, verify_token, status }`. Mescla `config`/`field_mapping` no JSON existente (upsert por `(workspace_id, kind)`); status padrão `connecting`. **Desvios:** `kind`×`provider` incompatíveis → `400 "Combinação de canal e provedor inválida."`; `config.base_url` de Z-API/Evolution precisa ser `https` (localhost só fora de produção) e nunca rede interna (`400` "Use um endereço https:// …" / "O … aponta para a rede interna e não é permitido.") |
| `test-integration` | manage | `{ workspaceId, kind }` → `{ ok, missing[], error? }` (**HTTP 200 mesmo com `ok:false`**). Sem integração salva: `400 "Configure a integração antes de testar."`. Confere credenciais (cofre da empresa → global → ambiente); Meta: `/me` + inscreve a Página (`subscribed_apps`); e-mail: domínio verificado no Resend; agenda: tipo de evento no Cal.com; WhatsApp Cloud: lista templates. Grava `status` connected/error e `last_error` |
| `disconnect-integration` | manage | `{ workspaceId, kind }` → `{ ok: true }` (status `disconnected`) |
| `load-meta-form-fields` | manage | `{ workspaceId, formId }` (id numérico) → `{ name, fields[{ key, label }] }`; falha → `502 "Não foi possível carregar os campos do formulário."` |
| `sync-whats-app-templates` | manage | `{ workspaceId }` → `{ count }`; só Cloud API (`400 "Templates existem apenas na API oficial do WhatsApp."`); upsert em `crm_wa_templates`; falha → `502 "Não foi possível sincronizar os templates."` |
| `send-whats-app-message` | write | `{ workspaceId, leadId, kind: text\|image\|audio\|template, body?, mediaUrl?, templateName?, templateLanguage?, templateParams?[] }` → `{ id, externalId }`. Erros (400): "Conecte o WhatsApp nas integrações do CRM." · "Este lead não tem telefone cadastrado." · "Lead descadastrado: envios bloqueados." · "Fora da janela de 24 horas: envie um template aprovado." (**só Cloud API**; Z-API/Evolution não têm janela) · "Escreva a mensagem." · "Informe a URL da mídia." · "Escolha um template."; falha do provedor → `502 "Não foi possível enviar a mensagem."` (a mensagem fica `failed` com o detalhe). Depois de enviar: interação `message_out`, `ai_active=false` e cadências do lead paradas (`human_takeover`) |
| `import-meta-costs-now` | manage | `{ workspaceId }` → `{ imported }` (insights `last_7d`, upsert por `(workspace_id, date, campaign_id)`); sem integração: `400 "Conecte o Meta Lead Ads primeiro."` |
| `save-channel-secret` | manage | `{ workspaceId, key: WHATSAPP_CLOUD_TOKEN\|ZAPI_TOKEN\|EVOLUTION_API_KEY\|RESEND_API_KEY\|CALCOM_API_KEY\|WHATSAPP_WEBHOOK_SECRET, value }` → `{ ok: true }`; `400 "Credencial inválida."` / `"Valor muito curto."` (< 8). Vai para o cofre cifrado (AES-256-GCM) e **nunca** volta |
| `channel-secrets-status` | read | `{ workspaceId }` → `{ KEY: "empresa"\|"servidor"\|"faltando" }` (só a origem, nunca o valor) |
| `list-failed-events` | manage | `{ workspaceId }` → últimos 50 `crm_webhook_events` com `status=failed`: `[{ id, source, external_id, error_message, created_at }]` |
| `reprocess-event` | manage | `{ workspaceId, eventId }` → `{ ok: true }`; reexecuta `ingest`/`handleInbound`/`handleInstagramInbound` do payload guardado; `400 "Evento não encontrado."` / `"Este tipo de evento não pode ser reprocessado."` / `"Integração não encontrada."`; falha → `502` com a mensagem e o evento continua `failed` |
| `send-instagram-message` | write | `{ workspaceId, leadId, body }` → `{ id, externalId }` (24 h do Direct; pausa a IA e para cadências) |
| `send-lead-email-now` | write | `{ workspaceId, leadId, subject, body }` → `{ id }` (id do Resend). HTML escapado + link de descadastro do `UnsubscribeLinkService` (HMAC 64 hex, preso ao lead e à empresa) + cabeçalho `List-Unsubscribe`; grava `email_out`. Erros: "Lead sem e-mail." · "Lead descadastrado: envios bloqueados." · "E-mail não configurado em CRM → Integrações." · "Remetente de e-mail não configurado." · "Chave do Resend (RESEND_API_KEY) não configurada." |
| `notify-meta-conversion` | write | (Task 7, §24.4) |

### 25.2 `POST /v1/crm-cadences/*`

Mensagem de negação (manage): `403 "Sem permissão para alterar cadências deste workspace."`.

| rota | nível | corpo → resposta |
|---|---|---|
| `save-cadence` | manage | `{ workspaceId, id?, name, description?, triggerType: source\|campaign\|stage\|tag\|manual, triggerValue?, isActive, steps[] (≤50), exitRules, templateKey? }` → `{ id }`. `400 "Informe o nome da cadência."` / `"Adicione ao menos um passo."`. Passo = `{ channel: wa_text\|wa_template\|email\|call_task, delay_minutes (0–525600), window?{days[],start,end}, message?, subject?, template_name?, template_language?, template_params?[], fallback_template? }` (campo desconhecido → `400`). **Desvio:** atualizar por `id` é escopado ao workspace (`404 "Cadência não encontrada."`) |
| `delete-cadence` | manage | `{ workspaceId, id }` → `{ ok: true }` (só apaga do próprio workspace) |
| `install-cadence-templates` | manage | → `{ created }` (os modelos prontos que faltam (4 no protótipo), inativos) |
| `enroll-leads` | write | `{ workspaceId, cadenceId, leadIds[≤500] }` → `{ enrolled }`. Pula quem já está em andamento ou descadastrado. Qualquer lead/cadência de outro workspace → `404` **e ninguém é matriculado** |
| `stop-lead-cadences` | write | `{ workspaceId, leadId }` → `{ stopped }` |
| `run-cadences-now` | manage | `{ workspaceId }` → `{ executed, skipped, slaTasks }`. **Desvio:** executa só as cadências DESTA empresa (o protótipo executava as de todas) |

**Motor** (`CadenceService`): o run vencido (`status=running`, `next_run_at <= now`) é **reservado por lease atômico** — `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED) RETURNING` grava `lease_token` + `lease_until` (10 min); toda escrita seguinte exige o token e o passo é **avançado antes de enviar** (queda no meio perde um passo, nunca duplica). Duas execuções simultâneas (cron + "Executar agora" + várias instâncias) nunca enviam o mesmo passo duas vezes. Saídas: opt-out, humano assumiu (`ai_active=false`), mudança de etapa, ganho/perdido, resposta do lead (cria tarefa "Responder … — respondeu à cadência" se o SDR não atende), cadência inativa. Janela padrão seg–sex 08–20 h (America/Sao_Paulo; fora dela reagenda em saltos de 15 min); limite por hora `crm_settings.wa_hourly_limit` (30; adia 20 min). Cloud API fora das 24 h: passo `wa_text` vai como `fallback_template` ou fica `skipped`; Z-API/Evolution mandam texto (sem janela; template vira texto). Passo e-mail sem Resend conectado e `call_task` viram tarefa. Lead só do Instagram (sem telefone) recebe o `wa_text` pelo Direct. Migração `20261002160000_cadence_run_lease`: colunas `lease_until`/`lease_token` e unicidade `(cadence_id, lead_id)`. **Correção (rodada 1):** o cron e "Executar agora" reservam no máximo **25** runs por rodada; toda escrita do run exige também `status='running'` (uma parada por resposta/opt-out no meio do passo não é sobrescrita); falha ao gravar interação/evento DEPOIS do envio só é registrada no log (o run avança); a matrícula por gatilho (etapa/tag/campanha) ignora leads já matriculados e vai do mais antigo ao mais novo (200 por rodada), então nenhum lead fica de fora.

### 25.3 `POST /v1/crm-sdr/*`

Mensagem de negação (manage): `403 "Sem permissão para configurar o agente deste workspace."`.

| rota | nível | corpo → resposta |
|---|---|---|
| `get-sdr-agent` | read | `{ workspaceId }` → `{ agent \| null, documents[{ id, file_name, size_bytes, created_at }] (sem o texto), runs[25 últimas: id, mode, inbound_text, reply_text, score, handoff, status, error_message, model, input_tokens, output_tokens, duration_ms, created_at] }` |
| `save-sdr-agent` | manage | `{ workspaceId, isActive, name, persona, tone, goal, knowledgeText, questions[{key,question,weight}], minScore (0–100), schedulingLink \| null, availableSlots[], businessHours{timezone,days[],start,end}, offhoursMessage, maxMessages, handoffTriggers[], model? }` → linha `crm_sdr_agents`. `model` só vale se for `openai/gpt-6-astra`, `google/gemini-3.1-flash` ou `google/gemini-3.1-pro` (outro é ignorado). `400 "Não foi possível salvar o agente. Tente novamente."` |
| `upload-sdr-document` | manage | `{ workspaceId, fileName, mimeType, contentBase64 }` (≤ 5 MB) → `{ ok, characters }`. PDF com `unpdf` ou texto UTF-8; guarda ≤ 200.000 caracteres. `400`: "Salve a configuração do agente antes de enviar arquivos." · "Arquivo muito grande (limite de 5 MB)." · "Não foi possível ler este arquivo. Envie um PDF com texto ou um arquivo .txt." · "O arquivo não contém texto legível." |
| `delete-sdr-document` | manage | `{ workspaceId, documentId }` → `{ ok: true }` |
| `test-sdr-agent` | read | `{ workspaceId, history[{ role: user\|assistant, content }] (≤60) }` → `{ reply, decision, durationMs, inputTokens: null, outputTokens: null }`; qualquer falha → `502 "Não foi possível executar o agente agora. Tente novamente."` (como o protótipo). Grava `crm_sdr_runs` com `mode=test`; não muda lead nenhum |

**Runtime** (`SdrService`): disparado por mensagem recebida (WhatsApp e Instagram, via `CRM_CHANNEL_HOOKS`). Pula agente inativo, lead descadastrado ou `ai_active=false`; passou de `max_messages` mensagens → pausa a IA e entrega a humano; fora do horário de atendimento responde `offhours_message` uma vez por 12 h; prompt = persona/tom/objetivo/regras + perguntas com peso + base de conhecimento (texto + até 10 documentos × 8.000 caracteres) + horários livres reais do Cal.com + dados do lead + últimas 20 mensagens; chamada pelo `AiService.json` (chave própria OpenAI/Gemini da empresa → gateway `AI_GATEWAY_URL`) com o schema estrito do protótipo (`resposta, campos_extraidos, score, temperatura, proxima_etapa, transferir_humano, motivo, horario_escolhido`); modelo recusado (400/404) cai para o padrão. Decisão aplicada: score/temperatura/cidade/e-mail no lead; etapa **por nome** (qualificado, reunião agendada, contato iniciado, perdido→etapa marcada como perdida) com `crm_stage_history` (na mesma transação); `perdido`/transferência pausam a IA, param cadências e criam a tarefa "Assumir conversa: …"; `reuniao_agendada` reserva o horário no Cal.com se ele estiver entre os livres e o e-mail for conhecido (anexa a confirmação à resposta), cria a tarefa e a nota. Respostas saem pelo canal com autor `ai`. Tokens de uso não são registrados (`input_tokens/output_tokens = null`: o `AiService` não os expõe).

### 25.4 Leituras diretas de tabela — `GET /v1/workspaces/:workspaceId/crm/*` (read; estranho `403`)

| rota | resposta |
|---|---|
| `GET /crm/conversations` | até 200 conversas por `last_message_at` desc (nulos por último): `[{ id, phone, unread_count, last_message_at, last_message_preview, lead_id, crm_leads: { id, name, owner_id, unsubscribed, phone } \| null }]` |
| `GET /crm/leads/:leadId/conversation?channel=whatsapp\|instagram` | conversa mais recente do lead no canal `{ id, window_expires_at, unread_count, provider }` ou `null` (instagram = `provider=instagram`; whatsapp = os demais) |
| `GET /crm/conversations/:id/messages` | `[{ id, direction, message_type, body, media_url, status, created_at }]` por `created_at` (só do workspace) |
| `GET /crm/wa-templates?status=APPROVED` | `[{ name, language, status, body_preview }]` por nome |
| `GET /crm/quick-replies` | `[{ id, title, body }]` |
| `GET /crm/integrations` | linhas de `crm_integrations`. **Desvio:** quem não é owner/admin recebe `webhook_token` e `verify_token` vazios |
| `GET /crm/cadences` · `/cadence-events` · `/cadence-runs` | `crm_cadences.*` por criação · `[{ cadence_id, step_index, event, message_id }]` · `[{ cadence_id, status, stop_reason, step_index, next_run_at }]` |

### 25.5 Webhooks (públicos; mesmo caminho via rewrite do web)

Autenticação: o token da URL é o `webhook_token` da integração (tipo certo); 404 se não existir.

- `GET /api/public/webhooks/whatsapp/:token` e `GET /api/public/webhooks/meta/leadgen/:token` — verificação da Meta: `hub.mode=subscribe` e `hub.verify_token` igual (**tempo constante**) ao `verify_token` → devolve `hub.challenge` (text/plain); senão `403 Forbidden`.
- `POST /api/public/webhooks/whatsapp/:token` — **Cloud API:** `x-hub-signature-256` (HMAC-SHA256 do **corpo bruto** com o App Secret do ambiente/cofre, tempo constante) → `401 Invalid signature`. **Z-API / Evolution:** não assinam; vale o token da URL e, **se a empresa salvou `WHATSAPP_WEBHOOK_SECRET`**, o cabeçalho `x-webhook-secret`, `Client-Token`, `apikey` ou `Authorization: Bearer` precisa bater (tempo constante) → senão `401 Invalid secret`. JSON inválido → `400`. Cada mensagem passa pelo livro `crm_webhook_events` (`source=whatsapp_message`, único por `(source, external_id)`; falha/`processing` travado > 10 min é reprocessável): reenvio do mesmo id não duplica. **Só mensagem recebida vira mensagem:** Z-API aceita apenas `type=ReceivedCallback` (status/entrega/presença são ignorados), Evolution apenas `event=messages.upsert`; `isGroup`, `fromMe`/`key.fromMe` e payload sem texto nem mídia respondem `200` sem efeito algum. **Idempotência:** índice único parcial `crm_messages_external_idx` `(workspace_id, external_id)` (o do protótipo; a migração `20261005120000_crm_messages_external_id_uidx` removeu duplicatas antigas das recebidas e criou um índice só-recebidas que a `20261005130000_drop_redundant_crm_messages_in_uidx` apagou por ser redundante). O índice cobre as duas direções: se, no envio (WhatsApp ou Instagram, inclusive a resposta privada a comentário), o provedor devolver um id já usado (P2002), a mensagem já entregue continua `sent`, sem `external_id`, e nada é lançado nem marcada `failed`. Na recepção, a reentrega do mesmo id não grava, não soma `unread_count`, não para cadência nem aciona o SDR; o SDR roda uma vez por lead por vez. Sempre `200 ok` depois de processar (falha individual fica `failed`, não é reenviada) + recibos (`sent/delivered/read/failed`) atualizam `crm_messages.status`. Lead novo = origem `whatsapp` (ou `click_to_whatsapp` com anúncio), criado sob trava por número; mídia da Cloud é baixada, guardada e descrita/transcrita para o SDR; opt-out (sair, parar, descadastrar, stop) descadastra, desliga a IA e para cadências; resposta para cadências (`replied`); depois o SDR.
- `POST /api/public/webhooks/meta/leadgen/:token` — assinatura obrigatória (`401`); `leadgen_id` numérico; livro `source=meta_leadgen`; falha em qualquer lead → `500 retry later` (a Meta reenvia). Lead com LGPD, mapeamento de campos, dedupe por telefone/e-mail, etapa inicial, histórico e cadência da origem.

### 25.6 Crons (`x-cron-secret` = `CRM_CRON_SECRET` ou `cron_tokens.crm_cadences` / `crm_daily`; `401` sem)

- `POST /api/public/cron/crm-cadences` → `{ executed, skipped, triggered, sla_tasks }` (matricula gatilhos de etapa/tag/campanha → executa até 200 runs com lease → alertas de SLA "SLA estourado em {etapa} — {lead}"); falha → `500`. Heartbeat `crm-cadences` (ok/error).
- `POST /api/public/cron/crm-daily` → `{ costs: [{ workspace_id, imported? \| error? }] }` (custos de ontem de cada integração `meta_lead_ads` conectada). Heartbeat `crm-daily`.
- Pelo agendador interno (`SCHEDULER_ENABLED=true`, UMA instância): jobs `crm-cadences-5min` (`*/5 * * * *`) e `crm-daily` (`10 9 * * *`, UTC) com os mesmos heartbeats.

### 25.7 Provedores externos e variáveis

Toda saída passa por `EXTERNAL_FETCH` (DNS verificado e fixado; rede interna recusada; redirecionamento **nunca** seguido). Z-API/Evolution usam o `base_url` da empresa (validado ao salvar e a cada envio). Hosts oficiais: Cloud API `graph.facebook.com/v21.0`, Resend `api.resend.com`, Cal.com `api.cal.com/v2`; só fora de produção podem ser trocados por `META_GRAPH_BASE_URL`, `RESEND_API_URL` e `CALCOM_API_URL` (provedores falsos de smoke/browser-check: `api/scripts/fake-providers.mjs` e `fake-graph.mjs`). Segredos (`WHATSAPP_CLOUD_TOKEN`, `ZAPI_TOKEN`, `EVOLUTION_API_KEY`, `RESEND_API_KEY`, `CALCOM_API_KEY`, `WHATSAPP_WEBHOOK_SECRET`) ficam no cofre (empresa → global → ambiente) e nunca saem do servidor.

## 26. Stories das vagas do Freela — `/v1/workspaces/:workspaceId/vacancy-stories/*`

Só empresas de `VACANCY_STORIES_WORKSPACE_IDS` (regra em `common/config/vacancy-workspaces.ts`; fora da lista: 404 `NOT_FOUND` "Página não encontrada." em toda rota, conferido ANTES do acesso — até membro sem papel recebe 404; para tirar uma empresa da lista, **Desligar** antes — o README explica) · depois `WorkspaceAccessGuard` (GET = read, resto = write) · `manage` = enable/disable/auto-publish. `StoryView`, `StoryDetail` e o estado da prévia: ver depois da tabela.

`VacancySettingsView` (Task 7; a 1ª leitura cria a configuração com os padrões — desligado, aprovar antes, 08:00–21:00, até 10/dia,
antecedência 120 min, OpenAI):

```ts
{
  enabled: boolean, enabled_at: string | null /* marca d'água: só vagas publicadas depois */, auto_publish: boolean,
  template: { asset_id: string, url: string | null, landscape: boolean, texts_count: number } | null,
  template_bg: string | null /* "#rrggbb", cor da borda do modelo */, cities: string[] /* vazio = todas */, daily_cap: number | null /* null = sem limite */,
  window_start: "HH:MM", window_end: "HH:MM", min_lead_minutes: 60 | 120 | 240 | 360, vendor: "openai" | "gemini",
  last_poll_at: string | null, last_poll_ok_at: string | null, last_poll_error: string | null,
  recent_cities: { city: string, count: number }[] /* vagas recentes da vitrine: pela consulta do job, pelo envio da arte modelo e pela prévia (B6) */,
  instagram: { connected: boolean, username: string | null },
  today: { posted: number, scheduled: number, cap: number | null } /* dia de Brasília por published_at ?? scheduled_at ?? created_at */,
  pending_approval: number, counts: { ready: number /* ready|approved|scheduled */, to_approve: number /* pending_approval */ },
  ai_error: string | null, ai_error_at: string | null, preview: PreviewState | {} /* {} = nunca gerou; ver abaixo */,
  qr_enabled: boolean, qr_enabled_at: string | null /* 24/11/2026: QR da vaga no rodapé da arte (§26, "QR da vaga") */,
  publish_quota: number /* 24/11/2026 (P1/P9): limite de publicações em 24 h que a Meta informou (`instagram_accounts.publish_quota_total`) ou 25; a ajuda do máximo e o aviso (máximo > limite − 10) usam ele */,
  publishing_blocked: { reason: "permission" | "token", since: string } | null /* 24/11/2026: bloqueio de publicação aberto (§22.6); o cartão diz "Pausado" */,
  recent_outcomes: { n: number, first_try: number, redone: number, fallback: number, not_posted: number } /* últimos 20 entregues ou não postados, só das diárias */,
  week: { total: number, fallback: number } /* stories de vaga das diárias criados nos últimos 7 dias */,
  style_refs_enabled: boolean /* Fatia 5 do Pinterest automático; padrão false (desligado) */,
  style_brand: { id: string, name: string } | null /* a marca das vagas (a mesma da arte modelo), lida com workspace_id */,
  style_refs_in_use: number /* quantas referências a escolha usaria agora: próprias + Seleção, até 4 (0 sem marca) */,
  clt: CltSettingsView /* 25/11/2026: vagas fixas (CLT), ver "Vagas fixas (CLT)" abaixo */
}
```

**Vagas fixas (CLT)** (Fase 3, desenho `2026-11-24-vagas-clt-link-design.md` §2.4.3; UI §3–§4). Segunda fonte da mesma fila
(`vacancy_stories.source = 'freela_clt'`, post `ig_posts.source = 'vacancy'` com `creative_brief.vacancy.kind = 'clt'`): vitrine
`GET {FREELA_PUBLIC_API_URL}/v1/fixed-jobs/public/recent?limit=100` e `GET …/v1/fixed-jobs/public/:id` (404 = fechada, vencida ou
inexistente; só o 404 fecha — 200 fora do formato = vitrine fora, tenta de novo). Interruptor e limite por dia **próprios** (`clt_enabled`, `clt_daily_cap` 1–100 ou null = sem limite, padrão 2; sem limite, só gera com mais de 10 de espaço na cota da Meta, que fica para as diárias); a cota da Meta, a folga, a janela,
o espaço de 15 min, o "postar sozinho" (`auto_publish`), a lista de cidades, o QR (`qr_enabled`) e o bloqueio de publicação (§22.6) são
**compartilhados** com as diárias. As diárias não mudam de comportamento: `enabled`, `daily_cap`, `today`, `counts` e "desligar" valem só
para elas (posts de antes deste lote contam como diária).

```ts
CltSettingsView = {
  enabled: boolean, enabled_at: string | null, daily_cap: number | null /* 1–100; null = sem limite */, backlog_days: 0 | 7 | 14 | 30 /* padrão 14 (decisão do dono) */,
  since: string | null /* marca d'água: enabled_at − backlog_days; só vagas fixas publicadas depois entram */,
  promo_days: 30 /* "divulgar até" = mín(expiresAt, publishedAt + 30 dias) */,
  last_poll_at: string | null, last_poll_ok_at: string | null, last_poll_error: string | null,
  today: { posted: number, scheduled: number, cap: number | null }, counts: { ready: number, to_approve: number },
  has_brand: boolean /* sem marca, ligar responde 400 */, qr_available: boolean /* a página pública /vagas-fixas/<id> está configurada (FREELA_FIXED_JOB_PAGE_URL) */,
  ai_error: string | null, ai_error_at: string | null /* revisão 24/11: aviso vermelho da IA só das vagas fixas (`clt_ai_error`); o
    `ai_error` de fora do bloco é só das diárias — cada tipo grava e apaga o seu (a entrega de um não apaga o aviso do outro) */,
  preview: PreviewState | {} /* revisão 24/11: prévia da vaga fixa (`clt_preview`, `kind: 'clt'`); a das diárias fica em `preview` */
}
```

- `PATCH …/settings` aceita também `clt_daily_cap` (inteiro 1–100 ou null = sem limite) e `clt_backlog_days` (0, 7, 14 ou 30); sem padrão no DTO. O retroativo
  vale no momento de ligar: com a CLT ligada, mudar `clt_backlog_days` → `422 { code: "CLT_BACKLOG_LOCKED", message: "Desligue as vagas fixas
  para mudar esta opção. Ela vale para o momento em que você liga." }` e nada do PATCH muda (o mesmo valor salvo passa; a gravação é
  condicional a `clt_enabled = false`). O web trava as opções com a CLT ligada.
- `POST …/vacancy-stories/clt/enable` (manage) → `VacancySettingsView`. Não exige arte modelo; exige marca (a logo vem dela): sem `brand_id`,
  grava a marca mais antiga da empresa; sem nenhuma → `400 "Cadastre uma marca em Marcas antes de ligar."`. `clt_enabled_at` = agora (com
  o retroativo, a marca d'água é `clt_enabled_at − clt_backlog_days`). Já ligado = nada muda. Atividade `vacancy_stories.clt_enable`.
- `POST …/vacancy-stories/clt/disable` (manage) → `{ ok: true, cancelled }`: cancela só as linhas e os posts CLT ainda não publicados, com
  o motivo "Os stories das vagas fixas foram desligados."; diárias intactas. Atividade `vacancy_stories.clt_disable`. Desligar as diárias
  (`/disable`, ou a arte modelo apagada) não toca a CLT.
- `GET …/stories?filter=&kind=diaria|clt` (ausente = as duas: as 100 mais novas de cada tipo, juntas da mais nova para a mais velha); cada item ganha `kind: 'diaria' | 'clt'` e `promote_until` (CLT: o
  "divulgar até"; diária: `null`). Linha CLT: `funcao` = cargo (sem "CLT" no fim), `estabelecimento` = empresa limpa, `valor` = salário
  ("R$ 1.874,32", "R$ 2.000 a R$ 2.500"; a tela acrescenta "/mês"), `quando` = "divulgar até 24/12", `cidade` = "Jundiaí – SP" ou
  `null`, `freela_url` = página pública da vaga fixa ou `null` enquanto `FREELA_FIXED_JOB_PAGE_URL` estiver vazia (diária: sempre string).
- `POST …/preview` aceita `{ kind: 'clt' }` (sem padrão): prévia da arte "Vaga fixa CLT" com a vaga fixa mais recente que serve (com
  salário, sem "teste") ou a de exemplo; não exige arte modelo. Grava em `clt.preview` (coluna `clt_preview`, `kind = 'clt'`), **não** em
  `preview`: a prévia das diárias (e o QR liberado por ela) fica intacta. Uma prévia por vez por empresa (409 vale entre os dois tipos). Uma
  prévia CLT antiga gravada em `preview` (antes da revisão de 24/11) continua sem destravar o QR das diárias.
- Triagem CLT (motivos gravados): "teste" na empresa, no título ou no cargo → "Parece vaga de teste: …"; sem salário → "A vaga fixa não
  tem salário informado."; sem cidade com a lista de cidades preenchida → "A vaga fixa não tem cidade para conferir com a sua lista."
  (lista vazia: sai **sem** o cartão Cidade); cidade fora da lista → "Cidade fora da sua lista: {cidade}."; prazo passado → "O prazo para
  divulgar esta vaga fixa terminou em {dd/mm}.". Antecedência = 0 (o prazo é o "divulgar até").
- Motivos CLT na fila: limite → "Não coube no máximo de {n} stories de vagas fixas por dia até {dd/mm}."; começou/venceu antes de ir ao ar
  → "O prazo para divulgar esta vaga fixa terminou antes de ir ao ar."; guarda com 404 → "A vaga fixa foi fechada ou venceu no Freela.";
  ninguém aprovou → "Ninguém aprovou a tempo. O prazo era {dd/mm}."; bloqueio (P19) → "Não foi ao ar: o Instagram recusava as publicações
  desta empresa desde {…}, e o prazo para divulgar esta vaga fixa terminou em {dd/mm}.".
- Cron (`POST /api/public/cron/vacancy-stories` e o job `vacancy-stories-10min`): as etapas são as mesmas; com alguma empresa com as vagas
  fixas ligadas, `poll` ganha `clt: { workspaces, inserted, skipped, error? }` (a queda da vitrine CLT também marca a rodada como falha).
- Desligar e religar a CLT: as vagas fixas que o "desligar" tirou da fila antes de virar story (sem post) e ainda no prazo voltam para a fila.
- Contato (revisão de 24/11): cargo, escala e benefícios com telefone (com DDD em qualquer separação, ou sem DDD com separador), e-mail,
  @perfil ou link (inclusive domínio sem "www" e `wa.me`) não vão para a arte nem para a lista: o título com contato dá lugar ao cargo do
  Freela, a escala escrita com contato some (sai sem o cartão) e o benefício com contato sai da lista. Título e cargo com contato → pula
  com "O título e o cargo da vaga fixa trazem contato (telefone, e-mail ou link); sem cargo, a arte não sai." (também no "Criar story
  mesmo assim").
- Geração: um lote por tipo — primeiro as diárias (empresas com as diárias ligadas, por início, até 100), e só se sobrar vez na rodada
  (2 por rodada) as vagas fixas (empresas com a CLT ligada, as mais novas primeiro, até 100). Uma fonte nunca ocupa o lote da outra.
- QR da CLT: só com `qr_enabled` **e** `FREELA_FIXED_JOB_PAGE_URL` (ex.: `https://freelaservicos.com.br/vagas-fixas/`); o link é
  `{url}{id}?o=ig`. Variável vazia = arte CLT sem QR (a página pública ainda não está no ar).

Estilo nas vagas (Fatia 5): com `style_refs_enabled` ligado, a 1ª foto do story leva só paleta, luz e clima, em frases afirmativas, das
referências da marca (assunto "Vaga de {função}"; nada de negação nem objeto com escrita — palavras de negação e radicais como letreiro,
garrafa, rótulo, neon, fachada, cartaz saem antes de chegar ao gerador). A 2ª tentativa vai sem essas frases. Vale para a prévia. O post de
vaga grava `ig_posts.style_refs { own, library, brand_id }` quando o interruptor está ligado (vazio se a foto aceita não seguiu referências, ou
foi a 2ª) e `null` com ele desligado; trocar a mídia por arte própria (envio ou Biblioteca) zera o registro.

Erros do envio da arte modelo (400): "Esse arquivo não serve. Envie uma imagem PNG ou JPG." (tipo pelo conteúdo; WEBP fora — R19) · "A imagem tem
{x} MB e o máximo é 10 MB. Envie uma menor." · "A imagem é pequena demais. Envie uma arte com pelo menos 600 pixels de largura e de altura." (lado menor) · "Cadastre uma
marca em Marcas antes de enviar a arte modelo."; falha da IA na leitura dos textos = o erro da IA (502), nada fica gravado.

| Rota | Nível | Corpo | Resposta |
|---|---|---|---|
| `GET settings` | read | — | `VacancySettingsView` (Task 7) |
| `PATCH settings` | write | `{ cities?: string[]≤50, daily_cap?: 1..100 \| null (sem limite), window_start?: "HH:MM", window_end?: "HH:MM", min_lead_minutes?: 60\|120\|240\|360, vendor?: "openai"\|"gemini", style_refs_enabled?: boolean }` | view; 400 "O início precisa ser antes do fim." · formato errado → 400 "Use um horário como 08:00." |
| `POST enable` | manage | — | view; 400 "Envie a arte modelo para poder ligar." |
| `POST disable` | manage | — | `{ ok: true, cancelled: number }` |
| `POST auto-publish` | manage | `{ auto_publish: boolean }` | view + `moved_to_approval: number` — voltar para "Eu aprovo" (`false`), na mesma transação: stories de vaga `ready\|approved\|scheduled` sem `approved_at` (ninguém aprovou) → `pending_approval` + `creative_brief.vacancy.requires_approval: true` + `scheduled_at: null`, jobs pendentes cancelados; `moved_to_approval` = quantos voltaram (0 ao ligar). Aprovados por alguém e `publishing` ficam |
| `POST template` | write | multipart `file` (PNG/JPG, ≤ 10 MB) | view + `warning: "landscape" \| null`; também preenche `recent_cities` com a vitrine (B6; vitrine fora = ficam como estavam) |
| `POST preview` | write | `{ qr?: boolean }` (24/11/2026, sem padrão) | `{ ok: true }` (segundo plano; o andamento fica em `settings.preview`); 409 "Já existe uma prévia sendo criada." se outra começou há < 10 min; 400 "Envie a arte modelo antes de gerar a prévia.". Com `qr: true` (ou com o QR já ligado) a prévia sai com o QR da vaga no rodapé, mesmo com o interruptor desligado, e grava `preview.qr` (abaixo) |
| `POST qr` (24/11/2026) | manage | `{ qr_enabled: boolean }` | view. Ligar exige `preview.status = "done"` e `preview.qr.read_ok = true` → senão `422 { error: { code: "QR_PREVIEW_REQUIRED", message: "Gere uma prévia com o QR para poder ligar." } }`; desligar sempre pode. Grava `qr_enabled_at` (null ao desligar) e a atividade `vacancy_stories.qr` `{ qr_enabled }`. Não refaz nada: só as artes criadas depois saem com (ou sem) o QR. O `PATCH settings` **não** aceita `qr_enabled` |
| `GET stories?filter=all\|live\|not_posted` | read | — | `StoryView[]`: as 100 linhas mais novas (`created_at desc`), filtradas depois — `live` = `display: 'live'` (no ar agora), `not_posted` = `skipped\|cancelled\|failed` |
| `GET stories/:id` | read | — | `StoryDetail`; id de outra empresa ou inexistente → 404 "Não achamos este story. Ele pode ter sido apagado; atualize a tela." (vale para toda rota `stories/:id`) |
| `POST stories/:id/dont-post` | write | `{ feedback?: "texto_errado"\|"foto_estranha"\|"nao_divulgar" }` | `{ ok: true }` — antes da entrega (`new\|waiting\|generating`) a linha vira `cancelled`; entregue e não publicado (`pending_approval\|approved\|ready\|scheduled`) → post `cancelled` + jobs pendentes cancelados + `rejection_reason` e a linha (continua `handed_off`) com `skip_reason` = "Você escolheu não postar."; já não postado → só grava o `feedback` (idempotente) |
| `POST stories/:id/post-now` | write | — | `{ ok: true }` — só `waiting_window\|waiting_cap`: post → agendado em agora + 1 min (fura janela, limite e espaço; a guarda ainda confere a vaga); linha esperando o limite → `new` com `post_now`; Instagram desconectado → 400 "O Instagram está desconectado. Reconecte em Visão geral e tente de novo." |
| `POST stories/:id/create-anyway` | write | — | `{ ok: true }` — só `skipped\|cancelled\|expired` (ou entregue com o post cancelado/apagado): confere a vaga VIVA na vitrine (R30; a triagem não roda de novo): fechada → 400 "A vaga não está mais aberta no Freela."; vitrine fora → 400 "Não conseguimos consultar a vaga no Freela agora. Tente de novo em alguns minutos."; sem valor → 400 "A vaga não tem valor informado."; sem cidade → 400 "A vaga não tem cidade informada."; já começou → 400 "A vaga começou antes de ir ao ar."; a menos de antecedência + 15 min → 400 "A vaga começa {Qua, 29/10} às {15h}. Para dar tempo de divulgar, o story teria de ir ao ar até as {12h45}." (prazo = início − antecedência − 15 min; ver "Motivos gravados") Passou → a linha volta a `new` com `forced: true`, `ig_post_id: null` e os dados vivos da vaga |
| `POST stories/:id/redo` | write | — | `{ ok: true }` — "Refazer a arte" (entregue e não publicado): post `cancelled` (+ jobs), linha `new` com `redo_count + 1`; no teto (D11, 3) → 400 "A arte desta vaga já foi refeita 3 vezes, o máximo. Aprove, toque em Não postar ou envie a sua própria arte pelo editor." · "Tentar de novo" (linha `failed` ou post `failed`): linha `new` sem contar refação |

Erros comuns às ações (400): "A situação deste story mudou enquanto você olhava. Já atualizamos a tela; confira e tente de novo." (a ação não vale para a situação atual,
ou o story mudou entre a leitura e a escrita) · "Ligue os stories das vagas para usar esta ação." (post-now, create-anyway e redo com
a função desligada). Cada ação entra no log de atividade (`vacancy_stories.dont_post|post_now|create_anyway|redo`).

`StoryView` (textos da UI §4; horários em Brasília):

```ts
{
  id: string, external_id: string, status: "new"|"skipped"|"waiting"|"generating"|"handed_off"|"failed"|"expired"|"cancelled" /* da linha */,
  display: "queued"|"generating"|"waiting_window"|"waiting_cap"|"paused"|"paused_ready"|"to_approve"|"ready"|"live"|"was_live"|"skipped"|"cancelled"|"failed"
    /* paused/paused_ready (24/11/2026, só com o bloqueio de publicação aberto): linha esperando o bloqueio para criar a arte ("Esperando o Instagram
       voltar") e post pronto/agendado parado por ele ("Pronto, esperando o Instagram voltar"); com o bloqueio aberto, can.post_now = false */,
  label: string   /* "Na fila para criar a arte" · "Criando a arte" · "Esperando o horário" · "Esperando a vez" · "Esperando sua aprovação" ·
                     "Pronto, vai ao ar às 14h50" (sem horário: "Pronto para ir ao ar") · "No ar até amanhã às 14h50" · "Ficou 24 h no ar" ·
                     "Não virou story" · "Não foi ao ar" · "Não conseguimos criar o story" */,
  support: string | null /* apoio: "Tentativa 2 de 3" (contador ao vivo do gerador: `mismatch_attempts` + 1, máx. 3 — R28) ·
                     "Vai ao ar às 8h" / "amanhã às 8h" / "dia 31/10 às 8h" (calculado na hora: pode dizer "amanhã") ·
                     "O máximo de hoje (10) já está preenchido. Vai ao ar amanhã às 8h, se ainda der tempo de divulgar." (número = o máximo
                     por dia dos Ajustes) · espera do limite da Meta: "A conta está perto do limite do Instagram (25 publicações em 24 h, somando
                     os posts normais). Vai ao ar amanhã às 8h." ·
                     "Aprove até 16h. Depois disso não dá tempo de divulgar." (a tela usa este texto, não calcula o prazo) ·
                     na fila depois de erro da IA/sem Instagram: o motivo da espera ("Esperando o Instagram ser reconectado para criar a
                     arte." · "A IA não devolveu uma arte que dê para usar. Tentamos de novo sozinhos em alguns minutos." · "A IA não conseguiu
                     criar a arte: {erro do provedor}.") · pronto sem horário: o `last_error` do post */,
  reason: string | null  /* motivo de skipped/cancelled/failed: `skip_reason` da linha; post cancelado: `skip_reason` ?? ("Você escolheu
                     não postar." se `rejection_reason`) ?? `last_error`; post failed: "O Instagram recusou a publicação: {last_error}." */,
  funcao: string, estabelecimento: string | null /* null = não sai na arte */, contractor_name: string | null /* cru, p/ "parece de teste ({nome})" */,
  valor: string | null /* "R$ 150" */, quando: string /* "Sáb 31/10 · 18h às 23h" */, cidade: string | null,
  starts_at: string, approve_until: string | null /* só em to_approve: início − antecedência − 15 min, puxado para dentro da janela */,
  scheduled_at: string | null, published_at: string | null, permalink: string | null, thumb_url: string | null, media_url: string | null,
  attempts: number /* tentativas da IA registradas */, used_fallback: boolean, redo_count: number, ig_post_id: string | null,
  is_test: boolean /* "teste" no nome da empresa ou no título */, freela_url: string /* https://www.freelaservicos.com.br/vagas/{external_id} (B7) */,
  own_art: boolean /* R29: mídia trocada por "Enviar minha própria" (último passo do ai_generation_log = upload) */,
  check_alert: string[] | null /* A3: entregue na reserva e a leitura achou na arte texto que não devia estar lá (R22) — os textos achados
                     (`creative_brief.vacancy.check_alert`; posts antigos: os `forbidden` da última tentativa); arte da IA aprovada, arte
                     própria, leitura que falhou (T9: espera aprovação, mas não há texto a mostrar — ver `check_unread`) ou antes da entrega: null */,
  check_unread: boolean /* R40/M3: entregue na reserva e a leitura NÃO conseguiu ler a arte (erro na última leitura, T9 — espera aprovação)
                     (`creative_brief.vacancy.check_unread`, gravado na entrega; posts antigos: erro na última tentativa da reserva). A tela
                     mostra "A conferência não conseguiu ler esta arte. Olhe antes de aprovar." no lugar do "✓ Conferido" (cartão "Para
                     aprovar", Aprovações e o detalhe, no lugar da linha da reserva). Arte da IA, arte própria, leitura que respondeu (com
                     ou sem `check_alert`) ou antes da entrega: false */,
  fallback_kind: "photo" | "plain" | null /* B1: versão de reserva com foto (textos do sistema sobre uma foto) ou sem foto (sobre as cores da
                     arte); null = arte da IA, arte própria ou antes da entrega */,
  wait_kind: "cap" | "instagram" | "window" | "spacing" | null /* B3, só em waiting_cap|waiting_window: máximo do dia · limite de 25
                     publicações da Meta · fora do horário para postar · empurrado pelos 15 min entre stories com a janela aberta */,
  can: { approve /* to_approve e agora < approve_until (A4). Depois do prazo o `display` CONTINUA `to_approve` até a expiração cancelar
                     (rodada seguinte do job, ≤ 10 min): a lista "Para aprovar" do web = `display === 'to_approve' && can.approve` —
                     aprovar = POST /v1/instagram/approve-post */, dont_post /* na fila, esperando, para aprovar, pronto (não publicando) */,
         post_now /* waiting_window|waiting_cap */, create_anyway /* skipped|cancelled, motivo ≠ fechada/sem valor/sem cidade, início − antecedência − 15 min > agora (R30) */,
         redo /* entregue e não publicado, redo_count < 3 */, retry /* linha ou post failed */: boolean }
         /* post_now, create_anyway, redo e retry: false com a função desligada */
}
```

Situação de post agendado para depois: mesmo dia com a janela aberta → `ready`; janela fechada agora → `waiting_window`; empurrado para
outro dia com a janela aberta → `waiting_cap` se o limite de hoje está cheio (ou, sem ele, se a conta está sem espaço no limite da Meta),
senão `waiting_window`. `expired` aparece como `cancelled`;
linha `waiting` que não é do limite (erro da IA, vitrine fora) aparece como `queued` com o motivo no `support`.

`StoryDetail` = `StoryView` & `{ checks: FieldCheck[], attempts_log: AttemptLog[], alt: string }`:
- `checks`: entregue → `{ key, label, ok, read: null, expected }` para função, valor, data, horário de início, horário de fim, cidade (e
  estabelecimento quando sai na arte); `ok` pelos `checked_fields` do post (reserva: todos `true`, texto do sistema). O texto lido pela IA
  não é guardado — o campo errado de cada tentativa está em `attempts_log[].wrong`. Antes da entrega: `[]`.
- `own_art` (R29): a mídia foi trocada por "Enviar minha própria" (último passo do `ai_generation_log` do post = `upload`) → `checks: []`
  (a tela mostra "A sua arte não passa pela conferência.").
- `attempts_log`: `{ n, at, kind: "ai"|"fallback_photo"|"fallback_plain", ok, wrong: FieldKey[], forbidden: string[], error? }[]`.
- `check_alert`/`check_unread`/`fallback_kind`: como no `StoryView` (o detalhe mostra o alerta — ou o aviso de leitura que falhou — no
  lugar da linha da reserva).
- `alt`: "Story: Garçom, R$ 150, Sáb 31/10, 18h às 23h, Campinas".

`PreviewState` (em `settings.preview`; a prévia usa a vaga mais recente da vitrine com `isUpcoming`, valor e cidade, sem "teste"; sem
nenhuma — ou vitrine fora — usa a vaga de exemplo Garçom, R$ 150, Campinas, próximo sábado 18h–23h; não precisa de Instagram conectado
nem da função ligada; nunca cria `ig_posts`; a imagem vai para a Biblioteca com o título "Prévia · story de vaga"; a consulta à vitrine
também preenche `settings.recent_cities` — B6):

```ts
{
  run_id: string, status: "running"|"done"|"failed",
  step: "art" /* "Criando a arte (tentativa {attempt} de 3)" */ | "check" /* "Conferindo os textos" */ |
        "fallback" /* versão de reserva — a tela mostra "Conferindo os textos"; attempt fica em 3 (nunca "4 de 3") */,
  attempt: 1|2|3, started_at: string, finished_at: string | null, media_url: string | null, asset_id: string | null,
  checks: FieldCheck[] /* da arte aceita (vazio na reserva) */, attempts: AttemptLog[], used_fallback: boolean,
  fallback_kind: "photo" | "plain" | null /* B1: reserva com foto / sem foto; null = arte da IA */, sample: boolean,
  vacancy: { funcao, estabelecimento, valor, dia /* "Sáb 31/10" */, horario, cidade } | null,
  error: string | null /* erro da IA em pt-BR, ou "Não conseguimos criar a prévia. Tente de novo em alguns minutos." */
}
```
`running` com `started_at` há mais de 10 min (a API reiniciou no meio) sai no `GET settings` como `failed` com "A prévia não terminou. Toque
em Gerar prévia com uma vaga real para tentar de novo." e um novo `POST preview` sobrescreve.

**QR da vaga na arte (24/11/2026; desenho `2026-11-24-vagas-clt-link-design.md` §2.3 e §12).** Com `qr_enabled`, a arte de cada story novo leva no
rodapé preto um quadrado branco de 180 × 180 em (64, 1508) com o QR de `https://freelaservicos.com.br/vagas/<id>?o=ig` (só id UUID), módulo
inteiro ≥ 4 px, zona clara de 4 módulos, correção M e depois L (versão pela `qrcode-generator@2.0.4`); o texto do rodapé vira 3 linhas
("Candidate-se pelo app" / "Procure Freela Serviços na loja" / "ou leia o QR para ver a vaga") e os selos ficam iguais. Sem QR, o rodapé é o de
antes, byte a byte. Link que não cabe ou id que não é UUID → arte sem QR e aviso no log. `preview.qr = { url: string | null, read_ok: boolean } |
null`: `url` null = a arte saiu sem QR (vaga de exemplo ou link longo demais); `read_ok` = a conferência do sistema (arte final reaberta, reduzida a
720 px, cada módulo do código e da zona clara comparado com a matriz; o jest prova a equivalência com o `jsqr@1.4.0`, que é só de dev). O story
guarda o link em `creative_brief.vacancy.qr_url` e `StoryView.qr_url` (`string | null`) o devolve (a tela mostra "Com QR" e "O QR abre: …").

Motivos gravados (`reason` — `vacancy_stories.skip_reason`; A5): lidos por dias, então nunca "hoje/amanhã" — sempre dia e hora absolutos de
Brasília. A 1ª data do texto leva o dia ("Qua, 29/10 às 15h"); as seguintes só levam o dia quando caem em outro dia ("até Ter, 28/10 às
21h", "a partir de Qua, 29/10 às 7h"); `{prazo}` = início − antecedência (− 15 min de folga na agenda, na geração e no "Criar story mesmo
assim"; a triagem da consulta e a guarda medem só a antecedência):
- antecedência (triagem, fila, guarda, "Criar story mesmo assim"): "A vaga começa {Qua, 29/10} às {15h}. Para dar tempo de divulgar, o story teria de ir ao ar até as {12h45}."
- horário para postar (R23): "A vaga começa {Qui, 30/10} às {9h}. Para dar tempo de divulgar, o story teria de ir ao ar até as {6h45}, antes do seu horário para postar ({8h às 21h})."
- espaço da Meta (R23): "… até as {6h45}, mas a conta só tem espaço no Instagram a partir das {7h}." — só quando o espaço libera DEPOIS
  do prazo (R40/M1); liberou antes e os 15 min entre stories (inclusive com a janela fechando) empurraram para depois → o motivo dos 15 min.
- 15 min entre stories (R23): "… até as {12h45}, e os horários até lá já têm outros stories de vagas."
- máximo do dia: "Não coube no máximo de {10} stories de vagas por dia antes do início da vaga ({Qui, 30/10} às {10h})." (máximo 1: "Não
  coube no máximo de 1 story de vaga por dia antes do início da vaga (…)." — R40/M2)
- ninguém aprovou (o `pending_approval` é cancelado no próprio `approve_until`, A4): "Ninguém aprovou a tempo. O prazo era {Qua, 29/10} às {15h45}; a vaga começa às {18h}." (início em outro dia: "a vaga começa {Qui, 30/10} às {9h}")
- os demais seguem: "A vaga começou antes de ir ao ar." · "A vaga não está mais aberta no Freela (preenchida ou cancelada)." · "Você escolheu não postar." · "Os stories das vagas foram desligados." · "Não conseguimos conferir a vaga deste story. Por segurança, ele não vai ao ar."

Geração (A4/C1/T9): antes de gastar IA o gerador confere a vaga VIVA na vitrine e roda a triagem de novo nela (valor, cidade/lista de
cidades, "teste", antecedência; a linha `forced` só valor, cidade e antecedência + 15 min, como o "Criar story mesmo assim") → pulada =
linha `skipped` com o motivo; e não gera arte que não tem como ir ao ar — no modo "Eu aprovo" com o prazo de aprovação passado, ou com a
agenda (`planSlot`) que já expiraria → linha `expired` com o motivo. Reserva cuja leitura reprovou (texto proibido, R22) ou nem conseguiu
ler (erro na última leitura, T9) sai `pending_approval` mesmo no modo sozinho; o post grava `creative_brief.vacancy.check_alert` (os textos
achados, R22) e `creative_brief.vacancy.check_unread` (`true` = a leitura não leu, T9 — R40/M3). A expiração (rodada do job) também cancela post de vaga
`ready|approved|scheduled` cuja vaga já começou (T10, "A vaga começou antes de ir ao ar.").
Conferência (I3): além dos campos e dos textos proibidos, reprova o dia da semana errado na data lida ("Sex, 31/10" num sábado; sem dia
da semana só a data conta) e telefone, e-mail ou sequência de 11+ dígitos (CPF/CNPJ/telefone colado) em qualquer texto lido — também
na reserva (aí a reserva espera aprovação, R22).

Mais: `POST /api/public/cron/vacancy-stories` (`x-cron-secret` = `CRM_CRON_SECRET` ou `cron_tokens.name='vacancy-stories'`; 401 sem); job `vacancy-stories-10min` (`*/10 * * * *`, heartbeat `vacancy-stories`: `error` com o resultado quando alguma etapa devolve `{ error }`, inclusive a vitrine fora — M10); aprovar = `POST /v1/instagram/approve-post` de sempre (o story é agendado na hora; story de vaga fora de `pending_approval` → 400 "Este story não está esperando aprovação." e nada muda — I1; a agenda recusa story já publicado (`published_at`/`ig_media_id`), empresa desligada ou fora da lista; empresa em "Eu aprovo" e post que
ninguém aprovou (`approved_at` nulo — ex.: entrega que leu "postar sozinho" logo antes da troca) não vai para a agenda: volta para
`pending_approval` com `requires_approval: true`, sem horário e sem job — R39; "Postar agora" nesse caso → 400 "A situação deste story mudou…"); fonte = `GET {FREELA_PUBLIC_API_URL}/v1/bars-restaurants/public/vacancies/recent?limit=24` e `…/:id` (envelope `{ data }`, vaga fechada = 404). Na §22: post de vaga (`source='vacancy'`) recusa `generate-post-assets`/`regenerate-media` ("Story de vaga: use Refazer a arte na aba Vagas."); `PATCH ig-posts/:id` não troca o `scheduled_at` de story de vaga (400 "O horário dos stories de vagas segue os Ajustes da aba Vagas."; o mesmo horário passa) e preserva `creative_brief.vacancy` como o `pending_job` (o cliente não define nem apaga — em post comum também não cria); sem a guarda de origem injetada o post de vaga não sai (cancelado com "Não conseguimos conferir a vaga deste story. Por segurança, ele não vai ao ar." — M2); "Publicar agora" num post não aprovado não grava `failed`; num story de vaga com a vitrine fora do ar devolve `{ ok:false, error: "Não conseguimos consultar a vaga no Freela agora. Tente de novo em alguns minutos." }` e o post volta ao status de antes (na fila: job de volta em 10 min sem gastar tentativa, post `scheduled`).

## 27. Integrações — chaves de IA, diagnóstico, histórico de publicações e limpeza dos exports (Task 9a)

Módulo `api/src/modules/integrations`. Cartões Meta/Google/TikTok/agência/MCP/Canva já estão nas §§ 11, 20, 23; aqui ficam as ações de `ai-keys.functions.ts` e `ai-diagnostics.functions.ts`, a leitura do histórico e o job de limpeza.

**Chaves de IA próprias (BYO)** — `POST /v1/ai-keys/ai-keys-{status,save,test,remove}` (a `ai-keys-health` continua no módulo do Studio, §19). Cofre global, slot `AI_OPENAI_KEY:<wsId>` / `AI_GEMINI_KEY:<wsId>` (cifrado `enc:v2`). Só sai a dica `••••` + 4 últimos caracteres. Falha de autorização usa as mensagens do protótipo (`403`).

| Rota | Acesso | Corpo → resposta |
|---|---|---|
| `ai-keys-status` | membro (`403 "Você não tem acesso a esta área de trabalho."`) | `{ workspaceId }` → `{ openai:{connected,hint}, gemini:{…}, hasGateway }` (`hasGateway` = o servidor tem IA própria; sem ela a tela avisa que sem chave a IA não funciona e esconde o teste de imagem com créditos do app) (inclui a chave herdada da agência) |
| `ai-keys-save` | owner\|admin (`403 "Só o dono ou um administrador altera as chaves de IA."`) | `{ workspaceId, vendor: openai\|gemini, apiKey (trim, 20–500; `400 "Chave muito curta."`) }` → `{ ok:true, error:null }` ou `{ ok:false, error }` com HTTP 200 (testa no provedor antes de gravar, com o teste de verdade abaixo: chave sem saldo também NÃO é gravada). Depois de gravar, põe as marcas da empresa e das que herdam dela (`ai_inherit_from`) na frente da fila da Seleção (`brands.style_library_checked_at = null`, §28); erro nisso só vai para o log e não muda a resposta |
| `ai-keys-test` | membro (viewer também: qualquer membro pode conferir) | `{ workspaceId, vendor }` → `{ ok, error? }` ("Nenhuma chave salva."). Testa a chave que a empresa de fato usa: a própria ou, sem ela, a herdada da agência (`ai_inherit_from`); o resultado atualiza o aviso de créditos da empresa DONA da chave (ok → apaga; sem saldo → grava) |
| `ai-keys-remove` | owner\|admin | `{ workspaceId, vendor }` → `{ ok:true }` (remove só a chave própria) |

**Teste da chave (04/11/2026)** — antes era só a listagem de modelos (`GET /models`), que responde 200 mesmo com a conta SEM SALDO. Agora é uma chamada real de custo
desprezível com o modelo de texto que a chave própria usa no app (`AI_BYO_OPENAI_TEXT_MODEL` / `AI_BYO_GEMINI_TEXT_MODEL`): OpenAI `POST /chat/completions`
`{ model, messages:[{role:'user',content:'ok'}], max_completion_tokens: 1 }` (gateway/modelo que não conhece `max_completion_tokens` → repete com `max_tokens: 1`);
Gemini `POST /models/{modelo}:generateContent` `{ contents:[{parts:[{text:'ok'}]}], generationConfig:{ maxOutputTokens: 1 } }`. Só o status HTTP conta (com 1 token a
resposta pode vir vazia). Respostas: ok → `{ ok:true }` · chave recusada (401/403, 400 de chave) → "Chave inválida ou sem permissão." · sem saldo (mesma regra do §6) →
"Conta sem créditos. Adicione saldo na OpenAI e teste de novo." / "Conta sem créditos. Adicione saldo no Google e teste de novo." · cota de hoje → a frase do §6
("O Gemini (Google) chegou ao limite de uso de hoje. Volta sozinho amanhã, ou antes se você colocar créditos.") · limite por minuto → a frase do §6
("O ChatGPT (OpenAI) recebeu pedidos demais agora. Tente de novo em alguns minutos.") · modelo indisponível (404/400 de modelo) → a frase do §6 ("O modelo M não está
disponível na chave do …. Confira o acesso da chave em Integrações.") · outro status → "O provedor respondeu N." · rede → "Não foi possível falar com o provedor agora.".

`AI_OPENAI_BASE_URL` / `AI_GEMINI_BASE_URL` (opcionais) trocam a base do provedor nos testes de chave e no diagnóstico (provedor falso de smoke/browser-check; **ignoradas em produção**).

**Diagnóstico** — `POST /v1/ai-diagnostics/diagnose-ai` (qualquer membro; `403 "Você não tem acesso a esta empresa."`): `{ workspaceId, withImage?: boolean=false }` → `{ checks:[{ name, ok: boolean|null, status: 'ok'|'fail'|'optional'|'skip', detail }], at }` (`status` é novo; `ok` fica por compatibilidade: `optional`/`skip` têm `ok:null`). Verificações, em ordem: IA do app (texto) (gateway `AI_GATEWAY_URL`/`AI_GATEWAY_API_KEY`, nome mostra o modelo configurado; no protótipo era `LOVABLE_API_KEY` + `openai/gpt-6-astra`; **sem gateway**: com alguma chave própria aceita pelo provedor E com o modelo de texto configurado (`AI_BYO_*_TEXT_MODEL`) → `status:'skip'` (selo "Não precisa") "Tudo certo: as IAs funcionam com as chaves da sua empresa (OpenAI/Gemini)."; sem chave → `fail` "Nenhuma IA disponível: cadastre a chave do ChatGPT (OpenAI) ou do Gemini no quadro \"IAs com a sua conta\", mais acima nesta página."; chaves que falharam ou sem o modelo de texto → `fail` "Nenhuma IA funcionando: as chaves da empresa falharam ou não têm o modelo de texto (veja os detalhes abaixo). Corrija no quadro \"IAs com a sua conta\", mais acima nesta página."; o modelo do Gemini conta por igualdade ou com sufixo `-latest`/`-<número>`) · Chave OpenAI (lista modelos; exige o modelo de imagem, o de texto BYO e `whisper-1` configurados em `AI_MODEL_*`/`AI_BYO_*`) · Chave Gemini (imagem, vídeo Veo e texto configurados; ok se tiver ao menos um) · Canva (status + teste) · Higgsfield (ferramentas `generate_image`, `generate_video`, `job_status`) · se `withImage`, uma imagem de teste pelo gateway do app (consome crédito; sem gateway = `skip`, nada é chamado). `ok:null` = opcional/não conectado (`status:'optional'`) ou não usado (`status:'skip'`, selo "Não precisa"). Cada verificação captura o próprio erro (máx. 300 caracteres).

**Histórico de publicações** — `GET /v1/workspaces/:workspaceId/publishing-jobs?limit=` (read): linhas de `publishing_jobs` (snake_case, todas as colunas) por `created_at` desc; `limit` 1–50 (padrão 15, o da tela de Integrações); `limit` inválido → `400`.

**Limpeza dos exports** — job `exports-cleanup-hourly` (`47 * * * *` — fora do minuto 17 do `ads-insights-3h`; heartbeat `exports_cleanup`, só com `SCHEDULER_ENABLED=true`): apaga arquivos de `<UPLOADS_DIR>/creative-assets/exports/<workspaceId>/` mais velhos que `EXPORTS_TTL_HOURS` (padrão **24 h**; o link de download vale 10 min). Só mexe dentro de `exports/` (raiz validada por `FilesService.resolvePath`, links simbólicos ignorados, a própria raiz precisa resolver para dentro de `realpath(bucket)` e não ser link — senão a limpeza é ignorada —, `realpath` conferido antes de cada `rm`); pasta de workspace vazia é removida.

## 28. Estilo das artes — referências (Fatias 5 e 6, 29/10/2026) — `/v1/workspaces/:workspaceId/brands/:brandId/style-refs`

A referência (imagem enviada, Pin colado ou Pins de uma pasta/perfil público do Pinterest) vira **notas de estilo em texto** pela IA de visão
(`paleta, composicao, luz, enquadramento, clima, evitar` + v2: `categorias` (até 3 ids de `style-refs/categories.ts`), `assunto` (até 6 palavras e até 50 letras) e
`acabamento` (até 300 letras), gravadas com `v: 2`; nota sem `v` continua válida). Só esse texto vai ao diretor de arte e ao de vídeo
(`ArtBrief.styleNotes`/`VideoBrief.styleNotes`, via `RefsService.loadStyleNotes`), no formato
`"INSPIRAÇÃO DE ESTILO (referências da marca; não copie composição, pessoas, marcas nem textos; use cores, luz, clima e acabamento só das que combinam com o briefing): 1) «…» 2) «…»"`,
com até 4 notas de até 600 letras cada, bloco ≤ 2500 contando o cabeçalho e corte na fronteira da nota. Cada nota leva até 2 rótulos de categoria:
`"{i}) [rótulo, rótulo] «…»"`. Ordem (Fatia 3): até 2 da campanha, depois as da marca com categoria em comum com o pedido, desempate pelo `assunto`, depois as mais
novas; vaga que sobra volta para a campanha. Nota sem categoria em comum entra só com paleta e luz; pedido sem categoria reconhecida usa as notas inteiras.
`loadStyleNotes(ws, brandId, campaignId, subject)` (`subject` opcional) devolve `{ text, used: { own, library } }` (ou `null`). **O pixel de terceiro nunca vai ao gerador, à Biblioteca, à Meta ou ao Instagram**; a imagem (≤ 1024 px JPEG, bucket `style-refs`)
existe só para a tela. Tetos: 8 por campanha (`400 "Chegou a 8 referências nesta campanha. Remova uma para pôr outra."`), 30 por marca (saem as mais
antigas vindas de pastas; enviadas/Pins colados não saem sozinhos → `400 "Chegou a 30 referências nesta marca. Remova uma para pôr outra."`), 5 pastas próprias.
Pinterest só com `STYLE_REFS_PINTEREST_ENABLED=true` (fora: `404`); `GET /features` devolve `style_refs_pinterest`.

| Rota | Corpo | Resposta / regras |
|---|---|---|
| `GET /style-refs?campaign_id=` | — | read. `{ refs: [{ id, source: 'upload'\|'pinterest', source_url, title, status: 'processing'\|'ready'\|'failed', summary ("cores …; luz …; …"), error, image_url (assinada, vale 1 h; o bucket `style-refs` é só de tela: `AssetsService.download` e a logo recusam), campaign_id, campaign_name (nome da campanha quando `campaign_id`, senão `null`), from_source, source_title (título da pasta quando veio de pasta acompanhada, senão `null`), attempts (0–3: leituras que falharam de forma transitória; `processing` com `attempts > 0` = "tentando de novo"), created_at }], sources: [{ id, url, title, last_synced_at, last_error, refs_count (quantas referências a pasta tem) }], limits: { campaign: 8, brand: 30, in_campaign, in_brand (só as referências PRÓPRIAS da marca, `origin='own'`, de qualquer campanha), in_selection (referências da Seleção na marca), pinterest } }`. Cada item de `refs[]` e de `sources[]` traz `origin: 'own'\|'selection'`. Com a Seleção desligada, a lista esconde pastas e referências da Seleção (`in_selection = 0`); `refs_count` continua real. Com `campaign_id`: as da campanha + as da marca. Sem `campaign_id`: as da marca **e as de todas as campanhas** (teto de 200 linhas; com `campaign_id` o teto é 30 + 8; `refs_count` e `in_brand` são contagens reais no banco, não das linhas devolvidas) (a tela diz "só na campanha {nome}"). `POST /style-refs/upload` e `POST /style-refs/pinterest` (Pin) devolvem o mesmo item |
| `POST /style-refs/upload?campaign_id=` | multipart `file` | write. JPG/PNG pelo conteúdo (`400 "Envie uma imagem JPG ou PNG."` — o decodificador do servidor não lê WEBP), ≤ 15 MB contados no envio (`400 "A imagem passa de 15 MB."`). Nasce `processing`; o estilo é lido logo depois (e pelo job) |
| `POST /style-refs/pinterest` | `{ url, campaign_id? }` | write. Pin (`pinterest.com/pin/<id>`, qualquer subdomínio, ou `pin.it/…` seguido só dentro do Pinterest) → imagem pelo oEmbed (`thumbnail_url`) ou `og:image`, baixada só de `i.pinimg.com` (736x) com cada salto conferido; `{ kind: 'pin', added: 1, refs }`; mesmo Pin → `400 "Esse Pin já está nas referências."`; sem imagem → `400 "Não conseguimos pegar a imagem desse Pin. Salve a imagem no celular e envie aqui."`. Pasta (`/<user>/<pasta>/`) ou perfil (`/<user>/`) → fonte acompanhada pelo RSS público (`<pasta>.rss`, `<user>/feed.rss`) + até 8 Pins novos agora; a mesma pasta de novo = a mesma fonte (corrida no índice único = a mesma fonte; Pin repetido ao mesmo tempo → `400 "Esse Pin já está nas referências."`); Pins já vistos na pasta (`seen_pin_ids`, até 300) não voltam depois de removidos; `{ kind: 'board'\|'profile', added }`. Outro link → `400 "Esse link não é de um Pin nem de uma pasta do Pinterest. No Pinterest, toque em Compartilhar → Copiar link."`. **Colar algo que a Seleção já trouxe (promoção):** Pin que já está na marca com `origin='selection'` → vira própria (`origin='own'`, `source_id` nulo, para a pasta da Seleção não levá-lo junto) e a resposta é `{ kind: 'pin', added: 0, refs: [item], promoted: true }`; pasta cuja `rss_url` já é da Seleção → confere o teto de 5 próprias (mesma mensagem), vira própria junto com as referências dela, sincroniza como hoje e responde `{ kind, added, promoted: true }`. Fora desses casos a resposta não traz `promoted`. O teto de 5 pastas conta só as próprias |
| `GET /style-refs/library` | — | read. Seleção do Meu Funil da marca: `{ segment, segment_label, segment_source: 'auto'\|'chosen'\|'none', brand_segment, options: [{ id, label }], enabled, needs_ai_key, ai_credit: null\|'no_credit'\|'daily_limit', daily_left, sources_count, count, reading, own_ready, in_use }`. `options` = os 6 ramos do catálogo na ordem e com os rótulos de tela ("Açaí e sorvete", "Hamburgueria e lanches", "Churrasco e espetinho", "Bar e bebidas", "Restaurante", "Vagas e equipe"); `segment_label` = rótulo do ramo ou `null`; `needs_ai_key` = a empresa não tem chave OpenAI nem Gemini (a herdada da agência conta); `ai_credit` = motivo do 1º provedor em alerta de créditos (`null` sem alerta); `daily_left` = `12 − leituras de hoje` da marca (dia de Brasília; outro dia = 12; nunca negativo); `sources_count` = pastas `origin='selection'` da marca; `count` = referências da Seleção prontas; `reading` = da Seleção em `processing`; `own_ready` = próprias prontas **ou** em `processing`, sem campanha; `in_use` = `enabled && segment && count > 0 && own_ready < 4`. Sem descrições nem qualquer id de referência. Seleção desligada (qualquer das duas chaves) → `404 "Não encontrado."`; marca de outra empresa → `404 "Marca não encontrada."`; não-membro `403`. Declarada antes das rotas com `:id` |
| `DELETE /style-refs/:id` | — | write. Apaga a referência e a imagem |
| `DELETE /style-refs/sources/:sourceId` | — | write. Para de acompanhar a pasta; as referências que vieram dela saem também. `{ ok, removed }`. Pasta da Seleção (`origin='selection'`) → `400 { code: 'SELECTION_SOURCE', message: "Esta pasta é da Seleção do Meu Funil e não dá para parar por aqui. Para tirar, desligue a seleção ou troque o ramo na marca, aba Guia visual." }` (a reconciliação a recriaria). Remover uma referência da Seleção (`DELETE /style-refs/:id`) continua valendo |

**Seleção do Meu Funil (Fatia 4, por empresa).** A Seleção é automática e da própria marca: pastas do catálogo `style-refs/selection-catalog.ts` por ramo, gravadas como `style_ref_sources`/`style_references` com `origin='selection'` na marca (a coluna `origin` é `own` por padrão; envio e Pin colado são sempre `own`). Ligada = `STYLE_LIBRARY_ENABLED` **e** `STYLE_REFS_PINTEREST_ENABLED`; desligada = inerte (nada é lido nem usado na escolha, e nenhuma consulta extra é feita). A marca com menos de 4 notas próprias prontas e `style_library_enabled` (padrão `true`) completa com as referências prontas da Seleção dela (sem campanha), pela mesma ordem de escolha; a própria sempre vem antes. Ramo: o escolhido (`brands.style_library_segment`, só ramos do catálogo), senão o reconhecido em `brands.segment` pelo catálogo; `none` = "Nenhum desses" (sem ramo); valor gravado que não é ramo do catálogo vale como automático. `used.library` de `loadStyleNotes` traz os ids da Seleção **da própria empresa**. Toda consulta leva o `workspace_id` da empresa; nota de uma empresa nunca aparece para outra. **Reconciliação** (`reconcileSelection(ws, brandId)`, idempotente, sempre pela fila em memória por marca — chave `ws:brand`; a API roda numa instância só): sem a Seleção ligada não faz nada (nem apaga). Alvo = pastas do ramo resolvido quando `style_library_enabled`, senão nenhuma. Pasta `origin='selection'` fora do alvo sai com as referências dela (linha e arquivo), com ou sem chave de IA. Pasta do alvo que não existe na marca (em NENHUMA origem: uma pasta própria igual fica como está) é criada (`created_by` nulo) **só se a empresa tem chave de IA** (OpenAI ou Gemini; a herdada da agência conta). Grava `brands.style_library_checked_at = now()`. Gatilhos: o `PATCH` da marca (§10); a gravação de uma chave de IA em Integrações (§27); o job `style-refs-15min` (`reconcileDueBrands(10)`: marcas com `style_library_checked_at` nulo ou com mais de 6 h, nulas primeiro). Depois de criar pastas pelo `PATCH`/chave, um chute em segundo plano sincroniza as novas e lê as pendentes (até 12, o teto da Seleção). No job `reconcileDueBrands` não há chute: cada marca vencida é reconciliada e as pastas novas dela são sincronizadas (`await`, pela fila da marca) ANTES de passar à próxima marca, e a leitura fica com o `processPending` do fim da rodada (sem rajada em paralelo na virada da chave). Reconciliação, `sync` das pastas (próprias e da Seleção) e `removeSource` da mesma marca rodam um de cada vez.

**Sincronização da Seleção (17/11/2026).** O `sync` de pasta `origin='selection'` roda pela fila da marca e nunca chama o `makeRoom`. Ele relê a marca (sumiu ou `style_library_enabled` falso → só grava `last_synced_at`, devolve 0) e trata as falhas da pasta: `failed` definitiva (`attempts < 3`) sai (linha e arquivo; o Pin fica em `seen_pin_ids`); `failed` transitória esgotada (`attempts = 3`) **volta para a fila** (`processing`, `attempts 0`, `claimed_at` nulo, `error` nulo) só se não há alerta de crédito e nenhuma referência da Seleção da marca está esperando nova tentativa (`processing` com `attempts > 0`). Vaga = `min(4 por pasta, 12 − referências da Seleção na marca, 30 − total da marca, cota que sobra hoje)`, e **0** quando a marca já tem 4 ou mais próprias (prontas ou `processing`, sem campanha: só traz quando útil), a empresa não tem chave de IA, há alerta de crédito/limite do dia ou alguma da Seleção está esperando nova tentativa (`processing` com `attempts > 0`; leitura nova, `attempts 0`, não freia: a marca nova enche as pastas no mesmo ciclo). Cota: `brands.style_selection_day`/`style_selection_reads`, 12 por dia de Brasília (dia diferente = 12; ligar, desligar e trocar de ramo não zeram). Vaga 0 grava só `last_synced_at` (e zera `last_error`: nada de novo falhou) e não busca o RSS. A Seleção **não gira**: cheia (12), não busca nem tira nenhuma. Pasta apagada no meio da rodada (`updateMany` com `count 0`) leva embora as referências e os arquivos criados nela. (Ruling R12) Com a Seleção desligada, abrir espaço para uma própria ainda tira primeiro as da Seleção (escondidas e sem uso). A pasta que devolveu uma falha esgotada para a fila (só com chave e sem alerta) não traz Pin novo no mesmo sync. Referência própria nova com a marca cheia (30) tira primeiro a da Seleção mais antiga e só depois a própria mais antiga vinda de pasta; o total da marca nunca passa de 30. A leitura do estilo (`processPending`) tem duas filas: próprias primeiro e, com o que sobrar do limite, as da Seleção (só com a Seleção ligada), estas com `ownKeysOnly: true`. A renovação (`refreshDueSources(5)`) põe o vencimento (`last_synced_at` nulo ou > 24 h) no `where`, nulas primeiro; sem a Seleção ligada só as próprias.

Job `style-refs-15min` (`*/15 * * * *`): reconcilia a Seleção de até 10 marcas vencidas (`reconcileDueBrands`), renova até 5 pastas com mais de 24 h (Pinterest fora do ar → `last_error` "O Pinterest não respondeu agora. Tentamos de novo amanhã.", as referências antigas continuam) e lê o estilo de até 10 pendentes (trava otimista `claimed_at`). Falha transitória (sem crédito, limite, pedidos demais, fora do ar, tempo esgotado, rede, chave recusada, modelo indisponível, sem IA configurada) volta para a fila com `attempts` + 1 e nova leitura depois de 30 min (`attempts` = 1) ou 3 h (`attempts` = 2); na 3ª vira `failed` (trava vencida com `attempts` = 0 volta em 10 min). Falha definitiva (resposta sem notas, formato/recusa em todas as chaves, imagem sumida) vira `failed` na hora. `failed` → `error` "Não conseguimos ler o estilo desta referência. Remova e tente outra."

## 29. Piloto do estrategista (Fatia 3, 30/10/2026) — `/v1/workspaces/:workspaceId/campaigns/:campaignId/pilot`

Só com `CAMPAIGN_PILOT_ENABLED=true` **e** a empresa em `CAMPAIGN_PILOT_WORKSPACE_IDS` (fora: `404 "Não encontrado."` antes de olhar o acesso);
`GET /features` devolve `campaign_pilot`. O piloto monta o plano no servidor (execução em `planning`), espera **um** "Aprovar e começar" e então
produz, uma ação a cada rodada do job `campaign-pilot-5min` (e um "chute" logo depois de criar/aprovar): textos → programação do Instagram
(modo do pacote; o piloto só CRIA a programação, publicação e revisão são as de sempre) → artes e vídeo → anúncio na Meta. **Fatia 4 (30/10):** a etapa
`meta` monta o anúncio **PAUSADO** pela porta estreita `MetaPilotPublisher` (só `publishPaused` e `missingCredentials`); o piloto nunca liga verba. Atividades com
`{ via: 'pilot', run_id }`: do executor, com `actor_id = null` (`campaign.pilot_done`, `creative.generated`); das rotas, com quem clicou
(`campaign.pilot_started`, `campaign.strategy_approved`, `campaign.pilot_resumed`, `campaign.pilot_cancelled`). Empresa tirada da lista = o executor também para.

**`PilotRunView`** = `{ id, status: planning|running|blocked|done|failed|cancelled, current_step: strategy|copies|instagram|creatives|meta|null,
steps: { <etapa>: { status: pending|running|waiting|done|skipped|blocked|failed, attempts, error_code, error, note, ref, started_at, finished_at, slots? } },
options, strategy_version, approved_at, approved_by, created_at, next_run_at, estimated_credits, max_credits, spent_credits, remaining_credits, summary, suggested_options }`.
`remaining_credits` = custo máximo das peças que ainda faltam (imagem = versões × 1,5 + 1,5; vídeo = 12). `summary` = `{ status, current_step, first_block_code, counts, plan_ready }` (`plan_ready` = plano pronto esperando o "Aprovar").
`slots` (artes) = `[{ slot, kind: image|video, angle, status: pending|waiting|done|failed|skipped, job_id, creative_id, score, error }]`.
`spent_credits` = soma do custo real (ou estimado, enquanto o vídeo gera) dos jobs das peças — derivado. `suggested_options` só em `planning` com o plano pronto.
Etapa `meta`: desligada → `skipped`; já publicada à mão → `skipped "Já enviada à Meta."`; recusada em Approvals → `skipped`; `WAITING_APPROVAL` (5 min) e `META_NOT_CONNECTED` (30 min) esperam sozinhos com a etapa `blocked` e a execução `running` (`resume retry` = conferir agora); `LANDING_MISSING`, `BUDGET_MISSING`, `NOT_APPROVED`, `NO_CREATIVE_PASSED` (G1: só artes do piloto com nota ≥ 28/50 e sem `extras.pilot.score_ok = false` — a marca que a etapa de artes grava quando a vencedora tem nota ≥ 28 mas `defeitos` < 7; vídeo pronto entra), recusas da Meta com código (`GEO_UNRESOLVED`, `PERIOD_*`, `META_REFUSED`) param; G2 espera `WAITING_CREATIVE_REVIEW`. `ads_config` vazio recebe `structure: per_angle`.
Códigos de etapa: `NO_IG_PLAN`, `IG_NOT_SCHEDULED` (não param o resto); `COST_CAP`, `NO_CREATIVE_MADE`, `AI_NOT_CONFIGURED`, `AI_NO_CREDITS` (param a
execução: `status = blocked`); `STEP_FAILED` (falha comum: espera 5, 15 e 60 min; na 4ª falha seguida a execução fica `failed`; uma ação que dá certo zera a contagem).

**`options`** (todos obrigatórios, sem padrão no servidor): `{ max_angles 1–5, images_per_angle 1–3, variations 1–3, videos 0–2, instagram: { enabled,
mode: approval|publish, weekdays [0–6] (1–7), times ["HH:MM"] (≤ 6), story_times ["HH:MM"] (≤ 6), formats [feed_image|feed_carousel|reel|story_image|story_video] (1–5) },
meta: { enabled, review_creatives }, max_credits 1–500 }`. `max_angles × images_per_angle + videos > CAMPAIGN_PILOT_MAX_CREATIVES` → `400 "No máximo {N} peças por campanha."`.

| Rota | Nível | Corpo | Resposta / regras |
|---|---|---|---|
| `POST /pilot` | write | `{ idempotency_key (8–100) }` | `200 PilotRunView` em `planning` (o plano começa já). Mesma chave = a mesma execução. Outra ativa na campanha → `409 CONFLICT "O estrategista já está trabalhando nesta campanha."`; campanha encerrada → `400 "Campanha encerrada."` |
| `GET /pilot` | read | — | `200 { run: PilotRunView \| null }` (a mais recente) |
| `POST /pilot/estimate` | write (sem efeito) | `{ options }` | `200 { estimate: { items: [{ label, formula, value, source }], total, instagram: item \| null }, blockers: [{ code, message, action }], can_approve }`. Itens: Artes `"{A} jeitos × {I} artes × {V} versões × 1,5"`, Refações `"até {A·I} × 1,5"`, Vídeo `"{N} × 2 tentativas × 6"`; Instagram fora do teto. `blockers`: `STRATEGY_NOT_READY "O plano ainda está sendo montado."` (sem execução, ou plano não pronto), `NO_BRAND "Escolha a marca da campanha antes de começar."`, `CAMPAIGN_ENDED "Campanha encerrada."`, `TOO_MANY_PIECES "No máximo {N} peças por campanha."`, `IG_NO_TIMES "Informe ao menos um horário para os posts do Instagram."` |
| `POST /pilot/:runId/approve` | write | `{ strategy_version, options, approve_now? }` (com `meta.enabled` e campanha em rascunho: pede a aprovação com o resumo do plano; `approve_now` = dono/admin decide na hora, marketing → `403`) | `200 PilotRunView` em `running` (aprova a versão da estratégia, grava o pacote, `max_credits`, `estimated_credits` = total da estimativa). Plano não pronto → `409 CONFLICT "O plano ainda está sendo montado."`; versão diferente da última → `409 STRATEGY_CHANGED "A estratégia mudou. Confira o plano de novo."`; bloqueio da estimativa → `400` com a frase dele; `instagram.mode = publish` (posta sem aprovar cada post) exige **owner\|admin** (`403`, como na aba Instagram); clique duplo ou parado no meio → `409 CONFLICT "O pacote já foi aprovado ou o estrategista foi parado."` |
| `POST /pilot/:runId/resume` | write | `{ action: retry\|proceed_partial\|raise_cap, max_credits? }` | `200 PilotRunView`. `retry`: etapa `blocked`/`failed` volta a `pending` (nas artes, as peças que falharam também; com `COST_CAP` → `409`); `proceed_partial`: só com `COST_CAP` e ≥ 1 peça pronta — as que faltam viram `skipped` e segue; `raise_cap`: `max_credits` maior que o atual e ≤ 500. Fora disso → `409 CONFLICT "Não dá para fazer isso agora."` |
| `POST /pilot/:runId/cancel` | write | `{ cancel_instagram }` | `200 PilotRunView` `cancelled`. `cancel_instagram = true` cancela também as programações do Instagram desta campanha criadas depois da aprovação (achadas pelo domínio; uma que sumiu não vira erro). O que ficou pronto continua na campanha |

Execução de outra empresa ou de outra campanha → `404 "Não encontrado."`; viewer em rota `write` → `403`.

**Conferência e "Ligar" (Fatia 4).** `POST /v1/meta/meta-ads-set-status` aceita `confirmOffer?: boolean`: campanha com promessa (`offer_promise`) e `offer_terms` (oferta definida no intake)
sem `confirmed_at` → `400 OFFER_UNCONFIRMED "Confirme que o Freela cumpre a oferta antes de ligar."`; com `confirmOffer: true` (owner|admin) grava
`offer_terms.confirmed_by/confirmed_at` e liga. `POST /v1/meta/meta-ads-exclude-creative { workspaceId, campaignId, creativeId }` (write; arte em carrossel com outras → `409 CREATIVE_IN_CAROUSEL`; sem anúncio próprio → `409 CREATIVE_NOT_IN_AD`): pausa na Meta os
anúncios dessa arte (`meta_ad_map`) e grava `creatives.extras.excluded_from_ads_at`; o "Ligar" não reativa esses anúncios. Atividade `campaign.creative_excluded`.
A mesma guarda vale para ligar Google/TikTok (`channels set-status`). Ligar sem nenhum anúncio sobrando (todos tirados/pausados pelo otimizador) → `400 NO_AD_LEFT`. Confirmar grava a atividade `campaign.offer_confirmed`. Conjunto de campanha que começa no futuro nasce com `start_time` (00:00 de Brasília do 1º dia). Sem nenhum conjunto criado, a campanha recém-criada na Meta é apagada (sem órfã); na etapa meta do piloto, recusa da Meta (502) para com `META_REFUSED` e não tenta de novo sozinha; 409 da trava espera 5 min.

## 30. Avisos da empresa — `GET /v1/workspaces/:workspaceId/health-alerts` (read, 04/11/2026)

Faixa de aviso no topo de todas as telas logadas (o web consulta a cada 5 min e ao voltar o foco; some sozinha quando o problema acaba — nada é dispensado
no navegador). Qualquer membro lê (`WorkspaceAccessGuard`: não-membro `403`, id malformado `404`). Só leitura, nada é gravado.

```json
{
  "ai": null | {
    "level": "stopped" | "partial",
    "vendors": [{ "vendor": "openai" | "gemini", "label": "ChatGPT (OpenAI)" | "Gemini (Google)", "reason": "no_credit" | "daily_limit", "since": "<first_at ISO>", "last_at": "<ISO>" }],
    "fallback": "openai" | "gemini" | "app" | null,
    "inherited_from": null | { "id": "<uuid>", "name": "Freela App" }
  },
  "instagram": null | { "failed_count": 2, "last_error": "<ig_posts.last_error, até 300 caracteres>", "last_at": "<ISO>", "permission": true },
  "publishing": null | {
    "reason": "permission" | "token",
    "since": "<publish_blocked_at ISO>", "last_at": "<publish_block_last_at ISO>",
    "message": "<texto da Meta traduzido, até 300>" | null,
    "next_check_at": "<ISO>" | null,
    "waiting": { "posts": 3, "vacancies": 7 },
    "username": "freelaapp" | null
  }
}
```

- `publishing` (24/11/2026, §22.6): o bloqueio de publicação aberto da empresa. `waiting.posts` = posts `scheduled`/`ready`/`approved` com
  `last_error = "Esperando o Instagram voltar a aceitar as publicações desta empresa."`; `waiting.vacancies` = linhas das vagas `new`/`waiting`
  com `wait_reason = "Esperando o Instagram voltar a aceitar publicações para criar a arte."`. `next_check_at` só no motivo `permission`.
  (O campo `probe` saiu na revisão de 24/11: a conferência é real — cria um container de story sem publicar — e sempre pode fechar.) Web: faixa vermelha no topo (antes das outras), sem "X"; com `publishing` e `instagram.permission`, a faixa amarela não aparece (é o
  mesmo fato); a faixa da IA troca a última frase por "A publicação também está parada: veja o aviso acima.". Isolamento: o bloqueio de A nunca
  aparece em B.
- `instagram` passa a contar só as falhas com `updated_at` depois de `instagram_accounts.publish_unblocked_at` (a faixa não fica velha depois do
  conserto).

- `ai`: só os provedores que TÊM chave na empresa dona (a própria ou a da agência) entram na conta; aviso de chave removida/trocada não aparece. `vendors` = os sem
  saldo ou no limite de hoje (`ai_credit_alerts`, §6; `reason` diz qual), na ordem openai, gemini. `stopped` = todos os provedores com chave estão sem saldo/no
  limite E o servidor não tem gateway (a IA parou); `partial` = sobra um caminho — `fallback`: o outro provedor com chave ou, sem ele, `app` = o servidor tem
  gateway configurado (NÃO conferimos se ele tem crédito; a faixa diz "a IA pode seguir pelos créditos do app", sem afirmar); `null` só em `stopped`.
  `inherited_from` = a empresa dona da chave sem saldo quando não é a própria (a IA vem da agência); a frase do web cita o nome.
- `instagram`: posts com `status = 'failed'` AGORA (republicado, reagendado ou cancelado não conta), de qualquer tipo de falha (publicação ou arte), com
  `updated_at` nos últimos 7 dias. `last_error`/`last_at` = o mais recente. `permission = true` quando algum desses erros é de permissão da Meta (frase
  "Permissão insuficiente na Meta", códigos `(#10)`/`(#200)` ou "does not have permission"). Nenhum → `null`.
- Web (`components/health-alerts-banner.tsx`, textos em `lib/health-alerts.ts`): falta de saldo = vermelho "Sua IA está sem créditos"; só limite de hoje =
  amarelo "Sua IA chegou ao limite de uso de hoje" ("Volta sozinho amanhã, ou antes se você colocar créditos."); parcial = amarelo. "Já coloquei créditos — testar
  agora" chama `ai-keys-test` (§27) para cada provedor afetado e aparece para **qualquer membro** (a rota de teste já é de leitura; viewer também testa); o
  resultado atualiza o aviso e a faixa recarrega.
- Aceitos (revisão de 04/11/2026): (1) uma falha que termina depois de um sucesso pode regravar o aviso — ele some no próximo sucesso da chave ou no "Testar";
  (2) o "Testar" não tem intervalo mínimo (custa 1 token por clique); (3) o teste da OpenAI com modelo de raciocínio (o-series/gpt-5 em `AI_BYO_OPENAI_TEXT_MODEL`)
  não foi conferido — o padrão em produção é `gpt-4o-mini`.

## 31. Apagar empresa — `GET /v1/workspaces/:workspaceId/deletion-preview` e `DELETE /v1/workspaces/:workspaceId` (owner, 04/11/2026)

Só quem tem `workspace_members.role = 'owner'` na empresa (mesmo `WorkspaceAccessService.require` das outras rotas + papel conferido no serviço).
Admin, marketing e viewer → `403 FORBIDDEN "Só o dono da empresa pode apagá-la."`; não-membro → `403 "Você não tem acesso a esta empresa."`; id malformado → `404`.

`GET …/deletion-preview` (só leitura):

```json
{
  "workspace": { "id": "<uuid>", "name": "Freela Serviços" },
  "counts": { "brands": 0, "campaigns": 0, "creatives": 0, "media_assets": 0, "ig_posts_pending": 0, "ig_posts_published": 0,
              "crm_leads": 0, "members": 1, "saved_keys": 0, "connections": 0 },
  "inheritors": [{ "id": "<uuid>", "name": "Frutá Frozen" }],
  "inheritors_hidden": 0,
  "blockers": [{ "code": "LIVE_META_CAMPAIGNS", "message": "…", "items": [{ "id": "<campaign uuid>", "name": "Black Friday" }] }]
}
```

- `ig_posts_pending` = posts do Instagram que ainda vão sair (tudo menos `published`, `cancelled`, `failed`); `members` conta o próprio dono;
  `saved_keys` = chaves do cofre da empresa + chaves de IA do cofre global com o id no nome (`AI_*_KEY:<id>`, §6); `connections` = Instagram + contas
  da Meta + conexões MCP + `integration_connections` + `crm_integrations`.
- `inheritors` = empresas com `ai_inherit_from` = esta (perdem a IA herdada: a FK é `ON DELETE SET NULL`). Nome só das empresas de que o usuário também
  é membro; as de outro cliente entram só em `inheritors_hidden` (número).
- `blockers` (vazio = pode apagar), na ordem:
  - `CAMPAIGN_BEING_CREATED`: o app está criando a campanha no Google/TikTok agora (`google_creating_at`/`tiktok_creating_at` há menos de 10 min
    e ainda sem id externo). "Esta campanha está sendo criada agora no Google Ads: X. Espere terminar (leva alguns minutos) e tente de novo." Ela nasce
    pausada; terminada, não bloqueia. Reserva vencida (a criação morreu) não bloqueia. A Meta não tem reserva no banco (publicar nasce PAUSADO): a
    corrida fica no log abaixo.
  - `LIVE_META_CAMPAIGNS`: campanha com `meta_campaign_id` e `meta_delivery_status` diferente de `PAUSED` (vazio também conta). Olha a veiculação, não
    o `status`: uma campanha `finished` cuja pausa na Meta falhou continua gastando. Mensagem com os nomes: "Esta campanha ainda está ligada na Meta: X.
    Encerre a campanha (ou pause na Meta) antes de apagar a empresa." (plural: "Estas campanhas ainda estão ligadas…").
  - `LIVE_OTHER_AD_CAMPAIGNS`: o mesmo para Google Ads (`google_status ≠ PAUSED`) e TikTok Ads (`tiktok_status ≠ DISABLE`).
  - `LAST_WORKSPACE`: o usuário só é membro (qualquer papel) desta empresa — o app não tem tela para "nenhuma empresa". "Esta é a sua única empresa.
    Crie outra empresa antes de apagar esta."
  - Por quê: apagar a empresa apaga os ids das campanhas e as credenciais dos canais; nada é pausado na Meta/Google/TikTok, e ninguém mais conseguiria
    pausar pelo app.

`DELETE /v1/workspaces/:workspaceId` corpo `{ confirmName }` (string, até 200; obrigatório — sem ele `400 VALIDATION_ERROR`):

- `400 NAME_MISMATCH` "O nome digitado não confere com o nome da empresa." — compara com o nome ATUAL, sem os espaços das pontas (maiúsculas contam).
- `409` com o `code` do primeiro bloqueio acima (a mensagem traz os nomes das campanhas; o filtro de erro só leva `code` + `message`, a lista fica no preview).
- `204` sem corpo. Uma transação: trava por usuário (`pg_advisory_xact_lock`, dois "apagar" seguidos não passam juntos pelo `LAST_WORKSPACE`) + `SELECT … FOR
  UPDATE` na linha de `workspaces` → papel do usuário relido com `FOR SHARE` (rebaixado no meio → `403`) → nome → campanhas da empresa lidas com
  `FOR UPDATE` e os bloqueios de novo (alguém pode ter ligado uma campanha depois do preview; quem tenta gravar nelas espera o commit) → apaga `oauth_states` (sem FK),
  as chaves do cofre global com `workspace_id` nulo e `key` terminando em `:<id>`, e a linha de `workspaces`; as 63 tabelas com `workspace_id` vão pela
  cascata. Depois do commit, em best-effort (erro só no log): as pastas da empresa nos buckets (`<bucket>/<id>/` e `<bucket>/<pasta>/<id>/`; arquivos
  gerados `YYYY-MM-DD/<uuid>` não levam o id e ficam).
- Auditoria: `activity_logs` é da própria empresa (sai na cascata), então o registro vai para o log da API — uma linha
  `[workspace-delete] {"action":"workspace.deleted","user_id","workspace_id","name","counts","inheritors_unlinked","oauth_states","global_keys","file_folders","at"}`.
- Corrida com quem fala com um canal de anúncios (ligar na Meta/Google/TikTok, ligar anúncio pelo otimizador, criar a campanha no canal): quem LIGA lê
  as credenciais ANTES da chamada; se depois a linha da campanha sumiu (a empresa foi apagada no meio), pausa de volta com essas credenciais e responde
  `404 "Campanha não encontrada."`; quem CRIA (nasce pausado) só responde 404. Nos dois casos uma linha de erro no log da API com o id EXTERNO:
  `[workspace-delete-race] {"channel","action":"activate|activate_ad|create","workspace_id","campaign_id","external_id","outcome":"paused|pause_failed|created_paused","detail?"}`
  — `pause_failed` = precisa pausar à mão no canal; `created_paused` = sobrou uma campanha pausada no canal.
- Jobs no meio de um passo numa empresa apagada (Instagram, criativos, vagas, estilo, CRM): as marcações por id usam `updateMany` (linha sumida = no-op) ou
  ficam num `try` por item; o erro vira log daquele item e a rodada segue com as outras empresas. Nada volta para a fila: as filas são da própria empresa
  e saem na cascata.
- Web: `useWorkspace` só usa a empresa escolhida/salva se ela ainda está na lista; senão cai para a primeira e regrava `aimos.workspace`. Uma leitura
  com `403` reconfere a lista de empresas (outra aba com a empresa apagada para de pedi-la).
- Não faz: pausar anúncio em canal (por isso o bloqueio), apagar a conta do usuário, avisar os outros membros. Membro que só tinha esta empresa fica com
  `GET /v1/workspaces` vazio e cria outra pelo "+ Nova empresa" do menu.
- Web: Configurações → "Zona de perigo" (só para o dono) → diálogo com o preview, bloqueios e o campo do nome; sucesso troca a empresa escolhida
  (`aimos.workspace`) para outra do usuário e vai para `/overview`.
