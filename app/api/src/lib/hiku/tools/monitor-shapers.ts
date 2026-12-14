/**
 * Ask Hiku: the shapers of the monitoring reads of slice S7 (design 2.5, 1.2; rulings R33, R35, R51,
 * R54 and the standing rule that no candidate personal data reaches the model).
 *
 * Same rules as tools/shapers.ts: every shaper builds a NEW object from an allow-list; nothing is
 * copied wholesale. Counts are non-negative integers, flags booleans, states and reasons codes
 * (`[a-z0-9_]`), ids UUIDs. Candidates appear ONLY as `cand:<uuid>` references: no name, contact,
 * résumé or transcript text, and no free text another person wrote (an assessment summary, a metric
 * rationale, a mapping label, a cancel reason) survives any shaper here.
 *
 * R51: every string is length-checked BEFORE any pattern runs on it, and every list is cut to a fixed
 * length before it is walked, so a shaper's work is bounded whatever a route answers (a timing test
 * holds each one under 50 ms on worst-case input).
 */

import type { HikuShapedResult } from './registry.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^[a-z0-9][a-z0-9_]{0,63}$/;
const OPAQUE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_RE = /^\d{2}:\d{2}$/;
const IST_OFFSET_MS = 330 * 60 * 1000;

/** How many rows of any one route list a shaper walks (the routes' own pages are at most 200). */
export const MONITOR_ROWS_MAX = 500;
/** References to candidates (or rounds) one answer may carry (design 2.5: at most 20). */
export const MONITOR_REFS_MAX = 20;

type Obj = Record<string, unknown>;

export function mObj(value: unknown): Obj | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : null;
}

export function mArr(value: unknown, max = MONITOR_ROWS_MAX): unknown[] {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

export function mUuid(value: unknown): string | null {
  return typeof value === 'string' && value.length === 36 && UUID_RE.test(value) ? value.toLowerCase() : null;
}

export function mCode(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 64 && CODE_RE.test(value) ? value : null;
}

export function mOpaque(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 256 && OPAQUE_RE.test(value) ? value : null;
}

export function mCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

export function mNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function mFlag(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function mDay(value: unknown): string | null {
  return typeof value === 'string' && value.length === 10 && DAY_RE.test(value) ? value : null;
}

function clock(value: unknown): string | null {
  return typeof value === 'string' && value.length === 5 && CLOCK_RE.test(value) ? value : null;
}

/** A canonical ISO instant, or null (length-capped before parsing). */
export function mIso(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The IST calendar day of an instant. */
export function istDayOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10) : null;
}

/** A candidate reference the web turns into a name chip (design D9); null for a non-UUID. */
export function candRef(value: unknown): string | null {
  const id = mUuid(value);
  return id ? `cand:${id}` : null;
}

function bump(map: Obj, key: string | null): void {
  const k = key ?? 'unknown';
  map[k] = ((map[k] as number | undefined) ?? 0) + 1;
}

/** At most `max` keys of a count map, each a code and a count; others dropped. */
function countMap(value: unknown, max = 30): Obj | null {
  const source = mObj(value);
  if (!source) return null;
  const out: Obj = {};
  let n = 0;
  for (const key in source) {
    if (n >= max) break;
    n += 1;
    const k = mCode(key);
    const c = mCount(source[key]);
    if (k && c !== null) out[k] = c;
  }
  return out;
}

// ── phone.calendar ──────────────────────────────────────────────────────

/** GET /api/phone/calendar: counts per IST day and state; at most 20 candidate refs with time and state. */
export function shapePhoneCalendar(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const byDay: Obj = {};
  const byStatus: Obj = {};
  const refs: Obj[] = [];
  const rows = mArr(r.appointments);
  for (const item of rows) {
    const a = mObj(item);
    if (!a) continue;
    const day = mDay(a.ist_date) ?? istDayOf(a.starts_at);
    const status = mCode(a.status);
    const dayCounts = (byDay[day ?? 'unknown'] ??= {}) as Obj;
    bump(dayCounts, status);
    bump(byStatus, status);
    if (refs.length < MONITOR_REFS_MAX) {
      const candidate = mObj(a.candidate);
      refs.push({
        ref: candRef(candidate?.id),
        ist_date: day,
        ist_start: clock(a.ist_start),
        status,
        engagement_state: mCode(a.engagement_state),
        role_id: mUuid(a.role_id),
      });
    }
  }
  const range = mObj(r.range);
  return {
    data: {
      enabled: mFlag(r.enabled),
      from: mIso(range?.from),
      to: mIso(range?.to),
      count: mCount(r.count) ?? rows.length,
      truncated: r.truncated === true,
      by_day: byDay,
      by_status: byStatus,
      appointments: refs,
      refs_cut: rows.length > refs.length,
    },
    summary: { count: mCount(r.count) ?? rows.length, by_status: byStatus },
  };
}

// ── ashby.workflows ─────────────────────────────────────────────────────

/** GET /mission-control/workflows: counts by lifecycle and terminal state, per Ashby job; failing operations. */
export function shapeAshbyWorkflows(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const byLifecycle: Obj = {};
  const byTerminal: Obj = {};
  const byJob = new Map<string, Obj>();
  let opsFailed = 0;
  let opsPending = 0;
  let heldForEvidence = 0;
  const rows = mArr(r.workflows);
  for (const item of rows) {
    const w = mObj(item);
    if (!w) continue;
    const lifecycle = mCode(w.lifecycle);
    bump(byLifecycle, lifecycle);
    if (w.terminalState !== null && w.terminalState !== undefined) bump(byTerminal, mCode(w.terminalState));
    if (w.heldForEvidence === true) heldForEvidence += 1;
    let failedHere = 0;
    for (const op of mArr(w.operations, 50)) {
      const state = mObj(op)?.state;
      if (state === 'failed') failedHere += 1;
      else if (state === 'pending' || state === 'running') opsPending += 1;
    }
    opsFailed += failedHere;
    const job = mOpaque(w.externalJobId) ?? 'unknown';
    if (!byJob.has(job) && byJob.size >= 50) continue;
    const entry = byJob.get(job) ?? { external_job_id: job === 'unknown' ? null : job, total: 0, by_lifecycle: {}, operations_failed: 0 };
    entry.total = (entry.total as number) + 1;
    bump(entry.by_lifecycle as Obj, lifecycle);
    entry.operations_failed = (entry.operations_failed as number) + failedHere;
    byJob.set(job, entry);
  }
  return {
    data: {
      total: rows.length,
      truncated: r.truncated === true || (Array.isArray(r.workflows) && r.workflows.length > rows.length),
      by_lifecycle: byLifecycle,
      by_terminal_state: byTerminal,
      operations_failed: opsFailed,
      operations_pending: opsPending,
      held_for_evidence: heldForEvidence,
      jobs: [...byJob.values()],
    },
    summary: { total: rows.length, operations_failed: opsFailed, by_lifecycle: byLifecycle },
  };
}

// ── lexy.rounds ─────────────────────────────────────────────────────────

const RECOMMENDATIONS = new Set(['advance', 'hold', 'reject']);
const VIEWS = ['to-review', 'in-progress', 'reviewed', 'all'];

/** GET /api/interview-rounds: counts by status (this page) and per view; at most 20 round refs. */
export function shapeLexyRounds(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const byStatus: Obj = {};
  const refs: Obj[] = [];
  const rows = mArr(r.rounds);
  for (const item of rows) {
    const round = mObj(item);
    if (!round) continue;
    const status = mCode(round.status);
    bump(byStatus, status);
    if (refs.length < MONITOR_REFS_MAX) {
      refs.push({
        round_id: mUuid(round.id),
        ref: candRef(round.candidate_id),
        status,
        channel: round.channel === 'meet' ? 'meet' : round.channel === 'browser' ? 'browser' : null,
        attempts_counted: mCount(round.attempts_counted),
        attempts_allowed: mCount(round.attempts_allowed),
        recommendation: typeof round.recommendation === 'string' && RECOMMENDATIONS.has(round.recommendation) ? round.recommendation : null,
        status_write: mCode(round.status_write),
        scores_withheld: mFlag(round.scores_withheld),
        staff_dry_run: mFlag(round.is_staff_dry_run),
      });
    }
  }
  const countsRaw = mObj(r.counts);
  let counts: Obj | null = null;
  if (countsRaw) {
    counts = {};
    for (const v of VIEWS) {
      const c = mCount(countsRaw[v]);
      if (c !== null) counts[v] = c;
    }
  }
  return {
    data: {
      view: typeof r.view === 'string' && VIEWS.includes(r.view) ? r.view : null,
      total: mCount(r.total),
      counts,
      by_status_this_page: byStatus,
      rounds: refs,
      r1_deployed: mFlag(r.r1_deployed),
    },
    summary: { total: mCount(r.total), counts, by_status_this_page: byStatus },
  };
}

// ── lexy.meet_bookings ──────────────────────────────────────────────────

/** GET /api/interview-rounds/meet-bookings: counts by IST day and status; staff trials; sources. No refs. */
export function shapeMeetBookings(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const byDay: Obj = {};
  const byStatus: Obj = {};
  const bySource: Obj = {};
  let staffTrials = 0;
  const rows = mArr(r.bookings);
  for (const item of rows) {
    const b = mObj(item);
    if (!b) continue;
    const status = mCode(b.status);
    const day = istDayOf(b.start_at);
    bump((byDay[day ?? 'unknown'] ??= {}) as Obj, status);
    bump(byStatus, status);
    bump(bySource, b.source === 'ashby' || b.source === 'public_page' ? b.source : null);
    if (b.staff_trial === true) staffTrials += 1;
  }
  return {
    data: {
      meet_enabled: mFlag(r.meet_enabled),
      count: rows.length,
      more: typeof r.next_cursor === 'string' && r.next_cursor !== '',
      by_day: byDay,
      by_status: byStatus,
      by_source: bySource,
      staff_trials: staffTrials,
    },
    summary: { count: rows.length, by_status: byStatus, staff_trials: staffTrials },
  };
}

// ── lexy.usage / lexy.settings (admin) ──────────────────────────────────

/** GET /api/admin/r1/usage: minutes, limits and headroom; numbers and codes only. */
export function shapeLexyUsage(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const runtime = mObj(r.runtime);
  const data: Obj = {
    month_start: mDay(r.month_start),
    livekit_target: r.livekit_target === 'cloud' || r.livekit_target === 'r1' ? r.livekit_target : null,
    pool_check_applies: mFlag(r.pool_check_applies),
    r1_enabled: mFlag(runtime?.enabled),
  };
  for (const key of [
    'monthly_cap_minutes', 'pause_line_minutes', 'hold_minutes', 'dashboard_minutes', 'minutes_reserved', 'minutes_used',
    'starts_admitted', 'r1_minutes', 'phone_minutes', 'legacy_browser_minutes', 'estimated_minutes', 'committed_minutes',
    'sends_left', 'r1_headroom_minutes', 'pool_committed_minutes', 'pool_headroom_minutes', 'guard_minutes',
  ]) data[key] = mNum(r[key]);
  return { data };
}

/** GET /api/admin/r1/settings: switches, thresholds, limits and the integrity mode. */
export function shapeLexySettings(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const runtime = mObj(r.runtime);
  return {
    data: {
      enabled: mFlag(r.enabled),
      paused: mFlag(r.paused),
      auto_status_enabled: mFlag(r.auto_status_enabled),
      advance_threshold: mNum(typeof r.advance_threshold === 'string' && r.advance_threshold.length <= 12 ? Number(r.advance_threshold) : r.advance_threshold),
      hold_threshold: mNum(typeof r.hold_threshold === 'string' && r.hold_threshold.length <= 12 ? Number(r.hold_threshold) : r.hold_threshold),
      monthly_cap_minutes: mNum(r.monthly_cap_minutes),
      pause_line_minutes: mNum(r.pause_line_minutes),
      max_concurrent_sessions: mCount(r.max_concurrent_sessions),
      browser_worker_pool_size: mCount(r.browser_worker_pool_size),
      livekit_target: r.livekit_target === 'cloud' || r.livekit_target === 'r1' ? r.livekit_target : null,
      recording_mode: mCode(r.recording_mode),
      integrity_mode: mCode(runtime?.integrity_mode),
      r1_enabled: mFlag(runtime?.enabled),
    },
  };
}

// ── candidates.summary / candidate.brief ────────────────────────────────

/** GET /api/candidates/summary: aggregate counts only. */
export function shapeCandidatesSummary(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const dist = mObj(r.recommendation_distribution);
  return {
    data: {
      assessed_count: mCount(r.assessed_count),
      average_score: mNum(r.average_score),
      recommendation_distribution: dist ? { advance: mCount(dist.advance), hold: mCount(dist.hold), reject: mCount(dist.reject) } : null,
    },
  };
}

/** Metrics of one assessment: key, level and evidence status only (no name, rationale or quote). */
function metricLevels(value: unknown): Obj[] {
  const out: Obj[] = [];
  for (const item of mArr(value, 50)) {
    const m = mObj(item);
    if (!m) continue;
    const key = mCode(mObj(m.metric)?.key) ?? mCode(m.key);
    if (!key) continue;
    out.push({ key, level: mNum(m.score), evidence_status: mCode(m.evidenceStatus) ?? mCode(m.evidence_status) });
  }
  return out;
}

/**
 * GET /api/candidates/:id (owner-scoped for an interviewer, all for an admin, as the page route does):
 * status, phone state, verdict, overall and per-metric levels ONLY. The candidate is `cand:<uuid>`.
 */
export function shapeCandidateBrief(raw: unknown, args: { candidate_id: string }): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const c = mObj(r.candidate) ?? {};
  const assessments = mArr(r.assessments, 200).map(mObj).filter((a): a is Obj => a !== null);
  const latest = assessments[0] ?? null;
  const sessions = mArr(r.sessions, 200).map(mObj).filter((s): s is Obj => s !== null);
  const id = mUuid(c.id) ?? mUuid(args.candidate_id);
  return {
    data: {
      ref: candRef(id),
      status: mCode(c.status),
      phone_state: mCode(c.phone_state),
      phone_state_reason: mCode(c.phone_state_reason),
      dial_count: mCount(c.dial_count),
      session_count: sessions.length,
      latest_session_status: sessions[0] ? mCode(sessions[0].status) : null,
      assessment_count: assessments.length,
      latest_assessment: latest
        ? {
            recommendation: typeof latest.recommendation === 'string' && RECOMMENDATIONS.has(latest.recommendation) ? latest.recommendation : null,
            overall_score: mNum(latest.overall_score),
            weighted_score_5: mNum(latest.weighted_score_5),
            scoring_status: mCode(latest.scoring_status),
            metrics: metricLevels(latest.metric_results),
          }
        : null,
    },
    summary: { ref: candRef(id), status: mCode(c.status), assessment_count: assessments.length },
  };
}

// ── audit.recent / recordings.health (admin) ────────────────────────────

/** GET /api/admin/audit: action, target type, result and time; no actor and no target id. */
export function shapeAuditRecent(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const events: Obj[] = [];
  const byAction: Obj = {};
  const byResult: Obj = {};
  for (const item of mArr(r.audit, 100)) {
    const e = mObj(item);
    if (!e) continue;
    const action = mCode(e.action);
    const result = mCode(e.result);
    bump(byAction, action);
    bump(byResult, result);
    events.push({ action, target_type: mCode(e.target_type), result, at: mIso(e.created_at) });
  }
  return { data: { count: events.length, by_action: byAction, by_result: byResult, events }, summary: { count: events.length, by_action: byAction, by_result: byResult } };
}

/** GET /api/recordings/health: flags, reason codes and backlog counts. */
export function shapeRecordingsHealth(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const worker = mObj(r.worker);
  const halt = mObj(r.halt);
  const backlog = mObj(r.backlog);
  const reasons = mArr(r.reasons, 20).map(mCode).filter((x): x is string => x !== null);
  return {
    data: {
      degraded: mFlag(r.degraded),
      reasons,
      worker: worker ? { enabled: mFlag(worker.enabled), running: mFlag(worker.running), loops: mArr(worker.loops, 50).length } : null,
      halt: halt ? { halted: mFlag(halt.halted), reason: mCode(halt.reason), degraded: mFlag(halt.degraded) } : null,
      backlog: backlog
        ? {
            stuck: mCount(backlog.stuckCount),
            oldest_stuck_age_sec: mCount(backlog.oldestStuckAgeSec),
            exhausted: mCount(backlog.exhaustedCount),
            deferred_by_reason: countMap(backlog.deferredByReason),
            queue_depth: mCount(backlog.queueDepth),
            oldest_queued_age_sec: mCount(backlog.oldestQueuedAgeSec),
            dlq_depth: mCount(backlog.dlqDepth),
          }
        : null,
    },
  };
}
