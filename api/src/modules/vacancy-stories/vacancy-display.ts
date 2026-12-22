import type { Prisma } from '@prisma/client';
import { addDays } from '../../common/time/dates';
import { PUBLISH_BLOCKED_MSG } from '../instagram/ig-types';
import { CLT_SKIP, cltCityLabel, cltRole, cltSalary } from './vacancy-clt';
import { CLT_CLOSED_REASON, dayMonth as dayMonthOf, DONT_POST_REASON, MAX_REDOS, PUBLISH_BLOCKED_WAIT, VACANCY_CLOSED_REASON, WAIT_CAP } from './vacancy-reasons';
import { approveUntil, PUBLISH_SLACK_MS, spDay, windowStartOn } from './vacancy-slots';
import { sourceOf, timingOf } from './vacancy-sources';
import { cleanEstablishment, cleanFunction, formatMoney, formatWhen, hourLabel, isTestText, shortDay, spParts, vacancyFields } from './vacancy-text';
import { SKIP } from './vacancy-triage';
import type { AttemptLog, FieldCheck, FieldKey, FreelaFixedJob, FreelaVacancy, SettingsRow, StoryRow } from './vacancy-types';
import { FIELD_LABELS } from './vacancy-verify';

/** Prazo de aprovação (mora em `vacancy-slots`: a expiração e a geração também usam). */
export { approveUntil };

/**
 * Situação de cada story de vaga na tela (UI §4), calculada da linha (`vacancy_stories`) e, depois da entrega, do post (`ig_posts`):
 * depois de `handed_off` quem manda é o status do post (design §6.9). Funções puras — a lista, o detalhe e as ações usam as mesmas.
 */

export type Display =
  | 'queued'
  | 'generating'
  | 'waiting_window'
  | 'waiting_cap'
  | 'paused'
  | 'paused_ready'
  | 'to_approve'
  | 'ready'
  | 'live'
  | 'was_live'
  | 'skipped'
  | 'cancelled'
  | 'failed';

/** O que a tela lê do post de vaga. */
export type StoryPost = Pick<
  Prisma.ig_postsGetPayload<object>,
  'id' | 'status' | 'scheduled_at' | 'published_at' | 'last_error' | 'rejection_reason' | 'ig_permalink' | 'media' | 'creative_brief' | 'ai_generation_log'
>;

/**
 * B3 — por que um story espera (o diálogo do "Postar agora" muda): `cap` = máximo do dia; `instagram` = limite de publicações da Meta;
 * `window` = fora do horário para postar; `spacing` = empurrado pelos 15 min entre stories com a janela aberta.
 */
export type WaitKind = 'cap' | 'instagram' | 'window' | 'spacing';
/** B1 — de que jeito a versão de reserva foi feita: `photo` = textos do sistema sobre uma foto; `plain` = sobre as cores da arte. */
export type FallbackKind = 'photo' | 'plain';

export type DisplayResult = {
  display: Display;
  label: string;
  support: string | null;
  reason: string | null;
  approve_until: Date | null;
  wait_kind: WaitKind | null;
};
/**
 * O que a tela precisa saber da empresa agora: `capFull` = o limite de hoje está cheio (ausente = cheio); `igFull` = sem espaço no
 * limite de publicações da Meta.
 */
export type DisplayContext = {
  capFull?: boolean;
  igFull?: boolean;
  publishBlocked?: boolean;
  quota?: number;
  /** Vagas fixas: o limite de hoje DELAS está cheio (ausente = cheio). */
  cltCapFull?: boolean;
  /** Vagas fixas: a página pública da vaga fixa (`FREELA_FIXED_JOB_PAGE_URL`); null = sem o link "Abrir a vaga fixa no site". */
  cltPage?: (id: string) => string | null;
};

export type StoryCan = { approve: boolean; dont_post: boolean; post_now: boolean; create_anyway: boolean; redo: boolean; retry: boolean };

export type StoryView = {
  id: string;
  external_id: string;
  status: string;
  display: Display;
  label: string;
  support: string | null;
  reason: string | null;
  funcao: string;
  estabelecimento: string | null;
  /** Nome da empresa como veio da vitrine (o diálogo "Essa vaga parece de teste ({nome})"). */
  contractor_name: string | null;
  valor: string | null;
  quando: string;
  cidade: string | null;
  starts_at: Date;
  approve_until: Date | null;
  scheduled_at: Date | null;
  published_at: Date | null;
  permalink: string | null;
  thumb_url: string | null;
  media_url: string | null;
  attempts: number;
  used_fallback: boolean;
  redo_count: number;
  ig_post_id: string | null;
  is_test: boolean;
  /** Página pública da vaga no site do Freela; vaga fixa sem a página no ar = null. */
  freela_url: string | null;
  /** Vagas fixas (25/11/2026): o tipo da linha e, na CLT, o "divulgar até" (diária: null). */
  kind: 'diaria' | 'clt';
  promote_until: Date | null;
  /** §2.5 (24/11/2026): o link que o QR da arte abre; null = arte sem QR. */
  qr_url: string | null;
  /** R29: a mídia veio de "Enviar minha própria" — ninguém conferiu a arte. */
  own_art: boolean;
  /** A3: a reserva saiu, mas a leitura achou na arte texto que não devia estar lá (R22/T9) — os textos achados; senão `null`. */
  check_alert: string[] | null;
  /** R40/M3: a reserva saiu, mas a leitura não conseguiu ler a arte (T9) — a tela nunca diz "✓ Conferido" nesse caso. */
  check_unread: boolean;
  /** B1: versão de reserva com foto ou sem foto; `null` = arte da IA aprovada (ou arte própria, ou ainda sem arte). */
  fallback_kind: FallbackKind | null;
  /** B3: por que espera (só em `waiting_window`/`waiting_cap`). */
  wait_kind: WaitKind | null;
  can: StoryCan;
};

/** `own_art`: a mídia foi trocada por "Enviar minha própria" (R29) — ninguém conferiu, então `checks` vem vazio. */
export type StoryDetail = StoryView & { checks: FieldCheck[]; attempts_log: AttemptLog[]; alt: string };

/** Página pública da vaga no Freela. */
export const FREELA_VACANCY_URL = 'https://www.freelaservicos.com.br/vagas/';
const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
const AI_TRIES = 3;

const LABEL = {
  queued: 'Na fila para criar a arte',
  generating: 'Criando a arte',
  waiting_window: 'Esperando o horário',
  waiting_cap: 'Esperando a vez',
  paused: 'Esperando o Instagram voltar',
  paused_ready: 'Pronto, esperando o Instagram voltar',
  to_approve: 'Esperando sua aprovação',
  ready_no_time: 'Pronto para ir ao ar',
  was_live: 'Ficou 24 h no ar',
  skipped: 'Não virou story',
  cancelled: 'Não foi ao ar',
  failed: 'Não conseguimos criar o story',
};

/** Linha antes da entrega: "Não postar" cancela a própria linha. */
export const ROW_QUEUED = ['new', 'waiting', 'generating'];
/** Post entregue e ainda não publicado: "Não postar" e "Refazer a arte" valem. */
export const POST_UNPUBLISHED = ['pending_approval', 'approved', 'ready', 'scheduled'];
/** Linhas que "Criar story mesmo assim" traz de volta (e a entregue cujo post foi cancelado). */
const ROW_REVIVABLE = ['skipped', 'cancelled', 'expired'];
/** Motivos que "Criar story mesmo assim" não desfaz (R30): a vaga continua sem como virar story. */
const NO_REVIVE = [VACANCY_CLOSED_REASON, SKIP.noValue, SKIP.noCity, CLT_CLOSED_REASON, CLT_SKIP.noSalary];
const LATER = ['approved', 'ready', 'scheduled'];

// ------------------------------------------------------------------ horários (Brasília)

const two = (n: number) => String(n).padStart(2, '0');
const hourOf = (d: Date) => hourLabel(spParts(d.toISOString()).minutes);
const dayMonth = (d: Date) => {
  const p = spParts(d.toISOString());
  return `${two(p.day)}/${two(p.month)}`;
};
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** "às 8h" (hoje) · "amanhã às 8h" · "dia 31/10 às 8h" — para "Vai ao ar …". */
export function atLabel(d: Date, now: Date): string {
  const day = spDay(d);
  if (day === spDay(now)) return `às ${hourOf(d)}`;
  if (day === addDays(spDay(now), 1)) return `amanhã às ${hourOf(d)}`;
  return `dia ${dayMonth(d)} às ${hourOf(d)}`;
}

/** "16h" (hoje) · "amanhã às 16h" · "dia 31/10 às 16h" — para "Aprove até …" e "No ar até …". */
export function untilLabel(d: Date, now: Date): string {
  return spDay(d) === spDay(now) ? hourOf(d) : atLabel(d, now);
}

const inWindow = (now: Date, s: Pick<SettingsRow, 'window_start' | 'window_end'>) => {
  const m = spParts(now.toISOString()).minutes;
  return m >= minutesOf(s.window_start) && m < minutesOf(s.window_end);
};

/** B4: "O máximo de hoje (10) já está preenchido. Vai ao ar amanhã às 8h, …" — calculado na hora (pode dizer "amanhã"). */
function capSupport(cap: number, at: Date, now: Date): string {
  return `O máximo de hoje (${cap}) já está preenchido. Vai ao ar ${atLabel(at, now)}, se ainda der tempo de divulgar.`;
}

/** Vagas fixas (UI §4.4): "Hoje já foram 2 vagas fixas (o máximo por dia). Vai ao ar amanhã às 8h, se o prazo para divulgar ainda não tiver terminado." */
function cltCapSupport(cap: number, at: Date, now: Date): string {
  const done = cap === 1 ? 'Hoje já foi 1 vaga fixa' : `Hoje já foram ${cap} vagas fixas`;
  return `${done} (o máximo por dia). Vai ao ar ${atLabel(at, now)}, se o prazo para divulgar ainda não tiver terminado.`;
}

/** Vagas fixas sem limite por dia: só geram com sobra no limite da Meta (as diárias têm prazo de horas e vão antes). */
const CLT_IG_ROOM_WAIT = 'Esperando espaço no limite de publicações do Instagram: as diárias vão antes. Tentamos de novo sozinhos.';

/** B4: espera pelo limite de publicações da Meta (não pelo limite do dia). */
function igSupport(at: Date, now: Date, quota = 25): string {
  return `A conta está perto do limite do Instagram (${quota} publicações em 24 h, somando os posts normais). Vai ao ar ${atLabel(at, now)}.`;
}

const noPeriod = (s: string) => s.trim().replace(/[.\s]+$/, '');
const asLog = (v: unknown): AttemptLog[] => (Array.isArray(v) ? (v as AttemptLog[]) : []);
const aiAttempts = (log: unknown) => asLog(log).filter((a) => a?.kind === 'ai').length;

// ------------------------------------------------------------------ situação

/**
 * Situação, rótulo, apoio e motivo de um story (UI §4). Antes da entrega pela linha; depois, pelo post. Post agendado: hoje e com a
 * janela aberta → pronto; fora da janela → esperando o horário; empurrado para outro dia com a janela aberta → esperando a vez (se
 * o limite de hoje está cheio, ou se a conta está sem espaço no limite da Meta; senão o horário). "Tentativa {n} de 3" = o contador
 * ao vivo do gerador (`mismatch_attempts` + 1, máx. 3 — R28).
 */
export function displayOf(row: StoryRow, post: StoryPost | null, s: SettingsRow, now: Date, ctx: DisplayContext = {}): DisplayResult {
  const out = (display: Display, label: string, support: string | null = null, reason: string | null = null, approve_until: Date | null = null, wait_kind: WaitKind | null = null) =>
    ({ display, label, support, reason, approve_until, wait_kind }) as DisplayResult;
  // Porta por fonte: limite, antecedência e textos da diária ou da vaga fixa (CLT: limite próprio, antecedência 0).
  const src = sourceOf(row.source);
  const clt = src.id === 'freela_clt';
  // Sem limite: a linha que ainda esperava a vez volta para a fila na próxima rodada do job.
  const cap = src.cap(s);
  const capText = (at: Date) => (cap === null ? (clt ? CLT_IG_ROOM_WAIT : 'O máximo por dia foi retirado: volta para a fila em até 10 minutos.') : clt ? cltCapSupport(cap, at, now) : capSupport(cap, at, now));
  const capFull = cap === null ? false : clt ? ctx.cltCapFull : ctx.capFull;
  const paused = (display: 'paused' | 'paused_ready', support: string) => out(display, LABEL[display], support);
  // P7: parado pelo bloqueio de publicação (só enquanto ele está aberto; depois volta à situação normal).
  if (ctx.publishBlocked && ROW_QUEUED.includes(row.status) && row.status !== 'generating' && row.wait_reason === PUBLISH_BLOCKED_WAIT) {
    return paused('paused', 'A arte é criada quando a Meta voltar a aceitar publicações. Se a vaga começar antes, ela fica de fora.');
  }
  switch (row.status) {
    case 'new':
      return out('queued', LABEL.queued, row.wait_reason);
    case 'waiting': {
      if (row.wait_reason !== WAIT_CAP) return out('queued', LABEL.queued, row.wait_reason);
      const at = row.not_before ?? windowStartOn(addDays(spDay(now), 1), s.window_start);
      return out('waiting_cap', LABEL.waiting_cap, capText(at), null, null, 'cap');
    }
    case 'generating':
      return out('generating', LABEL.generating, `Tentativa ${Math.min(AI_TRIES, row.mismatch_attempts + 1)} de ${AI_TRIES}`);
    case 'skipped':
      return out('skipped', LABEL.skipped, null, row.skip_reason);
    case 'expired':
    case 'cancelled':
      return out('cancelled', LABEL.cancelled, null, row.skip_reason);
    case 'failed':
      return out('failed', LABEL.failed, null, row.skip_reason);
  }
  // Entregue: o post manda. Sem post (apagado no editor) = não foi ao ar.
  if (!post) return out('cancelled', LABEL.cancelled, null, row.skip_reason);
  switch (post.status) {
    case 'pending_approval': {
      const until = approveUntil(row.starts_at, timingOf(src, s));
      if (ctx.publishBlocked) return out('to_approve', LABEL.to_approve, 'Pode aprovar: ele espera o Instagram voltar para ir ao ar.', null, until);
      if (clt) return out('to_approve', LABEL.to_approve, `Aprove até ${untilLabel(until, now)}. Depois disso o prazo para divulgar termina.`, null, until);
      return out('to_approve', LABEL.to_approve, `Aprove até ${untilLabel(until, now)}. Depois disso não dá tempo de divulgar.`, null, until);
    }
    case 'published': {
      const end = new Date((post.published_at ?? now).getTime() + DAY_MS);
      return end.getTime() > now.getTime() ? out('live', `No ar até ${untilLabel(end, now)}`) : out('was_live', LABEL.was_live);
    }
    case 'cancelled':
      return out('cancelled', LABEL.cancelled, null, row.skip_reason ?? (post.rejection_reason ? DONT_POST_REASON : post.last_error));
    case 'failed':
      return out('failed', LABEL.failed, null, post.last_error ? `O Instagram recusou a publicação: ${noPeriod(post.last_error)}.` : 'O Instagram recusou a publicação.');
  }
  if (ctx.publishBlocked && LATER.includes(post.status) && post.last_error === PUBLISH_BLOCKED_MSG) {
    const deadline = new Date(row.starts_at.getTime() - src.lead(s) * MIN - PUBLISH_SLACK_MS);
    return paused('paused_ready', `Vai ao ar quando a Meta voltar a aceitar publicações, se ainda der tempo: até ${untilLabel(deadline, now)}.`);
  }
  const at = post.scheduled_at;
  if (LATER.includes(post.status) && at && at.getTime() > now.getTime()) {
    const otherDay = spDay(at) !== spDay(now);
    const open = inWindow(now, s);
    if (otherDay && open && capFull !== false) return out('waiting_cap', LABEL.waiting_cap, capText(at), null, null, 'cap');
    if (otherDay && open && ctx.igFull) return out('waiting_cap', LABEL.waiting_cap, igSupport(at, now, ctx.quota), null, null, 'instagram');
    // Janela aberta e mesmo assim outro dia: foram os 15 min entre stories que empurraram.
    if (otherDay || !open) return out('waiting_window', LABEL.waiting_window, `Vai ao ar ${atLabel(at, now)}`, null, null, open ? 'spacing' : 'window');
  }
  // Pronto (também `publishing`); sem horário (Instagram desconectado, token vencido) o apoio diz por quê.
  return at ? out('ready', `Pronto, vai ao ar ${atLabel(at, now)}`) : out('ready', LABEL.ready_no_time, post.last_error);
}

/** Botões de cada situação (UI §4). Postar agora, criar mesmo assim, refazer e tentar de novo exigem a função ligada. */
export function canOf(row: StoryRow, post: StoryPost | null, d: Display, s: SettingsRow, now: Date, ctx: DisplayContext = {}): StoryCan {
  const src = sourceOf(row.source);
  const on = src.on(s);
  const unpublished = row.status === 'handed_off' && !!post && POST_UNPUBLISHED.includes(post.status);
  return {
    // A4: só até o prazo de aprovação; depois dele a expiração cancela o story (na próxima rodada do job).
    approve: d === 'to_approve' && now.getTime() < approveUntil(row.starts_at, timingOf(src, s)).getTime(),
    dont_post: ROW_QUEUED.includes(row.status) ? row.status !== 'generating' : unpublished,
    // P7: com a publicação bloqueada, "Postar agora" chamaria a Meta, falharia e reabriria o bloqueio: some.
    post_now: on && !ctx.publishBlocked && (d === 'waiting_window' || d === 'waiting_cap'),
    // R30: some se a vaga não tem como virar story (fechada, sem valor, sem cidade, ou já dentro da antecedência + 15 min de folga).
    create_anyway:
      on && (d === 'skipped' || d === 'cancelled') && canRevive(row, post) && !NO_REVIVE.includes(row.skip_reason ?? '') &&
      row.starts_at.getTime() - src.lead(s) * MIN - PUBLISH_SLACK_MS > now.getTime(),
    redo: on && unpublished && row.redo_count < MAX_REDOS,
    retry: on && (row.status === 'failed' || (row.status === 'handed_off' && post?.status === 'failed')),
  };
}

/** Linha que "Criar story mesmo assim" pode trazer de volta: pulada, cancelada, expirada, ou entregue com o post cancelado/apagado. */
export function canRevive(row: StoryRow, post: StoryPost | null): boolean {
  if (ROW_REVIVABLE.includes(row.status)) return true;
  return row.status === 'handed_off' && (!post || post.status === 'cancelled');
}

// ------------------------------------------------------------------ visão (wire)

const snap = (row: StoryRow) => (row.snapshot ?? {}) as unknown as Partial<FreelaVacancy>;
const briefOf = (post: StoryPost | null) =>
  (post?.creative_brief as unknown as { vacancy?: { checked_fields?: string[]; used_fallback?: boolean; check_alert?: unknown; check_unread?: unknown } } | null)
    ?.vacancy;

/** B1: a última tentativa diz de que jeito a reserva saiu (a tentativa aceita é sempre a última). */
export function fallbackKindOf(attempts: unknown): FallbackKind | null {
  const kind = asLog(attempts).at(-1)?.kind;
  return kind === 'fallback_photo' ? 'photo' : kind === 'fallback_plain' ? 'plain' : null;
}

/**
 * A3: textos que a leitura achou na reserva entregue (`creative_brief.vacancy.check_alert`, gravado na entrega; posts entregues antes
 * do campo: os `forbidden` da última tentativa). Arte própria ou ainda sem arte: `null`.
 */
export function checkAlert(row: StoryRow, post: StoryPost | null): string[] | null {
  if (row.status !== 'handed_off' || !post || ownArt(post)) return null;
  const stored = briefOf(post)?.check_alert;
  const list = Array.isArray(stored)
    ? stored.filter((x): x is string => typeof x === 'string')
    : row.used_fallback && asLog(row.attempts_log).at(-1)?.ok === false
      ? (asLog(row.attempts_log).at(-1)?.forbidden ?? [])
      : [];
  return list.length ? list : null;
}

/**
 * R40/M3: a reserva entregue cuja leitura falhou (T9) — `creative_brief.vacancy.check_unread`, gravado na entrega; posts entregues antes
 * do campo: erro na última tentativa da reserva. Arte própria ou ainda sem arte: `false`.
 */
export function checkUnread(row: StoryRow, post: StoryPost | null): boolean {
  if (row.status !== 'handed_off' || !post || ownArt(post)) return false;
  const stored = briefOf(post)?.check_unread;
  if (typeof stored === 'boolean') return stored;
  return row.used_fallback && !!asLog(row.attempts_log).at(-1)?.error;
}

function whenOf(row: StoryRow): { day: string; horario: string } {
  const v = snap(row);
  const start = v.startTime ?? row.starts_at.toISOString();
  return { day: shortDay(start), horario: v.endTime ? formatWhen(start, v.endTime).horario : hourOf(row.starts_at) };
}

export function storyView(row: StoryRow, post: StoryPost | null, s: SettingsRow, now: Date, ctx: DisplayContext = {}): StoryView {
  const d = displayOf(row, post, s, now, ctx);
  const media = (Array.isArray(post?.media) ? (post!.media as unknown as { url?: string | null }[]) : [])[0]?.url ?? null;
  if (sourceOf(row.source).id === 'freela_clt') return cltStoryView(row, post, s, now, ctx, d, media);
  const v = snap(row);
  const when = whenOf(row);
  const city = (v.city ?? '').trim();
  return {
    id: row.id,
    external_id: row.external_id,
    status: row.status,
    display: d.display,
    label: d.label,
    support: d.support,
    reason: d.reason,
    funcao: cleanFunction(v.title ?? null, v.serviceType ?? null),
    estabelecimento: cleanEstablishment(v.contractorName ?? null),
    contractor_name: v.contractorName ?? null,
    valor: v.amountInCents ? formatMoney(v.amountInCents) : null,
    quando: `${when.day} · ${when.horario}`,
    cidade: city || null,
    starts_at: row.starts_at,
    approve_until: d.approve_until,
    scheduled_at: post?.scheduled_at ?? null,
    published_at: post?.published_at ?? null,
    permalink: post?.ig_permalink ?? null,
    thumb_url: media,
    media_url: media,
    attempts: aiAttempts(row.attempts_log),
    used_fallback: row.used_fallback,
    redo_count: row.redo_count,
    ig_post_id: row.ig_post_id,
    is_test: isTestText(v.contractorName) || isTestText(v.title),
    freela_url: `${FREELA_VACANCY_URL}${encodeURIComponent(row.external_id)}`,
    kind: 'diaria',
    promote_until: null,
    qr_url: ((post?.creative_brief as { vacancy?: { qr_url?: unknown } } | null)?.vacancy?.qr_url as string | undefined) ?? null,
    own_art: ownArt(post),
    check_alert: checkAlert(row, post),
    check_unread: checkUnread(row, post),
    fallback_kind: row.status === 'handed_off' && row.used_fallback && !ownArt(post) ? fallbackKindOf(row.attempts_log) : null,
    wait_kind: d.wait_kind,
    can: canOf(row, post, d.display, s, now, ctx),
  };
}

/**
 * Conferência campo a campo da arte entregue: os valores esperados da vaga e se cada um conferiu (`checked_fields` do post; na
 * reserva todo texto é do sistema, então todos conferem). O que a leitura viu (`read`) não é guardado — só as chaves erradas de cada
 * tentativa ficam em `attempts_log`. Antes da entrega, ou com a arte trocada por "Enviar minha própria" (R29): vazia.
 */
export function storyChecks(row: StoryRow, post: StoryPost | null): FieldCheck[] {
  if (sourceOf(row.source).id === 'freela_clt') return cltChecks(row, post);
  const v = snap(row);
  if (row.status !== 'handed_off' || !post || !v.startTime || !v.endTime || ownArt(post)) return [];
  const f = vacancyFields(v as FreelaVacancy);
  const brief = briefOf(post);
  const ok = new Set(brief?.checked_fields ?? []);
  const all = row.used_fallback || brief?.used_fallback === true;
  const expected: [FieldKey, string | null][] = [
    ['funcao', f.funcao],
    ['valor', f.valor],
    ['data', f.data],
    ['inicio', hourLabel(f.expected.startMin)],
    ['fim', hourLabel(f.expected.endMin)],
    ['cidade', f.cidade],
    ['estabelecimento', f.estabelecimento],
  ];
  return expected
    .filter(([key, e]) => key !== 'estabelecimento' || e != null)
    .map(([key, e]) => ({ key, label: FIELD_LABELS[key], ok: all || ok.has(key), read: null, expected: e }));
}

/** A mídia do post foi trocada por "Enviar minha própria" ou pela Biblioteca (último passo do `ai_generation_log` = `upload`|`library`): ninguém conferiu. */
export function ownArt(post: StoryPost | null): boolean {
  const log = Array.isArray(post?.ai_generation_log) ? (post!.ai_generation_log as unknown as { step?: unknown }[]) : [];
  const last = log[log.length - 1]?.step;
  return last === 'upload' || last === 'library';
}

export function storyDetail(row: StoryRow, post: StoryPost | null, s: SettingsRow, now: Date, ctx: DisplayContext = {}): StoryDetail {
  const view = storyView(row, post, s, now, ctx);
  if (view.kind === 'clt') {
    // UI §3.6: "Story de vaga fixa: Atendente, R$ 1.874,32 por mês, São Paulo – SP, Spoleto Shopping Anália Franco."
    const alt = `Story de vaga fixa: ${[view.funcao, view.valor ? `${view.valor} por mês` : null, view.cidade, view.estabelecimento].filter(Boolean).join(', ')}.`;
    return { ...view, checks: storyChecks(row, post), attempts_log: asLog(row.attempts_log), alt };
  }
  const when = whenOf(row);
  const alt = `Story: ${[view.funcao, view.valor, when.day, when.horario, view.cidade].filter(Boolean).join(', ')}`;
  return { ...view, checks: storyChecks(row, post), attempts_log: asLog(row.attempts_log), alt };
}

// ------------------------------------------------------------------ vagas fixas (CLT)

const cltSnap = (row: StoryRow) => (row.snapshot ?? {}) as unknown as Partial<FreelaFixedJob>;

/** Linha de vaga fixa na tela (UI §4.4): "{Cargo} · {Empresa}" e "{salário}/mês · {Cidade – UF} · divulgar até {24/12}". */
function cltStoryView(row: StoryRow, post: StoryPost | null, s: SettingsRow, now: Date, ctx: DisplayContext, d: DisplayResult, media: string | null): StoryView {
  const v = cltSnap(row);
  return {
    id: row.id,
    external_id: row.external_id,
    status: row.status,
    display: d.display,
    label: d.label,
    support: d.support,
    reason: d.reason,
    funcao: cltRole({ title: v.title ?? '', role: v.role ?? '' }),
    estabelecimento: cleanEstablishment(v.companyName ?? null),
    contractor_name: v.companyName ?? null,
    valor: cltSalary(v.salary ?? null),
    quando: `divulgar até ${dayMonthOf(row.starts_at)}`,
    cidade: cltCityLabel({ city: v.city ?? null, uf: v.uf ?? null }),
    starts_at: row.starts_at,
    approve_until: d.approve_until,
    scheduled_at: post?.scheduled_at ?? null,
    published_at: post?.published_at ?? null,
    permalink: post?.ig_permalink ?? null,
    thumb_url: media,
    media_url: media,
    attempts: aiAttempts(row.attempts_log),
    used_fallback: row.used_fallback,
    redo_count: row.redo_count,
    ig_post_id: row.ig_post_id,
    is_test: isTestText(v.companyName) || isTestText(v.title) || isTestText(v.role),
    freela_url: ctx.cltPage?.(row.external_id) ?? null,
    kind: 'clt',
    promote_until: row.starts_at,
    qr_url: ((post?.creative_brief as { vacancy?: { qr_url?: unknown } } | null)?.vacancy?.qr_url as string | undefined) ?? null,
    own_art: ownArt(post),
    check_alert: checkAlert(row, post),
    check_unread: checkUnread(row, post),
    fallback_kind: row.status === 'handed_off' && row.used_fallback && !ownArt(post) ? fallbackKindOf(row.attempts_log) : null,
    wait_kind: d.wait_kind,
    can: canOf(row, post, d.display, s, now, ctx),
  };
}

/** "Confira com a vaga" da vaga fixa: cargo, salário por mês, cidade e empresa (os que existem); todos escritos pelo sistema. */
function cltChecks(row: StoryRow, post: StoryPost | null): FieldCheck[] {
  const v = cltSnap(row);
  if (row.status !== 'handed_off' || !post || ownArt(post) || !v.role) return [];
  const ok = new Set(briefOf(post)?.checked_fields ?? []);
  const all = row.used_fallback || briefOf(post)?.used_fallback === true;
  const rows: [FieldKey, string, string | null][] = [
    ['funcao', 'cargo', cltRole({ title: v.title ?? '', role: v.role })],
    ['valor', 'salário por mês', cltSalary(v.salary ?? null)],
    ['cidade', 'cidade', cltCityLabel({ city: v.city ?? null, uf: v.uf ?? null })],
    ['estabelecimento', 'empresa', cleanEstablishment(v.companyName ?? null)],
  ];
  return rows.filter(([, , e]) => e != null).map(([key, label, e]) => ({ key, label, ok: all || ok.has(key), read: null, expected: e }));
}
