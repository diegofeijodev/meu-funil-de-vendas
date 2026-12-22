import axios from "axios";
import { z } from "zod";
import { useQuery } from "@tanstack/react-query";
import { API_URL, api, bearerToken } from "@/modules/shared/infrastructure/http";
import { dontPostKeepaliveRequest } from "@/lib/vacancy-stories";

const str = z.string().nullish().transform((v) => v ?? null);
const num = z.coerce.number();
const strList = z.array(z.string()).nullish().transform((v) => (v && v.length ? v : null));
const fallbackKind = z.enum(["photo", "plain"]).nullish().transform((v) => v ?? null);

const fieldCheck = z.object({ key: z.string(), label: z.string(), ok: z.boolean(), read: str, expected: str }).passthrough();
const attemptLog = z
  .object({
    n: num,
    at: z.string(),
    kind: z.enum(["ai", "fallback_photo", "fallback_plain"]),
    ok: z.boolean(),
    wrong: z.array(z.string()).default([]),
    forbidden: z.array(z.string()).default([]),
    error: str,
  })
  .passthrough();

/** Estado da prévia (`settings.preview`); `{}` = nunca gerou. */
const preview = z
  .object({
    run_id: z.string().optional(),
    status: z.enum(["running", "done", "failed"]).optional(),
    step: z.enum(["art", "check", "fallback"]).optional(),
    attempt: num.optional(),
    started_at: z.string().optional(),
    finished_at: str,
    media_url: str,
    asset_id: str,
    checks: z.array(fieldCheck).default([]),
    attempts: z.array(attemptLog).default([]),
    used_fallback: z.boolean().optional(),
    fallback_kind: fallbackKind,
    sample: z.boolean().optional(),
    vacancy: z.object({}).passthrough().nullish().transform((v) => v ?? null),
    error: str,
    /** P2 (24/11/2026): prévia com QR — o link e se o sistema conferiu o QR na arte final. */
    qr: z.object({ url: z.string().nullable(), read_ok: z.boolean() }).nullish().transform((v) => v ?? null),
    /** Vagas fixas (25/11/2026): prévia da arte "Vaga fixa CLT". Ausente = diária. */
    kind: z.enum(["diaria", "clt"]).nullish().catch(null).transform((v) => v ?? "diaria"),
  })
  .passthrough();
export type VacancyPreview = z.infer<typeof preview>;

/** Vagas fixas (CLT) nos Ajustes (contrato §26). API antiga (sem o bloco) ou bloco fora do formato = `null`: a tela some com a CLT. */
const clt = z
  .object({
    enabled: z.boolean(),
    enabled_at: str,
    /** `null` = sem limite por dia. */
    daily_cap: num.nullable(),
    backlog_days: num,
    since: str,
    promo_days: num.default(30),
    last_poll_at: str,
    last_poll_ok_at: str,
    last_poll_error: str,
    today: z.object({ posted: num, scheduled: num, cap: num.nullable() }).passthrough(),
    counts: z.object({ ready: num, to_approve: num }).passthrough(),
    has_brand: z.boolean().default(true),
    qr_available: z.boolean().default(false),
    /** Aviso vermelho da IA só das vagas fixas (revisão 24/11). */
    ai_error: str,
    ai_error_at: str,
    /** Prévia da vaga fixa no lugar próprio (revisão 24/11); API antiga = null (a tela usa a de `preview` com kind clt). */
    preview: preview.nullish().catch(null).transform((v) => v ?? null),
  })
  .passthrough();
export type VacancyCltSettings = z.infer<typeof clt>;

const settings = z
  .object({
    enabled: z.boolean(),
    enabled_at: str,
    auto_publish: z.boolean(),
    template: z
      .object({ asset_id: z.string(), url: str, landscape: z.boolean(), texts_count: num })
      .passthrough()
      .nullish()
      .transform((v) => v ?? null),
    template_bg: str,
    cities: z.array(z.string()).default([]),
    /** `null` = sem limite por dia. */
    daily_cap: num.nullable(),
    window_start: z.string(),
    window_end: z.string(),
    min_lead_minutes: num,
    vendor: z.enum(["openai", "gemini"]),
    style_refs_enabled: z.boolean().default(false),
    style_brand: z.object({ id: z.string(), name: z.string() }).nullable().default(null),
    style_refs_in_use: z.number().default(0),
    last_poll_at: str,
    last_poll_ok_at: str,
    last_poll_error: str,
    recent_cities: z.array(z.object({ city: z.string(), count: num }).passthrough()).default([]),
    instagram: z.object({ connected: z.boolean(), username: str }).passthrough(),
    today: z.object({ posted: num, scheduled: num, cap: num.nullable() }).passthrough(),
    pending_approval: num.default(0),
    counts: z.object({ ready: num, to_approve: num }).passthrough(),
    ai_error: str,
    ai_error_at: str,
    qr_enabled: z.boolean().default(false),
    qr_enabled_at: str,
    /** P9: limite de publicações em 24 h que a Meta informou (ou 25). API antiga = 25. */
    publish_quota: z.number().int().positive().catch(25).default(25),
    /** Bloqueio de publicação aberto (contrato §26, 24/11/2026). */
    publishing_blocked: z.object({ reason: z.enum(["permission", "token"]), since: z.string() }).nullish().transform((v) => v ?? null),
    preview: preview.default({}),
    recent_outcomes: z.object({ n: num, first_try: num, redone: num, fallback: num, not_posted: num }).passthrough(),
    week: z.object({ total: num, fallback: num }).passthrough(),
    clt: clt.nullish().catch(null).transform((v) => v ?? null),
  })
  .passthrough();
export type VacancySettings = z.infer<typeof settings>;

const templateResult = settings.extend({ warning: z.enum(["landscape"]).nullish().transform((v) => v ?? null) });
export type VacancyTemplateResult = z.infer<typeof templateResult>;

const story = z
  .object({
    id: z.string(),
    external_id: z.string(),
    status: z.string(),
    display: z.enum(["queued", "generating", "waiting_window", "waiting_cap", "paused", "paused_ready", "to_approve", "ready", "live", "was_live", "skipped", "cancelled", "failed"]),
    label: z.string(),
    support: str,
    reason: str,
    funcao: z.string(),
    estabelecimento: str,
    contractor_name: str,
    valor: str,
    quando: z.string(),
    cidade: str,
    starts_at: z.string(),
    approve_until: str,
    scheduled_at: str,
    published_at: str,
    permalink: str,
    thumb_url: str,
    media_url: str,
    attempts: num,
    used_fallback: z.boolean(),
    redo_count: num,
    ig_post_id: str,
    is_test: z.boolean(),
    /** Vaga fixa sem a página pública no ar = null (sem o link). */
    freela_url: z.string().nullish().transform((v) => v ?? null),
    /** Vagas fixas (25/11/2026): o tipo e o "divulgar até" (diária: null). API antiga = diária. */
    kind: z.enum(["diaria", "clt"]).nullish().catch(null).transform((v) => v ?? "diaria"),
    promote_until: str,
    qr_url: z.string().nullish().transform((v) => v ?? null),
    own_art: z.boolean(),
    /** A3: reserva que a leitura reprovou — os textos achados na arte. */
    check_alert: strList,
    /** R40/M3: reserva cuja leitura falhou — nunca "✓ Conferido". */
    check_unread: z.boolean().nullish().transform((v) => v === true),
    /** B1: reserva com foto ou sem foto. */
    fallback_kind: fallbackKind,
    /** B3: por que está esperando (diálogo do "Postar agora"). */
    wait_kind: z.enum(["cap", "instagram", "window", "spacing"]).nullish().transform((v) => v ?? null),
    can: z
      .object({
        approve: z.boolean(),
        dont_post: z.boolean(),
        post_now: z.boolean(),
        create_anyway: z.boolean(),
        redo: z.boolean(),
        retry: z.boolean(),
      })
      .passthrough(),
  })
  .passthrough();
export type VacancyStory = z.infer<typeof story>;

const storyDetail = story.extend({
  checks: z.array(fieldCheck).default([]),
  attempts_log: z.array(attemptLog).default([]),
  alt: z.string(),
});
export type VacancyStoryDetail = z.infer<typeof storyDetail>;

export type VacancyStoryFilter = "all" | "live" | "not_posted";
export type VacancyStoryKind = "diaria" | "clt";
export type VacancyFeedback = "texto_errado" | "foto_estranha" | "nao_divulgar";
export type VacancySettingsPatch = Partial<{
  cities: string[];
  daily_cap: number | null;
  window_start: string;
  window_end: string;
  min_lead_minutes: 60 | 120 | 240 | 360;
  vendor: "openai" | "gemini";
  style_refs_enabled: boolean;
  clt_daily_cap: number | null;
  clt_backlog_days: 0 | 7 | 14 | 30;
}>;

const ok = z.object({ ok: z.literal(true) }).passthrough();
/** Chave da consulta das configurações (compartilhada por aba, cartão, menu e mutações). */
export const vacancySettingsKey = (ws: string | null) => ["vacancy-settings", ws] as const;
const base = (ws: string) => `/v1/workspaces/${ws}/vacancy-stories`;

export async function getVacancySettings(ws: string): Promise<VacancySettings> {
  return settings.parse((await api.get(`${base(ws)}/settings`)).data);
}
export async function patchVacancySettings(ws: string, body: VacancySettingsPatch): Promise<VacancySettings> {
  return settings.parse((await api.patch(`${base(ws)}/settings`, body)).data);
}
export async function enableVacancies(ws: string): Promise<VacancySettings> {
  return settings.parse((await api.post(`${base(ws)}/enable`)).data);
}
export async function disableVacancies(ws: string): Promise<{ cancelled: number }> {
  const { data } = await api.post(`${base(ws)}/disable`);
  return ok.extend({ cancelled: num }).parse(data);
}
const autoPublishResult = settings.extend({ moved_to_approval: num.default(0) });
export type VacancyAutoPublishResult = z.infer<typeof autoPublishResult>;
/** A1: voltar para "Eu aprovo" devolve quantos stories prontos voltaram para "Para aprovar". */
export async function setVacancyAutoPublish(ws: string, auto_publish: boolean): Promise<VacancyAutoPublishResult> {
  return autoPublishResult.parse((await api.post(`${base(ws)}/auto-publish`, { auto_publish })).data);
}
export async function uploadVacancyTemplate(ws: string, file: File): Promise<VacancyTemplateResult> {
  const form = new FormData();
  form.append("file", file, file.name);
  return templateResult.parse((await api.post(`${base(ws)}/template`, form)).data);
}
export async function startVacancyPreview(ws: string, opts: { qr?: boolean; kind?: VacancyStoryKind } = {}): Promise<void> {
  const body = { ...(opts.qr ? { qr: true } : {}), ...(opts.kind === "clt" ? { kind: "clt" } : {}) };
  ok.parse((await api.post(`${base(ws)}/preview`, Object.keys(body).length ? body : undefined)).data);
}
/** Vagas fixas (dono/admin): ligar exige marca (400 com a mensagem da API). */
export async function enableCltVacancies(ws: string): Promise<VacancySettings> {
  return settings.parse((await api.post(`${base(ws)}/clt/enable`)).data);
}
export async function disableCltVacancies(ws: string): Promise<{ cancelled: number }> {
  const { data } = await api.post(`${base(ws)}/clt/disable`);
  return ok.extend({ cancelled: num }).parse(data);
}
/** QR da vaga na arte (dono/admin; ligar exige prévia com QR conferida → 422 com a mensagem da API). */
export async function setVacancyQr(ws: string, qr_enabled: boolean): Promise<VacancySettings> {
  return settings.parse((await api.post(`${base(ws)}/qr`, { qr_enabled })).data);
}
export async function listVacancyStories(ws: string, filter: VacancyStoryFilter = "all", kind?: VacancyStoryKind): Promise<VacancyStory[]> {
  const { data } = await api.get(`${base(ws)}/stories`, { params: kind ? { filter, kind } : { filter } });
  return z.array(story).parse(data);
}
export async function getVacancyStory(ws: string, id: string): Promise<VacancyStoryDetail> {
  return storyDetail.parse((await api.get(`${base(ws)}/stories/${id}`)).data);
}
export async function vacancyDontPost(ws: string, id: string, feedback?: VacancyFeedback): Promise<void> {
  ok.parse((await api.post(`${base(ws)}/stories/${id}/dont-post`, feedback ? { feedback } : {})).data);
}
/**
 * M3: o mesmo "Não postar" com `fetch(..., { keepalive: true })`, para sair mesmo com a aba fechando (o axios não garante). `true` = 2xx;
 * erro de rede sobe (quem chama decide se refaz pela chamada normal — R40/M4).
 */
export function vacancyDontPostKeepalive(ws: string, id: string): Promise<boolean> {
  const [url, init] = dontPostKeepaliveRequest(API_URL, ws, id, bearerToken());
  return fetch(url, init).then((r) => r.ok);
}
export async function vacancyPostNow(ws: string, id: string): Promise<void> {
  ok.parse((await api.post(`${base(ws)}/stories/${id}/post-now`)).data);
}
export async function vacancyCreateAnyway(ws: string, id: string): Promise<void> {
  ok.parse((await api.post(`${base(ws)}/stories/${id}/create-anyway`)).data);
}
export async function vacancyRedo(ws: string, id: string): Promise<void> {
  ok.parse((await api.post(`${base(ws)}/stories/${id}/redo`)).data);
}

/**
 * Configuração dos stories de vagas. 404 = empresa fora da lista (sem aba "Vagas") → `null`, em silêncio; outro erro sobe.
 * Consulta a cada 30 s só quando a empresa tem a função (não martela uma empresa que responde 404).
 */
export function useVacancySettings(ws: string | null) {
  return useQuery<VacancySettings | null>({
    queryKey: vacancySettingsKey(ws),
    enabled: !!ws,
    retry: false,
    refetchInterval: (q) => (q.state.data ? 30_000 : false),
    queryFn: async () => {
      try {
        return await getVacancySettings(ws!);
      } catch (e) {
        if (axios.isAxiosError(e) && e.response?.status === 404) return null;
        throw e;
      }
    },
  });
}
