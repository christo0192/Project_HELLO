/**
 * Lexy on WhatsApp, the automatic trigger (M052, design section 3): an application that enters an R1
 * stage gets a Lexy invite, paced and checked like a manual one. Everything here is off unless an
 * admin switched `lexy_auto` on (whatsapp_control, 0222); with it off the nudge reads one cached row
 * every 30 seconds per machine and the worker and the sweep do nothing.
 *
 * THREE PARTS
 *   1. The stage nudge (`createLexyStageNudge`), called by the Ashby signal worker for every stage
 *      change, beside the progress nudge: never a decision, never a throw. When auto is on it makes one
 *      call, `whatsapp_lexy_stage_nudge`, which records an auto request only for a stage labelled R1 in
 *      the stage catalogue and a signal received after the auto baseline (`lexy_auto_on_at`). The
 *      webhook's stage is only a hint; the worker reads Ashby before anything is sent.
 *   2. The worker (`runLexyAutoPass`): takes unresolved auto requests (0222 `whatsapp_lexy_auto_claim`)
 *      and, for each, reads `application.info` (the truth): Active, current stage labelled R1, and the
 *      stage history proves that R1 interval opened after the auto baseline the request was recorded
 *      under (the signal's time is when HIKU received it, which a late or re-driven webhook moves;
 *      fix round F15). An application HIKU does not hold yet is imported with the SAME function the
 *      public booking page uses (`importR1PublicApplication`, 0151 RPC), which also refuses a person
 *      Ashby flags. Then `whatsapp_lexy_auto_settle` runs the local checks of a manual invite and
 *      opens the thread. Ashby down: retry (at most hourly, until the 3-day request limit), never a
 *      guess; an application Ashby no longer has (404) is refused at once (F10).
 *   3. The sweep (`runLexySweep`, a backstop for lost webhooks, every 30 minutes while auto is on and
 *      not held): for each enabled job (at most 20), Active applications (at most 5 pages) whose current
 *      stage is labelled R1, that have no invite row yet (one database read per page, before any
 *      history read; minor 11) and whose stage history proves they entered it after the baseline
 *      (`admitStageAfterActivation`, the activation-fence reader) are nudged the same way.
 *
 * LOGS: codes and counts only (`whatsapp_lexy_auto`), never an id, a name, an email, a number or a
 * payload. The import's own failure lines are re-labelled to this category, so Lexy never raises the
 * public booking page's alerts.
 *
 * Every dependency is an argument (type-only imports of the clients). The public-booking import module
 * is loaded on first use only, so loading this file (and the Ashby runtime that imports it) pulls in no
 * R1 Meet module.
 */

import type { supabase } from '../../lib/supabase.js';
import { admitStageAfterActivation, type ApplicationHistoryLister } from '../ashby/activation-admission.js';
import { extractAshbyApplicationStatus } from '../ashby/candidate-profile.js';
import { isAshbyError } from '../ashby/errors.js';
import { extractApplicationInfo } from '../ashby/extractors.js';
import type { AshbyCallOptions, AshbyResult, OpaqueRecord } from '../ashby/types.js';

/** The scheduler loop name of the worker and the sweep. */
export const LEXY_AUTO_LOOP = 'whatsapp-lexy-auto';
/** The worker's pace: one pass every 15 s, at most 10 requests. */
export const LEXY_AUTO_INTERVAL_MS = 15_000;
export const LEXY_AUTO_LIMIT = 10;
/** The sweep's pace and bounds. */
export const LEXY_SWEEP_INTERVAL_MS = 30 * 60_000;
export const LEXY_SWEEP_MAX_JOBS = 20;
export const LEXY_SWEEP_MAX_PAGES = 5;
/** How long the nudge trusts its read of the switch. */
export const LEXY_SWITCH_TTL_MS = 30_000;

/** The service-role client (type only). */
type Db = typeof supabase;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z0-9_]{1,48}$/;

/** A code-and-count logger (structurally the API logger). */
export interface LexyAutoLog {
  info(event: 'unknown_event', meta: { error_category: string; error_type?: string; schema?: string }): void;
  warn(event: 'unknown_event', meta: { error_category: string; error_type?: string; schema?: string }): void;
}

/** The Ashby reads the worker and the sweep make (AshbyClient satisfies it). */
export interface LexyAshbyReader extends ApplicationHistoryLister {
  applicationInfo<T = OpaqueRecord>(applicationId: string, extra?: OpaqueRecord, options?: AshbyCallOptions): Promise<AshbyResult<T>>;
  applicationList<T = OpaqueRecord[]>(params?: { jobId?: string; status?: 'Active'; cursor?: string; limit?: number;
    deadlineAt?: number }): Promise<AshbyResult<T>>;
}

/** One unresolved auto request. */
export interface LexyAutoItem {
  inviteId: string;
  applicationId: string;
  /** The auto baseline in force when the request was recorded (0222 fix round), or null (older rows). */
  baselineAt: string | null;
}

/** What the sweep needs to know. */
export interface LexySweepTargets {
  on: boolean;
  held: boolean;
  onAt: string | null;
  jobIds: string[];
  r1StageIds: Set<string>;
}

/** The database side, over the 0222 functions (service role). Every method throws only `lexy_auto_db_error`. */
export interface LexyAutoStore {
  /** `lexy_auto_on` and the hold, or null when the row cannot be read (before 0222: off). */
  readSwitch(): Promise<{ on: boolean; held: boolean } | null>;
  nudge(applicationId: string, stageId: string, receivedAtIso: string): Promise<string | null>;
  claim(nowIso: string, limit: number): Promise<LexyAutoItem[]>;
  settle(inviteId: string, outcome: 'linked' | 'refused' | 'retry', linkId: string | null, code: string | null,
    nowIso: string): Promise<string | null>;
  /** The HIKU link of an Ashby application, or null. */
  findLink(applicationId: string): Promise<string | null>;
  sweepTargets(nowIso: string): Promise<LexySweepTargets | null>;
  noteJobPlans(items: Array<{ jobId: string; planId: string | null }>, nowIso: string): Promise<void>;
  /** Of these Ashby application ids (at most 100), the lower-cased ones that already have an invite row. */
  knownInvites(applicationIds: string[]): Promise<Set<string>>;
}

const dbError = () => new Error('lexy_auto_db_error');

/** The store over the service-role client. Reads and writes only 0222 functions and the link id. */
export function createLexyAutoStore(db: Db): LexyAutoStore {
  const rpc = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    let answer: { data: unknown; error: unknown };
    try {
      answer = await db.rpc(name, args);
    } catch {
      throw dbError();
    }
    if (answer.error || answer.data === null || typeof answer.data !== 'object') throw dbError();
    return answer.data as Record<string, unknown>;
  };
  return {
    async readSwitch() {
      try {
        const { data, error } = await db.from('whatsapp_control').select('lexy_auto_on, lexy_auto_held_at')
          .eq('control_key', 'default').maybeSingle();
        if (error || !data) return null;
        const row = data as Record<string, unknown>;
        return { on: row.lexy_auto_on === true, held: row.lexy_auto_held_at !== null && row.lexy_auto_held_at !== undefined };
      } catch {
        return null;
      }
    },
    async nudge(applicationId, stageId, receivedAtIso) {
      const r = await rpc('whatsapp_lexy_stage_nudge', {
        p_ashby_application_id: applicationId, p_stage_id: stageId, p_received_at: receivedAtIso });
      return typeof r.result === 'string' ? r.result : null;
    },
    async claim(nowIso, limit) {
      const r = await rpc('whatsapp_lexy_auto_claim', { p_now: nowIso, p_limit: limit });
      if (r.status !== 'ok' || !Array.isArray(r.items)) throw dbError();
      return r.items.flatMap((raw) => {
        const it = (raw ?? {}) as Record<string, unknown>;
        const baselineAt = typeof it.baseline_at === 'string' && Number.isFinite(Date.parse(it.baseline_at))
          ? it.baseline_at : null;
        return typeof it.invite_id === 'string' && UUID.test(it.invite_id)
          && typeof it.ashby_application_id === 'string' && UUID.test(it.ashby_application_id)
          ? [{ inviteId: it.invite_id, applicationId: it.ashby_application_id, baselineAt }] : [];
      });
    },
    async settle(inviteId, outcome, linkId, code, nowIso) {
      const r = await rpc('whatsapp_lexy_auto_settle', {
        p_invite_id: inviteId, p_outcome: outcome, p_application_link_id: linkId, p_code: code, p_now: nowIso });
      return typeof r.result === 'string' ? r.result : typeof r.status === 'string' ? r.status : null;
    },
    async findLink(applicationId) {
      try {
        const { data, error } = await db.from('ashby_application_links').select('id')
          .eq('provider', 'ashby').eq('external_application_id', applicationId).limit(2);
        if (error || !Array.isArray(data)) throw dbError();
        if (data.length !== 1) return null;
        const id = (data[0] as Record<string, unknown>).id;
        return typeof id === 'string' && UUID.test(id) ? id : null;
      } catch {
        throw dbError();
      }
    },
    async sweepTargets(nowIso) {
      const r = await rpc('whatsapp_lexy_sweep_targets', { p_now: nowIso });
      if (r.status !== 'ok') return null;
      const jobs = Array.isArray(r.jobs) ? r.jobs : [];
      const stages = Array.isArray(r.r1_stage_ids) ? r.r1_stage_ids : [];
      return {
        on: r.on === true,
        held: r.held === true,
        onAt: typeof r.on_at === 'string' ? r.on_at : null,
        jobIds: [...new Set(jobs.flatMap((j) => {
          const id = (j ?? {} as Record<string, unknown>) as Record<string, unknown>;
          return typeof id.external_job_id === 'string' && id.external_job_id.length > 0 ? [id.external_job_id] : [];
        }))],
        r1StageIds: new Set(stages.filter((s): s is string => typeof s === 'string')),
      };
    },
    async noteJobPlans(items, nowIso) {
      await rpc('whatsapp_lexy_note_job_plans', {
        p_items: items.map((i) => ({ job_id: i.jobId, plan_id: i.planId })), p_now: nowIso });
    },
    async knownInvites(applicationIds) {
      if (applicationIds.length === 0) return new Set();
      const r = await rpc('whatsapp_lexy_invites_known', { p_ids: applicationIds.slice(0, 100) });
      if (r.status !== 'ok' || !Array.isArray(r.known)) throw dbError();
      return new Set(r.known.filter((k): k is string => typeof k === 'string').map((k) => k.toLowerCase()));
    },
  };
}

// ── 1. The stage nudge ──────────────────────────────────────────────────────

export interface LexyStageNudgeInput {
  applicationId: string;
  hintedStageId: string;
  /** When the signal was received (the queue job's creation time); else now. */
  receivedAt?: string;
}

/** The Lexy auto switch as one machine sees it: read at most once per `ttlMs`; unreadable = off. */
export type LexySwitchReader = () => Promise<{ on: boolean; held: boolean }>;

export function createLexySwitchReader(deps: {
  store: Pick<LexyAutoStore, 'readSwitch'>;
  nowMs?: () => number;
  ttlMs?: number;
}): LexySwitchReader & { markHeld(): void } {
  const nowMs = deps.nowMs ?? Date.now;
  const ttl = deps.ttlMs ?? LEXY_SWITCH_TTL_MS;
  let cached: { on: boolean; held: boolean; at: number } | null = null;
  const read = async () => {
    const now = nowMs();
    if (!cached || now - cached.at >= ttl) {
      let got: { on: boolean; held: boolean } | null = null;
      try {
        got = await deps.store.readSwitch();
      } catch {
        got = null;
      }
      cached = { on: got?.on === true, held: got?.held === true, at: now };
    }
    return { on: cached.on, held: cached.held };
  };
  return Object.assign(read, { markHeld() { if (cached) cached = { ...cached, held: true }; } });
}

/**
 * The signal worker's Lexy nudge. Never throws, never decides anything for the signal. While auto is
 * off (or the row cannot be read) it makes no call beyond the cached switch read.
 */
export function createLexyStageNudge(deps: {
  store: Pick<LexyAutoStore, 'nudge'>;
  readSwitch: LexySwitchReader & { markHeld?(): void };
  nowMs?: () => number;
  log?: LexyAutoLog;
}): (input: LexyStageNudgeInput) => Promise<void> {
  const nowMs = deps.nowMs ?? Date.now;
  return async (input) => {
    try {
      if (!input || !UUID.test(input.applicationId ?? '') || typeof input.hintedStageId !== 'string'
        || input.hintedStageId.length < 1 || input.hintedStageId.length > 256) return;
      const sw = await deps.readSwitch();
      if (!sw.on || sw.held) return;
      const now = nowMs();
      const receivedMs = input.receivedAt ? Date.parse(input.receivedAt) : Number.NaN;
      const receivedAt = new Date(Number.isFinite(receivedMs) && receivedMs <= now ? receivedMs : now).toISOString();
      const result = await deps.store.nudge(input.applicationId.toLowerCase(), input.hintedStageId, receivedAt);
      if (result === 'held_now') {
        deps.readSwitch.markHeld?.();
        deps.log?.warn('unknown_event', { error_category: 'whatsapp_lexy_auto', error_type: 'burst_hold' });
      }
    } catch {
      deps.log?.warn('unknown_event', { error_category: 'whatsapp_lexy_auto', error_type: 'nudge_failed' });
    }
  };
}

// ── 2. The worker ───────────────────────────────────────────────────────────

/** The public booking page's import, as the worker calls it (lib/r1/meet/public/import.ts). */
export type LexyImporter = (input: { applicationId: string; ashbyCandidateId: string }) => Promise<
  { status: 'imported' | 'exists' } | { status: 'refused'; reason: string }>;

/** The import refusals that mean "try again later" rather than "never". */
const IMPORT_RETRY = new Set(['ashby_unavailable']);
/** The import's words for the codes Lexy uses. */
const IMPORT_CODE: Record<string, string> = {
  mapping_unavailable: 'job_not_mapped',
  application_terminal: 'application_closed',
  candidate_flagged: 'candidate_flagged',
};

export interface LexyAutoPassResult {
  claimed: number;
  queued: number;
  refused: number;
  retried: number;
  errors: number;
}

/**
 * One worker pass. `isR1Stage` answers whether a stage id is labelled R1 in the catalogue (from
 * `sweepTargets`). Answers counts; logs one line of counts when it did anything.
 */
export async function runLexyAutoPass(deps: {
  store: LexyAutoStore;
  ashby: Pick<LexyAshbyReader, 'applicationInfo' | 'applicationListHistory'>;
  importer: LexyImporter;
  nowMs?: () => number;
  limit?: number;
  log?: LexyAutoLog;
}): Promise<LexyAutoPassResult> {
  const nowMs = deps.nowMs ?? Date.now;
  const iso = () => new Date(nowMs()).toISOString();
  const out: LexyAutoPassResult = { claimed: 0, queued: 0, refused: 0, retried: 0, errors: 0 };
  let items: LexyAutoItem[];
  let r1: Set<string>;
  let onAt: string | null;
  try {
    const targets = await deps.store.sweepTargets(iso());
    if (!targets || !targets.on) return out;
    r1 = targets.r1StageIds;
    onAt = targets.onAt;
    items = await deps.store.claim(iso(), Math.max(1, Math.min(deps.limit ?? LEXY_AUTO_LIMIT, 50)));
  } catch {
    out.errors += 1;
    deps.log?.warn('unknown_event', { error_category: 'whatsapp_lexy_auto', error_type: 'claim_failed' });
    return out;
  }
  out.claimed = items.length;
  for (const item of items) {
    try {
      const verdict = await decideOne(item, r1, item.baselineAt ?? onAt, { ...deps, nowMs });
      const result = await deps.store.settle(item.inviteId, verdict.outcome, verdict.linkId ?? null,
        verdict.code ?? null, iso());
      if (verdict.outcome === 'retry') out.retried += 1;
      else if (result === 'queued') out.queued += 1;
      else out.refused += 1;
    } catch {
      out.errors += 1;
    }
  }
  if (out.claimed > 0) {
    deps.log?.info('unknown_event', {
      error_category: 'whatsapp_lexy_auto', error_type: 'pass',
      schema: `claimed_${out.claimed}_queued_${out.queued}_refused_${out.refused}_retried_${out.retried}_errors_${out.errors}`,
    });
  }
  return out;
}

type Verdict = { outcome: 'linked'; linkId: string; code?: undefined }
  | { outcome: 'refused'; code: string; linkId?: undefined }
  | { outcome: 'retry'; linkId?: undefined; code?: undefined };

/** Codes a 200 `success: false` may name for an application Ashby no longer has (progress-worker.ts). */
const GONE_ENDPOINT_CODES = new Set(['application_not_found', 'not_found']);

/** Ashby says the application is gone (merged away, deleted): a 404, or a gone code on a 200. */
function applicationGone(err: unknown): boolean {
  if (!isAshbyError(err)) return false;
  if (err.category === 'http_client_error' && err.httpStatus === 404) return true;
  return err.category === 'logical_failure' && err.endpointCodes.some((c) => GONE_ENDPOINT_CODES.has(c.toLowerCase()));
}

async function decideOne(item: LexyAutoItem, r1: Set<string>, baselineAt: string | null, deps: {
  store: LexyAutoStore; ashby: Pick<LexyAshbyReader, 'applicationInfo' | 'applicationListHistory'>;
  importer: LexyImporter; nowMs: () => number;
}): Promise<Verdict> {
  let results: unknown;
  try {
    results = (await deps.ashby.applicationInfo(item.applicationId)).results;
  } catch (err) {
    // Gone for good: refused now, not retried until the request expires (F10).
    if (applicationGone(err)) return { outcome: 'refused', code: 'application_not_found' };
    return { outcome: 'retry' };
  }
  const view = extractApplicationInfo(results);
  if (!view.applicationId || view.applicationId.toLowerCase() !== item.applicationId.toLowerCase()) {
    return { outcome: 'refused', code: 'ashby_unreadable' };
  }
  const status = extractAshbyApplicationStatus(results);
  if (status !== null && status !== 'Active') return { outcome: 'refused', code: 'not_active' };
  if (!view.currentStageId || !r1.has(view.currentStageId)) return { outcome: 'refused', code: 'stage_not_r1' };
  // Only an R1 entry after the baseline (F15), proved from Ashby's stage history before anything is
  // imported. Unreadable history: retry.
  if (!baselineAt) return { outcome: 'refused', code: 'before_baseline' };
  try {
    const admitted = await admitStageAfterActivation(deps.ashby, {
      applicationId: item.applicationId, stageId: view.currentStageId, activationAt: baselineAt, nowMs: deps.nowMs });
    if (admitted !== 'admit') return { outcome: 'refused', code: 'before_baseline' };
  } catch {
    return { outcome: 'retry' };
  }
  let linkId = await deps.store.findLink(item.applicationId);
  if (linkId === null) {
    if (!view.candidateId || !UUID.test(view.candidateId)) return { outcome: 'refused', code: 'ashby_unreadable' };
    let imported: Awaited<ReturnType<LexyImporter>>;
    try {
      imported = await deps.importer({ applicationId: view.applicationId, ashbyCandidateId: view.candidateId });
    } catch {
      return { outcome: 'retry' };
    }
    if (imported.status === 'refused') {
      if (IMPORT_RETRY.has(imported.reason)) return { outcome: 'retry' };
      const code = IMPORT_CODE[imported.reason] ?? imported.reason;
      return { outcome: 'refused', code: CODE.test(code) ? code : 'import_refused' };
    }
    linkId = await deps.store.findLink(item.applicationId);
    if (linkId === null) return { outcome: 'retry' };
  }
  return { outcome: 'linked', linkId };
}

// ── 3. The sweep ────────────────────────────────────────────────────────────

export interface LexySweepResult {
  jobs: number;
  seen: number;
  nudged: number;
  errors: number;
}

/** One sweep pass (see the header). Answers counts; never throws. */
export async function runLexySweep(deps: {
  store: LexyAutoStore;
  ashby: LexyAshbyReader;
  nowMs?: () => number;
  maxJobs?: number;
  maxPages?: number;
  log?: LexyAutoLog;
}): Promise<LexySweepResult> {
  const nowMs = deps.nowMs ?? Date.now;
  const out: LexySweepResult = { jobs: 0, seen: 0, nudged: 0, errors: 0 };
  let targets: LexySweepTargets | null;
  try {
    targets = await deps.store.sweepTargets(new Date(nowMs()).toISOString());
  } catch {
    out.errors += 1;
    return out;
  }
  if (!targets || !targets.on || targets.held || !targets.onAt || targets.r1StageIds.size === 0) return out;
  const onAt = targets.onAt;
  for (const jobId of targets.jobIds.slice(0, deps.maxJobs ?? LEXY_SWEEP_MAX_JOBS)) {
    out.jobs += 1;
    let cursor: string | undefined;
    for (let page = 0; page < (deps.maxPages ?? LEXY_SWEEP_MAX_PAGES); page += 1) {
      let res: AshbyResult<OpaqueRecord[]>;
      try {
        res = await deps.ashby.applicationList<OpaqueRecord[]>({ jobId, status: 'Active', limit: 100, cursor });
      } catch {
        out.errors += 1;
        break;
      }
      const rows = Array.isArray(res.results) ? res.results : [];
      const candidates: Array<{ applicationId: string; stageId: string }> = [];
      for (const row of rows) {
        const view = extractApplicationInfo(row);
        out.seen += 1;
        const status = extractAshbyApplicationStatus(row);
        if (!view.applicationId || !UUID.test(view.applicationId) || !view.currentStageId
          || !targets.r1StageIds.has(view.currentStageId) || (status !== null && status !== 'Active')) continue;
        candidates.push({ applicationId: view.applicationId, stageId: view.currentStageId });
      }
      // People already invited (or refused) are not re-read every pass (minor 11): one database read
      // per page. It failing skips nothing (as before).
      let known = new Set<string>();
      try {
        if (candidates.length > 0) known = await deps.store.knownInvites(candidates.map((c) => c.applicationId.toLowerCase()));
      } catch {
        known = new Set();
      }
      for (const view of candidates) {
        if (known.has(view.applicationId.toLowerCase())) continue;
        try {
          // Only an R1 entry after the baseline: people already in R1 when auto went on are never asked.
          const admitted = await admitStageAfterActivation(deps.ashby, {
            applicationId: view.applicationId, stageId: view.stageId, activationAt: onAt, nowMs });
          if (admitted !== 'admit') continue;
          const result = await deps.store.nudge(view.applicationId.toLowerCase(), view.stageId,
            new Date(nowMs()).toISOString());
          if (result === 'queued') out.nudged += 1;
          if (result === 'held_now' || result === 'held' || result === 'off') {
            return finish(out, deps.log);
          }
        } catch {
          out.errors += 1;
        }
      }
      if (!res.moreDataAvailable || typeof res.nextCursor !== 'string' || res.nextCursor.length === 0) break;
      cursor = res.nextCursor;
    }
  }
  return finish(out, deps.log);
}

function finish(out: LexySweepResult, log?: LexyAutoLog): LexySweepResult {
  log?.info('unknown_event', {
    error_category: 'whatsapp_lexy_auto', error_type: 'sweep',
    schema: `jobs_${out.jobs}_seen_${out.seen}_nudged_${out.nudged}_errors_${out.errors}`,
  });
  return out;
}

/**
 * The importer over the public booking page's import, loaded on first use. Its failure lines are
 * re-labelled `whatsapp_lexy_auto` (codes only), so Lexy never raises the public page's alerts.
 */
export function createLexyImporter(deps: {
  db: Db;
  ashby: Pick<LexyAshbyReader, 'applicationInfo'> & { candidateInfo: (...args: never[]) => Promise<unknown> };
  nowMs?: () => number;
  log?: LexyAutoLog;
}): LexyImporter {
  const relabel = (meta: { error_category: string; error_type?: string }) => deps.log?.warn('unknown_event', {
    error_category: 'whatsapp_lexy_auto', error_type: `import_${(meta.error_type ?? 'failed').replace(/[^a-z0-9_:]/g, '_').slice(0, 60)}`,
  });
  const log = { info: () => {}, warn: relabel, error: relabel };
  return async (input) => {
    const mod = await import('../../lib/r1/meet/public/import.js');
    const result = await mod.importR1PublicApplication(
      // The import's types name the concrete clients; the shapes it uses are the ones passed here.
      { db: deps.db as never, ashby: deps.ashby as never, now: deps.nowMs ?? Date.now, log },
      { applicationId: input.applicationId, ashbyCandidateId: input.ashbyCandidateId },
    );
    return result.status === 'refused' ? { status: 'refused', reason: result.reason } : { status: result.status };
  };
}

/**
 * The scheduler tick (loop {@link LEXY_AUTO_LOOP}): nothing while auto is off (one cached read);
 * otherwise one worker pass, and the sweep at most every {@link LEXY_SWEEP_INTERVAL_MS} while auto is
 * not held. Never throws. Answers whether it claimed anything.
 */
export function createLexyAutoTick(deps: {
  store: LexyAutoStore;
  ashby: LexyAshbyReader;
  importer: LexyImporter;
  readSwitch: LexySwitchReader;
  nowMs?: () => number;
  log?: LexyAutoLog;
}): () => Promise<boolean> {
  const nowMs = deps.nowMs ?? Date.now;
  let lastSweepMs = Number.NEGATIVE_INFINITY;
  return async () => {
    try {
      const sw = await deps.readSwitch();
      if (!sw.on) return false;
      const pass = await runLexyAutoPass({ store: deps.store, ashby: deps.ashby, importer: deps.importer,
        nowMs, log: deps.log });
      if (!sw.held && nowMs() - lastSweepMs >= LEXY_SWEEP_INTERVAL_MS) {
        lastSweepMs = nowMs();
        await runLexySweep({ store: deps.store, ashby: deps.ashby, nowMs, log: deps.log });
      }
      return pass.claimed > 0;
    } catch {
      deps.log?.warn('unknown_event', { error_category: 'whatsapp_lexy_auto', error_type: 'tick_failed' });
      return false;
    }
  };
}
