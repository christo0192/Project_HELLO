/**
 * Ask Hiku: the go-live tools of slice S8 (design 2.4, 2.6, 2.8, 4, 9; rulings R4, R5, R33, R36,
 * R42, R45-R47, R53, R56). The FIRST live tools: nothing they do happens without a server-verified
 * confirmation card the signed-in admin clicks (confirm.ts). They call ONLY the existing Live Jobs
 * routes (routes/ashby-mission-control.ts), over loopback, as the user (R4); nothing under
 * integrations/ashby is changed (the Hello Christy stage id is imported, read only).
 *
 *   ashby.list_jobs        GET  …/mission-control/jobs                          read   admin
 *   ashby.job_stages       GET  …/mission-control/jobs/:externalJobId/stages     read   admin
 *   ashby.backlog_preview  POST …/mission-control/mappings/:id/backlog/preview   read   admin
 *   ashby.readiness        GET  /api/roles/:id + …/mission-control/mappings      read   interviewer, admin
 *   ashby.create_mapping   POST …/mission-control/mappings                      live   admin  HIKU_ASHBY_GO_LIVE_ENABLED
 *   ashby.enable_mapping   POST …/mission-control/mappings/:id/resume           live   admin  HIKU_ASHBY_GO_LIVE_ENABLED
 *   ashby.pause_mapping    POST …/mission-control/mappings/:id/pause            live   admin  HIKU_ASHBY_GO_LIVE_ENABLED
 *   ashby.map_ai_interview POST …/mission-control/mappings/interview            live   admin  HIKU_LEXY_GO_LIVE_ENABLED
 *
 * Live tools (design 4): the PREVIEW is built by the server from fresh reads as the user (never from
 * model text, R33): `title`, `facts` (fixed labels, server-read values) and `lines` (fixed sentences),
 * plus the MATERIAL fields as top-level keys; the guards below refuse before any card with a fixed
 * sentence posted as a notice (the model gets the code). The handler makes exactly ONE route call,
 * with a body the route's own rules accept (checked here before sending: a bad body is refused as
 * `invalid_route_body`, a pre-send code, so definite). The outcome is classified by confirm.ts
 * (`classifyHandlerResult`): a timeout, a transport error, a bad answer or any 5xx is UNKNOWN (R45),
 * only a 4xx (not 408 / 429) or a refusal before sending is a definite failure. The read-back (design
 * 2.8) is one read of the mapping list, three for a go-live (the mapping, Ashby health, the calling
 * halt); in `reconcile` mode only the mapping decides whether the change is applied.
 *
 * Guards (each a fixed sentence, HIKU_GO_LIVE_TEXT): create refuses an R1 (Lexy) agent, an agent it
 * cannot read, a job not in Ashby's job list and a job that is already mapped; enable refuses a
 * mapping it cannot find (deleted = archived mappings are not listed), a Lexy mapping, one already
 * live, one that drifted or has no stages, an agent with no questions or no scorecard, Ashby health
 * other than `ok`, and a job whose plan lacks the Hello Christy stage; pause refuses a mapping it
 * cannot find or that is already paused; Lexy refuses a job not open in Ashby or already mapped. A read
 * a guard needs that does not answer refuses too (fail closed). No tool archives, confirms a backlog,
 * writes the stage catalogue, retries an ingestion or sends the legacy invite: those routes are not
 * in the list below, so the route client cannot even address them.
 *
 * Interviewers: every mapping route is admin-only, so the live tools and the admin reads are
 * `roles: ['admin']` and refused before any request; `ashby.readiness` (interviewer+) tells an
 * interviewer, with a fixed sentence, which admin step is left (design 2.4).
 *
 * The pause reason is a closed list (no free text at all, S8 review): the card shows its label and the
 * route stores a fixed prefix and that label, so no model text reaches the card or the mapping.
 *
 * S8 review (R59): a go-live re-opens dialling for every engagement of the job that was held while it
 * was paused (0152 set_ashby_mapping_status changes the mapping row only; 0130 admit_phone_attempt gates
 * on the status alone; 0186 makes a held row dialable again the moment its cause clears; the activation
 * fence governs new imports only), so the go-live card and descriptions say so. No existing route gives
 * a per-job count of those engagements (the workflow list is one cut page across all jobs, phone health
 * is fleet-wide, the mapping list has no counts), so the card states it in words and shows no count.
 */

import { z } from 'zod';
import { canonicalHash } from '../canonical.js';
import { HELLO_CHRISTY_SCREENING_STAGE_ID } from '../../../integrations/ashby/screening-stage.js';
import {
  HIKU_GO_LIVE_CARD,
  HIKU_GO_LIVE_CONTEXT,
  HIKU_GO_LIVE_FACT as F,
  HIKU_GO_LIVE_LABELS,
  HIKU_GO_LIVE_LINES as L,
  HIKU_GO_LIVE_MISMATCH,
  HIKU_GO_LIVE_TEXT as T,
  HIKU_GO_LIVE_VALUE as V,
  HIKU_PAUSE_REASONS,
  pauseReasonForRoute,
  type HikuPauseReason,
} from '../go-live-messages.js';
import { HIKU_STOP_AGAIN_NOTE } from '../dialler-messages.js';
import { fillTemplate } from '../messages.js';
import { HIKU_READ_ROUTES, OPAQUE_PARAM_RE, UUID_PARAM_RE, type HikuRouteClient, type HikuRouteSpec } from '../route-client.js';
import type { HikuVerifyCheckResult, HikuVerifySpec } from '../verify.js';
import type { HikuHandlerResult, HikuLivePreview, HikuPreviewRefusal, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import { fieldCheck, arr, obj } from './setup-shapers.js';
import { cleanText, uuidOrNull } from './shapers.js';

const MC = '/api/integrations/ashby/mission-control';

/** The Live Jobs routes of this slice (added to the route client's closed list). No archive, no backlog confirm. */
export const HIKU_GO_LIVE_ROUTES = Object.freeze({
  jobs: { method: 'GET', template: `${MC}/jobs`, params: {} },
  jobStages: { method: 'GET', template: `${MC}/jobs/:externalJobId/stages`, params: { externalJobId: 'opaque' } },
  backlogPreview: { method: 'POST', template: `${MC}/mappings/:id/backlog/preview`, params: { id: 'uuid' } },
  mappingCreate: { method: 'POST', template: `${MC}/mappings`, params: {} },
  mappingResume: { method: 'POST', template: `${MC}/mappings/:id/resume`, params: { id: 'uuid' } },
  mappingPause: { method: 'POST', template: `${MC}/mappings/:id/pause`, params: { id: 'uuid' } },
  mappingInterview: { method: 'POST', template: `${MC}/mappings/interview`, params: {} },
} as const satisfies Record<string, HikuRouteSpec>);

export const HIKU_GO_LIVE_ROUTE_LIST: readonly HikuRouteSpec[] = Object.freeze(Object.values(HIKU_GO_LIVE_ROUTES));

const G = HIKU_GO_LIVE_ROUTES;
const R = HIKU_READ_ROUTES;
const ADMIN = ['admin'] as const;
const STAFF = ['admin', 'interviewer'] as const;

/** An Ashby job id as the route takes it, but starting with a letter or digit (R42: never a dot segment). */
const externalJobId = z.string().regex(OPAQUE_PARAM_RE);
const uuid = z.string().regex(UUID_PARAM_RE);

/**
 * Each POST's body, as the wrapped route accepts it (routes/ashby-mission-control.ts), strict: checked
 * before sending, so nothing else ever reaches the route.
 */
const BODY_SCHEMAS: ReadonlyMap<string, z.ZodType> = new Map<string, z.ZodType>([
  [G.backlogPreview.template, z.object({}).strict()],
  [G.mappingCreate.template, z.object({ external_job_id: externalJobId, role_id: uuid }).strict()],
  [G.mappingResume.template, z.object({}).strict()],
  [G.mappingPause.template, z.object({ reason: z.string().min(1).max(200) }).strict()],
  [G.mappingInterview.template, z.object({ external_job_id: externalJobId }).strict()],
]);

export interface HikuGoLiveToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  /** The turn's memo (the route client's per-turn session): at most one backlog count per reply (S8 review S11). */
  turnMemo?: (ctx: HikuToolContext) => Map<string, unknown> | null;
  clock?: () => number;
}

type Obj = Record<string, unknown>;
type Failed = HikuPreviewRefusal;
type Unread = 'not_found' | 'unavailable';

function failed(code: string): Failed {
  return { status: 'failed', code };
}

/** One POST from the list, its body checked against the route's own rules first. */
export async function postChecked(
  deps: HikuGoLiveToolDeps,
  spec: HikuRouteSpec,
  params: Record<string, string>,
  body: Record<string, unknown>,
  ctx: HikuToolContext,
): Promise<HikuHandlerResult> {
  const schema = BODY_SCHEMAS.get(spec.template);
  if (spec.method !== 'POST' || !schema || !schema.safeParse(body).success) return failed('invalid_route_body');
  return deps.routes.call('POST', spec.template, params, body, ctx);
}

function get(deps: HikuGoLiveToolDeps, spec: HikuRouteSpec, params: Record<string, string>, ctx: HikuToolContext): Promise<HikuHandlerResult> {
  return deps.routes.call('GET', spec.template, params, undefined, ctx);
}

/**
 * A per-turn limit hit by a read behind a preview, a read-back or a guard: the loopback cap
 * (`loopback_limit`, R37) or a 429. Passed up as that code (never as "a read didn't answer"), so the
 * engine ends the turn with its own limit wording.
 */
export class HikuReadLimit extends Error {
  constructor(readonly code: 'loopback_limit' | 'rate_limited') {
    super(code);
  }
}

/** A read for a preview, a read-back or a guard: a per-turn limit throws HikuReadLimit. */
async function readGet(deps: HikuGoLiveToolDeps, spec: HikuRouteSpec, params: Record<string, string>, ctx: HikuToolContext): Promise<HikuHandlerResult> {
  const read = await get(deps, spec, params, ctx);
  if (read.status === 'rate_limited') throw new HikuReadLimit('rate_limited');
  if (read.status === 'failed' && read.code === 'loopback_limit') throw new HikuReadLimit('loopback_limit');
  return read;
}

/** A preview with a per-turn limit passed up as its code (no card, no notice: the engine words it). */
function previewLimits<A>(fn: (args: A, ctx: HikuToolContext) => Promise<HikuLivePreview | Failed>): (args: A, ctx: HikuToolContext) => Promise<HikuLivePreview | Failed> {
  return async (args, ctx) => {
    try {
      return await fn(args, ctx);
    } catch (err) {
      if (err instanceof HikuReadLimit) return failed(err.code);
      throw err;
    }
  };
}

/** A read handler with a per-turn limit answered as the route client would have. */
function handlerLimits<A>(fn: (args: A, ctx: HikuToolContext) => Promise<HikuHandlerResult>): (args: A, ctx: HikuToolContext) => Promise<HikuHandlerResult> {
  return async (args, ctx) => {
    try {
      return await fn(args, ctx);
    } catch (err) {
      if (err instanceof HikuReadLimit) return err.code === 'rate_limited' ? { status: 'rate_limited' } : failed(err.code);
      throw err;
    }
  };
}

/** The display-only job title waits at most this long (S8 review S7). */
export const JOB_TITLE_BUDGET_MS = 3_000;

/** A promise or, past the budget, the fallback (the read itself goes on and is still counted). */
function withBudget<T, F>(work: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    (timer as { unref?: () => void }).unref?.();
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** A fixed sentence as a notice through the turn's own guarded append (R29); nothing outside a turn. */
async function tell(ctx: HikuToolContext, text: string): Promise<void> {
  try {
    if (ctx.notice) await ctx.notice(text);
  } catch {
    // the refusal still reaches the model as its code
  }
}

/**
 * A guard's refusal: its code and fixed sentence. The registry posts the sentence when the card is
 * proposed; at confirm time it closes the turn (S8 review S6). `done`: what was asked is already the case.
 */
async function refuse(_ctx: HikuToolContext, code: string, text: string, done = false): Promise<Failed> {
  return done ? { status: 'failed', code, notice: text, done: true } : { status: 'failed', code, notice: text };
}

// ── reads behind the previews and read-backs ──────────────────────────────

export interface MappingView {
  id: string;
  externalJobId: string | null;
  roleId: string | null;
  status: 'enabled' | 'paused' | 'drift' | null;
  kind: 'screening' | 'r1_interview';
  hasAiStage: boolean;
  hasTaStage: boolean;
}

interface MappingsRead {
  mappings: MappingView[];
  truncated: boolean;
  /** Every live mapping's job id when the page was cut (the route sends them then). */
  mappedJobIds: string[] | null;
}

const OPAQUE_RE = /^[A-Za-z0-9_.:-]{1,256}$/;

function opaqueOrNull(value: unknown): string | null {
  return typeof value === 'string' && OPAQUE_RE.test(value) ? value : null;
}

function hashOf(value: unknown): string {
  try {
    return canonicalHash(value);
  } catch {
    return 'unhashable';
  }
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

export function mappingsFrom(raw: unknown): MappingsRead | null {
  const r = obj(raw);
  if (!r || !Array.isArray(r.mappings)) return null;
  const mappings: MappingView[] = [];
  for (const item of arr(r.mappings).slice(0, 1_000)) {
    const m = obj(item);
    const id = uuidOrNull(m?.id);
    if (!m || !id) continue;
    mappings.push({
      id,
      externalJobId: opaqueOrNull(m.externalJobId),
      roleId: uuidOrNull(m.roleId),
      status: m.status === 'enabled' || m.status === 'paused' || m.status === 'drift' ? m.status : null,
      kind: m.kind === 'r1_interview' ? 'r1_interview' : 'screening',
      hasAiStage: m.hasAiStage === true,
      hasTaStage: m.hasTaStage === true,
    });
  }
  const mappedJobIds = Array.isArray(r.mappedJobIds) ? arr(r.mappedJobIds).slice(0, 10_000).map(opaqueOrNull).filter((v): v is string => v !== null) : null;
  return { mappings, truncated: r.truncated === true, mappedJobIds };
}

async function readMappings(deps: HikuGoLiveToolDeps, ctx: HikuToolContext): Promise<MappingsRead | 'unavailable'> {
  const read = await readGet(deps, R.ashbyMappings, {}, ctx);
  const parsed = read.status === 'ok' ? mappingsFrom(read.raw) : null;
  return parsed ?? 'unavailable';
}

/** Is the job mapped (a live mapping of either kind)? null when a cut list cannot say. */
export function jobMapped(read: MappingsRead, jobId: string): boolean | null {
  if (read.mappings.some((m) => m.externalJobId === jobId)) return true;
  if (!read.truncated) return false;
  return read.mappedJobIds ? read.mappedJobIds.includes(jobId) : null;
}

interface RoleView {
  id: string;
  title: string | null;
  botType: 'cold' | 'warm' | 'reactivation' | null;
  /** null for a phone (Christy) agent; the R1 kind otherwise. */
  kind: string | null;
  ownerId: string | null;
  questionCount: number;
  /** sha256 of the question list as stored (S8 review S5: a changed list supersedes a go-live card). */
  questionsHash: string;
  hasScorecard: boolean;
  scorecardVersionId: string | null;
}

export function roleFrom(raw: unknown, wanted: string): RoleView | null {
  const r = obj(raw);
  const id = uuidOrNull(r?.id);
  if (!r || id !== wanted.toLowerCase()) return null;
  const bot = r.bot_type === 'cold' || r.bot_type === 'warm' || r.bot_type === 'reactivation' ? r.bot_type : null;
  return {
    id,
    title: cleanText(r.title, 120),
    botType: bot,
    kind: typeof r.interview_kind === 'string' && r.interview_kind.trim() !== '' ? r.interview_kind.slice(0, 64) : null,
    ownerId: uuidOrNull(r.owner_id),
    questionCount: arr(r.screening_template).length,
    questionsHash: hashOf(r.screening_template ?? null),
    hasScorecard: uuidOrNull(r.active_scorecard_version_id) !== null,
    scorecardVersionId: uuidOrNull(r.active_scorecard_version_id),
  };
}

async function readRole(deps: HikuGoLiveToolDeps, roleId: string, ctx: HikuToolContext): Promise<RoleView | Unread> {
  const read = await readGet(deps, R.roleGet, { id: roleId }, ctx);
  if (read.status === 'failed' && read.httpStatus === 404) return 'not_found';
  if (read.status !== 'ok') return 'unavailable';
  return roleFrom(read.raw, roleId) ?? 'unavailable';
}

interface JobView {
  id: string;
  /** The title as the route sent it, cut (R51: cleaned only for the few jobs shown, see jobTitle). */
  rawTitle: string | null;
  status: 'open' | 'closed' | 'draft' | 'archived' | null;
}

function jobStatus(value: unknown): JobView['status'] {
  return value === 'Open' ? 'open' : value === 'Closed' ? 'closed' : value === 'Draft' ? 'draft' : value === 'Archived' ? 'archived' : null;
}

export const JOBS_SCAN_MAX = 1_000;
const TITLE_RAW_MAX = 400;

/** A job's title for a card or the model's untrusted block: cleaned, redacted, at most 200 characters. */
function jobTitle(job: JobView): string | null {
  return cleanText(job.rawTitle, 200);
}

export function jobsFrom(raw: unknown): { jobs: JobView[]; truncated: boolean; withheld: number | null } | null {
  const r = obj(raw);
  if (!r || !Array.isArray(r.jobs)) return null;
  const jobs: JobView[] = [];
  for (const item of arr(r.jobs).slice(0, JOBS_SCAN_MAX)) {
    const j = obj(item);
    const id = opaqueOrNull(j?.id);
    if (!j || !id) continue;
    jobs.push({ id, rawTitle: typeof j.title === 'string' ? j.title.slice(0, TITLE_RAW_MAX) : null, status: jobStatus(j.status) });
  }
  return { jobs, truncated: r.truncated === true || arr(r.jobs).length > JOBS_SCAN_MAX, withheld: count(r.withheld) };
}

async function readJob(deps: HikuGoLiveToolDeps, jobId: string, ctx: HikuToolContext): Promise<JobView | Unread> {
  const read = await readGet(deps, G.jobs, {}, ctx);
  const parsed = read.status === 'ok' ? jobsFrom(read.raw) : null;
  if (!parsed) return 'unavailable';
  return parsed.jobs.find((j) => j.id === jobId) ?? 'not_found';
}

interface StageView {
  id: string;
  title: string | null;
  type: string | null;
  order: number | null;
}

const STAGE_TYPE_RE = /^[A-Za-z][A-Za-z_]{0,39}$/;

export function stagesFrom(raw: unknown): StageView[] | null {
  const r = obj(raw);
  if (!r || !Array.isArray(r.stages)) return null;
  const out: StageView[] = [];
  for (const item of arr(r.stages).slice(0, 100)) {
    const s = obj(item);
    const id = opaqueOrNull(s?.id);
    if (!s || !id) continue;
    out.push({
      id,
      title: cleanText(s.title, 120),
      type: typeof s.type === 'string' && STAGE_TYPE_RE.test(s.type) ? s.type : null,
      order: count(s.orderInInterviewPlan),
    });
  }
  return out;
}

async function readStages(deps: HikuGoLiveToolDeps, jobId: string, ctx: HikuToolContext): Promise<StageView[] | 'unavailable'> {
  const read = await readGet(deps, G.jobStages, { externalJobId: jobId }, ctx);
  const parsed = read.status === 'ok' ? stagesFrom(read.raw) : null;
  return parsed ?? 'unavailable';
}

/** Ashby Live Jobs health: `ok`, `degraded`, `idle`, or null when unreadable. */
async function readAshbyStatus(deps: HikuGoLiveToolDeps, ctx: HikuToolContext): Promise<string | 'unavailable'> {
  const read = await readGet(deps, R.ashbyHealth, {}, ctx);
  const status = read.status === 'ok' ? obj(read.raw)?.status : null;
  return typeof status === 'string' && /^[a-z_]{1,32}$/.test(status) ? status : 'unavailable';
}

interface PhoneView {
  /** Phone screening switched on (null when unreadable). */
  enabled: boolean | null;
  /** The calling halt: true / false, null when it cannot be read. */
  halted: boolean | null;
  windowOpen: boolean | null;
  openIst: string | null;
  closeIst: string | null;
}

const HHMM = /^\d{2}:\d{2}$/;

export function phoneFrom(raw: unknown): PhoneView {
  const r = obj(raw) ?? {};
  const admission = obj(r.admission);
  const window = obj(r.window);
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : null,
    halted: admission && typeof admission.halted === 'boolean' ? admission.halted : null,
    windowOpen: window && typeof window.open_now === 'boolean' ? window.open_now : null,
    openIst: window && typeof window.open_ist === 'string' && HHMM.test(window.open_ist) ? window.open_ist : null,
    closeIst: window && typeof window.close_ist === 'string' && HHMM.test(window.close_ist) ? window.close_ist : null,
  };
}

async function readPhone(deps: HikuGoLiveToolDeps, ctx: HikuToolContext): Promise<PhoneView> {
  const read = await readGet(deps, R.phoneHealth, {}, ctx);
  if (read.status !== 'ok') return { enabled: null, halted: null, windowOpen: null, openIst: null, closeIst: null };
  return phoneFrom(read.raw);
}

// ── card pieces ───────────────────────────────────────────────────────────

type Fact = { label: string; value: string };

function botLabel(bot: RoleView['botType']): string {
  return bot === 'cold' ? V.botCold : bot === 'warm' ? V.botWarm : bot === 'reactivation' ? V.botReactivation : V.notSet;
}

function statusLabel(status: MappingView['status'] | 'none'): string {
  return status === 'enabled' ? V.live : status === 'paused' ? V.paused : status === 'drift' ? V.drift : status === 'none' ? V.none : V.unknown;
}

function jobStatusLabel(status: JobView['status']): string {
  return status ? status.charAt(0).toUpperCase() + status.slice(1) : V.unknown;
}

function christyStage(stages: readonly StageView[]): StageView | null {
  return stages.find((s) => s.id === HELLO_CHRISTY_SCREENING_STAGE_ID) ?? null;
}

/** What the card says about whether calls start now (phone screening, the halt, the window). */
function phoneLine(phone: PhoneView): string {
  if (phone.enabled === false) return L.phoneOff;
  if (phone.halted === true) return L.halted;
  if (phone.halted === null || phone.enabled === null) return L.phoneUnknown;
  if (phone.windowOpen === false) return fillTemplate(L.windowClosed, { open: phone.openIst ?? V.unknown });
  if (phone.windowOpen === true) return L.windowOpen;
  return L.phoneUnknown;
}

function phoneFacts(phone: PhoneView): Fact[] {
  const halt = phone.halted === true ? V.on : phone.halted === false ? V.off : V.unknown;
  const window = phone.windowOpen === true && phone.openIst && phone.closeIst
    ? fillTemplate(V.windowOpen, { open: phone.openIst, close: phone.closeIst })
    : phone.windowOpen === false && phone.openIst
      ? fillTemplate(V.windowClosed, { open: phone.openIst })
      : V.unknown;
  return [{ label: F.halt, value: halt }, { label: F.window, value: window }];
}

function agentFacts(role: RoleView | null, userId: string): Fact[] {
  if (!role) return [{ label: F.agent, value: V.unknown }];
  return [
    { label: F.agent, value: role.title ?? V.notSet },
    { label: F.botType, value: botLabel(role.botType) },
    { label: F.agentOwner, value: role.ownerId === null ? V.unknown : role.ownerId === userId.toLowerCase() ? V.you : V.otherStaff },
  ];
}

function jobFacts(job: JobView | Unread, jobId: string): Fact[] {
  const title = job === 'not_found' ? V.jobUnlisted : job === 'unavailable' ? V.unknown : jobTitle(job) ?? V.unknown;
  return [{ label: F.job, value: title }, { label: F.jobId, value: jobId }];
}

// ── the tools ─────────────────────────────────────────────────────────────

export const listJobsInput = z.object({ query: z.string().trim().min(1).max(100).optional() }).strict();
export const jobStagesInput = z.object({ external_job_id: externalJobId }).strict();
export const mappingIdInput = z.object({ mapping_id: uuid }).strict();
export const readinessInput = z.object({ role_id: uuid }).strict();
export const createMappingInput = z.object({ external_job_id: externalJobId, role_id: uuid }).strict();
export const enableMappingInput = mappingIdInput;
export const pauseMappingInput = z
  .object({
    mapping_id: uuid,
    // Run-5 finding A2: pausing is the safe direction, so the reason never holds the card up: optional,
    // `other` when the user gave none (the card shows it, and the user can decline and say why).
    reason: z.enum(Object.keys(HIKU_PAUSE_REASONS) as [HikuPauseReason, ...HikuPauseReason[]]).optional(),
  })
  .strict();
export const mapAiInterviewInput = z.object({ external_job_id: externalJobId }).strict();

type ListJobsArgs = z.infer<typeof listJobsInput>;
type JobStagesArgs = z.infer<typeof jobStagesInput>;
type MappingIdArgs = z.infer<typeof mappingIdInput>;
type ReadinessArgs = z.infer<typeof readinessInput>;
type CreateArgs = z.infer<typeof createMappingInput>;
type PauseArgs = z.infer<typeof pauseMappingInput>;
type LexyArgs = z.infer<typeof mapAiInterviewInput>;

export const LIST_JOBS_MAX = 30;

function untrustedBlock(source: string, lines: string[]): Array<{ source: string; text: string }> {
  const text = lines.filter((l) => l !== '').join('\n');
  return text === '' ? [] : [{ source, text }];
}

/** `ashby.list_jobs`: ids and statuses in `data`; the titles (other people's text) as untrusted text. */
export function shapeJobs(raw: unknown, args: ListJobsArgs): HikuShapedResult {
  const parsed = jobsFrom(raw) ?? { jobs: [], truncated: false, withheld: null };
  const query = typeof args.query === 'string' ? args.query.toLowerCase() : '';
  const matched = query === '' ? parsed.jobs : parsed.jobs.filter((j) => (j.rawTitle ?? '').toLowerCase().includes(query));
  const shown = matched.slice(0, LIST_JOBS_MAX);
  return {
    data: {
      jobs: shown.map((j) => ({ external_job_id: j.id, status: j.status })),
      total: matched.length,
      truncated: matched.length > LIST_JOBS_MAX || parsed.truncated,
      withheld: parsed.withheld,
    },
    untrusted: untrustedBlock('ashby_job_titles', shown.map((j) => {
      const title = jobTitle(j);
      return title ? `${j.id}: ${title}` : '';
    })),
    summary: { job_count: shown.length, total: matched.length },
  };
}

/** `ashby.job_stages`: ids, kinds, order and which one is the Hello Christy stage; names as untrusted text. */
export function shapeStages(raw: unknown, args: JobStagesArgs): HikuShapedResult {
  const stages = stagesFrom(raw) ?? [];
  return {
    data: {
      external_job_id: args.external_job_id,
      stages: stages.map((s) => ({ stage_id: s.id, type: s.type, order: s.order, starts_christy: s.id === HELLO_CHRISTY_SCREENING_STAGE_ID })),
      has_christy_stage: christyStage(stages) !== null,
      empty: stages.length === 0,
    },
    untrusted: untrustedBlock('ashby_stage_names', stages.map((s) => (s.title ? `${s.id}: ${s.title}` : ''))),
    summary: { stage_count: stages.length },
  };
}

/** `ashby.backlog_preview`: how many applications sit in the mapping's stage now (a count only). */
export function shapeBacklog(raw: unknown, args: MappingIdArgs): HikuShapedResult {
  const preview = obj(obj(raw)?.preview) ?? {};
  return {
    data: {
      mapping_id: args.mapping_id,
      waiting_in_stage: count(preview.expectedCount),
      cap: count(preview.cap),
    },
  };
}

function shapeWritten(raw: unknown, fallbackId: string | null, status: string, kind?: string): HikuShapedResult {
  const r = obj(raw) ?? {};
  const data: Obj = { mapping_id: uuidOrNull(r.id) ?? fallbackId, status };
  if (kind) data.kind = kind;
  return { data };
}

export type ReadinessStep = 'not_a_christy_agent' | 'add_questions' | 'add_scorecard' | 'map_job' | 'go_live' | 'live';

export function readinessStep(role: RoleView, mappings: readonly MappingView[]): ReadinessStep {
  if (role.kind !== null) return 'not_a_christy_agent';
  if (role.questionCount === 0) return 'add_questions';
  if (!role.hasScorecard) return 'add_scorecard';
  const own = mappings.filter((m) => m.roleId === role.id && m.kind === 'screening');
  if (own.length === 0) return 'map_job';
  return own.some((m) => m.status === 'enabled') ? 'live' : 'go_live';
}

/** One backlog count per job per user in this window (S8 review S11). */
export const BACKLOG_PREVIEW_COOLDOWN_MS = 10 * 60 * 1000;

export function createGoLiveTools(deps: HikuGoLiveToolDeps): HikuToolDefinition[] {
  const clock = deps.clock ?? Date.now;
  /** `user:mapping` -> when its backlog was last counted (bounded at 1,000 entries). */
  const backlogSeen = new Map<string, number>();
  // ── read-backs (design 2.8) ──
  const unavailable = (name: string): HikuVerifyCheckResult[] => [{ name, outcome: 'unavailable' }];

  const createVerify: HikuVerifySpec<CreateArgs> = {
    name: 'the mapping read-back',
    reads: 1,
    mismatchTemplate: HIKU_GO_LIVE_MISMATCH,
    async run({ args, raw, ctx, mode }) {
      const maps = await readMappings(deps, ctx);
      if (maps === 'unavailable') return unavailable('the mapping read-back');
      const id = uuidOrNull(obj(raw)?.id);
      let m = id ? maps.mappings.find((x) => x.id === id) ?? null : null;
      // Reconcile (R30, raw null): the job was unmapped when the card was made, so a screening mapping
      // of this job and agent now is the one this action created.
      if (!m && mode === 'reconcile') {
        m = maps.mappings.find((x) => x.externalJobId === args.external_job_id && x.roleId === args.role_id.toLowerCase() && x.kind === 'screening') ?? null;
      }
      if (!m) return maps.truncated ? unavailable('the mapping read-back') : [{ name: 'mapping', outcome: 'different', field: 'the new mapping' }];
      const checks = [
        fieldCheck('agent', 'the agent on the mapping', args.role_id.toLowerCase(), m.roleId),
        fieldCheck('job', 'the Ashby job on the mapping', args.external_job_id, m.externalJobId),
      ];
      if (mode === 'after_execute') checks.push(fieldCheck('status', 'the mapping status', 'paused', m.status));
      return checks;
    },
  };

  const enableVerify: HikuVerifySpec<MappingIdArgs> = {
    name: 'the mapping read-back',
    reads: 3,
    mismatchTemplate: HIKU_GO_LIVE_MISMATCH,
    async run({ args, ctx, mode }) {
      const maps = await readMappings(deps, ctx);
      if (maps === 'unavailable') return unavailable('the mapping read-back');
      const m = maps.mappings.find((x) => x.id === args.mapping_id.toLowerCase());
      if (!m) return mode === 'reconcile' || maps.truncated ? unavailable('the mapping read-back') : [{ name: 'mapping', outcome: 'different', field: 'the mapping' }];
      const checks: HikuVerifyCheckResult[] = [fieldCheck('status', 'the mapping status', 'enabled', m.status)];
      // Reconcile asks one thing only: is the mapping live (applied) or not.
      if (mode === 'reconcile') return checks;
      // S8 review S3 (R59): the calling halt and Ashby health are CONTEXT, not part of "did it apply".
      // Recorded ok with their reading; when calls may not start, a fixed sentence closes the turn and
      // the model gets the facts (so it never says calls are starting).
      const haltRead = await get(deps, R.phoneHaltState, {}, ctx).catch(() => null);
      const phone = haltRead && haltRead.status === 'ok' ? phoneFrom(haltRead.raw) : null;
      const health = await readAshbyStatus(deps, ctx).catch(() => 'unavailable' as const);
      const phoneOff = phone?.enabled === false;
      const halted = phone?.halted ?? null;
      checks.push({
        name: "Christy's calling state",
        outcome: 'ok',
        detail: phone === null ? 'unreadable' : phoneOff ? 'phone_screening_off' : halted ? 'halted' : 'running',
        facts: { halted, phone_enabled: phone?.enabled ?? null },
        ...(phoneOff ? { notice: HIKU_GO_LIVE_CONTEXT.phoneOff } : halted === true ? { notice: HIKU_GO_LIVE_CONTEXT.halted } : {}),
      });
      checks.push({
        name: 'Ashby health',
        outcome: 'ok',
        detail: health,
        facts: { ashby_healthy: health === 'unavailable' ? null : health === 'ok' },
        ...(health !== 'ok' && health !== 'unavailable' ? { notice: HIKU_GO_LIVE_CONTEXT.ashbyNotOk } : {}),
      });
      return checks;
    },
  };

  const pauseVerify: HikuVerifySpec<PauseArgs> = {
    name: 'the mapping read-back',
    reads: 1,
    mismatchTemplate: HIKU_GO_LIVE_MISMATCH,
    async run({ args, ctx, mode }) {
      const maps = await readMappings(deps, ctx);
      if (maps === 'unavailable') return unavailable('the mapping read-back');
      const m = maps.mappings.find((x) => x.id === args.mapping_id.toLowerCase());
      if (!m) return mode === 'reconcile' || maps.truncated ? unavailable('the mapping read-back') : [{ name: 'mapping', outcome: 'different', field: 'the mapping' }];
      return [fieldCheck('status', 'the mapping status', 'paused', m.status)];
    },
  };

  const lexyVerify: HikuVerifySpec<LexyArgs> = {
    name: 'the mapping read-back',
    reads: 1,
    mismatchTemplate: HIKU_GO_LIVE_MISMATCH,
    async run({ args, raw, ctx, mode }) {
      const maps = await readMappings(deps, ctx);
      if (maps === 'unavailable') return unavailable('the mapping read-back');
      const id = uuidOrNull(obj(raw)?.id);
      let m = id ? maps.mappings.find((x) => x.id === id) ?? null : null;
      if (!m && mode === 'reconcile') m = maps.mappings.find((x) => x.externalJobId === args.external_job_id && x.kind === 'r1_interview') ?? null;
      if (!m) return maps.truncated ? unavailable('the mapping read-back') : [{ name: 'mapping', outcome: 'different', field: 'the new mapping' }];
      const checks = [
        fieldCheck('kind', 'the mapping kind', 'r1_interview', m.kind),
        fieldCheck('job', 'the Ashby job on the mapping', args.external_job_id, m.externalJobId),
      ];
      if (mode === 'after_execute') checks.push(fieldCheck('status', 'the mapping status', 'enabled', m.status));
      return checks;
    },
  };

  // ── previews (design 4 step 1: from current state, side-effect free) ──

  async function previewCreate(args: CreateArgs, ctx: HikuToolContext): Promise<HikuLivePreview | Failed> {
    const role = await readRole(deps, args.role_id, ctx);
    if (role === 'not_found') return refuse(ctx, 'agent_not_found', T.agentNotFound);
    if (role === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    if (role.kind !== null) return refuse(ctx, 'r1_agent', T.r1Agent);
    const maps = await readMappings(deps, ctx);
    if (maps === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    const mapped = jobMapped(maps, args.external_job_id);
    if (mapped === null) return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    if (mapped) return refuse(ctx, 'job_already_mapped', T.jobAlreadyMapped);
    const job = await readJob(deps, args.external_job_id, ctx);
    if (job === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    if (job === 'not_found') return refuse(ctx, 'job_not_found', T.jobNotFound);
    const stages = await readStages(deps, args.external_job_id, ctx);
    if (stages === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    const stage = christyStage(stages);
    // The job title is material too: the admin recognises the job by it, so a renamed job gets a fresh card.
    const material = { role_id: role.id, external_job_id: args.external_job_id, job_title: jobTitle(job), current_mapping: 'none', stage_in_plan: stage !== null };
    return {
      preview: {
        title: HIKU_GO_LIVE_CARD.createTitle,
        facts: [
          ...agentFacts(role, ctx.userId),
          ...jobFacts(job, args.external_job_id),
          { label: F.jobStatus, value: jobStatusLabel(job.status) },
          { label: F.stage, value: stage?.title ?? V.christyStage },
          { label: F.stageInPlan, value: stage ? V.yes : V.no },
          { label: F.mappingNow, value: V.none },
          { label: F.mappingAfter, value: V.pausedAfter },
        ],
        lines: stage ? [L.createPaused] : [L.createPaused, L.createStageMissing],
        ...material,
      },
      material,
    };
  }

  /** A mapping the list does not hold: deleted (archived) or, when the list was cut, beyond it (S8 review S8). */
  function missingMapping(ctx: HikuToolContext, maps: MappingsRead, pause = false): Promise<Failed> {
    if (maps.truncated) return refuse(ctx, 'mapping_beyond_list', pause ? T.mappingBeyondListPause : T.mappingBeyondList);
    return refuse(ctx, 'mapping_not_found', T.mappingNotFound);
  }

  async function previewEnable(args: MappingIdArgs, ctx: HikuToolContext): Promise<HikuLivePreview | Failed> {
    const maps = await readMappings(deps, ctx);
    if (maps === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    const m = maps.mappings.find((x) => x.id === args.mapping_id.toLowerCase());
    // Only mappings Live Jobs lists can be proposed: an id the list does not hold (never shown,
    // invented, or archived, which the list leaves out) gets no card.
    if (!m) return missingMapping(ctx, maps);
    if (m.kind === 'r1_interview') return refuse(ctx, 'not_a_christy_mapping', T.notChristyMapping);
    if (m.status === 'enabled') return refuse(ctx, 'already_live', T.alreadyLive, true);
    if (m.status === 'drift') return refuse(ctx, 'mapping_drift', T.mappingDrift);
    if (m.status !== 'paused' || !m.hasAiStage || !m.hasTaStage || !m.roleId || !m.externalJobId) {
      return refuse(ctx, 'mapping_incomplete', T.mappingIncomplete);
    }
    const roleId = m.roleId;
    const jobId = m.externalJobId;
    // S8 review S7: the independent reads run together (the same count against the turn's cap). The
    // job title is display only and read with a short budget: GET /jobs walks Ashby's directory (the
    // route caches it for 60 s), so a cold walk never holds the card back.
    const jobRead = readJob(deps, jobId, ctx).catch((): Unread => 'unavailable');
    const [role, health, stages, phone] = await Promise.all([
      readRole(deps, roleId, ctx),
      readAshbyStatus(deps, ctx),
      readStages(deps, jobId, ctx),
      readPhone(deps, ctx),
    ]);
    if (role === 'not_found') return refuse(ctx, 'agent_not_found', T.agentNotFound);
    if (role === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    if (role.kind !== null) return refuse(ctx, 'r1_agent', T.r1Agent);
    if (role.questionCount === 0) return refuse(ctx, 'agent_has_no_questions', T.noQuestions);
    if (!role.hasScorecard) return refuse(ctx, 'agent_has_no_scorecard', T.noScorecard);
    if (health === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    if (health !== 'ok') return refuse(ctx, 'ashby_not_healthy', T.ashbyNotOk);
    if (stages === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    // The list route gives no mapping's stage id, only whether one is set (S8 review S12): the guard asks
    // for the Hello Christy stage, the stage every mapping since 2026-09-29 is created with (fail
    // closed for an older mapping set to another stage), and the card never names a stage it did not read.
    if (!christyStage(stages)) return refuse(ctx, 'trigger_stage_missing', T.stageMissing);
    const job = await withBudget(jobRead, JOB_TITLE_BUDGET_MS, 'unavailable' as const);
    // S8 review S5: every fact a click relies on is material (a change supersedes the card); the job
    // title is display only.
    const material = {
      mapping_status: m.status,
      role_id: roleId,
      external_job_id: jobId,
      halted: phone.halted,
      phone_enabled: phone.enabled,
      bot_type: role.botType,
      question_count: role.questionCount,
      questions_hash: role.questionsHash,
      scorecard_version_id: role.scorecardVersionId,
    };
    return {
      preview: {
        title: HIKU_GO_LIVE_CARD.enableTitle,
        facts: [
          ...agentFacts(role, ctx.userId),
          { label: F.questions, value: String(role.questionCount) },
          { label: F.scorecard, value: V.set },
          ...jobFacts(job, jobId),
          { label: F.stage, value: V.mappingStage },
          { label: F.christyInPlan, value: V.yes },
          { label: F.mappingNow, value: statusLabel(m.status) },
          { label: F.mappingAfter, value: V.liveAfter },
          ...phoneFacts(phone),
        ],
        lines: [L.enableWho, phoneLine(phone)],
        mapping_id: m.id,
        ...material,
      },
      material,
    };
  }

  async function previewPause(args: PauseArgs, ctx: HikuToolContext): Promise<HikuLivePreview | Failed> {
    const maps = await readMappings(deps, ctx);
    if (maps === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    const m = maps.mappings.find((x) => x.id === args.mapping_id.toLowerCase());
    if (!m) return missingMapping(ctx, maps, true);
    if (m.status === 'paused') return refuse(ctx, 'already_paused', T.alreadyPaused, true);
    // Display only (the pause is the safe direction): an unreadable agent or job is shown as unknown.
    const [role, job] = await Promise.all([
      m.roleId ? readRole(deps, m.roleId, ctx) : Promise.resolve(null),
      m.externalJobId ? withBudget(readJob(deps, m.externalJobId, ctx).catch((): Unread => 'unavailable'), JOB_TITLE_BUDGET_MS, 'unavailable' as const) : Promise.resolve('unavailable' as const),
    ]);
    const material = { mapping_status: m.status, role_id: m.roleId, external_job_id: m.externalJobId };
    const facts: Fact[] = [
      ...jobFacts(job, m.externalJobId ?? V.unknown),
      { label: F.kind, value: m.kind === 'r1_interview' ? V.lexy : V.christy },
      ...(m.kind === 'screening' ? agentFacts(role && typeof role === 'object' ? role : null, ctx.userId).slice(0, 1) : []),
      { label: F.mappingNow, value: statusLabel(m.status) },
      { label: F.mappingAfter, value: V.paused },
      { label: F.reason, value: HIKU_PAUSE_REASONS[args.reason ?? 'other'] },
    ];
    return {
      preview: {
        title: HIKU_GO_LIVE_CARD.pauseTitle,
        facts,
        lines: [m.kind === 'r1_interview' ? L.pauseLexy : L.pauseChristy],
        mapping_id: m.id,
        ...material,
      },
      material,
    };
  }

  async function previewLexy(args: LexyArgs, ctx: HikuToolContext): Promise<HikuLivePreview | Failed> {
    const job = await readJob(deps, args.external_job_id, ctx);
    if (job === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    if (job === 'not_found') return refuse(ctx, 'job_not_found', T.jobNotFound);
    if (job.status !== 'open') return refuse(ctx, 'job_not_open', T.jobNotOpen);
    const maps = await readMappings(deps, ctx);
    if (maps === 'unavailable') return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    const mapped = jobMapped(maps, args.external_job_id);
    if (mapped === null) return refuse(ctx, 'check_unavailable', T.checkUnavailable);
    if (mapped) return refuse(ctx, 'job_already_mapped', T.jobAlreadyMapped);
    const material = { external_job_id: args.external_job_id, job_title: jobTitle(job), job_status: job.status, current_mapping: 'none' };
    return {
      preview: {
        title: HIKU_GO_LIVE_CARD.lexyTitle,
        facts: [
          ...jobFacts(job, args.external_job_id),
          { label: F.jobStatus, value: jobStatusLabel(job.status) },
          { label: F.kind, value: V.lexy },
          { label: F.mappingNow, value: V.none },
          { label: F.mappingAfter, value: V.liveAtOnce },
        ],
        lines: [L.lexyLive],
        ...material,
      },
      material,
    };
  }

  return [
    {
      name: 'ashby.list_jobs',
      class: 'read',
      roles: ADMIN,
      capability: 'reads',
      description:
        "Lists Ashby's job directory to pick a job: Ashby job id and status (open, closed, draft, archived), at most 30, with an optional text filter on the title. Titles come as untrusted text. Confidential jobs are not listed (withheld counts them). Admins only.",
      input: listJobsInput,
      label: 'Reading the Ashby jobs',
      handler: (_args: ListJobsArgs, ctx) => get(deps, G.jobs, {}, ctx),
      shaper: (raw, args) => shapeJobs(raw, args as ListJobsArgs),
    },
    {
      name: 'ashby.job_stages',
      class: 'read',
      roles: ADMIN,
      capability: 'reads',
      description:
        "Reads one Ashby job's interview plan: stage ids, types and order, and whether it has the Hello Christy stage that starts Christy's call. Stage names come as untrusted text. Admins only.",
      input: jobStagesInput,
      label: 'Reading the job stages',
      handler: (args: JobStagesArgs, ctx) => get(deps, G.jobStages, { externalJobId: args.external_job_id }, ctx),
      shaper: (raw, args) => shapeStages(raw, args as JobStagesArgs),
    },
    {
      name: 'ashby.backlog_preview',
      class: 'read',
      roles: ADMIN,
      capability: 'reads',
      description:
        "Counts the applications sitting in a LIVE Christy mapping's stage in Ashby (waiting_in_stage); those Christy has not started on are only called if an admin imports them on Live Jobs. Refused with mapping_not_enabled for a paused mapping. It walks Ashby's application list and records a short-lived count on Live Jobs, so at most one per reply and one per job every 10 minutes (backlog_preview_limited: the user has been told). Admins only.",
      input: mappingIdInput,
      label: 'Counting who is waiting',
      handler: handlerLimits(async (args: MappingIdArgs, ctx: HikuToolContext): Promise<HikuHandlerResult> => {
        // The route answers a paused mapping with a bare 409; this read says which case it is first.
        // S8 review S11: the route walks Ashby (up to 50 pages) and inserts a snapshot row, with no card:
        // at most one per reply (the turn's memo) and one per job per user every 10 minutes (this
        // process's memory: another machine, or a restart, allows one more).
        const memo = deps.turnMemo?.(ctx) ?? null;
        const key = `${ctx.userId}:${args.mapping_id.toLowerCase()}`;
        const now = clock();
        const last = backlogSeen.get(key);
        if (memo?.has('backlog_preview') || (last !== undefined && now - last < BACKLOG_PREVIEW_COOLDOWN_MS)) {
          await tell(ctx, T.backlogLimited);
          return failed('backlog_preview_limited');
        }
        const maps = await readMappings(deps, ctx);
        if (maps === 'unavailable') return failed('mappings_unavailable');
        const m = maps.mappings.find((x) => x.id === args.mapping_id.toLowerCase());
        if (!m) {
          if (maps.truncated) await tell(ctx, T.mappingBeyondList);
          return failed(maps.truncated ? 'mapping_beyond_list' : 'mapping_not_found');
        }
        if (m.kind === 'r1_interview') return failed('not_a_christy_mapping');
        if (m.status !== 'enabled') return failed('mapping_not_enabled');
        memo?.set('backlog_preview', true);
        if (backlogSeen.size >= 1_000 && !backlogSeen.has(key)) backlogSeen.delete(backlogSeen.keys().next().value as string);
        backlogSeen.set(key, now);
        return postChecked(deps, G.backlogPreview, { id: m.id }, {}, ctx);
      }),
      shaper: (raw, args) => shapeBacklog(raw, args as MappingIdArgs),
    },
    {
      name: 'ashby.readiness',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description:
        "What an agent still needs before Christy calls for it: question count, scorecard, its Ashby mappings and next_step (add_questions, add_scorecard, map_job, go_live, live, not_a_christy_agent). Mapping a job and going live are admin steps: an interviewer has been told so when one is next.",
      input: readinessInput,
      label: 'Checking what going live needs',
      handler: handlerLimits(async (args: ReadinessArgs, ctx: HikuToolContext): Promise<HikuHandlerResult> => {
        const roleRead = await get(deps, R.roleGet, { id: args.role_id }, ctx);
        if (roleRead.status !== 'ok') return roleRead;
        const role = roleFrom(roleRead.raw, args.role_id);
        if (!role) return failed('bad_response');
        const maps = await readMappings(deps, ctx);
        if (maps === 'unavailable') return failed('mappings_unavailable');
        const step = readinessStep(role, maps.mappings);
        if (ctx.role !== 'admin' && (step === 'map_job' || step === 'go_live')) await tell(ctx, T.adminStep);
        const own = maps.mappings.filter((m) => m.roleId === role.id);
        return { status: 'ok', raw: { role, mappings: own, step, truncated: maps.truncated } };
      }),
      shaper: (raw) => {
        const r = obj(raw) ?? {};
        const role = obj(r.role) ?? {};
        return {
          data: {
            role_id: uuidOrNull(role.id),
            kind: typeof role.kind === 'string' ? 'r1' : 'phone',
            question_count: count(role.questionCount),
            has_scorecard: role.hasScorecard === true,
            mappings: arr(r.mappings).map(obj).filter((m): m is Obj => m !== null).slice(0, 20)
              .map((m) => ({ mapping_id: uuidOrNull(m.id), external_job_id: opaqueOrNull(m.externalJobId), status: m.status ?? null, kind: m.kind === 'r1_interview' ? 'r1_interview' : 'screening' })),
            next_step: typeof r.step === 'string' ? r.step : null,
            mappings_truncated: r.truncated === true,
          },
        };
      },
    },
    {
      name: 'ashby.create_mapping',
      class: 'live',
      roles: ADMIN,
      capability: 'ashby_go_live',
      description:
        "Maps a Christy (phone) agent to an Ashby job, PAUSED: nothing starts until ashby.enable_mapping. Needs the user to confirm a card the server builds; you get awaiting_confirmation and must stop. Refused for a Lexy (R1) agent, a job not in Ashby's job list, or a job already mapped (the user has been told). Admins only.",
      input: createMappingInput,
      label: 'Mapping the agent to the job',
      materialFields: ['role_id', 'external_job_id', 'job_title', 'current_mapping', 'stage_in_plan'],
      confirmLabel: HIKU_GO_LIVE_LABELS.create,
      // S8 review S1 (R59): the mapping is created PAUSED, so a verified create unlocks only "mapped".
      claimKinds: ['map'],
      checkWhere: 'Live Jobs',
      previewFailedNotice: T.checkUnavailable,
      preview: previewLimits(previewCreate),
      handler: (args: CreateArgs, ctx) => postChecked(deps, G.mappingCreate, {}, { external_job_id: args.external_job_id, role_id: args.role_id }, ctx),
      shaper: (raw) => shapeWritten(raw, null, 'paused'),
      verify: createVerify,
    },
    {
      name: 'ashby.enable_mapping',
      class: 'live',
      roles: ADMIN,
      capability: 'ashby_go_live',
      description:
        `Puts a paused Christy mapping live. ${L.enableWho} Needs the user to confirm a card the server builds; you get awaiting_confirmation and must stop. Refused (the user has been told) when the agent has no questions or no scorecard, the mapping is live, drifted, incomplete, a Lexy mapping or not on Live Jobs, Ashby health is not ok, or the job plan lacks the Hello Christy stage. Admins only.`,
      input: enableMappingInput,
      label: 'Putting the job live',
      materialFields: ['mapping_status', 'role_id', 'external_job_id', 'halted', 'phone_enabled', 'bot_type', 'question_count', 'questions_hash', 'scorecard_version_id'],
      confirmLabel: HIKU_GO_LIVE_LABELS.enable,
      claimKinds: ['live', 'christy'],
      checkWhere: 'Live Jobs',
      previewFailedNotice: T.checkUnavailable,
      preview: previewLimits(previewEnable),
      handler: (args: MappingIdArgs, ctx) => postChecked(deps, G.mappingResume, { id: args.mapping_id.toLowerCase() }, {}, ctx),
      shaper: (raw, args) => shapeWritten(raw, (args as MappingIdArgs).mapping_id.toLowerCase(), 'enabled'),
      verify: enableVerify,
    },
    {
      name: 'ashby.pause_mapping',
      class: 'live',
      roles: ADMIN,
      capability: 'ashby_go_live',
      description:
        "Pauses a live Ashby mapping so Christy starts no new calls for that job (for a Lexy mapping: no new bookings). reason is optional, one of job_on_hold, hiring_paused, agent_needs_changes, too_many_calls, testing, other (other when the user gave none: never ask for a reason before the card). A call in progress carries on; retries and booked callbacks are held, not cancelled, and are dialled when the job goes live again. Needs the user to confirm a card the server builds; you get awaiting_confirmation and must stop. Admins only.",
      input: pauseMappingInput,
      label: 'Pausing calls for the job',
      materialFields: ['mapping_status', 'role_id', 'external_job_id'],
      confirmLabel: HIKU_GO_LIVE_LABELS.pause,
      // S10: one job's pause; it also watches the ambiguous "Paused." while its card is open.
      claimKinds: ['job_pause'],
      watchKinds: ['job_pause', 'pause'],
      checkWhere: 'Live Jobs',
      previewFailedNotice: T.checkUnavailable,
      // Run-6 A1: a pause not confirmed is safe to do again (per mapping).
      stopAgainNote: HIKU_STOP_AGAIN_NOTE.pause,
      // S8 review S9 (R59): an unresolved pause blocks another pause of the SAME mapping only.
      unresolvedScope: (args: PauseArgs) => (typeof args?.mapping_id === 'string' ? args.mapping_id.toLowerCase() : null),
      preview: previewLimits(previewPause),
      handler: (args: PauseArgs, ctx) => postChecked(deps, G.mappingPause, { id: args.mapping_id.toLowerCase() }, { reason: pauseReasonForRoute(args.reason ?? 'other') }, ctx),
      shaper: (raw, args) => shapeWritten(raw, (args as PauseArgs).mapping_id.toLowerCase(), 'paused'),
      verify: pauseVerify,
    },
    {
      name: 'ashby.map_ai_interview',
      class: 'live',
      roles: ADMIN,
      capability: 'lexy_go_live',
      description:
        "Puts Lexy's AI interview on an open Ashby job: live at once, candidates of the job can book it; Lexy calls nobody. Needs the user to confirm a card the server builds; you get awaiting_confirmation and must stop. Refused for a job not open in Ashby or already mapped (the user has been told). Admins only.",
      input: mapAiInterviewInput,
      label: 'Putting Lexy on the job',
      materialFields: ['external_job_id', 'job_title', 'job_status', 'current_mapping'],
      confirmLabel: HIKU_GO_LIVE_LABELS.lexy,
      // S8 review S1 (R59): never unlocks Christy or calling claims.
      claimKinds: ['lexy', 'live'],
      checkWhere: 'Live Jobs',
      previewFailedNotice: T.checkUnavailable,
      preview: previewLimits(previewLexy),
      handler: (args: LexyArgs, ctx) => postChecked(deps, G.mappingInterview, {}, { external_job_id: args.external_job_id }, ctx),
      shaper: (raw) => shapeWritten(raw, null, 'enabled', 'r1_interview'),
      verify: lexyVerify,
    },
  ];
}
