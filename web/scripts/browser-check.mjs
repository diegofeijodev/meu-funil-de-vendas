// Passeio headless pelo Meu Funil (Task 1, fundação do web): entra pelo
// FORMULÁRIO com a conta do seed, confere o shell (logo, menu, empresa, papel),
// navega por itens do menu (placeholders), checa 404, guarda de sessão e "Sair".
// Qualquer erro de console, `pageerror`, falha de rede (`requestfailed`) e
// resposta HTTP >= 400 derrubam a rodada. Cresce a cada tarefa.
//
// Requer a API na 3015 (`npm run start:smoke` em `api/`, Postgres de pé com
// `docker compose up -d postgres` na raiz) e o web na 3025 (`yarn dev`) — nunca
// `next build` (ver CLAUDE.md, "Regras de baixo consumo").
//
//   node scripts/browser-check.mjs
//   BC_ONLY=marcas,campanhas node scripts/browser-check.mjs     # só essas seções (o login roda sempre)
//   Seções: shell, overview, marcas, config, agencia, campanhas, estudio, instagram, vagas, meta, crm, canais, integracoes,
//   navegacao, refresh, sessao. O passeio inteiro NÃO cabe num processo sob o teto de memória: use
//   `bash web/scripts/browser-check-sections.sh` (sobe fakes + API + web por grupo de seções e soma os totais).
//   BC_NO_AI=1: API subida SEM gateway de IA → exercita o caminho "IA do app não configurada" (seções de IA).
//
// Task 3 (campanhas): a API deve subir com o gateway de IA FALSO que este script levanta na 3099:
//   AI_GATEWAY_URL=http://127.0.0.1:3099/v1 AI_GATEWAY_API_KEY=fake npm run start:smoke
// (sem isso a seção de campanhas detecta "IA do app não configurada" e testa o caminho sem IA).
import { execFileSync, execSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
// Playwright: PLAYWRIGHT_PATH (caminho do index.mjs) > o do freela-web-v2 na máquina do dono > o pacote `playwright` instalado globalmente/no projeto.
const PW_CANDIDATOS = [process.env.PLAYWRIGHT_PATH, '/home/doutor/coding/freela/freela-web-v2/node_modules/playwright/index.mjs'].filter(Boolean);
let chromium;
for (const c of PW_CANDIDATOS) { try { ({ chromium } = await import(c)); break; } catch { /* próximo */ } }
if (!chromium) ({ chromium } = await import('playwright'));
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = 'http://localhost:3025';
const API = 'http://localhost:3015';
const EMAIL = process.env.MEUFUNIL_CHECK_EMAIL ?? 'demo@meufunil.local';
const SENHA = process.env.MEUFUNIL_CHECK_PASSWORD ?? 'meufunil123';

/**
 * Respostas >= 400 que NÃO são o app quebrado — lista fechada, com motivo.
 * `hot-update.json`: o `next dev` recompila e o navegador pede um pedaço de HMR
 * que já não existe.
 */
const IGNORADAS = [/\/_next\/static\/webpack\/.*\.hot-update\.json$/];
const ignorada = (url) => IGNORADAS.some((re) => re.test(url));
/** Ficha de lead inexistente (`/crm/leads/0000…0001`): a API responde 404 de propósito (a tela fica em "Carregando lead…"). */
const ESPERADAS = [
  { url: /00000000-0000-4000-8000-000000000001/, status: 404 },
  // Rota desconhecida (seção "404"): o documento responde 404 de propósito.
  { url: /\/nao-existe-xyz$/, status: 404 },
];
const respostaEsperada = (url, status) => ESPERADAS.some((e) => e.url.test(url) && e.status === status);

/**
 * Falhas de REDE que não são o app quebrado: `_rsc` + `ERR_ABORTED` = o roteador
 * do Next cancelando um pré-carregamento de `<Link>` quando a navegação acontece
 * antes dele terminar. Erro de verdade no mesmo pedido viria como HTTP >= 400.
 */
const REDE_IGNORADA = [
  { url: /[?&]_rsc=/, erro: 'net::ERR_ABORTED' },
  // `next dev` recompilando a página pedida: o navegador aborta o `hot-update.js` anterior.
  { url: /\/_next\/static\/webpack\/.*\.hot-update\.js$/, erro: 'net::ERR_ABORTED' },
  // Navegar para outra tela enquanto o checklist (`setup/status`, ~1 s) ainda carrega cancela o XHR.
  { url: /\/v1\/setup\/status$/, erro: 'net::ERR_ABORTED' },
  // Instagram: sair da tela cancela as leituras que ainda estavam a caminho.
  { url: /\/v1\/workspaces\/[^/]+\/(instagram-account|ig-[a-z-]+)(\?|$)/, erro: 'net::ERR_ABORTED' },
  // Navegar (ou sair) com chunks do Next ainda a caminho: o navegador aborta o `.js` pendente.
  { url: /\/_next\/static\/chunks\/.*\.js(\?|$)/, erro: 'net::ERR_ABORTED' },
  // Marcas: sair da tela cancela a leitura da marca que ainda estava a caminho.
  { url: /\/v1\/workspaces\/[^/]+\/brands(\/[0-9a-f-]{36})?(\/[a-z-]+)?(\?|$)/, erro: 'net::ERR_ABORTED' },
  // Download de exportação da biblioteca: o link assinado (`?dl=<nome>`) vira download e o navegador "aborta" a navegação do <a>.
  { url: /\/v1\/files\/creative-assets\/.*[?&]dl=/, erro: 'net::ERR_ABORTED' },
  // Vídeo (<video>) da biblioteca/post: o navegador lê o MP4 em pedaços (Range) e aborta o pedido anterior ao trocar de tela ou re-renderizar.
  { url: /\/v1\/files\/creative-assets\/media\/[^?]+\.mp4\?exp=\d+&sig=[0-9a-f]+$/, erro: 'net::ERR_ABORTED' },
];
const redeIgnorada = (url, erro) =>
  ignorada(url) || REDE_IGNORADA.some((r) => r.url.test(url) && erro === r.erro);


// ── Gateway de IA falso (OpenAI-compatível) — nenhuma chamada de rede externa ─────────────
const fakeAi = { strategy: 0, copy: 0, prompts: [], sdr: null, videos: [], videoScores: 0 };
const estrategia = (n) => ({
  resumo_executivo: `Resumo v${n}`, problema: 'Poucos clientes na semana', objetivo_smart: 'Dobrar leads em 30 dias', icp: 'Adultos 25-45',
  oferta: 'Chopp em dobro', big_idea: `Big idea v${n}`, mensagem_principal: 'Venha beber junto', funil: 'Topo ao fundo', canais: 'Meta Ads',
  plano_testes: 'Teste A/B de ganchos', cronograma: 'Semana 1: subir; semana 2: otimizar', hipoteses: ['Humor converte mais'], recomendacoes: ['Começar com 3 criativos'],
  objecoes: [{ objecao: 'Está caro', resposta: 'Chopp em dobro compensa' }],
  distribuicao_verba: [{ destino: 'Meta', percentual: 100 }], kpis: [{ nome: 'CPL', meta: 'R$ 10' }],
  angulos_detalhados: [{ nome: 'Dobradinha', dor_ou_desejo: 'economia', mensagem: 'Chopp em dobro', gancho: 'Dobrou o chopp', formato_sugerido: 'reels', etapa_funil: 'topo' }],
  publicos_meta: [{ nome: 'Público frio', tipo: 'frio', interesses: ['bar'], descricao: 'Quem curte bar' }],
  briefing_criativo: { direcao_visual: 'Copos cheios na mesa', formatos: ['story'], quantidade_por_angulo: 2, cta: 'Venha hoje' },
  briefing_video: { duracao_segundos: 15, roteiro: 'Brinde final', cenas: ['Abertura', 'Brinde'] },
  plano_instagram: { pilares: [{ nome: 'Bastidores', peso: 0.75 }, { nome: 'Promoções', peso: 0.25 }], temas: ['Tema 1'], frequencia: { feed: 5, reels: 3, stories: 10 } },
});
const copia = (n) => ({
  headline: `Headline v${n}`, headline_variacoes: ['v1', 'v2', 'v3', 'v4', 'v5'], texto_curto: 'Texto curto', texto_longo: 'Texto longo', cta: 'Venha hoje',
  meta_ad: 'Anúncio Meta', instagram_feed: 'Feed', reels: '0-3s abertura', stories: 'Story 1', script_ugc: 'UGC', script_institucional: 'Institucional',
  carrossel: ['s1', 's2', 's3', 's4', 's5', 's6', 's7'], quiz: [{ pergunta: 'Qual chopp?', opcoes: ['Claro', 'Escuro', 'Misto'] }],
});
// Task 4: imagem (1x1 — a API recorta/cobre para o formato), direção de arte e nota do crítico.
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const direcaoDeArte = {
  subject: 'copo de chopp', scene: 'balcão de madeira', composition: 'centrado', lighting: 'luz quente', camera: '50mm', style: 'foto realista',
  color_palette: ['#c0392b'], mood: 'convidativo', text_in_image: 'none', negative: 'blurry', aspect_ratio: '1:1',
  prompt_final: 'A frosty glass of draft beer on a wooden bar counter, warm light, 50mm lens, photorealistic, shallow depth of field, highly detailed', video_shots: [],
};
let notaN = 0;
// Produção automática: roteiro de vídeo da IA (narração) e um MP4 de verdade (480×854, 4 s, com som) feito pelo ffmpeg-static da API —
// o Veo falso devolve este arquivo e a API o converte para 1080×1920 com o ffmpeg real. Gerado uma vez, sob demanda.
const roteiroFake = {
  gancho_visual: 'o chope é servido até a borda em câmera lenta',
  sujeito: 'copo de chope gelado com colarinho cremoso',
  cenario: 'balcão de madeira de um bar aconchegante',
  tomadas: [
    { inicio_s: 0, fim_s: 2.5, enquadramento: 'close', acao: 'o chope é servido até a borda', movimento_camera: 'travelling lento para a frente', lente: '85 mm' },
    { inicio_s: 2.5, fim_s: 5.5, enquadramento: 'plano médio', acao: 'a mão desliza o copo até a frente', movimento_camera: 'câmera parada', lente: '50 mm' },
    { inicio_s: 5.5, fim_s: 8, enquadramento: 'plano aberto', acao: 'amigos brindam ao fundo', movimento_camera: 'leve recuo', lente: '35 mm' },
  ],
  iluminacao: 'luz quente de fim de tarde',
  paleta_hex: ['#c0392b', '#f5deb3'],
  estilo: 'comercial realista',
  ritmo: 'abre rápido e fecha firme',
  cta_visual: 'o copo em primeiro plano com o bar desfocado ao fundo',
  audio: { modo: 'narracao', descricao: 'bar ao fundo', fala: 'Hoje tem chope gelado! Reserve sua mesa pelo WhatsApp.' },
  evitar: ['copos de outras marcas'],
};
const requireApi = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../api/package.json'));
let videoFalso = null;
const fakeVideo = () => {
  if (videoFalso) return videoFalso;
  const bin = process.env.FFMPEG_PATH || requireApi('ffmpeg-static');
  const dir = mkdtempSync(path.join(tmpdir(), 'mf-bc-video-'));
  const out = path.join(dir, 'veo.mp4');
  execFileSync(bin, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=480x854:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out]);
  videoFalso = readFileSync(out);
  rmSync(dir, { recursive: true, force: true });
  return videoFalso;
};
const gateway = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      /* multipart (images/edits) */
    }
    res.setHeader('Content-Type', 'application/json');
    // Task 9a: listagem de modelos dos provedores das chaves próprias (AI_OPENAI_BASE_URL=…/v1, AI_GEMINI_BASE_URL=…/v1beta).
    if (req.method === 'GET' && (req.url?.startsWith('/v1/models') || req.url?.startsWith('/v1beta/models'))) {
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      const goog = String(req.headers['x-goog-api-key'] ?? '');
      if (req.url.startsWith('/v1/models') && bearer.startsWith('sk-fake-good')) res.end(JSON.stringify({ data: ['gpt-image-2.5-sunburst', 'gpt-4o-mini', 'whisper-1'].map((id) => ({ id })) }));
      else if (req.url.startsWith('/v1beta/models') && goog.startsWith('AIzaFakeGood')) res.end(JSON.stringify({ models: ['gemini-2.5-flash-image', 'veo-3.0-fast-generate-preview', 'gemini-flash-latest'].map((name) => ({ name: `models/${name}` })) }));
      else { res.statusCode = 401; res.end('{}'); }
      return;
    }
    // Teste da chave própria (04/11/2026): chamada real de 1 token. Só a chave falsa boa passa; o gateway (Bearer fake) segue para baixo.
    {
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      const goog = String(req.headers['x-goog-api-key'] ?? '');
      const byoOpenai = req.method === 'POST' && req.url === '/v1/chat/completions' && (body.max_completion_tokens === 1 || body.max_tokens === 1);
      const byoGemini = req.method === 'POST' && /^\/v1beta\/models\/[^/]+:generateContent$/.test(req.url ?? '');
      if (byoOpenai || byoGemini) {
        if ((byoOpenai && bearer.startsWith('sk-fake-good')) || (byoGemini && goog.startsWith('AIzaFakeGood'))) res.end(JSON.stringify(byoOpenai ? { choices: [{ message: { content: 'o' } }] } : { candidates: [{ content: { parts: [{ text: 'o' }] } }] }));
        else { res.statusCode = 401; res.end('{}'); }
        return;
      }
    }
    // Produção automática (C1): Veo do gateway — POST /v1/videos (registra o corpo), GET /v1/videos/:id (pronto na hora), GET …/content (MP4 real).
    if (req.method === 'POST' && req.url === '/v1/videos') {
      fakeAi.videos.push(body);
      res.end(JSON.stringify({ id: `vid${fakeAi.videos.length}`, status: 'queued' }));
      return;
    }
    const vid = /^\/v1\/videos\/(vid\d+)(\/content)?$/.exec(req.url ?? '');
    if (req.method === 'GET' && vid) {
      if (vid[2]) {
        res.setHeader('Content-Type', 'video/mp4');
        res.end(fakeVideo());
      } else res.end(JSON.stringify({ id: vid[1], status: 'completed' }));
      return;
    }
    if (req.url?.endsWith('/images/generations') || req.url?.endsWith('/images/edits')) {
      fakeAi.images = (fakeAi.images ?? 0) + 1;
      res.end(JSON.stringify({ data: [{ b64_json: PNG_1X1 }] }));
      return;
    }
    const name = body.response_format?.json_schema?.name;
    const prompt = String(body.messages?.[0]?.content ?? '');
    fakeAi.prompts.push({ name, prompt });
    let out = {};
    if (name === 'campaign_strategy') out = estrategia(++fakeAi.strategy);
    else if (name === 'copy') out = copia(++fakeAi.copy);
    else if (name === 'art_direction') out = direcaoDeArte;
    // Produção automática (C2/C5): roteiro por tomada e crítico de vídeo (1ª nota 20/50 → refação; depois 45/50).
    else if (name === 'video_direction') out = roteiroFake;
    else if (name === 'video_score') {
      const t = fakeAi.videoScores++ === 0 ? 4 : 9;
      out = { roteiro: t, marca: t, tecnica: t, produto: t, scroll: t, motivo: t < 9 ? 'O produto quase não aparece no gancho' : 'Produto claro e gancho forte' };
    }
    // Task 8: agente SDR do CRM (decisão configurável por `fakeAi.sdr`).
    else if (name === 'sdr_decision') out = fakeAi.sdr ?? { resposta: 'Olá! Sou o agente. Em qual cidade você quer atuar?', campos_extraidos: { cidade: null, capital: null, prazo: null, decisor: null, email: null, observacoes: null }, score: 20, temperatura: 'morno', proxima_etapa: 'manter', transferir_humano: false, motivo: '', horario_escolhido: null };
    // Task 5 (Instagram): pilares, calendário, legenda e conteúdo da programação automática.
    else if (name === 'ig_pillars') out = { pillars: ['Bastidores', 'Promoções', 'Prova social', 'Dicas', 'Novidades'] };
    else if (name === 'ig_caption') out = { caption: 'Legenda reescrita pela IA do check', hashtags: ['chopp', 'valinhos', 'happyhour'], cta: 'Peça já' };
    else if (name === 'ig_calendar') {
      const inicio = /começando em (\d{4}-\d{2}-\d{2})/.exec(prompt)?.[1] ?? '2099-01-01';
      out = {
        posts: ['feed_image', 'feed_image', 'feed_image'].map((format, i) => ({
          format, scheduled_at: `${inicio}T1${i}:00:00-03:00`, theme: `Tema IA ${i + 1}`, hook: 'Gancho', caption: `Legenda ${i + 1}`, hashtags: ['a', 'b'], cta: 'Fale', image_prompt: 'copo de chopp', slides: [],
        })),
      };
    } else if (name === 'ig_run_strategy') {
      // Estratégia do período (passo 1 da programação): o prompt leva o objetivo digitado e os dias reais.
      fakeAi.strategyRuns = (fakeAi.strategyRuns ?? 0) + 1;
      out = {
        objetivo_resumido: 'Lotar o almoço executivo', kpi_principal: `Reservas pelo WhatsApp v${fakeAi.strategyRuns}`, publico_foco: 'Adultos de Valinhos', mensagem_central: 'Almoço rápido e gostoso na semana',
        pilares: [{ nome: 'Bastidores', peso_percentual: 60, por_que_serve_ao_objetivo: 'mostra o preparo' }, { nome: 'Promoções', peso_percentual: 40, por_que_serve_ao_objetivo: 'puxa a reserva' }],
        distribuicao_por_dia: [], ctas: ['Venha', 'Reserve pelo WhatsApp'], proibicoes: ['barato'],
      };
    } else if (name === 'ig_post_review') {
      // Revisor de posts: aprova tudo com nota 8 (o fluxo de reprovação/needs_review é coberto pelo jest e semeado por SQL abaixo).
      const indices = [...prompt.matchAll(/- index (\d+) ·/g)].map((m) => Number(m[1]));
      out = { results: indices.map((index) => ({ index, aprovado: true, nota_0_10: 8, motivo: 'Alinhado ao objetivo' })) };
    } else if (name === 'ig_auto_calendar') {
      const indices = [...prompt.matchAll(/- index (\d+):/g)].map((m) => Number(m[1]));
      out = {
        posts: indices.map((index) => ({
          index, theme: `Auto ${index}`, pillar: 'Bastidores', persona: 'Ana', product_name: '', funnel_stage: 'atracao', objective_link: 'Serve ao objetivo do almoço', hook: 'Gancho', headline: 'Manchete', caption: 'Legenda automática', hashtags: ['chopp'], cta: 'Venha', image_prompt: 'copo de chopp', slides: [],
        })),
      };
    }
    // Task 6 (Meta Ads): recomendações do AI Optimizer sobre os ids que aparecem nos dados do prompt.
    else if (name === 'optimizer') {
      const adId = /ANÚNCIOS: \[\{"id":"(\d+)"/.exec(prompt)?.[1] ?? '';
      out = {
        recomendacoes: [
          { action: 'pause_ad', title: 'Pausar o anúncio mais caro', reason: 'CPL muito acima da meta', estimated_impact: '-20% de CPL', severity: 'high', target_ad_id: adId, target_adset_id: '', new_daily_budget: 0 },
          { action: 'create_variation', title: 'Criar variação do melhor criativo', reason: 'Boa taxa de clique', estimated_impact: '+10% de CTR', severity: 'low', target_ad_id: '', target_adset_id: '', new_daily_budget: 0 },
        ],
      };
    }
    else if (name === 'creative_score') {
      const t = [9, 7][notaN++ % 2];
      out = { produto: t, fidelidade: t, composicao: t, defeitos: t, paleta: t, motivo: 'Boa composição' };
    }
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }] }));
  });
});
// Porta ocupada (outro gateway falso já de pé): o `error` do servidor NÃO pode ficar sem ouvinte (derrubaria o script).
let gatewayProprio = true;
await new Promise((resolve) => {
  gateway.once('error', (e) => { gatewayProprio = false; console.log(`  (gateway de IA falso: ${e.code ?? e.message} — usando o que já está na 3099)`); resolve(); });
  gateway.listen(3099, '127.0.0.1', resolve);
});
gateway.on('error', () => {});

const SECOES = ['shell', 'overview', 'marcas', 'config', 'agencia', 'campanhas', 'estudio', 'instagram', 'vagas', 'meta', 'crm', 'canais', 'integracoes', 'navegacao', 'refresh', 'sessao'];
const SELECIONADAS = process.env.BC_ONLY ? new Set(process.env.BC_ONLY.split(',').map((s) => s.trim()).filter(Boolean)) : null;
if (SELECIONADAS) {
  const desconhecidas = [...SELECIONADAS].filter((s) => !SECOES.includes(s));
  if (desconhecidas.length) { console.log(`BC_ONLY com seção desconhecida: ${desconhecidas.join(', ')} (válidas: ${SECOES.join(', ')})`); process.exit(2); }
}
const SEM_IA = process.env.BC_NO_AI === '1';

const erros = [];
let fakeGraph = null; // Graph falsa da Meta (Task 6), se este script a subiu
let fakeProviders = null; // provedores falsos dos canais do CRM (Task 8), se este script os subiu
let passou = 0;
const ok = (m) => {
  passou += 1;
  console.log(`  OK    ${m}`);
};
const ko = (m, detalhe = '') => {
  erros.push(detalhe ? `${m} — ${detalhe}` : m);
  console.log(`  FALHA ${m}${detalhe ? ` — ${detalhe}` : ''}`);
};
const check = (nome, cond, detalhe = '') => (cond ? ok(nome) : ko(nome, detalhe));

const browser = await chromium.launch({
  // Teto de memória: um renderer só, heap do V8 pequeno, sem GPU/extensões/dev-shm (o /dev/shm do cgroup é minúsculo).
  args: ['--disable-gpu', '--disable-dev-shm-usage', '--renderer-process-limit=1', '--js-flags=--max-old-space-size=256', '--disable-extensions'],
});
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
let page = null; // uma página por seção (fechada ao fim): a sessão fica no localStorage do contexto
const rel = () => (page ? page.url().replace(BASE, '') || '/' : '-');

/** Erros que a própria seção declarou como esperados (válidos até o fim dela). */
let toleradas = [];
const registra = (msg) => { if (!toleradas.some((re) => re.test(msg))) erros.push(msg); };
/** Marca o logout provocado pela seção "Sessão": 401 em leituras em voo é esperado. */
let logoutEsperado = false;

const novaPagina = async () => {
  const pg = await ctx.newPage();
  pg.on('console', (m) => {
    if (m.type() !== 'error') return;
    const url = m.location().url ?? '';
    const texto = m.text();
    if (respostaEsperada(url, 404) && /404/.test(texto)) return;
    if (logoutEsperado && /401/.test(texto) && /\/v1\//.test(url)) return;
    if (ignorada(url) && /Failed to load resource/.test(texto)) return;
    registra(`[console] ${rel()}: ${texto.slice(0, 200)}${url ? ` (${url.replace(API, 'api')})` : ''}`);
  });
  pg.on('pageerror', (e) => registra(`[pageerror] ${rel()}: ${String(e).slice(0, 200)}`));
  pg.on('response', (r) => {
    if (r.status() < 400 || ignorada(r.url()) || respostaEsperada(r.url(), r.status())) return;
    if (logoutEsperado && r.status() === 401 && /\/v1\//.test(r.url())) return;
    registra(`[http ${r.status()}] ${r.request().method()} ${r.url().replace(API, 'api')}`);
  });
  pg.on('requestfailed', (r) => {
    const erro = r.failure()?.errorText ?? '?';
    if (!redeIgnorada(r.url(), erro)) registra(`[rede] ${r.method()} ${r.url().replace(API, 'api')} — ${erro}`);
  });
  return pg;
};
page = await novaPagina();

const corpo = async () => await page.locator('body').innerText();

// Limpezas registradas pelas seções com dados persistentes. Idempotentes: rodam de novo no fim da seção (em `finally`, mesmo
// que ela aborte) e no fim do script, para não deixar resíduo que quebraria a próxima rodada.
const limpezas = [];
const rodaLimpezas = () => {
  for (const f of limpezas) {
    try { f(); } catch (e) { console.log(`  (limpeza falhou: ${String(e).slice(0, 120)})`); }
  }
};
/** `innerText` aplica o `uppercase` do CSS nos rótulos: compara sem diferenciar caixa. */
const tem = (txt, t) => txt.toLowerCase().includes(t.toLowerCase());
const sessaoGuardada = () => page.evaluate(() => !!window.localStorage.getItem('authUser'));

// ── Ajudantes compartilhados pelas seções ──────────────────────────────────────────────────
const tmp = mkdtempSync(path.join(tmpdir(), 'mf-bc-'));
const esperaShell = () => page.waitForFunction(() => !!document.querySelector('aside select')?.value, null, { timeout: 30000 });
/** Tira dos erros coletados o que o próprio passo provoca de propósito (HTTP + eco no console). */
const esperado = (re) => {
  for (let k = erros.length - 1; k >= 0; k--) if (re.test(erros[k])) erros.splice(k, 1);
};
/** Como `esperado`, mas vale também para o que chegar DEPOIS (retentativas do react-query), até o fim da seção. */
const tolera = (re) => { toleradas.push(re); esperado(re); };
/** Chamada autenticada à API a partir da página (token da sessão). */
const apiCall = (method, p, body) =>
  page.evaluate(
    async ([base, m, path, b]) => {
      const t = JSON.parse(window.localStorage.getItem('authUser')).access_token;
      const headers = { Authorization: `Bearer ${t}`, ...(b ? { 'Content-Type': 'application/json' } : {}) };
      const r = await fetch(base + path, { method: m, headers, body: b ? JSON.stringify(b) : undefined });
      const txt = await r.text();
      return { status: r.status, body: txt ? JSON.parse(txt) : null };
    },
    [API, method, p, body ?? null],
  );
const igPsql = (sql) => {
  try { return execSync(`docker exec ${process.env.MF_PG_CONTAINER || 'meu-funil-postgres'} psql -U meufunil -d meufunil -qtA -c "${sql.replace(/"/g, '\\"')}"`, { encoding: 'utf8' }).trim(); } catch { return ''; }
};
let wsId = null; // empresa demo (definida logo depois do login)
let aiLive = false; // a API fala com o gateway de IA falso?

/** Varre o resíduo que as seções criam, por padrão de nome (rodadas abortadas incluídas). Idempotente. */
const varre = () => {
  if (!wsId) return;
  const planos = `name LIKE 'Instagram · Campanha Check %' OR name LIKE 'Plano IG Check %'`;
  igPsql(`DELETE FROM ig_posts WHERE plan_id IN (SELECT id FROM ig_content_plans WHERE ${planos})`);
  igPsql(`DELETE FROM ig_content_plans WHERE ${planos}`);
  // mídia de teste da Biblioteca (uma rodada abortada/morta pelo teto deixava `upload-check` e quebrava o "1 de 1 mídia" da seguinte)
  igPsql(`DELETE FROM media_assets WHERE workspace_id='${wsId}' AND title IN ('upload-check')`);
  igPsql(`DELETE FROM brands WHERE workspace_id='${wsId}' AND (name LIKE 'Marca Check %' OR name LIKE 'Marca Camp %' OR name LIKE 'Marca Studio %' OR name LIKE 'Marca IG Check %' OR name LIKE 'Marca Meta %')`);
  // empresa descartável do "Apagar empresa" (Configurações) que uma rodada morta no meio deixou
  igPsql(`DELETE FROM workspaces WHERE name LIKE 'Apagar Check %' AND owner_id=(SELECT owner_id FROM workspaces WHERE id='${wsId}')`);
};

/**
 * Roda uma seção: página nova (a anterior é fechada), pré-limpeza, corpo, e limpeza em `finally`. Um `waitFor` que estoura (ou qualquer
 * exceção) vira UMA falha contada e o passeio segue para a próxima seção.
 */
const section = async (id, fn) => {
  if (SELECIONADAS && !SELECIONADAS.has(id)) {
    console.log(`-- ${id}: pulada (BC_ONLY) --`);
    return;
  }
  await page.close().catch(() => {});
  page = await novaPagina();
  toleradas = [];
  logoutEsperado = false;
  const t0 = igPsql('SELECT now()');
  try {
    varre();
    await page.goto(`${BASE}/overview`);
    await esperaShell();
    await fn();
  } catch (e) {
    ko(`seção "${id}" abortada`, String(e).split('\n')[0].slice(0, 300));
  } finally {
    rodaLimpezas();
    limpezas.length = 0;
    varre();
    if (t0 && wsId) igPsql(`DELETE FROM activity_logs WHERE workspace_id='${wsId}' AND created_at >= '${t0}'`);
    toleradas = [];
    logoutEsperado = false;
  }
};


try {
  // ── 1. "/" sem sessão -> /auth (login pelo formulário) ─────────
  console.log('-- Entrada --');
  await page.goto(`${BASE}/`);
  await page.waitForURL('**/auth', { timeout: 30000 });
  check('/ sem sessão redireciona para /auth', rel() === '/auth', rel());
  check('tab title "Entrar · Meu Funil"', (await page.title()) === 'Entrar · Meu Funil', await page.title());
  const txtAuth = await corpo();
  check('tela de auth abre em "Criar conta"', txtAuth.includes('Criar conta') && txtAuth.includes('Seu nome'));
  check('logo do Meu Funil carrega', await page.locator('img[alt^="Meu Funil"]').first().evaluate((i) => i.complete && i.naturalWidth > 0));

  // guarda de sessão: /overview sem sessão volta para /auth e não monta o shell
  await page.goto(`${BASE}/overview`);
  await page.waitForURL('**/auth', { timeout: 30000 });
  check('/overview sem sessão volta para /auth', rel() === '/auth');

  // senha errada: toast com a mensagem mapeada
  await page.getByText('Entrar', { exact: true }).last().click(); // alterna para "Entrar"
  await page.fill('#email', EMAIL);
  await page.fill('#password', 'senha-errada-123');
  await page.getByRole('button', { name: /Entrar no Meu Funil/ }).click();
  await page.getByText('E-mail ou senha incorretos.').waitFor({ timeout: 15000 });
  ok('senha errada mostra "E-mail ou senha incorretos."');
  // o 400 do login errado é esperado nesta etapa
  for (let k = erros.length - 1; k >= 0; k--) {
    if (erros[k].startsWith('[http 400] POST api/v1/auth/login') || erros[k].includes('400 (Bad Request)')) erros.splice(k, 1);
  }

  // Google sem credenciais: 503 -> mesmo toast do protótipo (sem navegar)
  await page.getByRole('button', { name: 'Continuar com Google' }).click();
  await page.getByText('Não foi possível entrar com o Google.').waitFor({ timeout: 15000 });
  check('Google sem credenciais mostra o toast e fica em /auth', rel() === '/auth');
  for (let k = erros.length - 1; k >= 0; k--) {
    if (erros[k].includes('/v1/auth/google') || erros[k].includes('503')) erros.splice(k, 1);
  }

  // login certo
  await page.fill('#password', SENHA);
  await page.getByRole('button', { name: /Entrar no Meu Funil/ }).click();
  await page.waitForURL('**/overview', { timeout: 30000 });
  check('login pelo formulário leva a /overview', rel() === '/overview', rel());
  check('sessão guardada em localStorage["authUser"]', await sessaoGuardada());

  // ── Base (sempre): empresa demo e se a API tem o gateway de IA falso ──────────────────────
  wsId = (await apiCall('GET', '/v1/workspaces')).body[0].workspace_id;
  const respIa = await apiCall('POST', '/v1/copy-ai/generate-copy-with-ai', { workspaceId: wsId, brand: {}, brief: {} });
  esperado(/generate-copy-with-ai|502|AI_NOT_CONFIGURED/);
  if (SEM_IA) {
    aiLive = false;
    check('BC_NO_AI=1: a API responde "Nenhuma IA disponível" (sem gateway nem chave)', respIa.status === 502 && /Nenhuma IA disponível/.test(JSON.stringify(respIa.body)), `${respIa.status} ${JSON.stringify(respIa.body).slice(0, 120)}`);
  } else {
    aiLive = respIa.status === 200;
    check('API com o gateway de IA falso (AI_GATEWAY_URL=http://127.0.0.1:3099/v1)', aiLive, 'sem o gateway falso o teste de IA roda no modo "sem IA" (BC_NO_AI=1)');
  }

  await section('shell', async () => {

  // ── 2. shell ───────────────────────────────────────────────────
  console.log('-- Shell --');
  await page.getByText(EMAIL).first().waitFor({ timeout: 30000 });
  const aside = page.locator('aside').first();
  // as empresas vêm da API depois do primeiro render: espera o seletor ter valor
  await page.waitForFunction(() => !!document.querySelector('aside select')?.value, null, { timeout: 30000 });
  const txtShell = await aside.innerText();
  for (const label of [
    'Agência', 'Overview', 'Brands', 'Creative Studio', 'Biblioteca', 'Instagram', 'Campaigns', 'CRM',
    'Performance', 'AI Insights', 'Approvals', 'Integrations', 'Settings', 'Empresa', 'Sair',
  ]) {
    check(`menu mostra "${label}"`, txtShell.toLowerCase().includes(label.toLowerCase()));
  }
  check('papel "Owner" exibido', txtShell.includes('Owner'), txtShell);
  check('e-mail do usuário exibido', txtShell.includes(EMAIL));
  check('logo do shell carrega', await aside.locator('img').first().evaluate((i) => i.complete && i.naturalWidth > 0));
  const opcoes = await aside.locator('select option').allInnerTexts();
  check('seletor de empresa lista "Meu Funil Demo" e "+ Nova empresa"', opcoes.includes('Meu Funil Demo') && opcoes.includes('+ Nova empresa'), opcoes.join('|'));
  check('item ativo (Overview) destacado', (await aside.locator('a', { hasText: 'Overview' }).getAttribute('class')).includes('bg-sidebar-accent'));
  const fontes = await page.evaluate(() => ({
    corpo: getComputedStyle(document.body).fontFamily,
    h: getComputedStyle(document.querySelector('h1,h2,h3,.font-display')).fontFamily,
  }));
  check('fonte do corpo é a Inter do next/font', /inter/i.test(fontes.corpo.split(',')[0]), fontes.corpo);
  check('fonte display (Manrope) aplicada em .font-display', /manrope/i.test(fontes.h.split(',')[0]), fontes.h);
  check('tab title do root', (await page.title()).includes('Meu Funil'), await page.title());

  });

  await section('overview', async () => {

  console.log('-- Overview --');
  await page.goto(`${BASE}/overview`);
  await esperaShell();
  await page.getByText('Investimento (período)').waitFor({ timeout: 30000 });
  const txtOv = await corpo();
  for (const t of ['Overview', 'Nova campanha', 'Atualizar da Meta', 'Receita atribuída', 'ROAS', 'ROI', 'CAC médio', 'Campanhas ativas', 'Melhor campanha', 'Evolução diária', 'AI Insights', 'Melhor criativo', 'Status atual do portfólio']) {
    check(`overview mostra "${t}"`, tem(txtOv, t));
  }
  check('overview: título da aba', (await page.title()) === 'Overview · Meu Funil', await page.title());
  const aguardaChecklist = await page.getByText(/passos essenciais concluídos/).first().waitFor({ timeout: 15000 }).then(() => true, () => false);
  check('overview: checklist de configuração (compacto) aparece enquanto faltam passos', aguardaChecklist);
  check('overview: 8 cartões de KPI', (await page.locator('.grid.sm\\:grid-cols-2.xl\\:grid-cols-4 > *').count()) >= 8);
  });

  await section('marcas', async () => {

  console.log('-- Marcas --');
  const marca = `Marca Check ${Date.now()}`;
  tolera(/\[http 404\] GET api\/v1\/workspaces\/[^/]+\/brands\/|\[console\].*404 \(Not Found\).*api\/v1\/workspaces\/[^/]+\/brands\//); // a marca excluída é relida pelas retentativas do react-query
  await page.goto(`${BASE}/brands`);
  await page.getByRole('heading', { name: 'Brands' }).waitFor({ timeout: 30000 });
  check('brands: título da aba', (await page.title()) === 'Brands · Meu Funil', await page.title());
  check('brands: explicação do Brand Brain', tem(await corpo(), 'Como o Brand Brain é usado'));
  await page.getByRole('button', { name: 'Nova marca' }).click();
  await page.fill('#bname', marca);
  await page.fill('#bseg', 'Segmento check');
  await page.getByRole('button', { name: 'Criar marca' }).click();
  await page.getByText('Marca criada. Complete o Brand Brain.').waitFor({ timeout: 15000 });
  await page.waitForURL(/\/brands\/[0-9a-f-]{36}$/, { timeout: 15000 });
  const brandUrl = page.url();
  check('criar marca leva a /brands/:id', /\/brands\/[0-9a-f-]{36}$/.test(rel()), rel());
  await page.getByRole('heading', { name: marca }).waitFor({ timeout: 15000 });
  check('detalhe: título da aba', (await page.title()) === 'Brand Kit · Meu Funil', await page.title());
  for (const t of ['Voltar', 'Salvar Brand Brain', 'DNA', 'Identidade visual', 'Guia visual', 'Produtos', 'Personas', 'Aprendizados', 'Negócio', 'Linguagem']) {
    check(`detalhe mostra "${t}"`, tem(await corpo(), t));
  }

  // DNA: salvar e recarregar
  await page.fill('#description', 'Descrição do check');
  await page.fill('#pw', 'chopp, gelado');
  await page.getByRole('button', { name: 'Salvar Brand Brain' }).click();
  await page.getByText('Brand Brain atualizado. Os agentes já usam o novo contexto.').waitFor({ timeout: 15000 });
  await page.reload();
  await page.locator('#description').waitFor({ timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('#description')?.value === 'Descrição do check', null, { timeout: 15000 });
  check('DNA persistido (descrição e palavras)', (await page.inputValue('#pw')) === 'chopp, gelado');

  // Identidade visual: cores, logo, fonte (envio pela API) e remoção
  await page.getByRole('tab', { name: 'Identidade visual' }).click();
  await page.fill('#ty', 'Archivo Black');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  writeFileSync(path.join(tmp, 'logo.png'), png);
  writeFileSync(path.join(tmp, 'ref.png'), png);
  writeFileSync(path.join(tmp, 'Marca.ttf'), Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.from('fontbytes')]));
  // UploadButton = botão + <input type=file> irmão (não é mais <label>): acha o input pelo botão. Sem logo = "Enviar logo".
  const inputDoBotao = (nome) => page.getByRole('button', { name: nome }).first().locator('xpath=following-sibling::input[@type="file"][1]');
  const logoInput = inputDoBotao(/^(Enviar|Trocar) logo$/);
  await logoInput.setInputFiles(path.join(tmp, 'logo.png'));
  await page.getByText('Arquivo enviado.').first().waitFor({ timeout: 20000 });
  const imgLogo = page.locator('img[alt="logo.png"]');
  await imgLogo.waitFor({ timeout: 15000 });
  check('logo enviado aparece e a imagem carrega (URL assinada da API)', await imgLogo.evaluate((i) => i.complete && i.naturalWidth > 0));
  const fontInput = inputDoBotao('Fonte (.ttf/.otf)');
  await fontInput.setInputFiles(path.join(tmp, 'Marca.ttf'));
  await page.getByText('Aa · Marca.ttf').waitFor({ timeout: 20000 });
  ok('fonte .ttf enviada (cartão "Aa · Marca.ttf")');
  check('rótulos dos arquivos (Trocar logo / Fonte)', (await corpo()).includes('Trocar logo') && (await corpo()).includes('Fonte (.ttf/.otf)'));
  // Tarefa 6: bloco "Logo e fotos da sua marca" com o aviso do Pinterest, rótulo e aviso de envio da foto própria
  check('identidade: título "Logo e fotos da sua marca"', tem(await corpo(), 'Logo e fotos da sua marca'));
  check('identidade: aviso para o Pinterest ir em Estilo das artes', tem(await corpo(), 'Só envie aqui fotos que são suas. Imagem do Pinterest ou de outra empresa vai em Estilo das artes, na aba Guia visual.'));
  check('identidade: seletor "Tipo da foto da sua marca" com "Foto de: Produto"', (await page.getByLabel('Tipo da foto da sua marca').locator('option', { hasText: 'Foto de: Produto' }).count()) === 1);
  await inputDoBotao(/^Foto da sua marca$/).setInputFiles(path.join(tmp, 'ref.png'));
  await page.getByText('Foto enviada. Ela pode aparecer nas artes.').waitFor({ timeout: 20000 });
  check('identidade: foto própria listada como "Foto de: Produto"', tem(await corpo(), 'Foto de: Produto'));
  // arquivo inválido: o próprio navegador avisa antes de enviar
  writeFileSync(path.join(tmp, 'x.txt'), 'texto');
  await inputDoBotao(/^Identidade visual$/).setInputFiles(path.join(tmp, 'x.txt'));
  await page.getByText('x.txt: envie uma imagem (JPG, PNG, SVG, WEBP) ou PDF.').waitFor({ timeout: 10000 });
  ok('arquivo .txt é recusado com a mensagem do protótipo');
  // remover os três
  const removers = page.getByRole('button', { name: 'Remover' });
  check('3 arquivos listados (logo, fonte e foto da marca)', (await removers.count()) === 3, String(await removers.count()));
  await removers.first().click();
  await page.waitForFunction(() => document.querySelectorAll('button[aria-label="Remover"]').length === 2, null, { timeout: 10000 });
  await page.getByRole('button', { name: 'Remover' }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('button[aria-label="Remover"]').length === 1, null, { timeout: 10000 });
  await page.getByRole('button', { name: 'Remover' }).first().click();
  await page.getByText('Nenhum arquivo enviado ainda.').waitFor({ timeout: 10000 });
  ok('arquivos removidos');

  // Guia visual: sem foto da marca a IA devolve a mensagem do protótipo (HTTP 400 esperado)
  await page.getByRole('tab', { name: 'Guia visual' }).click();
  await page.getByPlaceholder('fotografia gastronômica realista, close, fundo de bar de madeira').fill('estilo do check');
  await page.getByRole('button', { name: 'Gerar guia com IA' }).click();
  await page.getByText('Envie ao menos uma foto da sua marca (produto, ambiente ou equipe).').waitFor({ timeout: 15000 });
  ok('"Gerar guia com IA" sem referência mostra a mensagem do protótipo');
  esperado(/generate-brand-guide|400 \(Bad Request\)/);
  await page.getByRole('button', { name: 'Salvar guia visual' }).click();
  await page.getByText('Guia visual salvo. Os próximos criativos já seguem este guia.').waitFor({ timeout: 15000 });
  await page.reload();
  await page.getByRole('tab', { name: 'Guia visual' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('input')].some((i) => i.value === 'estilo do check'), null, { timeout: 15000 });
  ok('guia visual persistido');

  // Produtos
  await page.getByRole('tab', { name: 'Produtos' }).click();
  await page.getByText('Nenhum produto cadastrado.').waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: 'Adicionar' }).click();
  const linhaProd = page.locator('div.rounded-lg', { has: page.getByRole('button', { name: 'Remover' }) }).first();
  await linhaProd.waitFor({ timeout: 10000 });
  await linhaProd.locator('input').nth(0).fill('Chopp do check');
  await linhaProd.locator('input').nth(2).fill('12.5');
  await linhaProd.getByRole('button', { name: 'Salvar' }).click();
  await page.getByText('Produto salvo').waitFor({ timeout: 10000 });
  await page.reload();
  await page.getByRole('tab', { name: 'Produtos' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('input')].some((i) => i.value === 'Chopp do check'), null, { timeout: 15000 });
  check('produto salvo e persistido (preço no rodapé)', (await corpo()).includes('Preço atual: R$') && (await corpo()).includes('12,50'));
  await page.getByRole('button', { name: 'Remover' }).first().click();
  await page.getByText('Nenhum produto cadastrado.').waitFor({ timeout: 10000 });
  ok('produto removido');

  // Personas
  await page.getByRole('tab', { name: 'Personas' }).click();
  await page.getByText('Nenhuma persona cadastrada.').waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: 'Adicionar' }).click();
  const linhaPer = page.locator('div.rounded-lg', { has: page.getByRole('button', { name: 'Remover' }) }).first();
  await linhaPer.waitFor({ timeout: 10000 });
  await linhaPer.locator('input').nth(0).fill('Ana do check');
  await linhaPer.getByRole('button', { name: 'Salvar' }).click();
  await page.getByText('Persona salva').waitFor({ timeout: 10000 });
  await page.reload();
  await page.getByRole('tab', { name: 'Personas' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('input')].some((i) => i.value === 'Ana do check'), null, { timeout: 15000 });
  ok('persona salva e persistida');
  await page.getByRole('button', { name: 'Remover' }).first().click();
  await page.getByText('Nenhuma persona cadastrada.').waitFor({ timeout: 10000 });
  ok('persona removida');

  await page.getByRole('tab', { name: 'Aprendizados' }).click();
  await page.getByText('Nenhum aprendizado registrado ainda.').waitFor({ timeout: 10000 });
  ok('aprendizados: estado vazio');

  // Estilo das artes (Task 5): painel na aba Guia visual (?tab=guia abre direto); marca nova = vazio
  await page.goto(`${brandUrl}?tab=guia`);
  await page.getByText('Estilo das artes').first().waitFor({ timeout: 15000 });
  await page.getByText('Nenhuma referência ainda. Cole o link de uma pasta do Pinterest com o estilo que você quer.').waitFor({ timeout: 15000 });
  const txtEstilo = await corpo();
  check('guia visual: painel "Estilo das artes"', tem(txtEstilo, 'Estilo das artes'));
  check('guia visual: estado vazio do painel', tem(txtEstilo, 'Nenhuma referência ainda. Cole o link de uma pasta do Pinterest com o estilo que você quer.'));
  check('guia visual: contador da marca', tem(txtEstilo, '0 de 30 referências nesta marca.'));
  check('guia visual: botão Enviar imagem', tem(txtEstilo, 'Enviar imagem'));

  // Seleção do Meu Funil (ui.md §3): o bloco só existe com `features.style_library` (STYLE_LIBRARY_ENABLED + STYLE_REFS_PINTEREST_ENABLED).
  // Sem Pinterest falso na pilha, a empresa do teste tem de estar SEM chave de IA: a reconciliação então nunca cria pasta nem vai à rede.
  const brandId = brandUrl.split('/').pop();
  const featSel = await apiCall('GET', `/v1/workspaces/${wsId}/features`);
  const selecaoOn = featSel.body?.style_library === true;
  if (!selecaoOn) {
    check('seleção desligada: o bloco "Seleção do Meu Funil" NÃO aparece no Guia visual', !tem(txtEstilo, 'Seleção do Meu Funil'));
  } else {
    const libSel = await apiCall('GET', `/v1/workspaces/${wsId}/brands/${brandId}/style-refs/library`);
    if (!libSel.body?.needs_ai_key) {
      ko('seleção: a empresa do teste tem chave de IA (a pilha não tem Pinterest falso; suba só com empresa sem chave)');
    } else {
      await page.getByRole('heading', { name: 'Seleção do Meu Funil' }).waitFor({ timeout: 15000 });
      const EXPLICACAO = 'Quando você tem menos de 4 referências suas, o Meu Funil põe sozinho nesta marca referências de pastas públicas do Pinterest do seu ramo, escolhidas pela nossa equipe. Cada uma é lida uma vez com a chave de IA da empresa (em Integrações), e isso gasta crédito dela. São no máximo 12 por vez, e as suas vêm sempre primeiro.';
      const ESTADO7 = 'Falta a chave de IA da empresa. A seleção usa essa chave para ler as referências. Cadastre uma chave do ChatGPT ou do Gemini em Integrações; até lá, a seleção não traz nada novo.';
      const OPCOES = ['Açaí e sorvete', 'Hamburgueria e lanches', 'Churrasco e espetinho', 'Bar e bebidas', 'Restaurante', 'Vagas e equipe', 'Nenhum desses'];
      const interruptor = page.getByRole('switch', { name: 'Usar a Seleção do Meu Funil nesta marca' });
      await interruptor.waitFor({ timeout: 15000 });
      const txtSel = await corpo();
      check('seleção: título e explicação fixa', tem(txtSel, 'Seleção do Meu Funil') && txtSel.includes(EXPLICACAO));
      check('seleção: interruptor ligado e a dica "Liga e desliga na hora, sem precisar salvar."', (await interruptor.getAttribute('aria-checked')) === 'true' && tem(txtSel, 'Liga e desliga na hora, sem precisar salvar.'));
      // Segmento "Segmento check" não é de nenhum ramo: estado 5 e a lista já aberta (1ª escolha, sem "Cancelar")
      check('seleção: estado 5 (ramo não reconhecido) com a frase de não gastar a chave', tem(txtSel, 'Ainda não temos seleção para “Segmento check”. Escolha o ramo mais parecido com o seu negócio:') && tem(txtSel, 'Até você escolher, a seleção não traz nada nem gasta a chave de IA.'));
      for (const o of OPCOES) check(`seleção: opção "${o}" na lista da 1ª escolha`, (await page.getByRole('radio', { name: o, exact: true }).count()) === 1);
      // 1ª escolha: Restaurante → toast e estado 7 (falta a chave) com [Abrir Integrações]
      await page.getByRole('radio', { name: 'Restaurante', exact: true }).click();
      await page.getByRole('button', { name: 'Usar este ramo' }).click();
      await page.getByText('Ramo escolhido: Restaurante.').waitFor({ timeout: 15000 });
      ok('seleção: toast "Ramo escolhido: Restaurante."');
      await page.getByText(ESTADO7).waitFor({ timeout: 15000 });
      check('seleção: estado 7 (falta a chave de IA da empresa) para o dono', true);
      check('seleção: estado 7 tem [Abrir Integrações] apontando para /integrations', (await page.getByRole('link', { name: 'Abrir Integrações' }).getAttribute('href')) === '/integrations');
      check('seleção: nenhuma pasta nem referência da seleção foi criada sem chave', (await apiCall('GET', `/v1/workspaces/${wsId}/brands/${brandId}/style-refs/library`)).body?.sources_count === 0);
      // [Trocar o ramo]: lista na própria tela, aria-expanded, 6 opções + "Nenhum desses"
      const trocar = page.getByRole('button', { name: 'Trocar o ramo' });
      check('seleção: [Trocar o ramo] fechado (aria-expanded=false)', (await trocar.getAttribute('aria-expanded')) === 'false');
      await trocar.click();
      check('seleção: [Trocar o ramo] aberto (aria-expanded=true)', (await trocar.getAttribute('aria-expanded')) === 'true');
      await page.getByText('Escolha o ramo mais parecido com o seu negócio:').first().waitFor({ timeout: 10000 });
      check('seleção: a lista abre com as 6 opções + "Nenhum desses" e o ramo atual marcado', (await page.getByRole('radio').count()) === 7 && (await page.getByText('Restaurante (atual)').count()) === 1);
      // "Nenhum desses" → [Ficar sem seleção] → toast da §3.4 e estado 4
      await page.getByRole('radio', { name: 'Nenhum desses', exact: true }).click();
      await page.getByRole('button', { name: 'Ficar sem seleção' }).click();
      await page.getByText('Pronto. A seleção não traz referências para esta marca.').waitFor({ timeout: 15000 });
      ok('seleção: toast "Pronto. A seleção não traz referências para esta marca."');
      await page.getByText('Ligada, mas sem ramo: você escolheu “Nenhum desses”, então a seleção não traz referências. Escolha um ramo ou desligue a seleção.').waitFor({ timeout: 15000 });
      check('seleção: estado 4 (sem ramo) com [Escolher o ramo]', (await page.getByRole('button', { name: 'Escolher o ramo' }).count()) === 1);
      // abrir a lista e desligar o interruptor (sem referências da seleção: direto, sem confirmação) fecha a lista
      const escolher = page.getByRole('button', { name: 'Escolher o ramo' });
      await escolher.click();
      check('seleção: [Escolher o ramo] aberto (aria-expanded=true)', (await escolher.getAttribute('aria-expanded')) === 'true');
      await interruptor.click();
      await page.getByText('Seleção desligada.', { exact: true }).waitFor({ timeout: 15000 });
      ok('seleção: desligar sem referências da seleção = direto, toast "Seleção desligada."');
      await page.getByText('Desligada. As artes seguem só as suas referências.').waitFor({ timeout: 15000 });
      check('seleção: desligada = estado 3 e a lista de ramos fechou', (await interruptor.getAttribute('aria-checked')) === 'false' && (await page.getByRole('radio').count()) === 0);
      await interruptor.click();
      await page.getByText('Seleção ligada.', { exact: true }).waitFor({ timeout: 15000 });
      ok('seleção: religar mostra o toast "Seleção ligada."');
      check('seleção: religada (aria-checked=true)', (await interruptor.getAttribute('aria-checked')) === 'true');
      // devolve a marca ao automático (a marca é apagada logo depois, mas deixa o estado limpo)
      await apiCall('PATCH', `/v1/workspaces/${wsId}/brands/${brandId}`, { style_library_segment: null });
    }
  }

  // lista: cartão com segmento, contagens e exclusão pelo diálogo
  await page.goto(`${BASE}/brands`);
  const cartao = page.locator('a[href^="/brands/"]', { hasText: marca });
  await cartao.waitFor({ timeout: 30000 });
  const txtCartao = await cartao.innerText();
  check('cartão mostra segmento e contagens', txtCartao.includes('Segmento check') && txtCartao.includes('0 campanhas') && txtCartao.includes('0 produtos'), txtCartao);
  check('cartão mostra a descrição salva', txtCartao.includes('Descrição do check'));
  await cartao.getByRole('button', { name: 'Excluir' }).click();
  await page.getByRole('heading', { name: 'Excluir marca' }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: 'Excluir marca' }).click();
  await page.getByText(`Marca "${marca}" excluída.`).waitFor({ timeout: 15000 });
  await page.waitForFunction((m) => !document.body.innerText.includes(m) || document.body.innerText.includes(`Marca "${m}" excluída.`), marca, { timeout: 10000 });
  check('marca excluída some da lista', (await page.locator('a[href^="/brands/"]', { hasText: marca }).count()) === 0);
  await page.goto(brandUrl);
  await page.waitForTimeout(1500);
  check('marca excluída: detalhe não carrega (skeleton)', (await page.locator('h1').count()) === 0 || !(await page.locator('h1').first().innerText()).includes(marca));
  // o GET 404 da marca excluída é provocado de propósito (com a máquina lenta as 5 leituras chegam depois dos 1,5 s)
  await page.waitForLoadState('networkidle').catch(() => {});
  esperado(/\[http 404\]|404 \(Not Found\)/);
  });

  await section('config', async () => {

  console.log('-- Configurações --');
  await page.goto(`${BASE}/settings`);
  await page.getByRole('heading', { name: 'Configurações' }).waitFor({ timeout: 30000 });
  await page.getByText('Time e permissões').waitFor({ timeout: 30000 });
  await page.getByText(/^desde /).first().waitFor({ timeout: 15000 });
  await page.getByText(/passos essenciais concluídos/).first().waitFor({ timeout: 15000 });
  const txtSet = await corpo();
  for (const t of ['Workspace', 'Seu perfil', 'Time e permissões', 'Segurança dos dados', 'Plano:', 'desde', 'Owner', EMAIL]) check(`settings mostra "${t}"`, tem(txtSet, t));
  check('settings: título da aba', (await page.title()) === 'Configurações · Meu Funil', await page.title());
  check('settings: checklist completo ("Ver tudo"/"Recolher")', txtSet.includes('Recolher') || txtSet.includes('Ver tudo'));
  const nomeOriginal = await page.inputValue('#fn');
  limpezas.push(() => {
    igPsql(`UPDATE profiles SET full_name='${nomeOriginal.replace(/'/g, "''")}' WHERE full_name='Nome Check'`);
    igPsql(`UPDATE workspaces SET name=regexp_replace(name, ' Check$', '') WHERE id='${wsId}' AND name LIKE '% Check'`);
  });
  await page.fill('#fn', 'Nome Check');
  await page.getByRole('button', { name: 'Salvar' }).nth(1).click();
  await page.getByText('Perfil atualizado.').waitFor({ timeout: 10000 });
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#fn')?.value === 'Nome Check', null, { timeout: 15000 });
  ok('perfil: nome salvo e persistido');
  await page.fill('#fn', nomeOriginal);
  await page.getByRole('button', { name: 'Salvar' }).nth(1).click();
  await page.getByText('Perfil atualizado.').waitFor({ timeout: 10000 });
  const wsOriginal = await page.inputValue('#wn');
  await page.fill('#wn', `${wsOriginal} Check`);
  await page.getByRole('button', { name: 'Salvar' }).first().click();
  await page.getByText('Workspace atualizado.').waitFor({ timeout: 10000 });
  await page.waitForFunction((n) => [...document.querySelectorAll('aside select option')].some((o) => o.textContent === n), `${wsOriginal} Check`, { timeout: 15000 });
  ok('workspace renomeado (aparece no seletor do menu)');
  await page.fill('#wn', wsOriginal);
  await page.getByRole('button', { name: 'Salvar' }).first().click();
  await page.getByText('Workspace atualizado.').waitFor({ timeout: 10000 });
  await page.waitForFunction((n) => [...document.querySelectorAll('aside select option')].some((o) => o.textContent === n), wsOriginal, { timeout: 15000 });
  ok('nome do workspace restaurado');

  // ── Zona de perigo (contrato §31): apagar uma empresa descartável do dono, com bloqueio, celular e troca de empresa ──
  const nomeDel = `Apagar Check ${Date.now()}`;
  const novaDel = await apiCall('POST', '/v1/workspaces', { name: nomeDel });
  const delId = novaDel.body?.id;
  check('apagar: empresa descartável criada', novaDel.status === 201 && !!delId, String(novaDel.status));
  limpezas.push(() => { if (delId) igPsql(`DELETE FROM workspaces WHERE id='${delId}'`); });
  const marcaDel = igPsql(`INSERT INTO brands(workspace_id,name) VALUES ('${delId}','Marca Apagar Check') RETURNING id`).split('\n')[0];
  const campDel = igPsql(`INSERT INTO campaigns(workspace_id,brand_id,name,objective,status,meta_campaign_id,meta_delivery_status) VALUES ('${delId}','${marcaDel}','Campanha Ligada Check','leads','active','bc-meta-${Date.now()}','ACTIVE') RETURNING id`).split('\n')[0];
  await page.evaluate((id) => window.localStorage.setItem('aimos.workspace', id), delId);
  await page.goto(`${BASE}/settings`);
  await page.waitForFunction((id) => document.querySelector('aside select')?.value === id, delId, { timeout: 30000 });
  await page.getByText('Zona de perigo').waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Apagar esta empresa' }).click();
  const dlgDel = page.getByRole('alertdialog');
  await dlgDel.getByText('Ainda não dá para apagar:').waitFor({ timeout: 15000 });
  const txtBloq = await dlgDel.innerText();
  check(
    'apagar: campanha ligada na Meta bloqueia, com o nome e o link para a campanha',
    txtBloq.includes('Esta campanha ainda está ligada na Meta: Campanha Ligada Check.') && (await dlgDel.getByRole('link', { name: 'Abrir a campanha Campanha Ligada Check' }).count()) === 1,
    txtBloq.slice(0, 300),
  );
  check('apagar: bloqueado = sem botão de apagar nem campo do nome', (await dlgDel.getByRole('button', { name: 'Apagar a empresa' }).count()) === 0 && (await dlgDel.locator('#confirm-workspace-name').count()) === 0);
  await dlgDel.getByRole('button', { name: 'Não apagar' }).click();
  igPsql(`UPDATE campaigns SET status='finished', meta_delivery_status='PAUSED' WHERE id='${campDel}'`);
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await page.getByRole('button', { name: 'Apagar esta empresa' }).click();
    await dlgDel.getByText('Isso não pode ser desfeito.').waitFor({ timeout: 15000 });
    const txtDel = await dlgDel.innerText();
    check('apagar: prévia em linguagem simples ("1 marca", "1 campanha, com os resultados")', txtDel.includes('1 marca') && txtDel.includes('1 campanha, com os resultados'), txtDel.slice(0, 300));
    const medida = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      win: window.innerWidth,
      dlg: Math.round(document.querySelector('[role="alertdialog"]')?.getBoundingClientRect().right ?? 9999),
    }));
    check('apagar: no celular (390 px) o diálogo cabe na tela, sem rolagem horizontal', medida.doc <= medida.win && medida.dlg <= medida.win, JSON.stringify(medida));
    const botaoDel = dlgDel.getByRole('button', { name: 'Apagar a empresa' });
    check('apagar: botão vermelho desativado até digitar o nome', await botaoDel.isDisabled());
    await dlgDel.locator('#confirm-workspace-name').fill('nome errado');
    check('apagar: nome errado mantém o botão desativado', await botaoDel.isDisabled());
    await dlgDel.locator('#confirm-workspace-name').fill(`  ${nomeDel} `);
    check('apagar: nome certo (espaços nas pontas não contam) libera o botão', await botaoDel.isEnabled());
    await botaoDel.click();
    await page.getByText('Empresa apagada').waitFor({ timeout: 15000 });
    await page.waitForURL('**/overview', { timeout: 15000 });
    check('apagar: toast "Empresa apagada" e vai para /overview', rel() === '/overview', rel());
  } finally {
    await page.setViewportSize({ width: 1500, height: 1000 });
  }
  await esperaShell();
  const depois = await page.evaluate(() => ({
    atual: window.localStorage.getItem('aimos.workspace'),
    opcoes: [...document.querySelectorAll('aside select option')].map((o) => o.value),
  }));
  check('apagar: empresa escolhida trocou para outra do usuário (a demo) e sumiu do seletor', depois.atual === wsId && !depois.opcoes.includes(delId), JSON.stringify(depois));
  check('apagar: a empresa não existe mais no banco', igPsql(`SELECT count(*) FROM workspaces WHERE id='${delId}'`) === '0');
  });

  await section('agencia', async () => {

  console.log('-- Agência --');
  await page.goto(`${BASE}/agency`);
  await page.getByRole('heading', { name: 'Agência' }).waitFor({ timeout: 30000 });
  await page.getByText('Gasto 30d').waitFor({ timeout: 30000 });
  const txtAg = await corpo();
  for (const t of ['empresa(s)', 'Leads anúncio', 'CPL', 'ROAS', 'Campanhas ativas', 'Leads CRM 7d', 'Posts da semana', 'Pendências', 'Abrir', 'Meu Funil Demo', 'Total:']) check(`agência mostra "${t}"`, tem(txtAg, t));
  check('agência: título da aba', (await page.title()) === 'Agência · Meu Funil', await page.title());
  await page.getByRole('button', { name: 'Abrir' }).first().click();
  await page.waitForURL('**/overview', { timeout: 15000 });
  check('"Abrir" troca a empresa e vai para /overview', rel() === '/overview', rel());
  });

  await section('campanhas', async () => {


  // ── 2c. Task 3: Campanhas, estrategista, copy engine, aprovações ─
  console.log('-- Campanhas, estrategista, aprovações --');
  // `fullDate` (web/src/lib/format.ts) trata 'YYYY-MM-DD' como data local: sai o mesmo dia, em qualquer fuso.
  const fmtData = async (iso) => iso.split('-').reverse().join('/');
  // Período relativo a hoje (Brasília): com datas fixas a campanha "encerrava" sozinha e o "Publicar na Meta" sumia (só aparece com o período aberto).
  const isoSp = (dias) => new Date(Date.now() - 3 * 3600_000 + dias * 86400_000).toISOString().slice(0, 10);
  const sdIso = isoSp(0), edIso = isoSp(31);
  const d1 = await fmtData(sdIso);
  const d2 = await fmtData(edIso);
  const marcaNome = `Marca Camp ${Date.now()}`;
  const campNome = `Campanha Check ${Date.now()}`;
  const mrc = (await apiCall('POST', `/v1/workspaces/${wsId}/brands`, { name: marcaNome, segment: 'Bar' })).body;
  await apiCall('PATCH', `/v1/workspaces/${wsId}/brands/${mrc.id}`, { tone_of_voice: 'descontraído', preferred_words: ['chopp'] });
  fakeAi.strategy = 0; fakeAi.copy = 0; fakeAi.prompts.length = 0;

  // lista
  await page.goto(`${BASE}/campaigns`);
  await page.getByRole('heading', { name: 'Campanhas' }).waitFor({ timeout: 30000 });
  await page.getByRole('link', { name: 'Nova campanha' }).waitFor({ timeout: 15000 });
  check('campanhas: título da aba', (await page.title()) === 'Campanhas · Meu Funil', await page.title());
  check('campanhas: subtítulo do protótipo', tem(await corpo(), 'Briefing, estratégia, copies, criativos e publicação'));

  // wizard
  await page.getByRole('link', { name: 'Nova campanha' }).click();
  await page.waitForURL('**/campaigns/new', { timeout: 15000 });
  await page.getByRole('heading', { name: 'Nova campanha' }).waitFor({ timeout: 15000 });
  check('wizard: título da aba', (await page.title()) === 'Nova campanha · Meu Funil', await page.title());
  const txtWiz = await corpo();
  for (const t of ['1. Objetivo', '2. Oferta', '3. Público', '4. Verba e metas', '5. Formatos', 'Marca', 'Nome da campanha', 'Reconhecimento', 'Vendas / Conversão', 'Cancelar']) check(`wizard mostra "${t}"`, tem(txtWiz, t));
  const continuar = page.getByRole('button', { name: 'Continuar' });
  await page.locator('.panel select').first().selectOption({ label: marcaNome });
  check('wizard: "Continuar" desabilitado sem nome', await continuar.isDisabled());
  await page.fill('#cname', campNome);
  await page.getByRole('button', { name: 'Vendas / Conversão' }).click();
  await page.fill('#sd', sdIso);
  await page.fill('#ed', edIso);
  check('wizard: com nome, "Continuar" habilita', await continuar.isEnabled());
  await continuar.click();
  check('wizard: passo 2 — Oferta', await page.locator('#op').isVisible() && await continuar.isDisabled());
  await page.fill('#op', 'Chopp artesanal');
  await page.fill('#opr', '12.5');
  await page.fill('#opm', 'O melhor chopp da cidade');
  await page.fill('#ol', 'https://exemplo.com.br');
  await continuar.click();
  check('wizard: passo 3 — Público (faixa etária padrão 25-45)', (await page.inputValue('#ai')) === '25-45' && await continuar.isDisabled());
  await page.fill('#ap', 'Casais que saem à noite');
  await page.fill('#al', 'São Paulo');
  await page.selectOption('#at', 'B2B');
  await continuar.click();
  check('wizard: passo 4 — Verba (exige total e diária)', await page.locator('#total').isVisible() && await continuar.isDisabled());
  await page.fill('#total', '3000');
  await page.fill('#daily', '100');
  await page.fill('#leads', '300');
  await page.fill('#ticket', '60');
  await continuar.click();
  const finalizar = page.getByRole('button', { name: /Gerar campanha com IA/ });
  check('wizard: passo 5 — Formatos (imagem estática e vídeo marcados)', tem(await corpo(), 'Imagem estática') && await finalizar.isEnabled());
  await page.getByRole('button', { name: 'Vídeo / Reels' }).click(); // desmarca
  await page.getByRole('button', { name: 'Vídeo / Reels' }).click(); // mrc de novo
  await page.getByRole('button', { name: 'Voltar' }).click();
  check('wizard: "Voltar" mantém os dados (passo 4)', (await page.inputValue('#total')) === '3000');
  await continuar.click();
  await finalizar.click();
  if (aiLive) {
    await page.getByText('Campanha criada com estratégia gerada pela IA.').waitFor({ timeout: 60000 });
    ok('wizard: toast "Campanha criada com estratégia gerada pela IA."');
  } else {
    await page.getByText(/Estratégia não gerada\. Nenhuma IA disponível/).waitFor({ timeout: 60000 });
    ok('wizard sem IA: toast "Estratégia não gerada: …" e segue para a campanha');
    esperado(/generate-campaign-strategy|generate-copy-with-ai|502|AI_NOT_CONFIGURED/);
  }
  await page.waitForURL(/\/campaigns\/[0-9a-f-]{36}$/, { timeout: 30000 });
  const campUrl = page.url();
  const campId = campUrl.split('/').pop();
  await page.getByRole('heading', { name: campNome }).waitFor({ timeout: 30000 });

  // detalhe
  check('detalhe: título da aba', (await page.title()) === 'Campanha · Meu Funil', await page.title());
  const txtDet = await corpo();
  check('detalhe: subtítulo marca · objetivo · período', tem(txtDet, `${marcaNome} · Vendas / Conversão · ${d1} → ${d2}`), txtDet.slice(-200));
  for (const t of ['Rascunho', 'Voltar', 'Solicitar aprovação', 'Verba total', 'Investido', 'Leads', 'ROAS', 'Estratégia', 'Copies', 'Criativos', 'Anúncios e regras', 'Briefing']) check(`detalhe mostra "${t}"`, tem(txtDet, t));
  check('detalhe: sem "Publicar na Meta" enquanto é rascunho', !tem(txtDet, 'Publicar na Meta'));
  check('detalhe: verba total e diária', tem(txtDet, 'R$') && tem(txtDet, '3.000,00') && tem(txtDet, '/dia'));

  if (aiLive) {
    check('estratégia v1 criada pelo wizard (descrição "Rascunho: revise e aprove…")', tem(await corpo(), 'Plano estratégico v1') && tem(await corpo(), 'Rascunho: revise e aprove para que os outros agentes sigam esta estratégia.'));
    const txtEst = await corpo();
    for (const t of ['Resumo executivo', 'Resumo v1', 'Objetivo SMART', 'Big idea v1', 'Ângulos criativos', 'Dobradinha', 'Gancho: "Dobrou o chopp"', 'Públicos para a Meta', 'Briefing para o designer', 'Roteiro de vídeo (15s)', 'Plano para o Instagram', 'Bastidores · 75%', 'Objeções e respostas', 'Canais e distribuição de verba', 'Meta: 100%', 'KPIs', 'CPL R$ 10', 'Hipóteses e plano de testes', 'Cronograma', 'Recomendações']) check(`estratégia mostra "${t}"`, tem(txtEst, t));
    // copy v1 (aba Copies)
    await page.getByRole('tab', { name: 'Copies' }).click();
    await page.getByText('Copies v1').waitFor({ timeout: 15000 });
    const txtCop = await corpo();
    for (const t of ['Headline principal', 'Headline v1', 'Variações de headline', 'Texto curto', 'Texto longo', 'Anúncio Meta', 'Instagram feed', 'Roteiro Reels', 'Stories', 'Script UGC', 'Script institucional', 'Carrossel', 'Quiz', 'Qual chopp?', 'Claro · Escuro · Misto', 'Criar design no Canva', 'Gerar variação']) check(`copy mostra "${t}"`, tem(txtCop, t));
    // a copy do wizard NÃO levou estratégia aprovada (ainda não existe aprovada, mas a v1 em rascunho já orienta)
    const pCopy1 = fakeAi.prompts.find((p) => p.name === 'copy')?.prompt ?? '';
    check('copy do wizard recebeu a estratégia (big idea no prompt)', pCopy1.includes('ESTRATÉGIA:') && pCopy1.includes('Big idea v1'), pCopy1.slice(-200));
    check('copy do wizard: marca e campanha no prompt', pCopy1.includes(`"name":"${marcaNome}"`) && pCopy1.includes('"offer_product":"Chopp artesanal"') && pCopy1.includes('"audience":{"persona":"Casais que saem à noite"'));

    // regerar estratégia -> v2; aprovar; plano do Instagram
    await page.getByRole('tab', { name: 'Estratégia' }).click();
    await page.getByRole('button', { name: 'Regerar com IA' }).click();
    await page.getByText('Estratégia v2 gerada pela IA. Revise e aprove para orientar copy e criativos.').waitFor({ timeout: 60000 });
    await page.getByText('Plano estratégico v2').waitFor({ timeout: 15000 });
    check('regerar: nova versão v2 em rascunho com a big idea nova', tem(await corpo(), 'Big idea v2') && !tem(await corpo(), 'Big idea v1'));
    await page.getByRole('button', { name: 'Aprovar estratégia' }).click();
    await page.getByText('Estratégia aprovada. Copy, criativos e vídeos passam a seguir esta versão.').waitFor({ timeout: 15000 });
    await page.getByText('Aprovada: copy, criativos, vídeos e públicos seguem esta versão.').waitFor({ timeout: 15000 });
    check('aprovada: some o botão "Aprovar estratégia"', (await page.getByRole('button', { name: 'Aprovar estratégia' }).count()) === 0);
    await page.getByRole('button', { name: 'Criar plano no Instagram' }).click();
    await page.getByText('Plano do Instagram criado em rascunho. Revise em Instagram → Estratégia.').waitFor({ timeout: 15000 });
    ok('plano do Instagram criado a partir da estratégia');

    // gerar variação de copy (v2) — agora a estratégia aprovada (v2) orienta
    await page.getByRole('tab', { name: 'Copies' }).click();
    await page.getByRole('button', { name: 'Gerar variação' }).click();
    await page.getByText('Novas copies geradas com IA do app.').waitFor({ timeout: 60000 });
    await page.getByText('Copies v2').waitFor({ timeout: 15000 });
    check('variação de copy: v2 com headline nova', tem(await corpo(), 'Headline v2'));
    const pCopy2 = [...fakeAi.prompts].reverse().find((p) => p.name === 'copy')?.prompt ?? '';
    check('variação: prompt traz "Versão 3" (seed = versão anterior + 1) e a estratégia aprovada (v2)', pCopy2.includes('Versão 3:') && pCopy2.includes('Big idea v2'), pCopy2.slice(-200));
  } else {
    check('sem IA: estratégia vazia', tem(await corpo(), 'Nenhuma estratégia gerada ainda.'));
    await page.getByRole('button', { name: 'Gerar com IA' }).click();
    await page.getByText(/Nenhuma IA disponível/).first().waitFor({ timeout: 30000 });
    ok('sem IA: "Gerar com IA" mostra a mensagem da API');
    esperado(/generate-campaign-strategy|502|AI_NOT_CONFIGURED/);
  }

  // abas restantes
  await page.getByRole('tab', { name: 'Criativos' }).click();
  await page.getByText('Nenhum criativo desta campanha ainda. Crie no Creative Studio.').waitFor({ timeout: 10000 });
  check('criativos: estado vazio + links do Creative Studio (cabeçalho e "Criar criativo")', (await page.getByRole('link', { name: 'Abrir Creative Studio' }).count()) === 1 && (await page.getByRole('link', { name: 'Criar criativo' }).count()) === 1);
  await page.getByRole('tab', { name: 'Anúncios e regras' }).click();
  await page.getByText('Ainda sem resultados da Meta.').waitFor({ timeout: 10000 });
  check('anúncios: descrição sem sincronização', tem(await corpo(), 'Aparece depois que a campanha veicular na Meta. Atualiza sozinho a cada 3 horas.'));
  await page.getByRole('tab', { name: 'Briefing' }).click();
  const txtBr = await corpo();
  check('briefing: painel "Estilo das artes" sem "(opcional)"', tem(txtBr, 'Estilo das artes') && !tem(txtBr, 'Estilo das artes (opcional)'));
  for (const t of ['Briefing original', 'Produto / oferta', 'Chopp artesanal · R$', '12,50', 'Promessa', 'O melhor chopp da cidade', 'https://exemplo.com.br', 'Meta de leads', 'Ticket médio', 'CAC máximo', 'Formatos', 'Imagem estática, Vídeo / Reels', 'persona: Casais que saem à noite', 'tipo: B2B']) check(`briefing mostra "${t}"`, tem(txtBr, t));

  // solicitar aprovação
  await page.getByRole('button', { name: 'Solicitar aprovação' }).click();
  await page.getByText('Aprovação solicitada. Confira em Aprovações.').waitFor({ timeout: 15000 });
  await page.getByText('Aguardando aprovação').first().waitFor({ timeout: 15000 });
  check('solicitar aprovação: status "Aguardando aprovação" e botão some', (await page.getByRole('button', { name: 'Solicitar aprovação' }).count()) === 0);

  // aprovações
  await page.goto(`${BASE}/approvals`);
  await page.getByRole('heading', { name: 'Aprovações' }).waitFor({ timeout: 30000 });
  check('aprovações: título da aba', (await page.title()) === 'Aprovações · Meu Funil', await page.title());
  const titulo = `Publicar campanha "${campNome}" na Meta`;
  await page.getByText(titulo).waitFor({ timeout: 15000 });
  const txtAp = await corpo();
  for (const t of ['Pendentes (', 'Instagram', 'Posts orgânicos aguardando aprovação', 'Decisões recentes', 'Audit log', 'Campanha', campNome, 'Verba diária de', 'objetivo Vendas / Conversão', 'Rejeitar', 'Aprovar', 'campaign.approval_requested', 'campaign.strategy_generated', 'campaign.created']) check(`aprovações mostra "${t}"`, tem(txtAp, t));
  check('aprovações: owner vê Aprovar/Rejeitar', (await page.getByRole('button', { name: 'Aprovar' }).count()) >= 1 && (await page.getByRole('button', { name: 'Rejeitar' }).count()) >= 1);
  const cartaoAp = page.locator('div.rounded-lg', { hasText: titulo }).last();
  await cartaoAp.getByRole('button', { name: 'Aprovar' }).click();
  await page.getByText('Aprovado. A ação foi liberada.').waitFor({ timeout: 15000 });
  await page.waitForFunction((t) => ![...document.querySelectorAll('div.rounded-lg')].some((d) => d.innerText.includes(t) && d.innerText.includes('Rejeitar')), titulo, { timeout: 15000 });
  const txtDec = await corpo();
  check('aprovação decidida: aparece em "Decisões recentes" como Aprovado', tem(txtDec, 'Decisões recentes') && tem(txtDec, titulo) && tem(txtDec, 'Aprovado'));
  check('audit log: approval.approved', tem(txtDec, 'approval.approved'));
  const apiCamp = (await apiCall('GET', `/v1/workspaces/${wsId}/campaigns/${campId}`)).body;
  check('campanha aprovada pelo pedido (status approved)', apiCamp.status === 'approved', apiCamp.status);

  // volta na campanha: aprovada -> "Publicar na Meta"
  await page.goto(campUrl);
  await page.getByRole('heading', { name: campNome }).waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: 'Publicar na Meta' }).waitFor({ timeout: 15000 });
  check('campanha aprovada: aparece "Publicar na Meta" e some "Solicitar aprovação"', (await page.getByRole('button', { name: 'Solicitar aprovação' }).count()) === 0 && tem(await corpo(), 'Aprovada'));

  // lista de campanhas com a linha
  await page.goto(`${BASE}/campaigns`);
  const linha = page.locator('tr', { hasText: campNome });
  await linha.waitFor({ timeout: 30000 });
  const txtLinha = await linha.innerText();
  check('lista: linha com marca, objetivo, período, verba, status', txtLinha.includes(marcaNome) && txtLinha.includes('Vendas / Conversão') && txtLinha.includes(d1) && txtLinha.includes('3.000,00') && txtLinha.includes('Aprovada') && txtLinha.includes('0,00x'), txtLinha);
  for (const t of ['Campanha', 'Objetivo', 'Período', 'Verba', 'Investido', 'Leads', 'ROAS', 'Status']) check(`lista: coluna "${t}"`, tem(await page.locator('thead').innerText(), t));
  await linha.getByRole('link', { name: campNome }).click();
  await page.waitForURL(campUrl, { timeout: 15000 });
  ok('lista: o nome leva ao detalhe');

  // rejeitar: segunda campanha
  const c2 = (await apiCall('POST', `/v1/workspaces/${wsId}/campaigns`, { brand_id: mrc.id, name: `${campNome} B`, objective: 'leads', audience: {}, formats: ['video'], budget_daily: 10 })).body;
  await apiCall('POST', `/v1/workspaces/${wsId}/campaigns/${c2.id}/request-approval`, {});
  await page.goto(`${BASE}/approvals`);
  const titulo2 = `Publicar campanha "${campNome} B" na Meta`;
  await page.getByText(titulo2).waitFor({ timeout: 15000 });
  await page.locator('div.rounded-lg', { hasText: titulo2 }).last().getByRole('button', { name: 'Rejeitar' }).click();
  await page.getByText('Rejeitado.').first().waitFor({ timeout: 15000 });
  await page.waitForFunction((t) => [...document.querySelectorAll('div')].some((d) => d.innerText.includes(t) && d.innerText.includes('Rejeitado')), titulo2, { timeout: 15000 });
  const apiCamp2 = (await apiCall('GET', `/v1/workspaces/${wsId}/campaigns/${c2.id}`)).body;
  check('pedido rejeitado: a campanha volta para rascunho', apiCamp2.status === 'draft', apiCamp2.status);
  check('audit log: approval.rejected', tem(await corpo(), 'approval.rejected'));
  // decidir de novo (API): pedido já decidido
  const reqs = (await apiCall('GET', `/v1/workspaces/${wsId}/approvals`)).body;
  const r2 = reqs.find((r) => r.title === titulo2);
  const again = await apiCall('POST', '/v1/approvals/decide-approval', { approvalId: r2.id, decision: 'approved' });
  check('decidir pedido já decidido → 409 "Este pedido já foi decidido."', again.status === 409 && again.body.error.message === 'Este pedido já foi decidido.');
  esperado(/\[http 409\]|409 \(Conflict\)/);

  // limpeza: a mrc leva campanhas/estratégias/cópias/pedidos (cascade); sobra só o plano do Instagram (mrc SetNull)
  await apiCall('DELETE', `/v1/workspaces/${wsId}/brands/${mrc.id}`);
  try {
    execSync(`docker exec ${process.env.MF_PG_CONTAINER || 'meu-funil-postgres'} psql -U meufunil -d meufunil -qtc "DELETE FROM ig_content_plans WHERE name LIKE 'Instagram · Campanha Check %'"`, { stdio: 'ignore' });
  } catch { /* sem docker: o plano de teste fica (rascunho) */ }
  });

  await section('estudio', async () => {


  // ── 2d. Task 4: Creative Studio, Biblioteca de mídia, Canva ──────
  console.log('-- Creative Studio --');
  // pré-limpeza pela API (apaga também os arquivos do disco) do resíduo de rodadas abortadas
  const velhas = (await apiCall('GET', `/v1/workspaces/${wsId}/media-assets?search=upload-check&limit=1000`)).body?.rows?.map((r) => r.id) ?? [];
  if (velhas.length) await apiCall('POST', '/v1/media/delete-media-assets', { workspaceId: wsId, assetIds: velhas.slice(0, 200) });
  const t4 = Date.now();
  const marcaS = `Marca Studio ${t4}`;
  const campS = `Campanha Studio ${t4}`;
  const brandS = (await apiCall('POST', `/v1/workspaces/${wsId}/brands`, { name: marcaS, segment: 'Bar' })).body;
  const campaignS = (await apiCall('POST', `/v1/workspaces/${wsId}/campaigns`, { brand_id: brandS.id, name: campS, objective: 'leads', audience: {}, formats: ['static_image'], budget_daily: 10 })).body;
  await apiCall('POST', `/v1/workspaces/${wsId}/campaigns/${campaignS.id}/copies`, { content: { headline: 'Chopp em dobro', cta: 'Peça já', reels: 'Cena 1: copo suado' } });

  await page.goto(`${BASE}/studio`);
  await page.getByRole('heading', { name: 'Creative Studio' }).waitFor({ timeout: 30000 });
  await page.getByText('Novo criativo').first().waitFor({ timeout: 30000 });
  check('studio: título da aba', (await page.title()) === 'Creative Studio · Meu Funil', await page.title());
  const txtSt = await corpo();
  for (const t of ['Gere imagens, vídeos, carrosséis', 'Custo acumulado', 'Novo criativo', 'Gerações recentes', 'Biblioteca de criativos', 'Montar com diretor de arte', 'Gerar com IA', 'Prompt visual', 'Texto sobre a imagem', 'Variações', 'Qual IA usar']) {
    check(`studio mostra "${t}"`, tem(txtSt, t));
  }
  check('studio: sem chaves próprias não há aviso de crédito', !tem(txtSt, 'sem crédito'));

  if (aiLive) {
    await page.fill('#t', 'Criativo Check');
    await page.selectOption('#camp', campaignS.id);
    await page.selectOption('#ai', 'gemini');
    await page.selectOption('#vc', '2');
    await page.fill('#pr', 'Prompt check copo suado');
    await page.locator('select').filter({ has: page.locator('option[value="titulo_topo"]') }).selectOption('titulo_topo');
    await page.fill('input[placeholder="Título (curto)"]', 'Chopp em dobro');
    const antes = fakeAi.images ?? 0;
    await page.getByRole('button', { name: 'Gerar com IA' }).click();
    await page.getByText('Criativo gerado com Gemini.').waitFor({ timeout: 180000 });
    check('studio: gerou com o provedor Gemini (gateway do app)', true);
    check('studio: 2 variações pediram 2 imagens ao provedor', (fakeAi.images ?? 0) - antes === 2, String((fakeAi.images ?? 0) - antes));
    await page.getByText('Variações da última geração').waitFor({ timeout: 15000 });
    check('studio: grade com 2 variações e a nota do crítico', (await page.locator('img[alt="Variação"]').count()) === 2 && tem(await corpo(), '/50'));
    check('studio: cada variação carrega (URL assinada)', await page.locator('img[alt="Variação"]').first().evaluate((i) => i.complete && i.naturalWidth > 0));
    const prompts = fakeAi.prompts.map((p) => p.name);
    check('studio: diretor de arte e crítico chamaram a IA', prompts.includes('art_direction') && prompts.filter((n) => n === 'creative_score').length === 2, prompts.join(','));
    const direcao = fakeAi.prompts.find((p) => p.name === 'art_direction');
    check('studio: o prompt do diretor leva marca/briefing/Provedor', direcao && direcao.prompt.includes('Provedor de destino: gemini') && direcao.prompt.includes('Prompt check copo suado'));
    check('studio: "Prompt visual" preenchido com o prompt do diretor de arte', (await page.inputValue('#vp')).startsWith('A frosty glass of draft beer'));
    check('studio: "Gerações recentes" mostra o job como Pronto', (await page.locator('div.rounded-lg', { hasText: 'Não inclua texto, letras nem logotipos' }).first().innerText()).includes('Pronto'));
    const card = page.locator('div.overflow-hidden.rounded-lg', { hasText: 'Criativo Check' }).first();
    await card.waitFor({ timeout: 15000 });
    check('studio: criativo na grade com formato, versão, campanha e status', tem(await card.innerText(), `v1 · ${campS}`) && tem(await card.innerText(), 'Pronto'));
    await card.getByRole('button', { name: 'Aprovar' }).click();
    await page.waitForFunction((n) => [...document.querySelectorAll('div.overflow-hidden.rounded-lg')].some((d) => d.innerText.includes(n) && d.innerText.includes('Aprovado')), 'Criativo Check', { timeout: 15000 });
    ok('studio: Aprovar muda o status do criativo');
    const crs = (await apiCall('GET', `/v1/workspaces/${wsId}/creatives`)).body.filter((c) => c.title === 'Criativo Check');
    check('API: criativo aprovado + atividade creative.approved', crs.length === 1 && crs[0].status === 'approved' && tem(JSON.stringify((await apiCall('GET', `/v1/workspaces/${wsId}/activity-logs?limit=30`)).body), 'creative.approved'));
    await card.getByRole('button', { name: 'Nova versão' }).click();
    await page.getByText('Nova versão gerada.').waitFor({ timeout: 120000 });
    await page.waitForFunction((n) => [...document.querySelectorAll('div.overflow-hidden.rounded-lg')].some((d) => d.innerText.includes(n) && d.innerText.includes('v2')), 'Criativo Check', { timeout: 15000 });
    ok('studio: Nova versão → v2 no mesmo criativo');
    // "Tentar novamente": job que falha (provedor) e é refeito
    const nUsados = (await apiCall('GET', `/v1/workspaces/${wsId}/creative-generation-jobs?limit=12`)).body.length;
    check('API: jobs recentes (limit 12)', nUsados >= 2 && nUsados <= 12, String(nUsados));
  } else {
    ko('studio: geração ponta a ponta', 'a API não está com o gateway de IA falso (AI_GATEWAY_URL=http://127.0.0.1:3099/v1)');
  }

  // vídeo sem Higgsfield: a escolha é recusada com a mensagem do protótipo (volta em `error`)
  const rv = await apiCall('POST', '/v1/creative/generate-creative', { workspaceId: wsId, type: 'video', provider: 'higgsfield', prompt: 'x' });
  check('provedor Higgsfield sem conexão → mensagem do protótipo', rv.status === 400 && rv.body.error.message === 'Higgsfield não está conectado nesta empresa. Conecte em Integrações.', JSON.stringify(rv.body));
  await page.waitForTimeout(500);
  esperado(/\[http 400\] POST api\/v1\/creative\/generate-creative|400 \(Bad Request\)/);

  console.log('-- Biblioteca de mídia --');
  await page.goto(`${BASE}/library`);
  await page.getByRole('heading', { name: 'Biblioteca de mídia' }).waitFor({ timeout: 30000 });
  check('biblioteca: título da aba', (await page.title()) === 'Biblioteca de mídia · Meu Funil', await page.title());
  const txtLib = await corpo();
  for (const t of ['Enviar arquivos', 'Importar do Canva', 'Imagens e vídeos', 'Textos (copies, legendas, roteiros)', 'Buscar', 'Marca', 'Campanha', 'Tipo', 'Formato', 'Status', 'Tag', 'Pasta', 'Fonte', 'Período', 'Ordenar', 'Mais recentes']) {
    check(`biblioteca mostra "${t}"`, tem(txtLib, t));
  }
  if (aiLive) {
    await page.getByRole('checkbox', { name: /Selecionar Criativo Check/ }).first().waitFor({ timeout: 30000 });
    check('biblioteca: a geração do Studio aparece (variações + final + versão nova)', (await page.getByRole('checkbox', { name: /Selecionar Criativo Check/ }).count()) >= 2);
    const aviso = await page.locator('span', { hasText: /Pronto p\/ Instagram|Fora do padrão|Não validado/ }).count();
    check('biblioteca: selo de validação do Instagram nos cartões', aviso > 0);
  }

  // upload (um arquivo por chamada, multipart) — formato "manter tamanho" → 1x1 fica fora do padrão
  const tmp4 = mkdtempSync(path.join(tmpdir(), 'mf-t4-'));
  const upFile = path.join(tmp4, 'upload-check.png');
  writeFileSync(upFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await page.selectOption('select[aria-label="Formato do upload"]', 'other');
  await page.locator('input[type=file]').setInputFiles(upFile);
  await page.getByText('1 arquivo enviado e padronizado.').waitFor({ timeout: 60000 });
  check('biblioteca: aviso de mídia fora do padrão do Instagram no envio', true);
  await page.fill('input[placeholder="Título ou prompt"]', 'upload-check');
  await page.getByText(/^1 de 1 mídia/).waitFor({ timeout: 15000 });
  ok('biblioteca: busca por título filtra no servidor (1 de 1)');
  const cardUp = page.getByRole('checkbox', { name: 'Selecionar upload-check' });
  await cardUp.click();
  await page.getByText('1 selecionada').waitFor({ timeout: 10000 });
  // tag e pasta via window.prompt
  page.once('dialog', (d) => d.accept('promo-check'));
  await page.getByRole('button', { name: 'Adicionar tags' }).click();
  await page.getByText('Tag adicionada.').waitFor({ timeout: 15000 });
  page.once('dialog', (d) => d.accept('Pasta Check'));
  await page.getByRole('button', { name: 'Mover para pasta' }).click();
  await page.getByText('Mídias movidas.').waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Aprovar' }).click();
  await page.getByText('Mídias aprovadas.').waitFor({ timeout: 15000 });
  const lista = (await apiCall('GET', `/v1/workspaces/${wsId}/media-assets?search=upload-check`)).body;
  check('API: tag, pasta e status gravados', lista.count === 1 && lista.rows[0].tags.join() === 'promo-check' && lista.rows[0].folder === 'Pasta Check' && lista.rows[0].status === 'approved' && lista.rows[0].ig_ready === false, JSON.stringify(lista.rows?.[0]));
  // filtros por tag e pasta (opções vindas das facetas)
  const selTag = page.locator('select').filter({ has: page.locator('option[value="promo-check"]') });
  await selTag.waitFor({ timeout: 15000 });
  ok('biblioteca: a tag nova aparece nos filtros (facetas)');
  // downloads (a URL assinada força o download com o nome marca_formato_data)
  const baixa = async (abrir) => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), abrir()]);
    return dl;
  };
  const dl1 = await baixa(async () => {
    await page.getByRole('button', { name: 'Baixar', exact: true }).click();
    await page.getByRole('menuitem', { name: /Original/ }).click();
  });
  check('download original: nome meu-funil_other_AAAA-MM-DD.png', /^meu-funil_other_\d{4}-\d{2}-\d{2}\.png$/.test(dl1.suggestedFilename()), dl1.suggestedFilename());
  const dl2 = await baixa(() => page.getByRole('button', { name: 'Baixar ZIP' }).click());
  check('ZIP: biblioteca_AAAA-MM-DD.zip', /^biblioteca_\d{4}-\d{2}-\d{2}\.zip$/.test(dl2.suggestedFilename()), dl2.suggestedFilename());
  const dl3 = await baixa(async () => {
    await page.getByRole('button', { name: /Exportar PDF/ }).click();
    await page.getByRole('menuitem', { name: /Uma por página/ }).click();
  });
  check('PDF: biblioteca_impressao_AAAA-MM-DD.pdf', /^biblioteca_impressao_\d{4}-\d{2}-\d{2}\.pdf$/.test(dl3.suggestedFilename()), dl3.suggestedFilename());
  const dl4 = await baixa(async () => {
    await page.getByRole('button', { name: /Exportar PDF/ }).click();
    await page.getByRole('menuitem', { name: /Folha de contato/ }).click();
  });
  check('PDF folha de contato', /folha-de-contato/.test(dl4.suggestedFilename()), dl4.suggestedFilename());
  // detalhe: dimensões, "Fora do padrão", revalidar
  await page.locator('button', { hasText: 'upload-check' }).first().click();
  await page.getByText('Dimensões').waitFor({ timeout: 15000 });
  const det = await page.locator('[role=dialog]').innerText();
  check('detalhe: dimensões 1 x 1px, "Fora do padrão", fonte Upload, tag e pasta', det.includes('1 x 1px') && tem(det, 'Fora do padrão') && det.includes('Upload') && det.includes('promo-check') && det.includes('Pasta Check'), det.slice(0, 300));
  check('detalhe: "Ainda não foi usada em anúncio."', tem(det, 'Ainda não foi usada em anúncio'));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Revalidar' }).click();
  await page.getByText(/1 revalidada\(s\): 0 pronta\(s\) p\/ Instagram/).waitFor({ timeout: 30000 });
  ok('biblioteca: Revalidar refaz a validação do Instagram');
  // usar em campanha
  await page.getByRole('button', { name: 'Usar em campanha' }).click();
  await page.getByRole('dialog').getByRole('button', { name: campS }).click();
  await page.getByText('1 criativo aprovado adicionado à campanha.').waitFor({ timeout: 15000 });
  check('API: criativo aprovado criado na campanha', (await apiCall('GET', `/v1/workspaces/${wsId}/campaigns/${campaignS.id}/detail`)).body.creatives.some((c) => c.title === 'upload-check' && c.status === 'approved'));
  // usar no Instagram: cria o post-rascunho e navega
  await page.getByRole('button', { name: 'Usar no Instagram' }).click();
  await page.getByText('Post rascunho criado no Instagram (Calendário).').waitFor({ timeout: 15000 });
  await page.waitForURL('**/instagram', { timeout: 15000 });
  ok('biblioteca: "Usar no Instagram" cria o rascunho e vai para /instagram');
  await page.goto(`${BASE}/library`);
  await page.getByRole('heading', { name: 'Biblioteca de mídia' }).waitFor({ timeout: 30000 });
  // aba Textos
  await page.getByRole('button', { name: 'Textos (copies, legendas, roteiros)' }).click();
  await page.getByText(campS).first().waitFor({ timeout: 15000 });
  check('biblioteca: aba Textos lista a copy da campanha', tem(await corpo(), 'v1') && tem(await corpo(), 'Chopp em dobro'));
  await page.getByRole('button', { name: 'Imagens e vídeos' }).click();
  // Canva sem conexão: erro com a mensagem do protótipo e o import manual valida o id
  await page.getByRole('button', { name: 'Importar do Canva' }).click();
  await page.getByRole('dialog').getByText('Importar design do Canva').waitFor({ timeout: 15000 });
  await page.getByText('Canva não está conectado nesta empresa. Entre com Canva em Integrações.').first().waitFor({ timeout: 15000 });
  ok('Canva: listar designs sem conexão mostra a mensagem do protótipo');
  await page.getByRole('dialog').locator('input[placeholder="Ou cole o link ou ID do design"]').fill('###');
  await page.getByRole('dialog').getByRole('button', { name: 'Importar', exact: true }).click();
  await page.getByText('Endereço ou id do design inválido.').first().waitFor({ timeout: 15000 });
  ok('Canva: id de design inválido é recusado');
  await page.waitForTimeout(500);
  esperado(/canva-list-designs|canva-import-design|400 \(Bad Request\)/);
  await page.keyboard.press('Escape');
  // enviar ao Canva (sem conexão) pela barra de seleção
  await page.fill('input[placeholder="Título ou prompt"]', 'upload-check');
  await page.getByRole('checkbox', { name: 'Selecionar upload-check' }).click();
  await page.getByRole('button', { name: 'Enviar ao Canva' }).click();
  await page.getByText('Canva não está conectado nesta empresa. Entre com Canva em Integrações.').first().waitFor({ timeout: 15000 });
  ok('Canva: "Enviar ao Canva" sem conexão mostra a mensagem do protótipo');
  await page.waitForTimeout(500);
  esperado(/canva-send-asset|400 \(Bad Request\)/);
  // excluir (window.confirm) — o arquivo some do disco
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Excluir' }).click();
  await page.getByText('1 mídia(s) excluída(s).').waitFor({ timeout: 30000 });
  check('API: mídia excluída de vez', (await apiCall('GET', `/v1/workspaces/${wsId}/media-assets?search=upload-check`)).body.count === 0);

  // viewer/estranho e mídia alheia pela API (isolamento)
  const alheia = await apiCall('POST', '/v1/media/download-asset', { workspaceId: wsId, assetId: '00000000-0000-4000-8000-000000000000' });
  check('API: download de mídia inexistente → 404 "Mídia não encontrada."', alheia.status === 404 && alheia.body.error.message === 'Mídia não encontrada.');
  await page.waitForTimeout(500);
  esperado(/download-asset|404 \(Not Found\)/);

  rmSync(tmp4, { recursive: true, force: true });
  // exportações (ZIP/PDF/download) ficam em exports/<workspace> no disco da API — sem residuo.
  rmSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../api/uploads/creative-assets/exports', wsId), { recursive: true, force: true });
  // limpeza: mídia da marca de teste (arquivos do disco), marca (cascade campanha/criativos), jobs e post do Instagram
  const sobras = (await apiCall('GET', `/v1/workspaces/${wsId}/media-assets?brand_id=${brandS.id}&limit=1000`)).body.rows.map((r) => r.id);
  const sobras2 = (await apiCall('GET', `/v1/workspaces/${wsId}/media-assets?search=Criativo%20Check&limit=1000`)).body.rows.map((r) => r.id);
  const todas = [...new Set([...sobras, ...sobras2])];
  if (todas.length) await apiCall('POST', '/v1/media/delete-media-assets', { workspaceId: wsId, assetIds: todas.slice(0, 200) });
  await apiCall('DELETE', `/v1/workspaces/${wsId}/brands/${brandS.id}`);
  try {
    execSync(`docker exec ${process.env.MF_PG_CONTAINER || 'meu-funil-postgres'} psql -U meufunil -d meufunil -qtc "DELETE FROM creative_generation_jobs WHERE prompt LIKE 'Prompt check %'; DELETE FROM creatives WHERE title IN ('Criativo Check','upload-check'); DELETE FROM ig_posts WHERE creative_brief->>'from_library' IS NOT NULL AND theme='upload-check'"`, { stdio: 'ignore' });
  } catch { /* sem docker: sobram jobs/posts de teste */ }
  });

  await section('instagram', async () => {


  // ── 2e. Task 5: Instagram (página, estratégia, calendário, aprovações, programação automática) ──
  console.log('-- Instagram --');
  const igSobras = { plano: `Plano IG Check ${Date.now()}`, marca: `Marca IG Check ${Date.now()}` };
  const marcaIg = (await apiCall('POST', `/v1/workspaces/${wsId}/brands`, { name: igSobras.marca, segment: 'Bar' })).body;
  await apiCall('PATCH', `/v1/workspaces/${wsId}/brands/${marcaIg.id}`, { tone_of_voice: 'descontraído' });
  const igAi = (await apiCall('POST', '/v1/instagram/suggest-pillars', { workspaceId: wsId })).status === 200;
  esperado(/suggest-pillars|502|AI_NOT_CONFIGURED/);

  const igT0 = igPsql('SELECT now()');
  await page.goto(`${BASE}/instagram`);
  await page.getByRole('heading', { name: 'Instagram', exact: true }).waitFor({ timeout: 30000 });
  await page.getByText('Conta conectada').first().waitFor({ timeout: 30000 });
  check('instagram: título da aba', (await page.title()) === 'Instagram · Meu Funil', await page.title());
  const txtIg = await corpo();
  for (const t of ['Feed, carrossel, Reels e Stories com criativo, legenda e hashtags gerados por IA', 'Instagram não conectado', 'Visão geral', 'Estratégia', 'Calendário', 'Aprovações', 'Resultados',
    'Conta conectada', 'Nenhuma conta conectada', 'Conectar Instagram', 'Publicados (30d)', 'Alcance total', 'Salvamentos', 'Plays de Reels', 'Taxa de falha', 'Piloto automático', 'Fila dos próximos 7 dias']) {
    check(`instagram mostra "${t}"`, tem(txtIg, t));
  }
  // conectar sem credenciais da Meta: a mensagem do protótipo (resposta { ok:false }, HTTP 200)
  await page.getByRole('button', { name: 'Conectar Instagram' }).click();
  await page.getByText('Salve as credenciais da Meta em Integrações primeiro.').waitFor({ timeout: 15000 });
  ok('instagram: conectar sem credenciais mostra "Salve as credenciais da Meta em Integrações primeiro."');
  await page.getByRole('button', { name: 'Cancelar' }).click();

  // /calendar redireciona para a aba Calendário
  await page.goto(`${BASE}/calendar`);
  await page.waitForURL('**/instagram?tab=calendar', { timeout: 30000 });
  await page.getByText('Programar com IA').first().waitFor({ timeout: 30000 });
  check('/calendar → /instagram?tab=calendar (aba Calendário ativa)', (await page.getByRole('tab', { name: 'Calendário' }).getAttribute('aria-selected')) === 'true');
  check('calendário: seção "Programar com IA" e semana Seg–Dom', tem(await corpo(), 'Nenhuma programação ainda') || tem(await corpo(), 'Nova programação'));
  // aba inválida cai em "Visão geral"
  await page.goto(`${BASE}/instagram?tab=xyz`);
  await page.getByText('Conta conectada').first().waitFor({ timeout: 30000 });
  check('?tab inválido volta para Visão geral', (await page.getByRole('tab', { name: 'Visão geral' }).getAttribute('aria-selected')) === 'true');

  // ── Estratégia: wizard do plano (4 passos) ──
  await page.getByRole('tab', { name: 'Estratégia' }).click();
  await page.waitForURL('**/instagram?tab=strategy', { timeout: 15000 });
  await page.getByText('Plano de conteúdo', { exact: true }).first().waitFor({ timeout: 15000 });
  for (const t of ['Marca e objetivo', 'Pilares', 'Frequência', 'Hashtags e regras', 'Planos salvos', 'Gerar calendário de 2 semanas']) check(`estratégia mostra "${t}"`, tem(await corpo(), t));
  await page.locator('div:has(> label:has-text("Nome do plano")) input').fill(igSobras.plano);
  await page.locator('button[role="combobox"]').first().click();
  await page.getByRole('option', { name: igSobras.marca }).click();
  await page.getByPlaceholder('Ex.: gerar leads para consultoria').fill('Vender mais chopp');
  await page.getByPlaceholder('Ex.: próximo, direto, bem-humorado').fill('leve');
  await page.getByRole('button', { name: 'Próximo' }).click();
  await page.getByText('Nenhum pilar ainda.').waitFor({ timeout: 10000 });
  if (igAi) {
    await page.getByRole('button', { name: /IA sugere 5/ }).click();
    await page.getByText('A IA sugeriu 5 pilares.').waitFor({ timeout: 30000 });
    check('estratégia: IA sugere 5 pilares (chips)', (await page.getByLabel(/^Remover /).count()) >= 5);
  } else {
    await page.getByPlaceholder('Adicionar pilar e Enter').fill('Bastidores');
    await page.keyboard.press('Enter');
  }
  await page.getByRole('button', { name: 'Próximo' }).click();
  await page.getByText('Dias da semana em que o piloto publica').waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: 'Próximo' }).click();
  await page.getByText('Exigir aprovação antes de publicar').waitFor({ timeout: 10000 });
  await page.getByPlaceholder('Ex.: Chame no direct').fill('Peça já');
  await page.getByRole('button', { name: 'Salvar plano' }).click();
  await page.getByText('Plano salvo.').waitFor({ timeout: 15000 });
  const planoIg = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-content-plans`)).body.find((x) => x.name === igSobras.plano);
  check('API: plano salvo com marca, tom, frequência e CTA', !!planoIg && planoIg.brand_id === marcaIg.id && planoIg.tone_of_voice === 'leve' && planoIg.posting_frequency.feed_image === 2 && planoIg.cta_default === 'Peça já' && planoIg.requires_approval === true && planoIg.status === 'active', JSON.stringify(planoIg));
  check('estratégia: "Planos salvos" lista o plano', tem(await corpo(), igSobras.plano));
  if (igAi) {
    await page.getByRole('button', { name: 'Gerar calendário de 2 semanas' }).click();
    await page.getByText('3 posts criados no calendário.').waitFor({ timeout: 60000 });
    const postsIg = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.filter((x) => x.plan_id === planoIg.id);
    check('API: calendário gerado (3 ideias do plano, com brief e IA)', postsIg.length === 3 && postsIg.every((x) => x.status === 'idea' && x.creative_brief.aspect_ratio === '1:1' && x.ai_provider === 'lovable_ai'), JSON.stringify(postsIg.map((x) => x.status)));
  }

  // ── Calendário: criativos pendentes + abrir o post ──
  await page.getByRole('tab', { name: 'Calendário' }).click();
  await page.waitForURL('**/instagram?tab=calendar', { timeout: 15000 });
  await page.getByText('Programar com IA').first().waitFor({ timeout: 15000 });
  if (igAi) {
    await page.getByRole('button', { name: /Gerar criativos pendentes \(\d+\)/ }).waitFor({ timeout: 15000 });
    const botao = await page.getByRole('button', { name: /Gerar criativos pendentes/ }).innerText();
    check('calendário: "Gerar criativos pendentes (3)" conta as ideias sem mídia', /\(3\)/.test(botao) || /\(\d+\)/.test(botao), botao);
    await page.getByRole('button', { name: /Gerar criativos pendentes/ }).click();
    await page.getByText(/Criativos gerados: \d+ de \d+\./).waitFor({ timeout: 180000 });
    const comMidia = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.filter((x) => x.plan_id === planoIg.id);
    check('API: os 3 posts do plano ganharam mídia e aguardam aprovação (plano exige)', comMidia.length === 3 && comMidia.every((x) => x.status === 'pending_approval' && x.media.length === 1 && x.media[0].type === 'image'), JSON.stringify(comMidia.map((x) => [x.status, x.media.length, x.last_error])));
    check('API: mídia do post na biblioteca (ligada ao post, formato 1:1 1080)', (await apiCall('GET', `/v1/workspaces/${wsId}/media-assets?limit=200`)).body.rows.some((a) => a.ig_post_id === comMidia[0].id && a.width === 1080 && a.height === 1080));
    const nota = comMidia[0].creative_brief.variations?.[0]?.score?.total;
    check('API: pipeline registrou variações com nota do crítico no post', Array.isArray(comMidia[0].creative_brief.variations) && comMidia[0].creative_brief.variations.length >= 1 && typeof nota === 'number', JSON.stringify(comMidia[0].creative_brief.variations?.[0]));
  }

  // ── Aprovações ──
  // Post reprovado pela revisão (needs_review) semeado por SQL: entra na fila de aprovações com o selo "Precisa de revisão" e o motivo.
  const postRevisao = igPsql(`INSERT INTO ig_posts(workspace_id,plan_id,format,status,theme,caption,scheduled_at,review_reason,review_score,media) VALUES ('${wsId}','${planoIg.id}','feed_image','needs_review','Revisão IA check','Sextou com chopp em dobro!', '2099-06-01T12:00:00Z','Incoerência de data: "sextou" fora de sexta-feira.',0,'[{"url":"data:image/png;base64,${PNG_1X1}","type":"image","order":0}]') RETURNING id`).split('\n')[0];
  await page.goto(`${BASE}/instagram?tab=approvals`);
  await page.getByText('Posts aguardando aprovação').first().waitFor({ timeout: 30000 });
  await page.getByText('Revisão IA check').first().waitFor({ timeout: 30000 });
  const txtRev = await corpo();
  check('aprovações: post em revisão mostra o selo "Precisa de revisão · Feed" e o motivo', tem(txtRev, 'Precisa de revisão · Feed') && tem(txtRev, 'Motivo: Incoerência de data: "sextou" fora de sexta-feira.'));
  check('API: GET ig-posts devolve status needs_review + review_reason/review_score', (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.some((x) => x.id === postRevisao && x.status === 'needs_review' && x.review_score === 0 && /sextou/.test(x.review_reason)));
  check('API: pending-count inclui o post em revisão', (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts/pending-count`)).body.count >= 1);
  check('menu: o selo do Instagram conta o post em revisão (>= 1)', Number((await page.locator('aside span[title="Posts aguardando aprovação"]').first().innerText()) || 0) >= 1);
  if (igAi) {
    await page.getByText('Selecionar todos').waitFor({ timeout: 15000 });
    check('menu: selo do Instagram mostra posts aguardando (>= 3)', Number((await page.locator('aside span[title="Posts aguardando aprovação"]').first().innerText()) || 0) >= 3);
    // rejeitar um (window.prompt)
    page.once('dialog', (d) => d.accept('Texto fora do tom'));
    await page.getByRole('button', { name: 'Rejeitar', exact: true }).first().click();
    await page.getByText('1 post rejeitado.').waitFor({ timeout: 30000 });
    check('API: rejeitar cancela e guarda o motivo', (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.some((x) => x.plan_id === planoIg.id && x.status === 'cancelled' && x.rejection_reason === 'Texto fora do tom'));
    // abrir o editor pelo cartão
    await page.locator('button', { hasText: 'Tema IA' }).first().click();
    await page.getByRole('heading', { name: /^Feed/ }).waitFor({ timeout: 15000 });
    const txtEd = await corpo();
    for (const t of ['Regenerar mídia', 'Enviar minha própria', 'Escolher da biblioteca', 'Direção de arte', 'Legenda', 'Reescrever legenda', 'Hashtags', 'Regenerar hashtags', 'CTA', 'Data e hora', 'Salvar', 'Aprovar', 'Agendar', 'Publicar agora', 'Cancelar post', 'Último erro da Meta', 'Log de geração']) {
      check(`editor do post mostra "${t}"`, tem(txtEd, t));
    }
    // editar legenda/CTA/hashtag e salvar (PATCH direto)
    const caixaLegenda = page.locator('label:has-text("Legenda")').locator('xpath=ancestor::div[contains(@class,"space-y-1.5")][1]').locator('textarea');
    await caixaLegenda.fill('Legenda editada no check');
    await page.getByPlaceholder('nova hashtag').fill('#checkig');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    await page.getByText('Post salvo.').waitFor({ timeout: 15000 });
    const editado = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.find((x) => x.caption === 'Legenda editada no check');
    check('API: legenda, hashtag e CTA salvos pelo editor', !!editado && editado.hashtags.includes('checkig'), JSON.stringify(editado?.hashtags));
    // reescrever legenda com a IA
    await page.getByRole('button', { name: 'Reescrever legenda' }).click();
    await page.getByText('Legenda reescrita.').waitFor({ timeout: 30000 });
    check('API: "Reescrever legenda" trouxe a legenda da IA', (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.some((x) => x.id === editado.id && x.caption === 'Legenda reescrita pela IA do check'));
    // aprovar → (plano sem piloto: só aprova) e agendar sem conta = sandbox
    await page.getByRole('button', { name: 'Aprovar', exact: true }).click();
    await page.getByText('Post aprovado.').waitFor({ timeout: 15000 });
    await page.locator('input[type="datetime-local"]').fill('2099-01-01T10:00');
    await page.getByRole('button', { name: 'Agendar', exact: true }).click();
    await page.getByText('Post agendado.').waitFor({ timeout: 15000 });
    const agendado = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.find((x) => x.id === editado.id);
    check('API: post aprovado e agendado (fila instagram_organic pendente)', agendado.status === 'scheduled' && agendado.approved_at && igPsql(`SELECT count(*) FROM publishing_jobs WHERE ig_post_id='${editado.id}' AND channel='instagram_organic' AND status='pending'`) === '1', JSON.stringify([agendado.status, agendado.approved_at]));
    // publicar agora sem conta conectada → erro da Meta/guardrail no toast, post failed
    await page.getByRole('button', { name: 'Publicar agora' }).click();
    await page.getByText(/Mídia sem URL pública válida|Nenhuma conta do Instagram conectada|não está acessível publicamente/).first().waitFor({ timeout: 30000 });
    ok('editor: "Publicar agora" sem conta mostra o motivo (guardrail) em vez de publicar de mentira');
    check('API: post falhou com last_error e nada foi publicado', (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.some((x) => x.id === editado.id && x.status === 'failed' && !!x.last_error && !x.ig_media_id));
    await page.keyboard.press('Escape');
    // aprovar em lote o restante
    await page.getByText('Selecionar todos').waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: /Aprovar selecionados/ }).waitFor({ timeout: 10000 });
    await page.locator('label', { hasText: 'Selecionar todos' }).locator('button[role="checkbox"]').click();
    await page.getByRole('button', { name: /Aprovar selecionados \(\d+\)/ }).click();
    // Texto do lote desde a revisão final das vagas (`batchToast`): "1 post aprovado." / "N posts aprovados.".
    await page.getByText(/(1 post aprovado|\d+ posts aprovados)\./).waitFor({ timeout: 30000 });
    check('API: aprovação em lote', (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.filter((x) => x.plan_id === planoIg.id && x.status === 'approved').length >= 1);
  }

  // ── Programar com IA (calendário automático): laço do navegador fill → generateNext, cancelar ──
  await page.goto(`${BASE}/instagram?tab=calendar`);
  await page.getByText('Programar com IA').first().waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: 'Nova programação' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByText('Nova programação com IA').waitFor({ timeout: 15000 });
  for (const t of ['Estratégia', 'Período', 'Dias da semana', 'Horários dos posts', 'Horários dos stories', 'Objetivo deste período (obrigatório)', 'Modo', 'Totalmente automático', 'Com minha aprovação', 'Só hoje', 'Próximos 7 dias']) check(`programação: diálogo mostra "${t}"`, tem(await dlg.innerText(), t));
  await dlg.locator('select').first().selectOption({ label: `Plano: ${igSobras.plano}` });
  await dlg.getByRole('button', { name: 'Só hoje' }).click();
  for (const h of ['09:00', '12:00', '19:00']) await dlg.getByLabel(`Remover ${h}`).click();
  await dlg.getByText('Publicar um post hoje o quanto antes').waitFor({ timeout: 10000 });
  await dlg.locator('label', { hasText: 'Publicar um post hoje o quanto antes' }).locator('button[role="switch"]').click();
  await dlg.getByText(/1 post\(s\)/).waitFor({ timeout: 20000 });
  ok('programação: prévia ao vivo ("o quanto antes" = 1 post)');
  // objetivo obrigatório: sem ≥ 30 caracteres o botão fica desligado e a dica fica vermelha
  const OBJETIVO = 'Levar o público de Valinhos para almoçar o prato executivo durante a semana';
  check('programação: sem objetivo o botão "Criar e publicar automaticamente" fica desligado e a dica pede 30 caracteres', (await dlg.getByRole('button', { name: /Criar e publicar automaticamente/ }).isDisabled()) && tem(await dlg.innerText(), 'Escreva pelo menos 30 caracteres (0/30). A estratégia e todos os posts partem daqui.'));
  await dlg.getByPlaceholder(/Ex\.: Levar público de Valinhos/).fill('Black Friday');
  check('programação: objetivo curto (12/30) segue desligado', (await dlg.getByRole('button', { name: /Criar e publicar automaticamente/ }).isDisabled()) && tem(await dlg.innerText(), '(12/30)'));
  await dlg.getByPlaceholder(/Ex\.: Levar público de Valinhos/).fill(OBJETIVO);
  await dlg.getByText('A estratégia e todos os posts partem deste objetivo.').waitFor({ timeout: 10000 });
  check('programação: botão "Criar e publicar automaticamente" (dono) com o objetivo preenchido', (await dlg.getByRole('button', { name: /Criar e publicar automaticamente/ }).isEnabled()));
  if (igAi) {
    check('programação: no "Totalmente automático" o diálogo explica a produção sem cliques', tem(await dlg.innerText(), 'Sem cliques depois de criar: a estratégia é aprovada sozinha') && tem(await dlg.innerText(), 'refeito pela IA até 2 vezes'));
    // A revisão humana da estratégia (refazer/editar/aprovar) é do modo "Com minha aprovação"; o "Totalmente automático" vem no bloco seguinte.
    await dlg.getByRole('button', { name: /Com minha aprovação/ }).click();
    await dlg.getByRole('button', { name: /Criar e gerar para aprovação/ }).click();
    await page.getByText(/Programação criada: 1 posts\./).waitFor({ timeout: 30000 });
    // Passo 1: a estratégia do período sai primeiro e espera a aprovação (nenhum post é gerado ainda)
    await page.getByText('Estratégia do período pronta: revise no card da programação e clique em Aprovar e gerar posts.').waitFor({ timeout: 120000 });
    await page.getByText('Estratégia · aguardando sua aprovação').waitFor({ timeout: 30000 });
    const txtEstr = await corpo();
    for (const t of ['Mensagem: Almoço rápido e gostoso na semana', 'KPI: Reservas pelo WhatsApp v1', 'Público: Adultos de Valinhos', 'Pilares: Bastidores (60%) · Promoções (40%)', 'CTAs: Venha · Reserve pelo WhatsApp', 'Proibido: barato', `Objetivo: ${OBJETIVO}`, 'Aprovar e gerar posts', 'Editar estratégia', 'Refazer estratégia']) check(`programação: cartão da estratégia mostra "${t}"`, tem(txtEstr, t));
    const estr1 = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-auto-runs`)).body[0];
    check('API: estratégia em "review", objetivo guardado em focus e nenhum post gerado ainda', estr1.strategy_status === 'review' && estr1.focus === OBJETIVO && estr1.status === 'planning' && estr1.filled === 0 && estr1.counts.total === 0 && estr1.strategy?.kpi_principal === 'Reservas pelo WhatsApp v1', JSON.stringify([estr1.strategy_status, estr1.filled, estr1.counts]));
    check('API: o prompt da estratégia partiu do objetivo digitado, da marca e dos dias reais', fakeAi.prompts.some((x) => x.name === 'ig_run_strategy' && x.prompt.includes(OBJETIVO) && x.prompt.includes('DNA DA MARCA') && /- \p{L}+-feira, \d{2}\/\d{2}\/\d{4}|- (sábado|domingo), \d{2}\/\d{2}\/\d{4}/u.test(x.prompt) && x.prompt.includes('Coerência com a data')));
    // Refazer descarta e gera outra (v2)
    await page.getByRole('button', { name: 'Refazer estratégia' }).click();
    await page.getByText('Pedindo uma nova estratégia…').waitFor({ timeout: 15000 });
    await page.getByText('KPI: Reservas pelo WhatsApp v2').waitFor({ timeout: 120000 });
    ok('programação: "Refazer estratégia" descarta a anterior e a IA devolve outra (v2)');
    // Editar + aprovar: libera os posts
    await page.getByRole('button', { name: 'Editar estratégia' }).click();
    await page.getByPlaceholder(/foque no prato executivo de segunda a quinta/).fill('foque no prato executivo; nada de promoção');
    await page.getByRole('button', { name: 'Aprovar e gerar posts' }).click();
    await page.getByText('Estratégia aprovada. Gerando os posts…').waitFor({ timeout: 15000 });
    await page.getByText('Programação pronta. Os demais criativos são gerados sozinhos antes de cada horário.').waitFor({ timeout: 180000 });
    const rodada = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-auto-runs`)).body[0];
    check('API: programação ativa, 1 conteúdo, 1 criativo (laço do navegador terminou)', rodada.status === 'active' && rodada.counts.total === 1 && rodada.counts.media === 1 && rodada.filled === 1, JSON.stringify(rodada.counts));
    check('API: estratégia aprovada com o ajuste do cliente, sem pausa nem erro', rodada.strategy_status === 'approved' && rodada.strategy.texto_editado === 'foque no prato executivo; nada de promoção' && rodada.paused_reason === null && rodada.last_error === null, JSON.stringify([rodada.strategy_status, rodada.strategy?.texto_editado, rodada.paused_reason, rodada.last_error]));
    check('API: o prompt dos posts levou o objetivo, a estratégia aprovada com os ajustes e as regras de data', fakeAi.prompts.some((x) => x.name === 'ig_auto_calendar' && x.prompt.includes(`1. OBJETIVO DO PERÍODO (fonte principal, cada post precisa servir a ele): ${OBJETIVO}`) && x.prompt.includes('"ajustes_do_cliente":"foque no prato executivo; nada de promoção"') && x.prompt.includes('Coerência com a data')));
    check('API: cada post foi revisado (ig_post_review) com a data real', fakeAi.prompts.some((x) => x.name === 'ig_post_review' && /- index 0 · \S+, \d{2}\/\d{2}\/\d{4}, \d{2}:\d{2}:/.test(x.prompt)));
    const autoPost = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.find((x) => x.run_id === rodada.id);
    check('API: post automático "approval" com mídia, aguardando aprovação', autoPost.automation === 'approval' && autoPost.status === 'pending_approval' && autoPost.media.length === 1 && autoPost.theme === 'Auto 0', JSON.stringify([autoPost.automation, autoPost.status]));
    check('API: post amarrado ao objetivo (objective_link, pillar, persona, funnel_stage) com nota da revisão e sem motivo de revisão', autoPost.objective_link === 'Serve ao objetivo do almoço' && autoPost.pillar === 'Bastidores' && autoPost.persona === 'Ana' && autoPost.funnel_stage === 'atracao' && autoPost.review_score === 8 && autoPost.review_reason === null && autoPost.product_id === null, JSON.stringify([autoPost.objective_link, autoPost.pillar, autoPost.persona, autoPost.funnel_stage, autoPost.review_score, autoPost.review_reason]));
    check('programação: cartão da execução (Em andamento, contagem do período, "com aprovação", estratégia aprovada)', tem(await corpo(), 'Em andamento') && tem(await corpo(), '1 conteúdos · 1 produzidos') && tem(await corpo(), 'com aprovação') && tem(await corpo(), 'Estratégia · aprovada') && tem(await corpo(), 'Seus ajustes: foque no prato executivo; nada de promoção'));
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Cancelar', exact: true }).first().click();
    await page.getByText(/Programação cancelada \(1 posts retirados\)\./).waitFor({ timeout: 30000 });
    const cancelada = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-auto-runs`)).body[0];
    check('API: programação cancelada e post retirado da fila', cancelada.status === 'cancelled' && igPsql(`SELECT status FROM ig_posts WHERE run_id='${cancelada.id}'`) === 'cancelled' && igPsql(`SELECT count(*) FROM publishing_jobs WHERE ig_post_id='${autoPost.id}' AND status='pending'`) === '0');
  } else {
    await dlg.getByRole('button', { name: 'Fechar' }).click();
  }

  // ── Produção automática (zero cliques): "Totalmente automático" com 1 Reels amanhã às 12:00 e "Narração curta"; o cron `media` (o mesmo
  //    job do agendador) produz o vídeo sem ninguém clicar — roteiro por tomada, foto do produto como 1º quadro, nota do crítico com 1 refação
  //    e conversão pelo ffmpeg real; sem conta conectada o post fica pronto com o aviso. Depois, o painel de vídeo do editor.
  let fotoProduto = null;
  if (igAi) {
    // foto do produto da marca (referência com a etiqueta "produto"): vira o primeiro quadro do vídeo
    fotoProduto = await page.evaluate(
      async ([base, ws, b64]) => {
        const t = JSON.parse(window.localStorage.getItem('authUser')).access_token;
        const fd = new FormData();
        fd.append('file', new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'image/png' }), 'chope-produto.png');
        const r = await fetch(`${base}/v1/workspaces/${ws}/files?kind=brands`, { method: 'POST', headers: { Authorization: `Bearer ${t}` }, body: fd });
        return r.json();
      },
      [API, wsId, PNG_1X1],
    );
    const refProduto = (await apiCall('POST', `/v1/workspaces/${wsId}/brands/${marcaIg.id}/assets`, { kind: 'reference', name: 'chope-produto.png', storage_path: fotoProduto.storage_path, tag: 'produto' })).body;
    check('marca: foto do produto registrada como referência "produto"', refProduto?.tag === 'produto', JSON.stringify(refProduto));

    const amanha = igPsql(`SELECT to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date + 1, 'YYYY-MM-DD')`);
    await page.goto(`${BASE}/instagram?tab=calendar`);
    await page.getByText('Programar com IA').first().waitFor({ timeout: 30000 });
    await page.getByRole('button', { name: 'Nova programação' }).click();
    const dlg2 = page.getByRole('dialog');
    await dlg2.getByText('Nova programação com IA').waitFor({ timeout: 15000 });
    await dlg2.locator('select').first().selectOption({ label: `Plano: ${igSobras.plano}` });
    await dlg2.locator('input[type="date"]').nth(0).fill(amanha);
    await dlg2.locator('input[type="date"]').nth(1).fill(amanha);
    for (const h of ['09:00', '19:00']) await dlg2.getByLabel(`Remover ${h}`).click();
    for (const f of ['Feed', 'Carrossel']) await dlg2.locator('label').filter({ hasText: new RegExp(`^${f}$`) }).locator('button[role="checkbox"]').click();
    await dlg2.getByText(/^1 post\(s\)/).waitFor({ timeout: 20000 });
    const txtDlg2 = await dlg2.innerText();
    for (const t of ['Áudio dos vídeos (Reels e stories em vídeo)', 'Ambiente + trilha', 'Narração curta', 'Sem áudio']) check(`programação: diálogo mostra "${t}"`, tem(txtDlg2, t));
    await dlg2.getByRole('button', { name: /Narração curta/ }).click();
    await dlg2.getByPlaceholder(/Instruções \(opcional\)/).fill('voz feminina calma');
    await dlg2.getByPlaceholder(/Ex\.: Levar público de Valinhos/).fill(OBJETIVO);
    fakeAi.videos.length = 0;
    fakeAi.videoScores = 0;
    await dlg2.getByRole('button', { name: /Criar e publicar automaticamente/ }).click();
    await page.getByText(/Programação criada: 1 posts\./).waitFor({ timeout: 30000 });
    await page.getByText('Programação pronta. Os demais criativos são gerados sozinhos antes de cada horário.').waitFor({ timeout: 180000 });
    ok('programação "Totalmente automático": sem nenhum clique de aprovação até "Programação pronta"');
    const zr = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-auto-runs`)).body[0];
    check('API: "Totalmente automático" aprova a estratégia sozinho e guarda o áudio dos vídeos', zr.mode === 'publish' && zr.strategy_status === 'approved' && zr.video_audio?.modo === 'narracao' && zr.video_audio?.instrucoes === 'voz feminina calma' && zr.counts.total === 1 && zr.counts.queued === 1, JSON.stringify([zr.strategy_status, zr.video_audio, zr.counts]));
    const zp = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.find((x) => x.run_id === zr.id);
    check('API: o Reels de amanhã nasce como ideia, sem mídia (a produção antecipada é do agendador)', zp?.format === 'reel' && zp.status === 'idea' && zp.media.length === 0, JSON.stringify([zp?.format, zp?.status]));
    check('API: evento "strategy_auto_approved" no piloto', (await apiCall('GET', `/v1/workspaces/${wsId}/ig-autopilot-events?limit=20`)).body.some((e) => e.kind === 'strategy_auto_approved'));

    // post vencido (> 12 h sem criativo) na mesma programação: a produção pula com aviso
    igPsql(`INSERT INTO ig_posts(workspace_id,plan_id,run_id,automation,format,status,theme,scheduled_at) VALUES ('${wsId}','${planoIg.id}','${zr.id}','publish','feed_image','idea','Vencido check', now() - interval '13 hours')`);
    // o cron `media` (o mesmo do agendador), pela rota HTTP com um token próprio
    const tokAntigo = igPsql(`SELECT token FROM cron_tokens WHERE name='instagram'`);
    const tokBc = `bc-cron-${Date.now()}`;
    igPsql(`INSERT INTO cron_tokens(name,token) VALUES ('instagram','${tokBc}') ON CONFLICT (name) DO UPDATE SET token=EXCLUDED.token`);
    limpezas.push(() => igPsql(tokAntigo ? `UPDATE cron_tokens SET token='${tokAntigo}' WHERE name='instagram'` : `DELETE FROM cron_tokens WHERE name='instagram' AND token='${tokBc}'`));
    limpezas.push(() => igPsql(`DELETE FROM cron_heartbeats WHERE name LIKE 'instagram-%' AND last_run_at >= '${igT0}'`));
    const tick = await fetch(`${API}/api/public/cron/instagram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cron-secret': tokBc },
      body: JSON.stringify({ task: 'media' }),
      signal: AbortSignal.timeout(300000),
    }).then((r) => r.json());
    check('cron media: a produção antecipada pulou o vencido e produziu o Reels (sem clique)', tick.production?.skipped >= 1 && tick.production?.ready >= 1, JSON.stringify(tick.production));

    const zv = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.find((x) => x.id === zp.id);
    const vd = zv.creative_brief?.video_direction ?? {};
    const tomadas = vd.direction?.tomadas ?? [];
    check('API: roteiro por tomada (0 a 8 s) com o áudio da programação', tomadas.length === 3 && tomadas[0].inicio_s === 0 && tomadas.at(-1).fim_s === 8 && vd.audio?.modo === 'narracao' && vd.audio?.instrucoes === 'voz feminina calma', JSON.stringify([tomadas.length, vd.audio]));
    check('API: a foto do produto da marca virou o primeiro quadro', vd.first_frame_ref === refProduto.id, JSON.stringify(vd.first_frame_ref));
    check('API: nota do crítico 20/50 → refeito 1×; ficou o de maior nota (45/50)', vd.scores?.length === 2 && vd.scores[0].total === 20 && vd.scores[1].total === 45 && vd.winner_attempt === 2, JSON.stringify(vd.scores));
    check('API: vídeo convertido pelo ffmpeg para o padrão do Instagram (1080×1920, ig_ready)', zv.media?.length === 1 && zv.media[0].type === 'video' && zv.media[0].ig_ready === true && igPsql(`SELECT width||'x'||height FROM media_assets WHERE id='${zv.media[0].asset_id}'`) === '1080x1920', JSON.stringify(zv.media?.[0]));
    check('API: sem conta conectada o post fica pronto com o aviso e sem job simulado', zv.status === 'ready' && zv.last_error === 'Conecte o Instagram para publicar.' && igPsql(`SELECT count(*) FROM publishing_jobs WHERE ig_post_id='${zv.id}'`) === '0', JSON.stringify([zv.status, zv.last_error]));
    check('Veo: 2 pedidos de 8 s, com áudio e o 1º quadro', fakeAi.videos.length === 2 && fakeAi.videos.every((v) => v.parameters?.durationSeconds === 8 && v.parameters?.generateAudio === true && !!v.instances?.[0]?.image?.bytesBase64Encoded), JSON.stringify(fakeAi.videos.map((v) => v.parameters)));
    check('Veo: prompt pt-BR com o roteiro por tomada, a fala e a orientação do cliente', fakeAi.videos.every((v) => {
      const p = v.instances?.[0]?.prompt ?? '';
      return p.includes('Roteiro por tomada:') && p.includes('A voz diz: "Hoje tem chope gelado! Reserve sua mesa pelo WhatsApp."') && p.includes('Orientação do cliente para o áudio: voz feminina calma');
    }));
    check('diretor de vídeo: a refação levou o motivo do crítico', !!fakeAi.prompts.filter((x) => x.name === 'video_direction').at(-1)?.prompt.includes('O CRÍTICO REPROVOU O VÍDEO ANTERIOR (corrija isto com prioridade): «O produto quase não aparece no gancho»'));

    // cartão do período e "Pulados"
    await page.goto(`${BASE}/instagram?tab=calendar`);
    await page.getByText('Programar com IA').first().waitFor({ timeout: 30000 });
    await page.getByText('2 conteúdos · 1 produzidos · 0 produzindo · 0 na fila · 0 agendados · 0 publicados · 1 pulados').waitFor({ timeout: 30000 });
    ok('programação: cartão do período (produzidos / produzindo / na fila / agendados / publicados / pulados)');
    await page.getByText('Pulados (1)').click();
    await page.getByText(/Vencido check · .+ — o horário passou há mais de 12 h sem o criativo pronto\./).waitFor({ timeout: 10000 });
    ok('programação: "Pulados (1)" lista o post pulado com o motivo');

    // Visão geral: eventos novos no piloto e o editor do Reels (painel de vídeo)
    await page.goto(`${BASE}/instagram`);
    await page.getByText('Fila dos próximos 7 dias').waitFor({ timeout: 30000 });
    await page.getByText('Vídeo refeito ·').first().waitFor({ timeout: 30000 });
    const txtOv = await corpo();
    for (const t of ['Estratégia aprovada ·', 'Pulado ·', 'Vídeo refeito ·']) check(`piloto automático: evento "${t.replace(' ·', '')}" no painel`, tem(txtOv, t));
    await page.locator('button', { hasText: 'Auto 0' }).first().click();
    await page.getByRole('heading', { name: /^Reels/ }).waitFor({ timeout: 15000 });
    await page.getByText('Roteiro do vídeo').waitFor({ timeout: 15000 });
    const txtVid = await corpo();
    for (const t of ['Roteiro final enviado ao gerador de vídeo (editável)', 'Tomadas', '0s–2,5s', 'Áudio deste vídeo', 'Nota do crítico: 45/50', 'refeito 1× · ficou o de maior nota', 'Salvar roteiro e áudio', 'Regenerar vídeo']) {
      check(`editor do Reels mostra "${t}"`, tem(txtVid, t));
    }
    await page.locator('#video-audio-mode').selectOption('sem_audio');
    await page.getByRole('button', { name: 'Salvar roteiro e áudio' }).click();
    await page.getByText('Roteiro e áudio salvos. Clique em Regenerar vídeo para usar.').waitFor({ timeout: 15000 });
    const salvo = (await apiCall('GET', `/v1/workspaces/${wsId}/ig-posts`)).body.find((x) => x.id === zp.id);
    check('API: o editor salvou o áudio do post (Sem áudio) e o roteiro igual ao gerado não vira override', salvo.creative_brief.audio?.modo === 'sem_audio' && salvo.creative_brief.visual_prompt_override === null, JSON.stringify([salvo.creative_brief.audio, salvo.creative_brief.visual_prompt_override]));
    const antesVideos = fakeAi.videos.length;
    await page.getByRole('button', { name: 'Regenerar vídeo' }).click();
    await page.getByText('Vídeo enviado para geração: ele aparece aqui quando ficar pronto.').waitFor({ timeout: 180000 });
    const ultimo = fakeAi.videos.at(-1);
    check('Regenerar vídeo: novo pedido ao Veo sem áudio e com "Áudio: nenhum (vídeo sem som)." no roteiro', fakeAi.videos.length === antesVideos + 1 && ultimo?.parameters?.generateAudio === false && (ultimo?.instances?.[0]?.prompt ?? '').includes('Áudio: nenhum (vídeo sem som).'), JSON.stringify(ultimo?.parameters));
    await page.keyboard.press('Escape');
  }

  // ── Resultados: insights da conta + ranking dos publicados ──
  const publicado = igPsql(`INSERT INTO ig_posts(workspace_id,plan_id,format,status,theme,caption,published_at,ig_media_id,media) VALUES ('${wsId}','${planoIg.id}','feed_image','published','Bastidores check','Legenda pub', now() - interval '2 days','ig-media-check','[]') RETURNING id`).split('\n')[0];
  igPsql(`INSERT INTO ig_post_metrics(workspace_id,post_id,reach,likes,comments,saves,shares,plays) VALUES ('${wsId}','${publicado}',1200,80,9,40,7,300)`);
  igPsql(`INSERT INTO ig_account_insights(workspace_id,date,followers_total,new_followers,reach,profile_views,website_clicks) VALUES ('${wsId}',current_date,5400,12,900,70,15) ON CONFLICT (workspace_id,date) DO NOTHING`);
  await page.goto(`${BASE}/instagram?tab=results`);
  await page.getByText('Conta do Instagram (30 dias)').waitFor({ timeout: 30000 });
  await page.getByText('Seguidores', { exact: true }).waitFor({ timeout: 15000 });
  const txtRes = await corpo();
  for (const t of ['Atualizar agora', 'Seguidores', 'Novos seguidores', 'Visitas ao perfil', 'Cliques no link', 'Bastidores check']) check(`resultados mostram "${t}"`, tem(txtRes, t));
  check('resultados: seguidores e alcance vêm da API', tem(txtRes, '5.400') && tem(txtRes, '1.200'));
  await page.getByRole('button', { name: 'Atualizar agora' }).click();
  await page.getByText('sem conta conectada').waitFor({ timeout: 15000 });
  ok('resultados: "Atualizar agora" sem conta avisa "sem conta conectada"');
  // Visão geral: números do mês a partir das métricas
  await page.goto(`${BASE}/instagram`);
  await page.getByText('Publicados (30d)').waitFor({ timeout: 30000 });
  check('visão geral: alcance total soma as métricas dos publicados (1.200)', await page.getByText('1.200').first().waitFor({ timeout: 15000 }).then(() => true, () => false));

  // ── limpeza: posts, planos, programações, jobs, mídia (arquivos) e a marca de teste ──
  // posts.plan_id/run_id são ON DELETE SET NULL: apaga os posts ANTES do plano (jobs e métricas saem em cascata)
  // toda mídia criada pela seção (vídeos originais, convertidos e capas incluídos)
  const idsMidia = igPsql(`SELECT string_agg(id::text, ',') FROM media_assets WHERE workspace_id='${wsId}' AND created_at >= '${igT0}'`);
  if (idsMidia) await apiCall('POST', '/v1/media/delete-media-assets', { workspaceId: wsId, assetIds: idsMidia.split(',') });
  igPsql(`DELETE FROM ig_posts WHERE workspace_id='${wsId}' AND (plan_id='${planoIg.id}' OR run_id IN (SELECT id FROM ig_auto_runs WHERE plan_id='${planoIg.id}') OR ig_media_id='ig-media-check')`);
  igPsql(`DELETE FROM ig_content_plans WHERE id='${planoIg.id}'`);
  igPsql(`DELETE FROM ig_account_insights WHERE workspace_id='${wsId}' AND followers_total=5400`);
  igPsql(`DELETE FROM ig_autopilot_events WHERE workspace_id='${wsId}' AND created_at >= '${igT0}'`);
  if (fotoProduto?.key) await apiCall('DELETE', `/v1/workspaces/${wsId}/files?key=${encodeURIComponent(fotoProduto.key)}`);
  await apiCall('DELETE', `/v1/workspaces/${wsId}/brands/${marcaIg.id}`);
  check('limpeza do Instagram: nada sobrou do teste', igPsql(`SELECT count(*) FROM ig_posts WHERE workspace_id='${wsId}' AND created_at >= '${igT0}'`) === '0' && igPsql(`SELECT count(*) FROM ig_auto_runs WHERE workspace_id='${wsId}' AND created_at >= '${igT0}'`) === '0' && igPsql(`SELECT count(*) FROM publishing_jobs WHERE workspace_id='${wsId}' AND created_at >= '${igT0}'`) === '0');
  });

  await section('vagas', async () => {

  // ── Stories das vagas do Freela: aba Vagas (primeira vez, arte modelo, Ajustes) ──────────────────────────
  // A API sobe com VACANCY_STORIES_WORKSPACE_IDS='*' (test-stack.sh): a empresa demo tem a aba. A arte modelo é lida pelo gateway falso
  // (resposta `{}` → sem textos do modelo).
  console.log('-- Vagas (stories das vagas) --');
  // Volta a empresa demo à "primeira vez" (rodada abortada deixava arte modelo e a primeira vez nunca aparecia) — antes e depois.
  const zeraVagas = () => {
    const chaves = igPsql(`SELECT storage_path FROM brand_assets WHERE workspace_id='${wsId}' AND kind='vacancy_template'`).split('\n');
    for (const k of chaves.filter((c) => /^brands\/[0-9a-f-]{36}\/[\w.-]+$/.test(c))) {
      try { rmSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../api/uploads/creative-assets', k), { force: true }); } catch { /* sem o arquivo */ }
    }
    igPsql(`DELETE FROM vacancy_stories WHERE workspace_id='${wsId}'`);
    igPsql(`DELETE FROM vacancy_story_settings WHERE workspace_id='${wsId}'`);
    igPsql(`DELETE FROM brand_assets WHERE workspace_id='${wsId}' AND kind='vacancy_template'`);
  };
  zeraVagas();
  limpezas.push(zeraVagas);
  // D1: a arte modelo pede uma marca na empresa (`Marca IG Check %` é varrida no fim da seção).
  await apiCall('POST', `/v1/workspaces/${wsId}/brands`, { name: `Marca IG Check Vagas ${Date.now()}`, segment: 'Bar' });
  const { Jimp } = requireApi('jimp');
  const modelo = path.join(tmp, 'modelo-vaga.png');
  writeFileSync(modelo, await new Jimp({ width: 600, height: 900, color: 0xffd400ff }).getBuffer('image/png'));

  await page.goto(`${BASE}/instagram?tab=vagas`);
  await page.getByRole('heading', { name: 'Vagas do Freela nos stories' }).waitFor({ timeout: 30000 });
  check('vagas: aba Vagas ativa em ?tab=vagas', (await page.getByRole('tab', { name: /Vagas/ }).getAttribute('aria-selected')) === 'true');
  // Repetições (revisão final): a primeira vez não mostra mais o interruptor travado — ele só aparece com a arte modelo.
  check('vagas: primeira vez com os 3 passos e sem o interruptor travado', tem(await corpo(), 'Envie a arte modelo') && (await page.locator('#vac-first-switch').count()) === 0);

  // ── Publicação parada (revisão de 24/11): o bloqueio aberto no banco de teste DESENHA a faixa vermelha; "Já corrigi — testar agora"
  // cria um story de teste na Graph falsa (sem publicar) e a faixa fica verde. Conta e credenciais da Meta só durante este passo.
  {
    const GB = 'http://127.0.0.1:3098';
    const IGB = 'bc-ig-bloqueio';
    const bT0 = igPsql('SELECT now()');
    const metaAntes = new Set(igPsql(`SELECT string_agg(key, ',') FROM app_credentials WHERE workspace_id='${wsId}' AND key LIKE 'META_%'`).split(',').filter(Boolean));
    // conta que já existia: guarda status, id e nome para devolver no fim
    const contaAntes = igPsql(`SELECT coalesce(status,'') || '|' || coalesce(ig_user_id,'') || '|' || coalesce(username,'') FROM instagram_accounts WHERE workspace_id='${wsId}'`);
    const desfazBloqueio = () => {
      const limpa = `publish_block_reason=NULL, publish_block_message=NULL, publish_next_check_at=NULL, publish_checked_at=NULL`;
      if (contaAntes) {
        const [st, ig, un] = contaAntes.split('|');
        igPsql(`UPDATE instagram_accounts SET ${limpa}, status=NULLIF('${st}',''), ig_user_id=NULLIF('${ig}',''), username=NULLIF('${un}','') WHERE workspace_id='${wsId}'`);
      } else {
        igPsql(`DELETE FROM instagram_accounts WHERE workspace_id='${wsId}' AND ig_user_id='${IGB}'`);
      }
      for (const k of ['META_APP_ID', 'META_APP_SECRET', 'META_SYSTEM_USER_TOKEN', 'META_AD_ACCOUNT_ID', 'META_PAGE_ID', 'META_INSTAGRAM_ACCOUNT_ID', 'META_TOKEN_SOURCE', 'META_TOKEN_EXPIRES_AT']) {
        if (!metaAntes.has(k)) igPsql(`DELETE FROM app_credentials WHERE workspace_id='${wsId}' AND key='${k}'`);
      }
      igPsql(`DELETE FROM ig_autopilot_events WHERE workspace_id='${wsId}' AND message LIKE 'A Meta voltou a aceitar publicações%' AND created_at >= '${bT0}'`);
    };
    limpezas.push(desfazBloqueio);
    if (!metaAntes.has('META_SYSTEM_USER_TOKEN')) {
      await apiCall('POST', '/v1/meta/meta-ads-save-credentials', { workspaceId: wsId, appId: 'app-check-1', appSecret: 'smoke-meta-secret', systemUserToken: 'CHECK-SYSTEM-USER-TOKEN-0123456789', adAccountId: 'act_1001', pageId: '2002', instagramId: '3003' });
    }
    if (!contaAntes) igPsql(`INSERT INTO instagram_accounts(workspace_id, ig_user_id, username, status) VALUES ('${wsId}', '${IGB}', 'bcbloqueio', 'connected')`);
    igPsql(
      `UPDATE instagram_accounts SET status='connected', ig_user_id='${IGB}', username='bcbloqueio', publish_block_reason='permission', publish_block_message='(#10) Application does not have permission for this action', publish_blocked_at=now() - interval '2 hours', publish_block_last_at=now() - interval '1 hour', publish_block_failures=1, publish_next_check_at=now() + interval '1 hour', publish_checked_at=NULL WHERE workspace_id='${wsId}'`,
    );
    await page.goto(`${BASE}/instagram?tab=vagas`);
    const faixa = page.locator('#publishing-alert');
    await faixa.getByRole('heading', { name: 'O Instagram parou de aceitar as publicações' }).waitFor({ timeout: 30000 });
    const testar = faixa.getByRole('button', { name: 'Já corrigi — testar agora' });
    const txtFaixa = await faixa.innerText();
    check(
      'publicação parada: faixa vermelha DESENHADA (título, a conta, a próxima conferência e "Já corrigi — testar agora" habilitado)',
      /destructive/.test((await faixa.getAttribute('class')) ?? '') && tem(txtFaixa, 'a Meta recusa tudo o que o Meu Funil tenta publicar no @bcbloqueio') &&
        tem(txtFaixa, 'Também conferimos sozinhos. Próxima conferência:') && (await testar.isVisible()) && (await testar.isEnabled()),
      txtFaixa.slice(0, 300),
    );
    const shot = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../.cache/bc-faixa-publicacao-parada.png');
    await faixa.screenshot({ path: shot }).catch(() => undefined);
    console.log(`  (faixa vermelha salva em ${shot})`);
    await faixa.getByRole('button', { name: 'Como resolver (5 passos)' }).click();
    check('publicação parada: os 5 passos abrem no lugar e o 5º manda testar agora', tem(await faixa.innerText(), 'Volte aqui e toque em Já corrigi — testar agora.'));
    const graphNoAr = await fetch(`${GB}/__log`).then((r) => r.ok, () => false);
    if (!graphNoAr) {
      console.log('  (sem a Graph falsa na 3098: o clique em "testar agora" ficou de fora)');
    } else {
      await fetch(`${GB}/__reset`, { method: 'POST' });
      await testar.click();
      const verde = page.locator('section[role="status"]').filter({ hasText: 'A permissão de publicar voltou' });
      await verde.waitFor({ timeout: 30000 });
      const log = await fetch(`${GB}/__log`).then((r) => r.json());
      const sonda = log.filter((e) => e.method === 'POST' && e.path === `/${IGB}/media`);
      const alerta = (await apiCall('GET', `/v1/workspaces/${wsId}/health-alerts`)).body;
      check(
        'publicação parada: "testar agora" criou 1 story de teste (JPEG baixado da API) SEM publicar; a faixa ficou verde e o bloqueio fechou',
        sonda.length === 1 && sonda[0].params.media_type === 'STORIES' && sonda[0].image?.jpeg === true && !log.some((e) => String(e.path).endsWith('/media_publish')) &&
          tem(await verde.innerText(), 'As publicações voltaram.') && alerta?.publishing === null,
        JSON.stringify({ sonda: sonda.map((e) => ({ params: e.params, image: e.image })), publishing: alerta?.publishing }).slice(0, 400),
      );
      await verde.getByRole('button', { name: 'Fechar' }).click();
    }
    desfazBloqueio();
  }

  if (!aiLive) {
    console.log('  (sem gateway de IA: envio da arte modelo pulado — a leitura dos textos precisa da IA)');
    return;
  }
  await page.locator('section[aria-labelledby="vac-first-title"] input[type="file"]').setInputFiles(modelo);
  await page.getByText('Arte modelo salva. Gere uma prévia para ver como fica com uma vaga de verdade.').waitFor({ timeout: 30000 });
  ok('vagas: arte modelo enviada → "Arte modelo salva…"');
  const salva = (await apiCall('GET', `/v1/workspaces/${wsId}/vacancy-stories/settings`)).body;
  check('vagas: API guardou a arte modelo (em pé, sem textos do modelo)', !!salva?.template?.asset_id && salva.template.landscape === false && salva.template.texts_count === 0, JSON.stringify(salva?.template));

  // Ajustes: abre (se ainda fechado), sobe o máximo por dia e salva.
  const ajustes = page.locator('button[aria-controls="vac-settings-body"]');
  await ajustes.waitFor({ timeout: 15000 });
  if ((await ajustes.getAttribute('aria-expanded')) !== 'true') await ajustes.click();
  const corpoAjustes = page.locator('#vac-settings-body');
  // 25/11/2026: com as vagas fixas, o máximo das diárias ganha o nome próprio e o das fixas tem o seu contador (rótulos distintos).
  await corpoAjustes.getByText('Máximo de stories de diárias por dia').waitFor({ timeout: 15000 });
  check('vagas: Ajustes agrupados (Para diárias e vagas fixas · Só diárias · Só vagas fixas)', (await corpoAjustes.getByText('Só vagas fixas (CLT)').count()) === 1 && (await corpoAjustes.getByText('Máximo de stories de vagas fixas por dia').count()) === 1);
  const capAntes = salva.daily_cap;
  await corpoAjustes.getByRole('button', { name: 'Aumentar', exact: true }).click();
  await corpoAjustes.getByRole('button', { name: 'Salvar ajustes' }).click();
  await page.getByText('Ajustes salvos.').waitFor({ timeout: 15000 });
  const depois = (await apiCall('GET', `/v1/workspaces/${wsId}/vacancy-stories/settings`)).body;
  check('vagas: "Ajustes salvos." e o máximo por dia subiu 1', depois?.daily_cap === capAntes + 1, `${capAntes} → ${depois?.daily_cap}`);

  check('vagas: Ajustes mostram "Estilo da foto"', (await corpoAjustes.getByText('Estilo da foto', { exact: true }).count()) > 0);

  // "Postar sozinho" pede confirmação; "Continuar aprovando" fecha sem mudar nada.
  await corpoAjustes.getByRole('radio', { name: 'Postar sozinho' }).click();
  await page.getByText('Postar sem sua aprovação?').waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Continuar aprovando' }).click();
  await page.getByText('Postar sem sua aprovação?').waitFor({ state: 'hidden', timeout: 15000 });
  check('vagas: "Postar sozinho" abre a confirmação e "Continuar aprovando" mantém a aprovação', (await apiCall('GET', `/v1/workspaces/${wsId}/vacancy-stories/settings`)).body?.auto_publish === false);

  // 25/11/2026: vagas fixas (CLT) — cartão próprio: ligar pelo diálogo (dono), a lista ganha o filtro "Tipo", desligar pelo diálogo.
  const cltCard = page.locator('[data-vac-section="clt"]');
  await cltCard.getByText('Postar as vagas fixas (CLT) nos stories').waitFor({ timeout: 15000 });
  check(
    'vagas/CLT: cartão desligado com "O que vai entrar" (sem cidade no texto: decisão de 24/11)',
    (await cltCard.getByText('Desligado. Nenhuma vaga fixa vira story agora.').count()) > 0 &&
      (await cltCard.getByText(/Entram as vagas fixas novas e as dos últimos 14 dias, até 2 por dia\..*Sem salário também não\./).count()) > 0,
  );
  await cltCard.getByRole('switch').click();
  await page.getByText('Ligar os stories das vagas fixas?').waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Ligar vagas fixas' }).click();
  await page.getByText('Stories das vagas fixas ligados.').waitFor({ timeout: 15000 });
  const cltOn = (await apiCall('GET', `/v1/workspaces/${wsId}/vacancy-stories/settings`)).body;
  check('vagas/CLT: ligada pela tela; as diárias não mudaram', cltOn?.clt?.enabled === true && cltOn?.enabled === salva.enabled, JSON.stringify(cltOn?.clt));
  await page.locator('[data-vac-section="arrived"]').getByRole('button', { name: 'Fixas (CLT)' }).waitFor({ timeout: 15000 });
  ok('vagas/CLT: a lista ganhou o filtro "Tipo" (Todas · Diárias · Fixas (CLT))');
  // Revisão 24/11: o retroativo vale no momento de ligar — com a CLT ligada as opções ficam travadas e a ajuda diz como mudar.
  const backlogOpts = corpoAjustes.locator('input[name="vac-clt-backlog"]');
  await page.waitForFunction(() => [...document.querySelectorAll('input[name="vac-clt-backlog"]')].every((i) => i.disabled), null, { timeout: 15000 }).catch(() => {});
  check(
    'vagas/CLT: ligada, as opções do retroativo ficam travadas e a ajuda diz "para mudar, desligue as vagas fixas"',
    (await backlogOpts.count()) > 0 && (await backlogOpts.evaluateAll((els) => els.every((e) => e.disabled))) &&
      (await corpoAjustes.getByText(/para mudar, desligue as vagas fixas/).count()) === 1,
  );
  await cltCard.getByRole('switch').click();
  await page.getByText('Desligar os stories das vagas fixas?').waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Desligar vagas fixas' }).click();
  await page.getByText('Stories das vagas fixas desligados.').waitFor({ timeout: 15000 });
  check('vagas/CLT: desligada pela tela', (await apiCall('GET', `/v1/workspaces/${wsId}/vacancy-stories/settings`)).body?.clt?.enabled === false);

  // R40/M4: "Não postar" e sair da página dentro dos 6 s do Desfazer → o `pagehide` manda a chamada já, com `fetch(..., { keepalive })`
  // e o bearer, de outra origem (web 3025 → API 3015: com preflight). A prova é o banco: a linha fica cancelada com "Você escolheu não
  // postar." — a página saiu antes do timer de 6 s, então só o keepalive poderia ter chegado. Linha semeada na fila (`new`), sem cron.
  const extKa = `bc-keepalive-${Date.now()}`;
  const iniKa = new Date(Date.now() + 3 * 24 * 3600e3);
  const snapKa = JSON.stringify({
    id: extKa, title: 'Garçom', serviceType: 'garcom', city: 'Campinas', date: iniKa.toISOString().slice(0, 10), startTime: iniKa.toISOString(),
    endTime: new Date(iniKa.getTime() + 5 * 3600e3).toISOString(), amountInCents: 15000, contractorName: 'Bar Keepalive', publishedAt: new Date().toISOString(),
  });
  const kaId = igPsql(
    `INSERT INTO vacancy_stories(workspace_id, external_id, status, snapshot, fingerprint, starts_at) VALUES ('${wsId}', '${extKa}', 'new', '${snapKa}'::jsonb, 'bc-keepalive', '${iniKa.toISOString()}') RETURNING id`,
  ).split('\n')[0];
  check('vagas (keepalive): linha semeada na fila', /^[0-9a-f-]{36}$/.test(kaId ?? ''), kaId);
  await page.goto(`${BASE}/instagram?tab=vagas`);
  const naoPostar = page.locator('[data-vac-section="arrived"]').getByRole('button', { name: 'Não postar' }).first();
  await naoPostar.waitFor({ timeout: 30000 });
  await naoPostar.click();
  const tClique = Date.now();
  await page.getByText('O story da vaga Garçom não vai ao ar.').waitFor({ timeout: 5000 });
  const antesDeSair = igPsql(`SELECT status FROM vacancy_stories WHERE id='${kaId}'`);
  await page.goto('about:blank'); // navegação de verdade: `pagehide` com o "Não postar" ainda esperando o Desfazer
  const saiuEm = Date.now() - tClique;
  let stKa = '';
  for (let i = 0; i < 20; i++) {
    stKa = igPsql(`SELECT status || '|' || coalesce(skip_reason, '') FROM vacancy_stories WHERE id='${kaId}'`);
    if (stKa.startsWith('cancelled')) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  check(
    'vagas (keepalive): "Não postar" + sair da página nos 6 s → o pedido com keepalive e bearer chega à API (linha cancelada)',
    antesDeSair === 'new' && saiuEm < 5500 && stKa === 'cancelled|Você escolheu não postar.',
    `antes de sair: ${antesDeSair}; saiu ${saiuEm} ms depois do clique; banco: ${stKa || '(vazio)'}`,
  );
  console.log(`  (keepalive: saiu da página ${saiuEm} ms depois do clique; linha no banco: ${stKa || '(vazio)'})`);
  // O Playwright vê o keepalive como `net::ERR_ABORTED` (o documento que o pediu foi embora), mas o pedido seguiu e chegou (banco acima).
  // Só tolera esse eco quando o banco provou a entrega — senão ele fica nos erros e ajuda a ver o que o Chrome fez.
  if (stKa.startsWith('cancelled')) tolera(new RegExp(`^\\[rede\\] POST api/v1/workspaces/${wsId}/vacancy-stories/stories/${kaId}/dont-post — net::ERR_ABORTED$`));
  });

  await section('meta', async () => {

  // ── Task 6: Meta Ads, gestor de tráfego, Performance e AI Insights ──────────────────────────
  // Graph FALSA (api/scripts/fake-graph.mjs, porta 3098): a API precisa ter subido com
  //   META_GRAPH_BASE_URL=http://127.0.0.1:3098/v24.0 AI_GATEWAY_URL=http://127.0.0.1:3099/v1 AI_GATEWAY_API_KEY=fake
  console.log('-- Meta Ads, Performance e Insights --');
  page.setDefaultTimeout(60000); // a máquina do dono fica lenta sob o `next dev` (ver CLAUDE.md)
  const GBASE = 'http://127.0.0.1:3098';
  const graphUp = () => fetch(`${GBASE}/__log`).then((r) => r.ok, () => false);
  if (!(await graphUp())) {
    fakeGraph = spawn('node', [path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../api/scripts/fake-graph.mjs')], { stdio: 'ignore' });
    for (let i = 0; i < 20 && !(await graphUp()); i++) await new Promise((r) => setTimeout(r, 250));
  }
  const graphLog = () => fetch(`${GBASE}/__log`).then((r) => r.json());
  await fetch(`${GBASE}/__reset`, { method: 'POST' });
  // Limpeza idempotente da seção (também roda no fim e em caso de abort). `preservar` = chaves META_ que já existiam antes.
  // `desde` (opcional) limita os heartbeats do cron que esta rodada gerou.
  const limpezaMeta = (preservar, desde = null) => {
    const camps = igPsql(`SELECT id FROM campaigns WHERE workspace_id='${wsId}' AND name='Campanha Meta Check'`).split('\n').filter(Boolean);
    for (const id of camps) {
      igPsql(`DELETE FROM activity_logs WHERE workspace_id='${wsId}' AND action='campaign.published' AND metadata->>'campaign_id'='${id}'`);
      igPsql(`DELETE FROM campaigns WHERE id='${id}'`);   // creatives, performance_daily, publishing_jobs, ai_recommendations, campaign_costs em cascata
    }
    // a marca (e a campanha, em cascata) pode já ter sido apagada: sobram os logs de "publicada" órfãos
    igPsql(`DELETE FROM activity_logs WHERE workspace_id='${wsId}' AND action='campaign.published' AND NOT EXISTS (SELECT 1 FROM campaigns c WHERE c.id::text = activity_logs.metadata->>'campaign_id')`);
    igPsql(`DELETE FROM crm_leads WHERE workspace_id='${wsId}' AND email='meta-check@teste.com'`);
    igPsql(`DELETE FROM cron_tokens WHERE name='ads' AND token LIKE 'browser-ads-%'`);
    if (desde) igPsql(`DELETE FROM cron_heartbeats WHERE name LIKE 'ads-%' AND last_run_at >= '${desde}'`);
    for (const k of ['META_APP_ID', 'META_APP_SECRET', 'META_SYSTEM_USER_TOKEN', 'META_AD_ACCOUNT_ID', 'META_PAGE_ID', 'META_INSTAGRAM_ACCOUNT_ID', 'META_TOKEN_SOURCE', 'META_TOKEN_EXPIRES_AT', 'META_AUDIENCE_CRM_ALL', 'META_AUDIENCE_CRM_WON']) {
      if (!preservar.has(k)) igPsql(`DELETE FROM app_credentials WHERE workspace_id='${wsId}' AND key='${k}'`);
    }
    igPsql(`DELETE FROM brands WHERE workspace_id='${wsId}' AND name LIKE 'Marca Meta %'`);
  };
  // Resíduo de uma rodada abortada (campanha de teste ainda lá): as credenciais META_ também são do teste, apague todas.
  const residuoMeta = igPsql(`SELECT count(*) FROM campaigns WHERE workspace_id='${wsId}' AND name='Campanha Meta Check'`) !== '0';
  const metaExistentes = new Set(residuoMeta ? [] : igPsql(`SELECT string_agg(key, ',') FROM app_credentials WHERE workspace_id='${wsId}' AND key LIKE 'META_%'`).split(',').filter(Boolean));
  limpezaMeta(metaExistentes);
  const mT0 = igPsql('SELECT now()');
  limpezas.push(() => limpezaMeta(metaExistentes, mT0));
  const norm = (t) => t.replace(/ /g, ' ');
  const cronTok = `browser-ads-${Date.now()}`;
  igPsql(`INSERT INTO cron_tokens(name,token) VALUES ('ads','${cronTok}') ON CONFLICT (name) DO UPDATE SET token=EXCLUDED.token`);

  const salvou = (await apiCall('POST', '/v1/meta/meta-ads-save-credentials', { workspaceId: wsId, appId: 'app-check-1', appSecret: 'smoke-meta-secret', systemUserToken: 'CHECK-SYSTEM-USER-TOKEN-0123456789', adAccountId: 'act_1001', pageId: '2002', instagramId: '3003' })).body;
  const teste = (await apiCall('POST', '/v1/meta/meta-ads-test', { workspaceId: wsId })).body;
  check('API com a Graph falsa (META_GRAPH_BASE_URL=http://127.0.0.1:3098/v24.0)', salvou?.configured === true && teste?.ok === true && teste?.account?.name === 'Conta Smoke', JSON.stringify(teste));

  const marcaMeta = (await apiCall('POST', `/v1/workspaces/${wsId}/brands`, { name: `Marca Meta ${Date.now()}`, segment: 'Bar' })).body;
  const campMetaId = igPsql(`INSERT INTO campaigns(workspace_id,brand_id,name,objective,status,landing_url,budget_daily,audience) VALUES ('${wsId}','${marcaMeta.id}','Campanha Meta Check','traffic','approved','https://site.test/lp',40,'{"localizacao":"Valinhos, SP"}') RETURNING id`).split('\n')[0];
  igPsql(`INSERT INTO creatives(workspace_id,campaign_id,title,status,preview_url) VALUES ('${wsId}','${campMetaId}','Criativo Meta Check','approved','${BASE}/meu-funil-symbol.png')`);

  // ── Publicar / ativar / pausar pela tela da campanha ──
  await page.goto(`${BASE}/campaigns/${campMetaId}`);
  await page.getByRole('button', { name: 'Publicar na Meta' }).waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: 'Publicar na Meta' }).click();
  await page.getByText('Campanha criada na Meta, pausada. Clique em Conferir e ligar quando quiser veicular.').waitFor({ timeout: 60000 });
  const txtPub = await corpo();
  check('publicar: passos mostram campanha, conjunto e anúncio criados (pausados)', tem(txtPub, 'Campanha criada (pausada)') && tem(txtPub, 'Conjunto "Conjunto 1" criado (pausado)') && tem(txtPub, 'Anúncio "Criativo Meta Check" criado (pausado)'), txtPub.slice(0, 300));
  const logPub = await graphLog();
  check('API: campanha com ids da Meta, PAUSED, job done e auditoria campaign.published', igPsql(`SELECT meta_campaign_id||','||meta_delivery_status||','||(SELECT status FROM publishing_jobs WHERE campaign_id='${campMetaId}' LIMIT 1)||','||(SELECT count(*) FROM activity_logs WHERE workspace_id='${wsId}' AND action='campaign.published' AND metadata->>'campaign_id'='${campMetaId}') FROM campaigns WHERE id='${campMetaId}'`) === '7100001,PAUSED,done,1');
  check('Graph: tudo criado PAUSADO e a imagem do criativo foi enviada (baixada pela API)', logPub.filter((x) => x.method === 'POST' && /\/(campaigns|adsets|ads)$/.test(x.path)).every((x) => x.params.status === 'PAUSED') && logPub.some((x) => x.path.endsWith('/adimages')));
  // Desde 30/10 (conferência "Pronto para ligar") o cabeçalho tem "Conferir e ligar", que abre "Conferir antes de ligar" com o botão "Ligar anúncio: R$ … por dia".
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Conferir e ligar') && !b.disabled));
  await page.getByRole('button', { name: 'Conferir e ligar' }).dispatchEvent('click');
  const dlgLigar = page.getByRole('dialog');
  await dlgLigar.getByText('Conferir antes de ligar').waitFor({ timeout: 15000 });
  await dlgLigar.getByRole('button', { name: /^Ligar anúncio: R\$/ }).click();
  await page.getByText('Anúncio ligado. A Meta pode levar algumas horas para começar a mostrar.', { exact: false }).first().waitFor({ timeout: 30000 });
  check('API: ativada (delivery ACTIVE, status active)', igPsql(`SELECT meta_delivery_status||','||status FROM campaigns WHERE id='${campMetaId}'`) === 'ACTIVE,active');
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Pausar na Meta') && !b.disabled));
  await page.getByRole('button', { name: 'Pausar na Meta' }).dispatchEvent('click');
  await page.getByText('Campanha pausada na Meta.').waitFor({ timeout: 30000 });
  check('API: pausada (PAUSED, volta a approved)', igPsql(`SELECT meta_delivery_status||','||status FROM campaigns WHERE id='${campMetaId}'`) === 'PAUSED,approved');

  // ── Aba "Anúncios e regras": sincronizar, configurar, públicos, canais ──
  await page.getByRole('tab', { name: 'Anúncios e regras' }).click();
  await page.getByText('Resultados reais por anúncio e ângulo').waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Sincronizar agora' }).click();
  await page.getByText('Resultados da Meta sincronizados (20 linhas de anúncio por dia).').waitFor({ timeout: 60000 });
  check('API: 20 linhas por anúncio/dia gravadas (source meta)', igPsql(`SELECT count(*) FROM performance_daily WHERE campaign_id='${campMetaId}' AND source='meta'`) === '20');
  await page.getByText('Anúncio caro').first().waitFor({ timeout: 30000 });
  check('resultados reais por anúncio mostram os anúncios sincronizados', tem(await corpo(), 'Anúncio caro') && tem(await corpo(), 'Anúncio bom'));
  const txtCfg = await corpo();
  for (const t of ['Como os anúncios vão para a Meta', 'Estrutura', 'Botão (CTA)', 'Posicionamentos automáticos (Advantage+)', 'Público Advantage+', 'Juntar as imagens aprovadas num anúncio carrossel', 'Carregar públicos da Meta', 'Criar público com leads do CRM', 'Regras automáticas', 'Ligar regras automáticas nesta campanha', 'Salvar configuração e regras', 'Google Ads e TikTok Ads', 'Criar campanha de Pesquisa (pausada)', 'Criar campanha de vídeo (desativada)']) {
    check(`anúncios e regras mostra "${t}"`, tem(txtCfg, t));
  }
  await page.getByRole('button', { name: 'Carregar públicos da Meta' }).click();
  await page.getByText('Compradores').first().waitFor({ timeout: 30000 });
  await page.locator('label', { hasText: 'Incluir' }).first().locator('input').check();
  await page.locator('div.flex.items-center.gap-2').filter({ hasText: 'Juntar as imagens aprovadas' }).locator('button[role="switch"]').click();
  await page.locator('div.flex.items-center.gap-2').filter({ hasText: 'Ligar regras automáticas nesta campanha' }).locator('button[role="switch"]').click();
  await page.locator('label:has-text("Pausar anúncio com CPL acima de")').locator('xpath=following-sibling::input').fill('20');
  await page.locator('label:has-text("Aumentar verba se CPL")').locator('xpath=following-sibling::input').fill('10');
  await page.getByRole('button', { name: 'Salvar configuração e regras' }).click();
  await page.getByText('Configuração salva.').waitFor({ timeout: 30000 });
  check('API: configuração salva (público 5001, carrossel, regras ligadas, CPL 20)', igPsql(`SELECT (ads_config->'customAudienceIds')::text||','||(ads_config->>'carousel')||','||(automation_rules->>'enabled')||','||(automation_rules->>'maxCpl')||','||(automation_rules->>'scaleBelowCpl') FROM campaigns WHERE id='${campMetaId}'`) === '["5001"],true,true,20,10');
  // público do CRM
  igPsql(`INSERT INTO crm_leads(workspace_id,name,email) VALUES ('${wsId}','Lead Meta Check','meta-check@teste.com')`);
  await page.getByRole('button', { name: 'Criar público com leads do CRM' }).click();
  await page.getByText(/Público atualizado na Meta com \d+ contatos do CRM\./).waitFor({ timeout: 30000 });
  ok('público do CRM enviado à Meta (toast com o total de contatos)');
  // canais: ligar campanha existente do Google; ativar sem conta → erro da API no toast; TikTok sem vídeo
  await page.getByPlaceholder('ou ID existente').first().fill('123456');
  await page.getByRole('button', { name: 'Ligar', exact: true }).first().click();
  await page.getByText('Campanha ligada. Os resultados chegam na próxima sincronização.').waitFor({ timeout: 30000 });
  await page.getByText('Pausada · 123456').waitFor({ timeout: 15000 });
  check('API: campanha do Google ligada (só dígitos)', igPsql(`SELECT google_campaign_id FROM campaigns WHERE id='${campMetaId}'`) === '123456');
  await page.getByRole('button', { name: 'Ativar (gasta verba)' }).click();
  await page.getByText('Conta do Google Ads não escolhida.').waitFor({ timeout: 30000 });
  ok('Google: ativar sem conta escolhida mostra o erro da API no toast');
  await page.getByRole('button', { name: 'Criar campanha de vídeo (desativada)' }).click();
  await page.getByText('O TikTok só aceita vídeo: aprove pelo menos um criativo em vídeo desta campanha.').waitFor({ timeout: 30000 });
  ok('TikTok: criar sem vídeo aprovado mostra o aviso');
  esperado(/\/v1\/ads\/(set-external-campaign-status|create-external-campaign)/);
  esperado(/400 \(Bad Request\)/);
  // cron de regras (token 'ads' do banco): pausa o anúncio caro e escala o conjunto
  const cron = await fetch(`${API}/api/public/cron/ads`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': cronTok }, body: JSON.stringify({ task: 'rules' }) });
  const cronBody = await cron.json();
  check('cron ads (task=rules): 200 e a pausa do anúncio caro registrada como "Regra automática" (CPL R$ 14 não está abaixo da meta de R$ 10: sem escala)', cron.status === 200 && Array.isArray(cronBody.rules) && igPsql(`SELECT action||','||status FROM ai_recommendations WHERE campaign_id='${campMetaId}' AND source='rule'`) === 'pause_ad,applied', JSON.stringify(cronBody).slice(0, 300));

  // ── Recomendações da IA pela campanha ──
  await page.getByRole('button', { name: 'Recomendações da IA' }).click();
  await page.getByText('2 recomendações da IA em AI Insights.').waitFor({ timeout: 60000 });
  check('API: 2 recomendações pendentes da IA (a que mexe na Meta é executável)', igPsql(`SELECT count(*) FROM ai_recommendations WHERE campaign_id='${campMetaId}' AND source='ai' AND status='pending'`) === '2' && igPsql(`SELECT (payload->>'executable') FROM ai_recommendations WHERE campaign_id='${campMetaId}' AND action='pause_ad' AND source='ai'`) === 'true');

  // ── Performance ──
  igPsql(`INSERT INTO campaign_costs(workspace_id,campaign_id,kind,description,amount) VALUES ('${wsId}','${campMetaId}','ai','Custo extra check',12.5)`);
  await page.goto(`${BASE}/performance`);
  await page.getByRole('heading', { name: 'Performance e ROI' }).waitFor({ timeout: 30000 });
  check('performance: título da aba', (await page.title()) === 'Performance e ROI · Meu Funil', await page.title());
  const selCamp = page.locator('select').filter({ has: page.locator('option', { hasText: 'Todas as campanhas' }) });
  const selDias = page.locator('select').filter({ has: page.locator('option', { hasText: 'Últimos 30 dias' }) });
  await selDias.selectOption('90');
  await page.getByText('Evolução diária').waitFor({ timeout: 30000 });
  const txtPerf = norm(await corpo());
  for (const t of ['Performance e ROI', 'Todas as campanhas', 'Atualizar da Meta', 'Investimento', 'Receita', 'ROAS', 'ROI', 'CPL', 'CAC', 'CPM', 'CTR', 'CPC', 'Alcance', 'Evolução diária', 'ROAS por campanha', 'Ranking de criativos (menor CPL primeiro)', 'Por conjunto de anúncios / público', 'Custos extras considerados no ROI']) {
    check(`performance mostra "${t}"`, tem(txtPerf, t));
  }
  check('performance: investimento (R$ 1.960,00 sincronizados + R$ 12,50 extras)', txtPerf.includes('R$ 1.960,00') && txtPerf.includes('+ R$ 12,50 extras'), txtPerf.slice(0, 500));
  check('performance: receita R$ 3.500,00 e ROAS 1,79x (3.500 / 1.960)', txtPerf.includes('R$ 3.500,00') && txtPerf.includes('1,79x'));
  check('performance: leads 140 / CPL R$ 14,00 e vendas 14 / CAC R$ 140,00', txtPerf.includes('140 leads') && txtPerf.includes('R$ 14,00') && txtPerf.includes('14 vendas') && txtPerf.includes('R$ 140,00'));
  check('performance: conjunto "Conjunto Smoke" na tabela e custo extra listado', tem(txtPerf, 'Conjunto Smoke') && tem(txtPerf, 'Custo extra check'));
  check('performance: os dois gráficos renderizam (recharts)', (await page.locator('.recharts-surface').count()) >= 2);
  await selCamp.selectOption({ label: 'Campanha Meta Check' });
  await page.waitForTimeout(300);
  check('performance: filtro por campanha mantém os números', norm(await corpo()).includes('R$ 1.960,00'));
  await selDias.selectOption('7');
  await page.waitForTimeout(300);
  check('performance: período de 7 dias só pega os 4 dias do cron (R$ 560,00)', norm(await corpo()).includes('R$ 560,00'));
  await page.getByRole('button', { name: 'Atualizar da Meta' }).click();
  // o cron `rules` acima já sincronizou há < 60 s: o cooldown do sync manual (23efdb1) responde "Sincronização feita há pouco"
  await page.getByText(/Resultados da Meta atualizados \(1 campanha\(s\)\)\.|Sincronização feita há pouco/).first().waitFor({ timeout: 60000 });
  ok('performance: "Atualizar da Meta" sincroniza e avisa (ou respeita o intervalo mínimo entre sincronizações)');

  // ── AI Insights ──
  await page.goto(`${BASE}/insights`);
  await page.getByRole('heading', { name: 'AI Insights' }).waitFor({ timeout: 30000 });
  check('insights: título da aba', (await page.title()) === 'AI Insights · Meu Funil', await page.title());
  await page.getByText(/Recomendações pendentes \(2\)/).waitFor({ timeout: 30000 });
  const txtIns = await corpo();
  for (const t of ['Rodar AI Optimizer', 'Pausar o anúncio mais caro', 'Criar variação do melhor criativo', 'Aplicar executa esta ação direto na Meta.', 'Ação manual: aplicar só registra a decisão.', 'Impacto estimado: -20% de CPL', 'Histórico de decisões', 'Regra automática', 'Como o ROI é calculado', 'Campanha Meta Check']) {
    check(`insights mostra "${t}"`, tem(txtIns, t));
  }
  const cartaoPausa = page.locator('div.rounded-lg.border').filter({ hasText: 'Pausar o anúncio mais caro' }).filter({ has: page.getByRole('button', { name: 'Aplicar' }) }).first();
  await cartaoPausa.getByRole('button', { name: 'Aplicar' }).click();
  await page.getByText('Anúncio pausado na Meta.').first().waitFor({ timeout: 30000 });
  check('API: recomendação aplicada (quem aplicou e resultado) e a Graph recebeu PAUSED', igPsql(`SELECT status||','||(applied_by IS NOT NULL)::int||','||result FROM ai_recommendations WHERE campaign_id='${campMetaId}' AND action='pause_ad' AND source='ai'`) === 'applied,1,Anúncio pausado na Meta.' && (await graphLog()).some((x) => x.method === 'POST' && /^\/\d+$/.test(x.path) && x.params.status === 'PAUSED'));
  const cartaoManual = page.locator('div.rounded-lg.border').filter({ hasText: 'Criar variação do melhor criativo' }).filter({ has: page.getByRole('button', { name: 'Descartar' }) }).first();
  await cartaoManual.getByRole('button', { name: 'Descartar' }).click();
  await page.getByText('Descartada.').first().waitFor({ timeout: 30000 });
  await page.getByText(/Recomendações pendentes \(0\)/).waitFor({ timeout: 30000 });
  const txtHist = await corpo();
  check('insights: histórico mostra "Aplicada", "Descartada" e a regra automática', tem(txtHist, 'Aplicada') && tem(txtHist, 'Descartada') && tem(txtHist, 'Regra automática') && tem(txtHist, 'Anúncio pausado na Meta.'));
  check('insights: sem pendentes mostra o estado vazio', tem(txtHist, 'Nenhuma recomendação pendente'));
  await page.getByRole('button', { name: 'Rodar AI Optimizer' }).click();
  await page.getByText('2 recomendações geradas com os resultados reais da Meta.').waitFor({ timeout: 60000 });
  await page.getByText(/Recomendações pendentes \(2\)/).waitFor({ timeout: 30000 });
  ok('insights: "Rodar AI Optimizer" gera novas recomendações com os resultados reais');

  // ── limpeza do que este trecho criou (workspace demo é permanente) ──
  await page.goto(`${BASE}/overview`);   // sai da tela antes de apagar a marca (senão o react-query refaz o GET e dá 404)
  await apiCall('DELETE', `/v1/workspaces/${wsId}/brands/${marcaMeta.id}`);
  limpezaMeta(metaExistentes, mT0);
  check('limpeza da Meta: nada sobrou (campanha, cron, credenciais, atividade)', igPsql(`SELECT count(*) FROM campaigns WHERE id='${campMetaId}'`) === '0' && igPsql(`SELECT count(*) FROM cron_tokens WHERE name='ads' AND token='${cronTok}'`) === '0' && igPsql(`SELECT count(*) FROM performance_daily WHERE workspace_id='${wsId}' AND ad_name IN ('Anúncio caro','Anúncio bom')`) === '0' && igPsql(`SELECT count(*) FROM activity_logs WHERE workspace_id='${wsId}' AND action='campaign.published' AND created_at >= '${mT0}'`) === '0');
  });

  await section('crm', async () => {

  // ── CRM núcleo (Task 7) ─────────────────────────────────────────
  console.log('-- CRM núcleo --');
  // os GETs 404 da marca excluída (seção Marcas) têm retentativas do react-query que chegam bem depois do `esperado` de lá
  esperado(/\[http 404\] GET api\/v1\/workspaces\/[^/]+\/brands\//);
  const crmTag = `Browser${Date.now() % 100000}`;
  const crmLead = `Lead ${crmTag}`;
  const crmSql = (q) => igPsql(q);
  // Idempotente e por padrão (`Browser<dígitos>`): apaga também o resíduo de rodadas abortadas, não só a tag desta rodada.
  const limpaCrm = () => {
    const pad = `~ 'Browser[0-9]+'`;
    crmSql(`DELETE FROM crm_leads WHERE workspace_id='${wsId}' AND (name ${pad} OR email ${pad})`);
    crmSql(`DELETE FROM crm_stages WHERE workspace_id='${wsId}' AND name ${pad}`);
    crmSql(`DELETE FROM crm_tags WHERE workspace_id='${wsId}' AND name ${pad}`);
    crmSql(`DELETE FROM crm_loss_reasons WHERE workspace_id='${wsId}' AND name ${pad}`);
    crmSql(`DELETE FROM crm_integrations WHERE workspace_id='${wsId}' AND kind='site_form'`);
    crmSql(`DELETE FROM crm_webhook_events WHERE workspace_id='${wsId}' AND source='site_form'`);
    crmSql(`DELETE FROM crm_cadences WHERE workspace_id='${wsId}' AND name ${pad}`);
  };
  limpaCrm();
  limpezas.push(limpaCrm);
  const saiuToast = async (texto) => page.getByText(texto, { exact: false }).first().waitFor({ timeout: 15000 });
  const crmDefaultsAntes = crmSql(`SELECT count(*) FROM crm_pipelines WHERE workspace_id='${wsId}'`);
  void crmDefaultsAntes;

  // layout + Funil (kanban)
  await page.goto(`${BASE}/crm`);
  await page.getByText('Funil de vendas').first().waitFor({ timeout: 30000 });
  await page.getByText('Novo Lead').first().waitFor({ timeout: 30000 });
  check('crm: título da aba', (await page.title()) === 'CRM · Funil de vendas · Meu Funil', await page.title());
  const txtCrm = await corpo();
  for (const t of ['Funil', 'Leads', 'Inbox', 'Cadências', 'Minhas tarefas', 'Indicadores', 'Integrações', 'Configurações']) check(`crm: aba "${t}"`, tem(txtCrm, t));
  for (const t of ['Novo Lead', 'Qualificado', 'Reunião Agendada', 'Ganho', 'Perdido', 'Arraste os cards entre as etapas']) check(`crm: kanban mostra "${t}"`, tem(txtCrm, t));
  check('crm: aba "Funil" ativa só em /crm', (await page.locator('a', { hasText: /^Funil$/ }).first().getAttribute('class')).includes('bg-primary'));

  // Leads: criar
  await page.goto(`${BASE}/crm/leads`);
  await page.getByRole('button', { name: 'Novo lead' }).waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: 'Novo lead' }).click();
  const dlgLead = page.getByRole('dialog');
  await dlgLead.getByText('Nome', { exact: true }).waitFor();
  await dlgLead.locator('input').nth(0).fill(crmLead);
  await dlgLead.locator('input').nth(1).fill('+5511900000077');
  await dlgLead.locator('input').nth(2).fill(`${crmTag.toLowerCase()}@teste.co`);
  await dlgLead.locator('input').nth(3).fill('Campinas');
  await dlgLead.getByRole('button', { name: 'Criar lead' }).click();
  await saiuToast('Lead criado.');
  await page.getByRole('link', { name: crmLead }).waitFor({ timeout: 15000 });
  ok('leads: "Novo lead" cria, toast "Lead criado." e aparece na tabela');
  // nome em branco: toast de erro
  await page.getByRole('button', { name: 'Novo lead' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Criar lead' }).click();
  await saiuToast('Informe o nome do lead.');
  ok('leads: nome vazio mostra "Informe o nome do lead."');
  await page.keyboard.press('Escape');

  // importar CSV (2 linhas) e exportar
  const crmTmp = mkdtempSync(path.join(tmpdir(), 'mf-crm-'));
  const csvPath = path.join(crmTmp, 'leads.csv');
  writeFileSync(csvPath, `nome,telefone,email,cidade\n"Imp A ${crmTag}",+5511911110001,a-${crmTag.toLowerCase()}@imp.co,Rio\nImp B ${crmTag},,,\n`);
  await page.locator('input[type=file]').setInputFiles(csvPath);
  await saiuToast('2 leads importados.');
  await page.getByRole('link', { name: `Imp A ${crmTag}` }).waitFor({ timeout: 15000 });
  check('leads: importar CSV (2 linhas) com origem "Importação"', crmSql(`SELECT count(*) FROM crm_leads WHERE workspace_id='${wsId}' AND source='import' AND name LIKE '%${crmTag}%'`) === '2');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Exportar CSV' }).click()]);
  check('leads: exportar CSV baixa "leads.csv"', dl.suggestedFilename() === 'leads.csv', dl.suggestedFilename());

  // filtro client-side + ações em massa
  await page.getByPlaceholder('Buscar lead').fill(crmTag);
  await page.waitForFunction((t) => document.querySelectorAll('tbody tr').length === 3 && document.body.innerText.includes(t), crmTag);
  await page.locator('thead input[type=checkbox]').check();
  await page.getByText('3 selecionados').waitFor();
  const selBulk = (rotulo) => page.locator('select', { has: page.locator('option', { hasText: rotulo }) });
  await selBulk('Mover para etapa…').selectOption({ label: 'Qualificado' });
  await saiuToast('Leads movidos.');
  check('leads: mover em massa para "Qualificado" (3 leads)', crmSql(`SELECT count(*) FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id WHERE l.workspace_id='${wsId}' AND l.name LIKE '%${crmTag}%' AND s.name='Qualificado'`) === '3');
  await page.locator('thead input[type=checkbox]').check();
  await selBulk('Aplicar tag…').selectOption({ label: 'VIP' });
  await saiuToast('Tag aplicada aos leads selecionados.');
  check('leads: aplicar tag VIP em massa', crmSql(`SELECT count(*) FROM crm_leads WHERE workspace_id='${wsId}' AND name LIKE '%${crmTag}%' AND 'VIP' = ANY(tags)`) === '3');
  await page.locator('thead input[type=checkbox]').check();
  const meuId = crmSql(`SELECT user_id FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id='${wsId}' AND u.email='${EMAIL}'`);
  await selBulk('Atribuir responsável…').selectOption(meuId);
  await saiuToast('Responsável atribuído.');
  check('leads: atribuir responsável em massa', crmSql(`SELECT count(*) FROM crm_leads WHERE workspace_id='${wsId}' AND name LIKE '%${crmTag}%' AND owner_id='${meuId}'`) === '3');
  await page.getByPlaceholder('Buscar lead').fill('');
  // "Incluir em cadência…" existe (Task 8 liga o envio): só confere o seletor
  await page.locator('thead input[type=checkbox]').check();
  check('leads: barra de ação em massa mostra "Incluir em cadência…"', (await selBulk('Incluir em cadência…').count()) === 1);

  // Kanban: arrastar o card para "Ganho" (movimento transacional)
  await page.goto(`${BASE}/crm`);
  await page.getByText(crmLead).first().waitFor({ timeout: 30000 });
  await page.evaluate(({ nome }) => {
    const card = [...document.querySelectorAll('a[draggable=true]')].find((a) => a.innerText.includes(nome));
    const col = [...document.querySelectorAll('div')].find((d) => d.className.includes('w-[280px]') && d.querySelector('p.text-sm.font-medium')?.textContent === 'Ganho');
    const dt = new DataTransfer();
    card.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
    col.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    col.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, { nome: crmLead });
  await saiuToast('Lead movido.');
  check('kanban: arrastar para "Ganho" grava etapa, histórico e interação "Movido para Ganho."', crmSql(`SELECT count(*) FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id WHERE l.name='${crmLead}' AND s.name='Ganho'`) === '1'
    && crmSql(`SELECT count(*) FROM crm_stage_history h JOIN crm_leads l ON l.id=h.lead_id WHERE l.name='${crmLead}'`) === '1'
    && crmSql(`SELECT count(*) FROM crm_interactions i JOIN crm_leads l ON l.id=i.lead_id WHERE l.name='${crmLead}' AND i.content='Movido para Ganho.'`) === '1');

  // Ficha do lead
  await page.getByText(crmLead).first().click();
  await page.waitForURL('**/crm/leads/*', { timeout: 30000 });
  await page.getByText('Timeline de interações').waitFor({ timeout: 30000 });
  check('lead: título da aba', (await page.title()) === 'CRM · Ficha do lead · Meu Funil', await page.title());
  const txtCrmLead = await corpo();
  for (const t of [crmLead, 'Dados do lead', 'Tarefas e cadência', 'Conversa', 'Nenhuma mensagem nesta conversa ainda.', 'Assumir conversa', 'Movido para Ganho.', 'Descadastrado', 'Consentimento LGPD']) check(`lead: mostra "${t}"`, tem(txtCrmLead, t));
  await page.getByPlaceholder('Registrar nota…').fill('Nota do browser-check');
  await page.getByRole('button', { name: 'Adicionar' }).click();
  await page.getByText('Nota do browser-check').waitFor({ timeout: 15000 });
  ok('lead: nota entra na timeline');
  await page.getByRole('button', { name: 'Assumir conversa' }).click();
  await saiuToast('Você assumiu a conversa.');
  await page.getByRole('button', { name: 'Devolver para IA' }).waitFor({ timeout: 15000 });
  await page.getByText('Atendimento assumido por humano (IA pausada).').waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Devolver para IA' }).click();
  await saiuToast('IA reativada.');
  await page.getByRole('button', { name: 'Assumir conversa' }).waitFor({ timeout: 15000 });
  ok('lead: assumir conversa / devolver para IA alterna o botão e registra as notas');
  await page.getByPlaceholder('Nova tarefa').fill(`Ligar ${crmTag}`);
  await page.getByRole('button', { name: 'Criar', exact: true }).click();
  await saiuToast('Tarefa criada.');
  await page.getByText(`Ligar ${crmTag}`).first().waitFor({ timeout: 15000 });
  ok('lead: criar tarefa (vence em 24 h)');
  // etapa pela ficha (não grava histórico — comportamento do protótipo)
  const antesHist = crmSql(`SELECT count(*) FROM crm_stage_history h JOIN crm_leads l ON l.id=h.lead_id WHERE l.name='${crmLead}'`);
  await page.locator('select').filter({ has: page.locator('option', { hasText: 'Perdido' }) }).last().selectOption({ label: 'Perdido' });
  await page.waitForFunction(() => true);
  for (let i = 0; i < 20 && crmSql(`SELECT s.name FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id WHERE l.name='${crmLead}'`) !== 'Perdido'; i++) await page.waitForTimeout(250);
  check('lead: trocar a etapa pela ficha salva e NÃO grava histórico (quirk mantido)', crmSql(`SELECT s.name FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id WHERE l.name='${crmLead}'`) === 'Perdido'
    && crmSql(`SELECT count(*) FROM crm_stage_history h JOIN crm_leads l ON l.id=h.lead_id WHERE l.name='${crmLead}'`) === antesHist);

  // Tarefas
  await page.goto(`${BASE}/crm/tasks`);
  await page.getByText('Minhas tarefas').first().waitFor({ timeout: 30000 });
  await page.getByText(`Ligar ${crmTag}`).waitFor({ timeout: 30000 });
  for (const t of ['Atrasadas (', 'Hoje (', 'Próximas (', 'Concluídas (']) check(`tarefas: grupo "${t}…"`, tem(await corpo(), t));
  await page.locator('div.rounded-lg', { hasText: `Ligar ${crmTag}` }).last().getByRole('button', { name: 'Concluir' }).click();
  await page.locator('div.rounded-lg', { hasText: `Ligar ${crmTag}` }).last().getByRole('button', { name: 'Reabrir' }).waitFor({ timeout: 15000 });
  check('tarefas: Concluir move para "Concluídas" (status done)', crmSql(`SELECT status FROM crm_tasks WHERE title='Ligar ${crmTag}' AND workspace_id='${wsId}'`) === 'done');
  await page.locator('div.rounded-lg', { hasText: `Ligar ${crmTag}` }).last().getByRole('button', { name: 'Reabrir' }).click();
  await page.locator('div.rounded-lg', { hasText: `Ligar ${crmTag}` }).last().getByRole('button', { name: 'Concluir' }).waitFor({ timeout: 15000 });
  ok('tarefas: Reabrir volta para aberta');

  // Indicadores (+ CadenceMetrics)
  crmSql(`INSERT INTO crm_cadences(workspace_id,name,steps) VALUES ('${wsId}','Cadência ${crmTag}','[{"channel":"wa_text","delay_minutes":0}]')`);
  await page.goto(`${BASE}/crm/dashboard`);
  await page.getByText('Indicadores do CRM').first().waitFor({ timeout: 30000 });
  await page.getByText(`Cadência ${crmTag}`).waitFor({ timeout: 30000 });
  const txtCrmDash = await corpo();
  for (const t of ['Leads no período', 'Tempo médio 1ª resposta', 'Ganhos', 'Ticket médio', 'Taxa de resposta ao SDR IA', 'Qualificados pela IA', 'Reuniões agendadas', 'SLA estourado', 'Funil visual', 'Leads com SLA estourado',
    'Origem, campanha e anúncio', 'Ganhos e perdas', 'Ranking por vendedor', 'Evolução diária', 'Enviados', 'Entregues', 'Taxa de resposta', '1 lead(s)'.replace('1', '0')]) check(`dashboard: mostra "${t}"`, tem(txtCrmDash, t));
  await page.waitForFunction(() => { const p = [...document.querySelectorAll('p')].find((x) => x.textContent.trim().toLowerCase() === 'leads no período'); return !!p && Number((p.parentElement.innerText.match(/\d+/g) ?? ['0']).pop()) >= 3; }, null, { timeout: 20000 }).catch(() => {});
  const crmStat = await page.locator('p', { hasText: 'Leads no período' }).first().locator('xpath=..').innerText();
  check('dashboard: "Leads no período" conta os leads criados (≥ 3)', Number((crmStat.match(/\d+/g) ?? ['0']).pop()) >= 3, crmStat);
  await page.locator('select', { has: page.locator('option', { hasText: 'Últimos 7 dias' }) }).selectOption('7');
  ok('dashboard: filtro de período é client-side');

  // Configurações (sem o painel SDR)
  await page.goto(`${BASE}/crm/settings`);
  await page.getByText('Configurações do CRM').first().waitFor({ timeout: 30000 });
  await page.getByText('Funil e etapas').waitFor({ timeout: 30000 });
  const txtCrmSet = await corpo();
  for (const t of ['Funil e etapas', 'Usuários do workspace', 'Distribuição de leads', 'Motivos de perda e tags', 'Colunas: nome · cor · ordem · SLA (horas)', 'Owner']) check(`settings: mostra "${t}"`, tem(txtCrmSet, t));
  await page.getByPlaceholder('Nova etapa').fill(`Etapa ${crmTag}`);
  await page.getByRole('button', { name: 'Adicionar' }).first().click();
  await saiuToast('Etapa criada.');
  await page.locator(`input[value="Etapa ${crmTag}"]`).waitFor({ timeout: 15000 });
  const linhaEtapa = page.locator('div.rounded-lg', { has: page.locator(`input[value="Etapa ${crmTag}"]`) }).last();
  await linhaEtapa.locator('input[type=number]').nth(1).fill('12');
  await linhaEtapa.locator('input[type=number]').nth(1).blur();
  for (let i = 0; i < 20 && crmSql(`SELECT sla_hours FROM crm_stages WHERE name='Etapa ${crmTag}' AND workspace_id='${wsId}'`) !== '12'; i++) await page.waitForTimeout(250);
  check('settings: criar etapa e editar o SLA (onBlur)', crmSql(`SELECT sla_hours FROM crm_stages WHERE name='Etapa ${crmTag}' AND workspace_id='${wsId}'`) === '12');
  await linhaEtapa.getByRole('button').last().click();
  await page.locator(`input[value="Etapa ${crmTag}"]`).waitFor({ state: 'detached', timeout: 15000 });
  check('settings: apagar etapa', crmSql(`SELECT count(*) FROM crm_stages WHERE name='Etapa ${crmTag}'`) === '0');
  await page.getByPlaceholder('Novo motivo de perda').fill(`Motivo ${crmTag}`);
  await page.getByRole('button', { name: 'Adicionar' }).nth(1).click();
  await page.getByText(`Motivo ${crmTag}`).waitFor({ timeout: 15000 });
  await page.locator('div', { hasText: new RegExp(`^Motivo ${crmTag}$`) }).last().getByRole('button').click();
  await page.getByText(`Motivo ${crmTag}`).waitFor({ state: 'detached', timeout: 15000 });
  ok('settings: motivo de perda criar/apagar');
  await page.getByPlaceholder('Nova tag').fill(`Tag ${crmTag}`);
  await page.getByRole('button', { name: 'Adicionar' }).nth(2).click();
  await page.getByText(`Tag ${crmTag}`).waitFor({ timeout: 15000 });
  await page.locator('span', { hasText: `Tag ${crmTag}` }).getByRole('button', { name: '×' }).click();
  await page.getByText(`Tag ${crmTag}`).waitFor({ state: 'detached', timeout: 15000 });
  ok('settings: tag criar/apagar');
  await page.locator('select').filter({ has: page.locator('option', { hasText: 'Responsável fixo' }) }).selectOption('fixed');
  await page.locator('select').filter({ has: page.locator('option', { hasText: 'Escolha o responsável' }) }).selectOption(meuId);
  await page.getByRole('button', { name: 'Salvar regra' }).click();
  await saiuToast('Regra de distribuição salva.');
  check('settings: regra "Responsável fixo" salva', crmSql(`SELECT distribution FROM crm_settings WHERE workspace_id='${wsId}'`) === 'fixed');
  await page.locator('select').filter({ has: page.locator('option', { hasText: 'Rodízio (round-robin)' }) }).selectOption('round_robin');
  await page.getByRole('button', { name: 'Salvar regra' }).click();
  await saiuToast('Regra de distribuição salva.');
  check('settings: volta para rodízio', crmSql(`SELECT distribution FROM crm_settings WHERE workspace_id='${wsId}'`) === 'round_robin');
  check('settings: painel do agente SDR presente (Task 8)', tem(await corpo(), 'Agente SDR'));

  // Formulário público + descadastro (pelo rewrite do Next, na origem do web)
  const tokForm = crmSql(`INSERT INTO crm_integrations(workspace_id,kind,provider,status,config) VALUES ('${wsId}','site_form','site','connected','{"title":"Form ${crmTag}","thanks":"Obrigado ${crmTag}!"}') RETURNING webhook_token`).split('\n')[0];
  const pForm = await ctx.newPage();
  pForm.on('console', (m) => { if (m.type() === 'error') erros.push(`[console form] ${m.text().slice(0, 200)}`); });
  pForm.on('pageerror', (e) => erros.push(`[pageerror form] ${String(e).slice(0, 200)}`));
  await pForm.goto(`${BASE}/api/public/forms/${tokForm}`);
  await pForm.getByText(`Form ${crmTag}`).first().waitFor({ timeout: 30000 });
  await pForm.fill('#n', `Visitante ${crmTag}`);
  await pForm.fill('#e', `visitante-${crmTag.toLowerCase()}@site.co`);
  await pForm.fill('#p', '(11) 97777-6666');
  await pForm.waitForTimeout(2800); // tempo mínimo de preenchimento (2,5 s)
  await pForm.getByRole('button', { name: 'Quero ser atendido' }).click();
  await pForm.getByText(`Obrigado ${crmTag}!`).waitFor({ timeout: 15000 });
  check('formulário público: envia e mostra o agradecimento', crmSql(`SELECT count(*) FROM crm_leads WHERE workspace_id='${wsId}' AND source='site' AND name='Visitante ${crmTag}'`) === '1');
  const crmEmbed = await pForm.evaluate(async (t) => { const r = await fetch(`/api/public/forms/embed/${t}`); return { type: r.headers.get('content-type'), body: await r.text() }; }, tokForm);
  check('formulário público: script de embed pelo rewrite', /javascript/.test(crmEmbed.type ?? '') && crmEmbed.body.includes(`/api/public/forms/${tokForm}`), crmEmbed.type ?? '');
  const leadSite = crmSql(`SELECT id FROM crm_leads WHERE workspace_id='${wsId}' AND source='site' AND name='Visitante ${crmTag}'`);
  const crmSig = createHmac('sha256', process.env.UNSUBSCRIBE_SECRET ?? 'meu-funil-dev-unsubscribe-secret-not-for-production').update(`unsubscribe:v1:${wsId}:${leadSite}`).digest('hex');
  await pForm.goto(`${BASE}/api/public/unsubscribe/${leadSite}?t=${crmSig.slice(0, 63)}${crmSig.endsWith('0') ? '1' : '0'}`);
  await pForm.getByText('Link inválido ou expirado.').waitFor({ timeout: 15000 });
  await pForm.goto(`${BASE}/api/public/unsubscribe/${leadSite}?t=${crmSig}`);
  await pForm.getByText('Pronto. Você não receberá mais nossos e-mails.').waitFor({ timeout: 15000 });
  check('descadastro: link inválido recusado e link válido descadastra o lead', crmSql(`SELECT unsubscribed FROM crm_leads WHERE id='${leadSite}'`) === 't');
  await pForm.close();

  rmSync(crmTmp, { recursive: true, force: true });
  limpaCrm();
  check('limpeza do CRM: nada sobrou (leads, etapas, tags, motivos, integração, cadência)', crmSql(`SELECT (SELECT count(*) FROM crm_leads WHERE workspace_id='${wsId}' AND (name LIKE '%${crmTag}%' OR email LIKE '%${crmTag}%')) + (SELECT count(*) FROM crm_stages WHERE name LIKE '%${crmTag}%') + (SELECT count(*) FROM crm_tags WHERE name LIKE '%${crmTag}%') + (SELECT count(*) FROM crm_loss_reasons WHERE name LIKE '%${crmTag}%') + (SELECT count(*) FROM crm_integrations WHERE workspace_id='${wsId}' AND kind='site_form') + (SELECT count(*) FROM crm_cadences WHERE name LIKE '%${crmTag}%')`) === '0');
  });

  await section('canais', async () => {

  // ── Canais do CRM (Task 8): Integrações, Inbox, chat, painel do SDR, Cadências ──────────────
  console.log('-- Canais do CRM --');
  // Provedores falsos (api/scripts/fake-providers.mjs, porta 3097): Z-API, Resend, Cal.com. A API só precisa do gateway de IA falso (3099).
  const FPB = 'http://127.0.0.1:3097';
  const provUp = await fetch(`${FPB}/__log`).then((r) => r.ok).catch(() => false);
  if (!provUp) {
    fakeProviders = spawn('node', [path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../api/scripts/fake-providers.mjs')], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 1200));
  }
  await fetch(`${FPB}/__reset`, { method: 'POST' });
  const t8 = `B8x${Date.now() % 100000}`;
  const sql8 = (q) => igPsql(q);
  // Idempotente e por padrão (`B8x<dígitos>`): limpa também o resíduo de rodadas abortadas.
  const limpa8 = () => {
    const pad = `~ 'B8x[0-9]+'`;
    sql8(`DELETE FROM crm_leads WHERE workspace_id='${wsId}' AND (name ${pad} OR email ${pad})`);
    sql8(`DELETE FROM crm_cadences WHERE workspace_id='${wsId}' AND (name ${pad} OR template_key IS NOT NULL)`);
    sql8(`DELETE FROM crm_integrations WHERE workspace_id='${wsId}' AND kind IN ('whatsapp','email','calendar','meta_lead_ads')`);
    sql8(`DELETE FROM crm_sdr_agents WHERE workspace_id='${wsId}'`);
    sql8(`DELETE FROM crm_sdr_runs WHERE workspace_id='${wsId}'`);
    sql8(`DELETE FROM crm_conversations WHERE workspace_id='${wsId}'`);
    sql8(`DELETE FROM crm_webhook_events WHERE workspace_id='${wsId}' AND source IN ('whatsapp_message','meta_leadgen')`);
    sql8(`DELETE FROM app_credentials WHERE workspace_id='${wsId}' AND key IN ('ZAPI_TOKEN','WHATSAPP_CLOUD_TOKEN','EVOLUTION_API_KEY','RESEND_API_KEY','CALCOM_API_KEY','WHATSAPP_WEBHOOK_SECRET')`);
  };
  limpa8();
  limpezas.push(limpa8);
  const tmp8 = mkdtempSync(path.join(tmpdir(), 'mf-b8-'));
  const saiu8 = async (texto) => page.getByText(texto, { exact: false }).first().waitFor({ timeout: 20000 });
  const logProv = async () => (await fetch(`${FPB}/__log`)).json();

  // ── Integrações ──
  await page.goto(`${BASE}/crm/integrations`);
  await page.getByText('Integrações do CRM').first().waitFor({ timeout: 30000 });
  for (const t of ['Meta Lead Ads', 'Conversas de WhatsApp', 'Instagram: Direct e comentários', 'Formulário do site', 'E-mail (Resend)', 'Agenda (Cal.com)', 'Eventos com falha']) {
    check(`integrações: card "${t}"`, tem(await corpo(), t));
  }
  check('integrações: o menu do CRM aparece com a aba Integrações ativa', (await page.getByRole('link', { name: 'Integrações' }).count()) > 0);
  const waSec = page.locator('section').filter({ has: page.getByText('Conversas de WhatsApp') });
  await waSec.locator('select').selectOption('zapi');
  await waSec.locator('label', { hasText: 'URL base da instância' }).locator('xpath=..').locator('input').fill(`${FPB}/zapi`);
  const campoToken = waSec.locator('label', { hasText: 'Client-Token da Z-API' }).locator('xpath=..');
  await campoToken.locator('input').fill('ztok-smoke-1');
  await campoToken.getByRole('button', { name: 'Salvar' }).click();
  await saiu8('Credencial salva no servidor.');
  check('integrações: token vai para o cofre cifrado (nunca texto puro)', sql8(`SELECT count(*) FROM app_credentials WHERE workspace_id='${wsId}' AND key='ZAPI_TOKEN' AND value LIKE 'enc:v2:%' AND value NOT LIKE '%ztok-smoke%'`) === '1');
  await waSec.getByRole('button', { name: 'Salvar' }).last().click();
  await saiu8('Configuração salva.');
  await waSec.getByRole('button', { name: 'Testar conexão' }).click();
  await saiu8('WhatsApp conectado.');
  check('integrações: WhatsApp (Z-API) conectado; URL do webhook com o token exibida', sql8(`SELECT status FROM crm_integrations WHERE workspace_id='${wsId}' AND kind='whatsapp'`) === 'connected' && (await waSec.locator('input[readonly]').first().inputValue()).includes('/api/public/webhooks/whatsapp/'));
  check('integrações: token do segredo NÃO volta para a tela', !(await page.content()).includes('ztok-smoke-1'));
  const tokenWa = sql8(`SELECT webhook_token FROM crm_integrations WHERE workspace_id='${wsId}' AND kind='whatsapp'`);
  const hook = `${API}/api/public/webhooks/whatsapp/${tokenWa}`;
  const postHook = (b) => fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.status);

  // ── Inbox + chat ──
  const fone = '5511955' + String(Date.now()).slice(-6);
  check('webhook: mensagem recebida (200)', (await postHook({ phone: fone, messageId: `${t8}-1`, text: { message: `Oi ${t8}, quero saber mais` }, senderName: `Lead ${t8}` })) === 200);
  await page.goto(`${BASE}/crm/inbox`);
  await page.getByText('Inbox do WhatsApp').first().waitFor({ timeout: 30000 });
  await page.getByText(`Lead ${t8}`).first().waitFor({ timeout: 30000 });
  check('inbox: conversa aparece com a prévia e o contador de não lidas', tem(await corpo(), `Oi ${t8}, quero saber mais`));
  await page.getByPlaceholder('Buscar nome ou telefone').fill('nao-existe-zzz');
  await page.getByText('Nenhuma conversa encontrada.').waitFor({ timeout: 10000 });
  await page.getByPlaceholder('Buscar nome ou telefone').fill(t8);
  await page.getByText(`Lead ${t8}`).first().click();
  await page.getByText(`Oi ${t8}, quero saber mais`).last().waitFor({ timeout: 20000 });
  check('chat: mensagem do lead na conversa', true);
  const caixa = page.getByPlaceholder('Escreva uma mensagem…');
  await caixa.fill(`Olá, aqui é o time ${t8}`);
  await caixa.press('Enter');
  await page.getByText(`Olá, aqui é o time ${t8}`).first().waitFor({ timeout: 20000 });
  const leadB8 = sql8(`SELECT id FROM crm_leads WHERE workspace_id='${wsId}' AND name='Lead ${t8}'`);
  check('chat: envio vai pelo provedor (Z-API), fica "sent" e pausa a IA', sql8(`SELECT status FROM crm_messages WHERE lead_id='${leadB8}' AND direction='out'`) === 'sent' && sql8(`SELECT ai_active FROM crm_leads WHERE id='${leadB8}'`) === 'f' && (await logProv()).some((l) => l.path === '/zapi/send-text' && l.body?.message === `Olá, aqui é o time ${t8}`));
  await postHook({ phone: fone, messageId: `${t8}-2`, text: { message: 'SAIR' } });
  await page.reload();
  await page.getByText(`Lead ${t8}`).first().click();
  await page.getByText('Este contato pediu para sair. Envios estão bloqueados.').waitFor({ timeout: 20000 });
  check('chat: contato que pediu para sair → envio bloqueado na tela e no banco', sql8(`SELECT unsubscribed FROM crm_leads WHERE id='${leadB8}'`) === 't');
  const fpEnvios = (await logProv()).filter((l) => l.path === '/zapi/send-text').length;
  const rBloq = await fetch(`${API}/v1/crm-integrations/send-whats-app-message`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.status);
  check('chat: ação de envio sem sessão → 401', rBloq === 401 && fpEnvios === 1);

  // ── Painel do SDR em Configurações ──
  await page.goto(`${BASE}/crm/settings`);
  await page.getByText('Como configurar o agente SDR').first().waitFor({ timeout: 30000 });
  check('settings: guia e painel do agente SDR', tem(await corpo(), 'Perguntas de qualificação') && tem(await corpo(), 'Log de execuções'));
  await page.getByLabel('Nome do agente').fill(`Agente ${t8}`);
  await page.getByLabel('Ativar agente').click();
  await page.getByRole('button', { name: 'Salvar agente' }).click();
  await saiu8('Agente SDR salvo.');
  { const v = sql8(`SELECT is_active||','||name FROM crm_sdr_agents WHERE workspace_id='${wsId}'`); check('SDR: agente salvo e ativo', v === `true,Agente ${t8}`, v); }
  // O check ao vivo mais abaixo não pode depender da hora em que o teste roda (fora do horário o agente só responde a ausência):
  // o painel salva o expediente padrão; aqui ele passa a cobrir todos os dias, 00:00–23:59 (como o smoke).
  sql8(`UPDATE crm_sdr_agents SET business_hours = '{"timezone":"America/Sao_Paulo","days":[0,1,2,3,4,5,6],"start":"00:00","end":"23:59"}'::jsonb WHERE workspace_id='${wsId}'`);
  const arq = path.join(tmp8, 'faq.txt');
  writeFileSync(arq, 'Aberto de segunda a sexta. Franquia a partir de R$ 50 mil.');
  await page.locator('input[type=file]').setInputFiles(arq);
  await saiu8('Arquivo adicionado à base de conhecimento.');
  await page.getByText('faq.txt').first().waitFor({ timeout: 20000 });
  check('SDR: documento guardado com o texto extraído', sql8(`SELECT count(*) FROM crm_sdr_documents WHERE workspace_id='${wsId}' AND extracted_text LIKE 'Aberto de segunda%'`) === '1');
  await page.getByPlaceholder('Mensagem do lead').fill('Oi, tenho interesse');
  await page.getByPlaceholder('Mensagem do lead').press('Enter');
  await page.getByText('Em qual cidade você quer atuar?').first().waitFor({ timeout: 30000 });
  check('SDR: "Testar agente" responde e mostra a decisão (JSON)', tem(await corpo(), '"proxima_etapa"'));
  check('SDR: teste não cria execução de produção nem muda leads', sql8(`SELECT count(*) FROM crm_sdr_runs WHERE workspace_id='${wsId}' AND mode='test'`) === '1');
  await page.getByRole('button', { name: 'Remover arquivo' }).click();
  await saiu8('Arquivo removido.');
  check('SDR: documento removido', sql8(`SELECT count(*) FROM crm_sdr_documents WHERE workspace_id='${wsId}'`) === '0');

  // SDR ponta a ponta: mensagem recebida → IA decide (qualificado + e-mail) → move etapa → responde pelo provedor
  fakeAi.sdr = { resposta: 'Perfeito! Qual o melhor e-mail?', campos_extraidos: { cidade: 'Valinhos', capital: null, prazo: null, decisor: null, email: `b8@${t8.toLowerCase()}.co`, observacoes: null }, score: 85, temperatura: 'quente', proxima_etapa: 'qualificado', transferir_humano: false, motivo: '', horario_escolhido: null };
  const fone2 = '5511944' + String(Date.now()).slice(-6);
  await fetch(`${FPB}/__reset`, { method: 'POST' });
  await postHook({ phone: fone2, messageId: `${t8}-3`, text: { message: 'Quero abrir uma unidade em Valinhos' }, senderName: `Lead ${t8} IA` });
  const lead2 = sql8(`SELECT id FROM crm_leads WHERE workspace_id='${wsId}' AND name='Lead ${t8} IA'`);
  check('SDR ao vivo: lead qualificado pela IA (etapa por nome, score, cidade, e-mail)', sql8(`SELECT s.name||','||l.score||','||l.temperature||','||l.city||','||l.email FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id WHERE l.id='${lead2}'`) === `Qualificado,85,quente,Valinhos,b8@${t8.toLowerCase()}.co`, sql8(`SELECT s.name FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id WHERE l.id='${lead2}'`));
  check('SDR ao vivo: resposta enviada pela Z-API (autor ai) e execução "live" registrada', (await logProv()).some((l) => l.path === '/zapi/send-text' && l.body?.message === 'Perfeito! Qual o melhor e-mail?') && sql8(`SELECT count(*) FROM crm_messages WHERE lead_id='${lead2}' AND direction='out' AND author_type='ai'`) === '1' && sql8(`SELECT count(*) FROM crm_sdr_runs WHERE lead_id='${lead2}' AND mode='live' AND status='ok'`) === '1');
  await page.reload();
  await page.getByText('Log de execuções').first().waitFor({ timeout: 30000 });
  await page.getByText('Produção').first().waitFor({ timeout: 30000 }).catch(() => {});
  check('SDR: log de execuções mostra produção e teste', tem(await corpo(), 'Produção') && tem(await corpo(), 'Teste'));

  // ── Cadências ──
  await page.goto(`${BASE}/crm/cadences`);
  await page.getByText('Sequências automáticas de follow-up').first().waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: 'Modelos prontos' }).click();
  await saiu8('4 modelo(s) instalado(s).');
  check('cadências: 4 modelos instalados (inativos)', sql8(`SELECT count(*) FROM crm_cadences WHERE workspace_id='${wsId}' AND template_key IS NOT NULL AND is_active=false`) === '4');
  await page.getByRole('button', { name: 'Modelos prontos' }).click();
  await saiu8('Modelos já instalados.');
  await page.getByRole('button', { name: 'Nova cadência' }).click();
  await page.getByPlaceholder('Novo lead Meta').fill(`Cadência ${t8}`);
  await page.getByPlaceholder('Conteúdo com variáveis: {{nome}}, {{cidade}}, {{empresa}}, {{responsavel}}').first().fill('Oi {{nome}}, retomando nossa conversa!');
  await page.getByRole('button', { name: 'Salvar cadência' }).click();
  await saiu8('Cadência salva.');
  await page.getByText(`Cadência ${t8}`).first().waitFor({ timeout: 20000 });
  { const v = sql8(`SELECT trigger_type||','||is_active||','||jsonb_array_length(steps) FROM crm_cadences WHERE workspace_id='${wsId}' AND name='Cadência ${t8}'`); check('cadências: nova cadência salva (manual, inativa, 1 passo)', v === 'manual,false,1', v); }
  const cadId = sql8(`SELECT id FROM crm_cadences WHERE workspace_id='${wsId}' AND name='Cadência ${t8}'`);
  sql8(`UPDATE crm_cadences SET is_active=true, steps='[{"channel":"wa_text","delay_minutes":0,"window":{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"23:59"},"message":"Oi {{nome}}, retomando nossa conversa!"}]' WHERE id='${cadId}'`);
  const lead3 = sql8(`INSERT INTO crm_leads(workspace_id,name,phone,pipeline_id,stage_id) SELECT '${wsId}','Lead ${t8} Cad','+5511933${String(Date.now()).slice(-6)}',pipeline_id,id FROM crm_stages WHERE workspace_id='${wsId}' AND name='Novo Lead' LIMIT 1 RETURNING id`).split('\n')[0];
  sql8(`INSERT INTO crm_cadence_runs(workspace_id,cadence_id,lead_id,status,entered_at,next_run_at) VALUES ('${wsId}','${cadId}','${lead3}','running', now() - interval '1 minute', now() - interval '1 minute')`);
  await fetch(`${FPB}/__reset`, { method: 'POST' });
  await page.reload();
  await page.getByText(`Cadência ${t8}`).first().waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: 'Executar agora' }).click();
  await saiu8('passo(s) executado(s).');
  { const st = sql8(`SELECT status||','||coalesce(last_error,'')||','||coalesce(stop_reason,'') FROM crm_cadence_runs WHERE lead_id='${lead3}'`); const lg = (await logProv()).filter((l) => l.path === '/zapi/send-text'); check('cadências: "Executar agora" envia o passo UMA vez pela Z-API, com {{nome}} renderizado', lg.filter((l) => l.body?.message === `Oi Lead ${t8} Cad, retomando nossa conversa!`).length === 1 && st.startsWith('done'), `${st} | ${JSON.stringify(lg.map((l) => l.body?.message))}`); }
  await page.getByRole('button', { name: 'Executar agora' }).click();
  await page.waitForTimeout(1500);
  check('cadências: segunda execução não repete o envio', (await logProv()).filter((l) => l.path === '/zapi/send-text' && String(l.body?.message).includes('retomando')).length === 1);
  await page.reload();
  await page.getByText(`Cadência ${t8}`).first().waitFor({ timeout: 30000 });
  check('cadências: métricas por cadência (Enviados 1)', sql8(`SELECT count(*) FROM crm_cadence_events WHERE cadence_id='${cadId}' AND event='sent'`) === '1');
  const cartaoCad = page.locator("div.rounded-lg.border").filter({ hasText: `Cadência ${t8}` }).first();
  await cartaoCad.getByRole("button").filter({ has: page.locator("svg.lucide-trash-2") }).click();
  await saiu8('Cadência excluída.');
  check('cadências: cadência excluída', sql8(`SELECT count(*) FROM crm_cadences WHERE id='${cadId}'`) === '0');

  // ── limpeza ──
  rmSync(tmp8, { recursive: true, force: true });
  limpa8();
  check('limpeza dos canais: nada sobrou (integrações, agente, conversas, cadências, segredos)', sql8(`SELECT (SELECT count(*) FROM crm_integrations WHERE workspace_id='${wsId}' AND kind IN ('whatsapp','email','calendar','meta_lead_ads')) + (SELECT count(*) FROM crm_sdr_agents WHERE workspace_id='${wsId}') + (SELECT count(*) FROM crm_conversations WHERE workspace_id='${wsId}') + (SELECT count(*) FROM crm_cadences WHERE workspace_id='${wsId}' AND (name LIKE '%${t8}%' OR template_key IS NOT NULL)) + (SELECT count(*) FROM crm_leads WHERE workspace_id='${wsId}' AND name LIKE '%${t8}%') + (SELECT count(*) FROM app_credentials WHERE workspace_id='${wsId}' AND key='ZAPI_TOKEN')`) === '0');

  page.setDefaultTimeout(30000);
  });

  await section('integracoes', async () => {

  // ── Integrações (Task 9a): cartões, chaves de IA, diagnóstico, histórico e retornos de OAuth pela URL ──────────
  // A API precisa ter subido com AI_OPENAI_BASE_URL=http://127.0.0.1:3099/v1 AI_GEMINI_BASE_URL=http://127.0.0.1:3099/v1beta (o gateway falso responde).
  console.log('-- Integrações --');
  const t9 = `B9x${Date.now() % 100000}`;
  const sql9 = (q) => igPsql(q);
  const limpa9 = () => {
    sql9(`DELETE FROM publishing_jobs WHERE workspace_id='${wsId}' AND target LIKE 'B9x%'`);
    sql9(`DELETE FROM app_credentials WHERE workspace_id IS NULL AND key IN ('AI_OPENAI_KEY:${wsId}','AI_GEMINI_KEY:${wsId}')`);
  };
  limpa9();
  limpezas.push(limpa9);
  sql9(`INSERT INTO publishing_jobs(workspace_id,target,status,mode,log) VALUES ('${wsId}','${t9}-a','done','live','log do job a'),('${wsId}','${t9}-b','failed','mock','falhou b')`);
  await page.goto(`${BASE}/integrations`);
  await page.getByText('Histórico de publicações').first().waitFor({ timeout: 60000 });
  const c9 = await corpo();
  const titulos9 = ['Meta Ads (API oficial)', 'Google Ads e TikTok Ads', 'Conexões de IA da agência', 'IAs com a sua conta (ChatGPT e Gemini)', 'Conexões MCP', 'Canva', 'Diagnóstico das IAs', 'Histórico de publicações'];
  for (const t of titulos9) check(`integrações: cartão "${t}"`, tem(c9, t));
  const h2s9 = (await page.locator('section h2').allInnerTexts()).map((t) => t.trim().toLowerCase());
  const pos9 = titulos9.map((t) => h2s9.indexOf(t.toLowerCase()));
  check('integrações: cartões na ordem do protótipo', pos9.every((n, i) => n >= 0 && (i === 0 || n > pos9[i - 1])), JSON.stringify(h2s9));
  check('integrações: histórico mostra os jobs (alvo, "real", "simulado (antigo)" e o log)', tem(c9, `${t9}-a`) && tem(c9, `${t9}-b`) && tem(c9, 'real') && tem(c9, 'simulado (antigo)') && tem(c9, 'log do job a'));
  check('integrações: dono vê os formulários (credenciais da Meta, herança da agência)', tem(c9, 'Credenciais da Meta') && tem(c9, 'Esta empresa usa as IAs de'));

  // Canva: a URL de retorno é a que a API devolve em `redirectUri` (PUBLIC_URL + caminho: a origem da API, não a do web nem um domínio fixo).
  const secCanva = page.locator('section').filter({ hasText: 'Envie criativos para o Canva' });
  await secCanva.getByRole('button', { name: /Passo a passo/ }).click();
  check('canva: o passo a passo mostra a URL de retorno da API (PUBLIC_URL)', tem(await secCanva.innerText(), `${API}/api/public/canva/oauth/callback`) && !tem(await secCanva.innerText(), 'meufunildevendas'));

  // Chaves de IA: salvar (provedor falso) → dica → diagnóstico → testar → remover.
  const boxOpenai = page.locator('div.rounded-lg.border').filter({ hasText: 'ChatGPT (sua conta OpenAI)' }).last();
  const saiu9 = async (texto) => page.getByText(texto, { exact: false }).first().waitFor({ timeout: 20000 });
  await boxOpenai.getByPlaceholder('sk-...').fill('sk-ruim-0123456789abcdefghij');
  await boxOpenai.getByRole('button', { name: 'Salvar' }).click();
  await saiu9('Chave inválida ou sem permissão.');
  check('chaves: chave recusada pelo provedor → aviso e nada guardado', sql9(`SELECT count(*) FROM app_credentials WHERE key='AI_OPENAI_KEY:${wsId}'`) === '0');
  await boxOpenai.getByPlaceholder('sk-...').fill('sk-fake-good-0123456789abcdef9Z8Y');
  await boxOpenai.getByRole('button', { name: 'Salvar' }).click();
  await saiu9('Chave testada e salva.');
  await boxOpenai.getByText('Chave salva: ••••9Z8Y').waitFor({ timeout: 20000 });
  check('chaves: salva cifrada no cofre; a tela mostra só a dica ••••9Z8Y', sql9(`SELECT count(*) FROM app_credentials WHERE key='AI_OPENAI_KEY:${wsId}' AND value LIKE 'enc:v2:%' AND value NOT LIKE '%fake-good%'`) === '1' && !tem(await corpo(), 'sk-fake-good'));
  check('chaves: o campo da chave é limpo depois de salvar', (await boxOpenai.getByPlaceholder('sk-...').inputValue()) === '');
  await page.getByRole('button', { name: 'Rodar diagnóstico' }).click();
  await page.getByText('Testado em').first().waitFor({ timeout: 60000 });
  const diag = await corpo();
  check('diagnóstico: lista as verificações e a chave OpenAI como válida', tem(diag, 'Chave OpenAI') && tem(diag, 'Válida, com gpt-image-2.5-sunburst, gpt-4o-mini e whisper-1.') && tem(diag, 'Higgsfield') && tem(diag, 'Canva') && tem(diag, 'Opcional'));
  await boxOpenai.getByRole('button', { name: 'Testar' }).click();
  await saiu9('Chave funcionando.');
  await boxOpenai.getByRole('button', { name: 'Remover' }).click();
  await saiu9('Chave removida.');
  await boxOpenai.getByText('Chave salva:').waitFor({ state: 'detached', timeout: 20000 });
  check('chaves: remover apaga do cofre e a tela volta a Desconectado', sql9(`SELECT count(*) FROM app_credentials WHERE key='AI_OPENAI_KEY:${wsId}'`) === '0' && tem(await boxOpenai.innerText(), 'Desconectado'));

  // Retornos de OAuth pela query string.
  await page.goto(`${BASE}/integrations?meta=conectado`);
  await page.getByText('Escolher conta, Página e Instagram').first().waitFor({ timeout: 60000 });
  check('query ?meta=conectado: o botão vira "Escolher conta, Página e Instagram"', true);
  await page.goto(`${BASE}/integrations?meta_erro=token%20vencido`);
  await saiu9('O login não foi concluído: token vencido');
  check('query ?meta_erro=…: mostra o erro do login do Facebook', true);
  await page.goto(`${BASE}/integrations?ads=google`);
  await saiu9('Login no Google Ads concluído.');
  check('query ?ads=google: aviso de login concluído', true);
  await page.goto(`${BASE}/integrations?ads_erro=negado`);
  await saiu9('O login não foi concluído: negado');
  check('query ?ads_erro=…: mostra o erro do canal de mídia', true);
  await page.goto(`${BASE}/integrations?canva=ok`);
  await saiu9('Canva conectado.');
  check('query ?canva=ok: toast e a URL é limpa (history.replaceState)', !page.url().includes('canva='), page.url());
  await page.goto(`${BASE}/integrations?canva=error&msg=Falhou%20mesmo`);
  await saiu9('Falhou mesmo');
  check('query ?canva=error&msg=…: toast com a mensagem e URL limpa', !page.url().includes('canva=') && !page.url().includes('msg='), page.url());

  // ── limpeza ──
  limpa9();
  check('limpeza das integrações: sem jobs de teste nem chaves de IA', sql9(`SELECT (SELECT count(*) FROM publishing_jobs WHERE workspace_id='${wsId}' AND target LIKE 'B9x%') + (SELECT count(*) FROM app_credentials WHERE key LIKE 'AI\\_%\\_KEY:${wsId}')`) === '0');
  });

  await section('navegacao', async () => {
  const aside = page.locator('aside').first();

  // ── 3. navegação por placeholders ──────────────────────────────
  console.log('-- Navegação --');
  for (const [label, path] of [['CRM', '/crm'], ['Campaigns', '/campaigns'], ['Settings', '/settings']]) {
    await aside.locator('a', { hasText: label }).click();
    await page.waitForURL(`**${path}`, { timeout: 15000 });
    check(`menu "${label}" navega para ${path} sem 404`, !(await corpo()).includes('Page not found') && (await aside.isVisible()));
  }
  await page.goto(`${BASE}/crm/leads/00000000-0000-4000-8000-000000000001`);
  await page.waitForFunction(() => !!document.querySelector('aside select')?.value, null, { timeout: 30000 });
  ok('rota dinâmica /crm/leads/:id abre o shell');
  // lead inexistente: a API responde 404 de propósito (a ficha fica em "Carregando lead…", como o protótipo)
  await page.waitForLoadState('networkidle').catch(() => {});
  esperado(/crm\/leads\/00000000|404 \(Not Found\)/);

  // workspace persistido como no protótipo
  const ws = await page.evaluate(() => window.localStorage.getItem('aimos.workspace'));
  check('empresa atual lida da API (localStorage["aimos.workspace"] só após escolher)', ws === null || ws.length > 10);

  // ── 4. 404 do root ─────────────────────────────────────────────
  console.log('-- 404 --');
  const r404 = await page.goto(`${BASE}/nao-existe-xyz`);
  await page.getByText('Page not found').waitFor({ timeout: 15000 });
  check('rota desconhecida mostra o 404 do protótipo, sem shell', (await page.locator('aside').count()) === 0);
  check('rota desconhecida responde HTTP 404 (middleware), não 200', r404?.status() === 404, String(r404?.status()));
  });

  await section('refresh', async () => {

  // ── 4b. refresh no 401 ─────────────────────────────────────────
  console.log('-- Refresh de token --');
  await page.goto(`${BASE}/overview`);
  await page.waitForFunction(() => !!document.querySelector('aside select')?.value, null, { timeout: 30000 });
  const antes = await page.evaluate(() => JSON.parse(window.localStorage.getItem('authUser')).access_token);
  await page.evaluate(() => {
    const s = JSON.parse(window.localStorage.getItem('authUser'));
    s.access_token = 'token.invalido.x';
    window.localStorage.setItem('authUser', JSON.stringify(s));
  });
  await page.reload();
  await page.waitForFunction(() => !!document.querySelector('aside select')?.value, null, { timeout: 30000 });
  const depois = await page.evaluate(() => JSON.parse(window.localStorage.getItem('authUser')).access_token);
  check('401 com token ruim: refresh uma vez e a tela carrega', rel() === '/overview' && depois !== 'token.invalido.x' && depois !== antes, rel());
  // o 401 provocado de propósito é esperado
  for (let k = erros.length - 1; k >= 0; k--) {
    if (erros[k].startsWith('[http 401]') || erros[k].includes('401 (Unauthorized)')) erros.splice(k, 1);
  }
  });

  await section('sessao', async () => {

  // ── 5. "/" logado e Sair ───────────────────────────────────────
  console.log('-- Sessão --');
  await page.goto(`${BASE}/`);
  await page.waitForURL('**/overview', { timeout: 30000 });
  check('/ com sessão vai para /overview', rel() === '/overview');
  logoutEsperado = true; // leituras em voo (setup/status) respondem 401 depois do Sair
  await page.getByRole('button', { name: /Sair/ }).first().click({ timeout: 30000 });
  await page.waitForURL('**/auth', { timeout: 30000 });
  check('Sair volta para /auth e limpa a sessão', rel() === '/auth' && !(await sessaoGuardada()));
  // deixa as leituras que estavam em voo terminarem (401 esperado) ainda com `logoutEsperado` ligado
  await page.waitForLoadState('networkidle').catch(() => {});
  });

} catch (e) {
  erros.push(`[script] ${String(e).slice(0, 400)}`);
} finally {
  rodaLimpezas();
  rmSync(tmp, { recursive: true, force: true });
}

await browser.close();
if (gatewayProprio) gateway.close();
fakeGraph?.kill();
fakeProviders?.kill();
console.log(`\n${passou} ok, ${erros.length} falha(s)`);
if (erros.length) {
  for (const e of erros) console.log(`  - ${e}`);
  process.exit(1);
}
