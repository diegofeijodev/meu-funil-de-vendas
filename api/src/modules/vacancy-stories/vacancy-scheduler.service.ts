import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/database/prisma.service';
import { addDays } from '../../common/time/dates';
import { UserError } from '../media/user-error';
import { IgStore, errText } from '../instagram/ig-store.service';
import { NO_ACCOUNT_MSG, PUBLISH_BLOCKED_MSG, TOKEN_EXPIRED_POST_MSG } from '../instagram/ig-types';
import { PublishingService } from '../instagram/publishing.service';
import { VacancyGate } from './vacancy-gate.service';
import { VacancyGeneratorService } from './vacancy-generator.service';
import { holdForApproval } from './vacancy-approval';
import { VacancyGuardService } from './vacancy-guard.service';
import { leadDeadline, WAIT_CAP } from './vacancy-reasons';
import { approveUntil, nextWindowSlot, PUBLISH_SLACK_MS, spDay, windowStartOn } from './vacancy-slots';
import { SOURCES, sourceOf, sourceOfPost, timingOf } from './vacancy-sources';
import type { SettingsRow, StoryRow, VacancySourceId } from './vacancy-types';
import { countVacancyStoriesOnDay, postKindFilter } from './vacancy-usage';

const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
/** Espaço mínimo entre stories de vaga da empresa (§6.6: a fila pega 4 jobs por rodada de 5 min). */
const SPACING_MIN = 15;
/** Sem limite por dia (limite do tipo nulo): 5 min, o passo da fila — 15 min viraria um limite disfarçado (52 por dia numa janela de 13 h). */
const SPACING_NO_CAP_MIN = 5;
const spacingOf = (s: SettingsRow, kind: VacancySourceId) => (SOURCES[kind].cap(s) === null ? SPACING_NO_CAP_MIN : SPACING_MIN);
/**
 * Vagas fixas sem limite por dia: espaço do limite da Meta que elas deixam para as diárias, que têm prazo de horas (a vaga fixa tem
 * semanas). Sem isso, o retroativo gastaria a cota do dia e as diárias venceriam na fila.
 */
const CLT_ROOM_FOR_DAILY = 10;
const CLT_ROOM_RETRY_MS = 60 * MIN;
/** Folga deixada para os posts normais dentro do limite de publicações da Meta em 24 h (§6.6; o limite vem de `publishQuota`, P1). */
const IG_RESERVE = 5;
/** Dias que o limite do dia pode empurrar um story para a frente (a vaga começa antes disso). */
const MAX_DAYS = 14;
/** Mesmos status que o `PublishingService.schedulePost` aceita. */
const SCHEDULABLE = ['approved', 'ready', 'scheduled', 'failed'];
const MSG = {
  published: 'Este story já foi publicado.',
};

export type SlotPlan = { at: Date; waitingFor: 'none' | 'window' | 'cap' | 'ig_limit' } | { expire: string };
export type ScheduleOutcome = 'scheduled' | 'cancelled' | 'no_account' | 'needs_approval';

type VacancyBrief = { requires_approval?: boolean; starts_at?: string } | undefined;
const briefOf = (p: { creative_brief: unknown }) => (p.creative_brief as { vacancy?: VacancyBrief } | null)?.vacancy;
/** O post ainda espera aprovação (R22: decide pelo próprio post, não pelo modo da empresa). */
const needsApproval = (p: { creative_brief: unknown; approved_at: Date | null; status: string }) =>
  briefOf(p)?.requires_approval === true && !p.approved_at && p.status !== 'approved';

/**
 * Agenda dos stories das vagas: próximo horário livre na janela (Brasília), 15 min entre stories de vaga, limite do dia
 * (`settings.daily_cap`, contado por `countVacancyStoriesOnDay` — R3) e espaço no limite de 25 publicações em 24 h da Meta. Liga os
 * ganchos do gerador (limite antes de gerar; agenda depois da entrega) e o callback da guarda (agenda logo depois da aprovação), e na
 * rodada do job agenda aprovados sem job e reconcilia os de vaga que ficaram sem job (token vencido, "Publicar agora" com a vitrine fora).
 */
@Injectable()
export class VacancySchedulerService implements OnModuleInit {
  private readonly logger = new Logger(VacancySchedulerService.name);
  /** Relógio de quem não recebe `now` (agenda depois da entrega/aprovação); os testes trocam. */
  now: () => number = () => Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: IgStore,
    private readonly publishing: PublishingService,
    private readonly guard: VacancyGuardService,
    private readonly generator: VacancyGeneratorService,
    private readonly gate: VacancyGate,
  ) {}

  onModuleInit() {
    this.guard.onApproved = (ws, id) => this.scheduleVacancyPost(ws, id);
    this.generator.hooks.capacityWait = (row, s, now) => this.capacityWait(row, s, now);
    this.generator.hooks.afterHandOff = (ws, id) => this.afterHandOff(ws, id);
    this.generator.hooks.beforeGenerate = (row, s, now) => this.generationBlock(row, s, now);
  }

  /**
   * Stories de vaga do tipo `kind` do dia `day` (Brasília) contra o limite do dia DESSE tipo (diárias: `daily_cap`; vagas fixas:
   * `clt_daily_cap`); `exceptPostId` = o post que está sendo agendado.
   */
  async capacityFor(ws: string, s: SettingsRow, day: string, exceptPostId?: string, kind: VacancySourceId = 'freela'): Promise<{ used: number; cap: number | null }> {
    const c = await countVacancyStoriesOnDay(this.prisma, ws, day, exceptPostId, kind);
    return { used: c.posted + c.scheduled, cap: SOURCES[kind].cap(s) };
  }

  /**
   * Espaço no limite da Meta: o limite informado (ou 25) − 5 de folga − publicados em 24 h − posts normais agendados nas próximas 24 h − stories de vaga
   * agendados nas próximas 24 h. `freesAt` = quando a publicação mais antiga das últimas 24 h sai da conta.
   */
  async igRoom(ws: string, now: Date, exceptPostId?: string): Promise<{ room: number; freesAt: Date | null }> {
    const since = new Date(now.getTime() - DAY_MS);
    const until = new Date(now.getTime() + DAY_MS);
    const published = await this.prisma.ig_posts.findMany({
      where: { workspace_id: ws, status: 'published', published_at: { gte: since } },
      orderBy: { published_at: 'asc' },
      select: { published_at: true },
    });
    const others = await this.prisma.ig_posts.count({ where: { workspace_id: ws, status: 'scheduled', source: { not: 'vacancy' }, scheduled_at: { lt: until } } });
    const vacancies = await this.prisma.ig_posts.count({
      where: { workspace_id: ws, status: 'scheduled', source: 'vacancy', scheduled_at: { lt: until }, ...(exceptPostId ? { id: { not: exceptPostId } } : {}) },
    });
    const oldest = published[0]?.published_at;
    const quota = await this.store.publishQuota(ws);
    return { room: quota - IG_RESERVE - published.length - others - vacancies, freesAt: oldest ? new Date(oldest.getTime() + DAY_MS) : null };
  }

  /**
   * Horários que os stories de vaga da empresa ocupam a partir de `since` (agendados/publicando pelo `scheduled_at`, publicados pelo
   * `published_at`), sem o post que está sendo agendado.
   */
  private async vacancyTimes(ws: string, since: Date, exceptPostId?: string): Promise<number[]> {
    const rows = await this.prisma.ig_posts.findMany({
      where: {
        workspace_id: ws,
        source: 'vacancy',
        ...(exceptPostId ? { id: { not: exceptPostId } } : {}),
        OR: [
          { status: { in: ['scheduled', 'publishing'] }, scheduled_at: { gte: since } },
          { status: 'published', published_at: { gte: since } },
        ],
      },
      select: { status: true, scheduled_at: true, published_at: true },
    });
    return rows.map((r) => (r.status === 'published' ? r.published_at : r.scheduled_at)?.getTime()).filter((t): t is number => t != null);
  }

  /**
   * R24 — busca de folga: o 1º instante ≥ `from` + 1 min, dentro da janela, sem story de vaga a menos de 15 min (5 sem limite por dia),
   * antes ou depois. Esbarrou → o mesmo espaço depois do story do caminho (o mais tarde deles) e confere de novo pela janela. Sempre anda para a frente.
   */
  private freeSlot(s: SettingsRow, from: Date, taken: number[], kind: VacancySourceId): Date {
    const spacingMin = spacingOf(s, kind);
    const win = { windowStart: s.window_start, windowEnd: s.window_end, spacingMin };
    let at = nextWindowSlot({ ...win, now: from, after: null });
    for (;;) {
      const t = at.getTime();
      const near = taken.filter((x) => Math.abs(x - t) < spacingMin * MIN);
      if (!near.length) return at;
      at = nextWindowSlot({ ...win, now: new Date(t - MIN), after: new Date(Math.max(...near)) });
    }
  }

  /**
   * Horário do story de uma vaga que começa em `startsAt`: janela + folga de 15 min → espaço da Meta → limite do dia (dia do horário
   * cheio → janela do dia seguinte). `force` ("Postar agora") ignora janela, limite e espaço: agora + 1 min (a guarda ainda confere a
   * vaga na hora de publicar). Não dá mais tempo (`at` + antecedência + 15 min de folga da fila > início, R26) → `{ expire }` com o
   * motivo verdadeiro (A5/R23): já não daria tempo nem agora, a janela só abre depois do prazo, o espaço da Meta só libera depois,
   * os 15 min entre stories empurraram para depois, ou o limite do dia. `postId` = o post sendo agendado (não conta contra ele mesmo).
   */
  async planSlot(ws: string, s: SettingsRow, startsAt: Date, now: Date, o: { force?: boolean; postId?: string; kind?: VacancySourceId } = {}): Promise<SlotPlan> {
    if (o.force) return { at: new Date(now.getTime() + MIN), waitingFor: 'none' };
    // Porta por fonte: limite e antecedência do tipo (vaga fixa: antecedência 0 até o "divulgar até"); janela, espaço e Meta compartilhados.
    const src = SOURCES[o.kind ?? 'freela'];
    const leadMin = src.lead(s);
    const taken = await this.vacancyTimes(ws, new Date(now.getTime() - SPACING_MIN * MIN), o.postId);
    const free = (from: Date) => this.freeSlot(s, from, taken, src.id);
    const opens = nextWindowSlot({ now, windowStart: s.window_start, windowEnd: s.window_end, after: null, spacingMin: SPACING_MIN });
    let waitingFor: 'none' | 'window' | 'cap' | 'ig_limit' = opens.getTime() > now.getTime() + MIN ? 'window' : 'none';
    let at = free(now);

    const ig = await this.igRoom(ws, now, o.postId);
    if (ig.room <= 0 && ig.freesAt && ig.freesAt.getTime() > at.getTime()) {
      at = free(new Date(ig.freesAt.getTime() - MIN));
      waitingFor = 'ig_limit';
    }

    // Antecedência + folga da fila (R26): o story precisa sair com a antecedência medida na hora REAL da publicação.
    const lead = leadMin * MIN + PUBLISH_SLACK_MS;
    const late = (t: Date) => t.getTime() + lead > startsAt.getTime();
    for (let i = 0; ; i++) {
      const { used, cap } = await this.capacityFor(ws, s, spDay(at), o.postId, src.id);
      if (cap === null || used < cap) break;
      const capFull = { expire: src.reasons.capWait(cap, startsAt) };
      if (i >= MAX_DAYS) return capFull;
      // Dia cheio: a folga a partir do início da janela do dia seguinte.
      at = free(new Date(windowStartOn(addDays(spDay(at), 1), s.window_start).getTime() - MIN));
      waitingFor = 'cap';
      if (late(at)) return capFull;
    }
    if (!late(at)) return { at, waitingFor };
    const deadline = leadDeadline(startsAt, leadMin, true);
    if (late(new Date(now.getTime() + MIN))) return { expire: src.reasons.tooClose(startsAt, deadline) };
    if (late(opens)) return { expire: src.reasons.window(startsAt, deadline, s.window_start, s.window_end) };
    // R40/M1: o espaço da Meta só é o motivo quando ele libera depois do prazo; antes disso foram os 15 min (ou a janela) que empurraram.
    if (waitingFor === 'ig_limit' && ig.freesAt && late(ig.freesAt)) return { expire: src.reasons.igLimit(startsAt, deadline, ig.freesAt) };
    return { expire: src.reasons.spacing(startsAt, deadline) };
  }

  /**
   * Gancho do gerador (antes de gerar): a empresa já tem o limite do dia em que o story iria ao ar → a linha espera até o início da
   * janela do 1º dia com vaga (o `expireDue` cancela se a vaga começar antes). "Postar agora" (`post_now`) não espera.
   */
  async capacityWait(row: StoryRow, s: SettingsRow, now: Date): Promise<Date | null> {
    if (row.post_now) return null;
    const src = sourceOf(row.source);
    if (await this.cltNeedsRoom(row.workspace_id, s, src.id, now)) return new Date(now.getTime() + CLT_ROOM_RETRY_MS);
    let at = nextWindowSlot({ now, windowStart: s.window_start, windowEnd: s.window_end, after: null, spacingMin: SPACING_MIN });
    for (let i = 0; i <= MAX_DAYS; i++) {
      const { used, cap } = await this.capacityFor(row.workspace_id, s, spDay(at), undefined, src.id);
      if (cap === null || used < cap) return i === 0 ? null : at;
      at = windowStartOn(addDays(spDay(at), 1), s.window_start);
      if (at.getTime() + src.lead(s) * MIN + PUBLISH_SLACK_MS > row.starts_at.getTime()) return at;
    }
    return at;
  }

  /**
   * Gancho do gerador (A4, antes de gastar IA): o story ainda tem como ir ao ar? `planSlot` já daria `expire` → o motivo dele; no modo
   * "Eu aprovo", o prazo de aprovação já passou (com "Postar agora" o `planSlot` não expira) → o motivo da antecedência com esse prazo.
   */
  async generationBlock(row: StoryRow, s: SettingsRow, now: Date): Promise<string | null> {
    const src = sourceOf(row.source);
    const plan = await this.planSlot(row.workspace_id, s, row.starts_at, now, { force: row.post_now, kind: src.id });
    if ('expire' in plan) return plan.expire;
    if (!s.auto_publish) {
      const until = approveUntil(row.starts_at, timingOf(src, s));
      if (until.getTime() <= now.getTime()) return src.reasons.tooClose(row.starts_at, until);
    }
    return null;
  }

  /**
   * Agenda um story de vaga no próximo horário livre (com `force`, ou se a linha pediu "Postar agora", em agora + 1 min). Sem conta
   * conectada → `'no_account'` (o post fica, com o aviso). Não dá mais tempo → post cancelado e o motivo na linha → `'cancelled'`. Empresa
   * em "Eu aprovo" e post que ninguém aprovou → volta para `pending_approval` → `'needs_approval'` (R39).
   */
  async scheduleVacancyPost(ws: string, postId: string, o: { force?: boolean } = {}): Promise<ScheduleOutcome> {
    return this.schedule(ws, postId, o, new Date(this.now()));
  }

  private async schedule(ws: string, postId: string, o: { force?: boolean }, now: Date): Promise<ScheduleOutcome> {
    const post = await this.store.getPost(postId, ws);
    if (post.source !== 'vacancy') throw new UserError('Este post não é um story de vaga.');
    // I1: um story que já foi ao ar nunca volta para a agenda (sairia duplicado e o `ig_media_id` seria sobrescrito).
    if (post.published_at || post.ig_media_id) throw new UserError(MSG.published);
    // Mesmas mensagens do `schedulePost`, antes de qualquer escrita (o cancelamento por prazo também só vale para post agendável).
    if (!SCHEDULABLE.includes(post.status)) throw new UserError('O post precisa estar aprovado para ser agendado.');
    if (needsApproval(post)) throw new UserError('Este post exige aprovação antes de agendar.');
    // I1: empresa (ou o tipo do post: diária ou vaga fixa) desligada ou fora da lista não agenda (a aprovação pelo editor também passa por aqui).
    const src = sourceOfPost(post);
    const s = this.gate.allowed(ws) ? await this.prisma.vacancy_story_settings.findUnique({ where: { workspace_id: ws } }) : null;
    if (!s || !src.on(s)) throw new UserError(src.reasons.off);
    // R39: "Eu aprovo" vale na hora de agendar — a entrega que leu "postar sozinho" logo antes da troca (ou um agendado sem job que
    // sobrou) não fura: o que ninguém aprovou volta para "Para aprovar" em vez de ir para a agenda.
    if (!s.auto_publish && !post.approved_at) {
      await this.prisma.$transaction((tx) => holdForApproval(tx, ws, post));
      return 'needs_approval';
    }
    const acc = await this.store.liveAccount(ws);
    if (!acc) {
      if (post.last_error !== NO_ACCOUNT_MSG && post.last_error !== TOKEN_EXPIRED_POST_MSG) {
        await this.prisma.ig_posts.updateMany({ where: { id: postId, workspace_id: ws, status: post.status }, data: { last_error: NO_ACCOUNT_MSG } });
      }
      return 'no_account';
    }
    // R6: com a publicação bloqueada, o post fica como está (pronto) com o aviso; a reconciliação da rodada o agenda quando fechar.
    if (acc.publish_block_reason) {
      if (post.last_error !== PUBLISH_BLOCKED_MSG) {
        await this.prisma.ig_posts.updateMany({ where: { id: postId, workspace_id: ws, status: post.status }, data: { last_error: PUBLISH_BLOCKED_MSG } });
      }
      return 'no_account';
    }
    const row = await this.prisma.vacancy_stories.findFirst({ where: { ig_post_id: postId, workspace_id: ws } });
    const startsAt = row?.starts_at ?? new Date(briefOf(post)?.starts_at ?? NaN);
    if (Number.isNaN(startsAt.getTime())) throw new Error(`story de vaga ${postId} sem início da vaga`);
    const plan = await this.planSlot(ws, s, startsAt, now, { force: o.force || !!row?.post_now, postId, kind: src.id });
    if ('expire' in plan) {
      await this.prisma.$transaction(async (tx) => {
        const got = await tx.ig_posts.updateMany({ where: { id: postId, workspace_id: ws, status: { in: SCHEDULABLE } }, data: { status: 'cancelled' } });
        if (!got.count) return;
        await tx.publishing_jobs.updateMany({ where: { ig_post_id: postId, workspace_id: ws, status: 'pending' }, data: { status: 'cancelled', locked_at: null } });
        await tx.vacancy_stories.updateMany({ where: { ig_post_id: postId, workspace_id: ws }, data: { skip_reason: plan.expire } });
      });
      await this.store.logEvent({ workspace_id: ws, plan_id: null, post_id: postId, kind: 'post_skipped', level: 'warn', message: `Story de vaga cancelado: ${plan.expire}` });
      return 'cancelled';
    }
    await this.publishing.schedulePost(ws, postId, plan.at);
    return 'scheduled';
  }

  /**
   * Gancho do gerador (depois da entrega): decide pelo PRÓPRIO post (R22) — pronto e sem aprovação pendente → agenda; esperando
   * aprovação → nada (agenda o callback da guarda, quando aprovarem). Devolve `null` quando não agenda.
   */
  async afterHandOff(ws: string, postId: string): Promise<ScheduleOutcome | null> {
    const post = await this.prisma.ig_posts.findFirst({ where: { id: postId, workspace_id: ws, source: 'vacancy' }, select: { status: true, creative_brief: true, approved_at: true } });
    if (!post || post.status !== 'ready' || needsApproval(post)) return null;
    return this.scheduleVacancyPost(ws, postId);
  }

  /** Vaga fixa sem limite por dia e o que sobra do limite da Meta é o espaço das diárias (só com elas ligadas). */
  private async cltNeedsRoom(ws: string, s: SettingsRow, kind: VacancySourceId, now: Date): Promise<boolean> {
    if (kind !== 'freela_clt' || SOURCES.freela_clt.cap(s) !== null || !s.enabled) return false;
    return (await this.igRoom(ws, now)).room <= CLT_ROOM_FOR_DAILY;
  }

  /**
   * Tipos sem limite por dia: o que o limite antigo segurou anda já. As linhas "esperando a vez" voltam para a fila, e as agendadas para
   * outro dia que hoje têm horário livre são antecipadas (o `planSlot` ainda respeita a janela, o espaço entre stories e a cota da Meta).
   */
  private async releaseUncapped(settings: SettingsRow[], now: Date): Promise<void> {
    // Diárias primeiro: têm prazo de horas.
    const uncapped = [SOURCES.freela, SOURCES.freela_clt].flatMap((src) => settings.filter((s) => src.on(s) && src.cap(s) === null).map((s) => ({ s, kind: src.id })));
    for (const { s, kind } of uncapped) {
      const ws = s.workspace_id;
      try {
        if (await this.cltNeedsRoom(ws, s, kind, now)) continue;
        await this.prisma.vacancy_stories.updateMany({
          where: { workspace_id: ws, ...(kind === 'freela_clt' ? { source: kind } : { NOT: { source: 'freela_clt' } }), status: 'waiting', wait_reason: WAIT_CAP },
          data: { status: 'new', wait_reason: null, not_before: null },
        });
        const tomorrow = windowStartOn(addDays(spDay(now), 1), '00:00');
        const later = await this.prisma.ig_posts.findMany({
          where: { workspace_id: ws, source: 'vacancy', status: 'scheduled', scheduled_at: { gte: tomorrow }, ...postKindFilter(kind) },
          orderBy: { scheduled_at: 'asc' },
          take: 100,
          select: { id: true, creative_brief: true },
        });
        for (const p of later) {
          const startsAt = new Date(briefOf(p)?.starts_at ?? NaN);
          if (Number.isNaN(startsAt.getTime())) continue;
          const plan = await this.planSlot(ws, s, startsAt, now, { postId: p.id, kind });
          // Sem horário hoje para este, os seguintes também não têm.
          if ('expire' in plan) continue;
          if (plan.at.getTime() >= tomorrow.getTime()) break;
          await this.schedule(ws, p.id, {}, now);
        }
      } catch (e) {
        this.logger.warn(`[vagas] ${ws}: soltar os stories sem limite por dia falhou: ${errText(e)}`);
      }
    }
  }

  /**
   * Rodada do job (antes da geração): stories de vaga sem job pendente/rodando — aprovados (`approved`) e os que perderam o job
   * (`scheduled`; `ready` que não espera aprovação: token vencido ou entrega cuja agenda falhou, R16) — vão para o próximo horário
   * livre. Nunca agenda post que ainda precisa de aprovação. Só empresas ligadas e liberadas.
   */
  async tick(now = new Date(this.now())): Promise<{ approved: number; reconciled: number }> {
    const out = { approved: 0, reconciled: 0 };
    // Empresa ativa = diárias OU vagas fixas ligadas; cada post confere o interruptor do seu tipo (abaixo).
    const settings = new Map(
      (await this.prisma.vacancy_story_settings.findMany({ where: { OR: [{ enabled: true }, { clt_enabled: true }] } }))
        .filter((s) => this.gate.allowed(s.workspace_id))
        .map((s) => [s.workspace_id, s]),
    );
    const active = [...settings.keys()];
    if (!active.length) return out;
    await this.releaseUncapped([...settings.values()], now);
    const posts = await this.prisma.ig_posts.findMany({
      where: {
        workspace_id: { in: active },
        source: 'vacancy',
        status: { in: ['approved', 'ready', 'scheduled'] },
        publishing_jobs: { none: { status: { in: ['pending', 'running'] } } },
      },
      orderBy: { created_at: 'asc' },
      take: 100,
      select: { id: true, workspace_id: true, status: true, creative_brief: true, approved_at: true },
    });
    // Início mais próximo primeiro (a vez do dia vai para quem começa antes).
    const startOf = (p: (typeof posts)[number]) => Date.parse(briefOf(p)?.starts_at ?? '') || Infinity;
    for (const p of [...posts].sort((a, b) => startOf(a) - startOf(b))) {
      if (needsApproval(p)) continue;
      if (!sourceOfPost(p).on(settings.get(p.workspace_id))) continue;
      try {
        const r = await this.schedule(p.workspace_id, p.id, {}, now);
        if (r === 'scheduled') out[p.status === 'approved' ? 'approved' : 'reconciled']++;
      } catch (e) {
        this.logger.warn(`[vagas] ${p.workspace_id}: agenda do post ${p.id} falhou: ${errText(e)}`);
      }
    }
    return out;
  }
}
