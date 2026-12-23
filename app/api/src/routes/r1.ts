import { Router, type Request, type Response, type NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase.js';
import { generateInviteToken, hashInviteToken } from '../lib/invite-token.js';
import { getR1Config, r1StagedRoleplayEnabled, r1StructuredInterviewsEnabled } from '../lib/r1/config.js';
import { STRUCTURED_INTERVIEW_MODE, readStructuredContext } from '../lib/r1/structured/context.js';
import { enqueueStructuredPreparation } from '../lib/r1/structured/prepare.js';
import { readRoundBots } from '../lib/r1/structured/resolve.js';
import { readR1StagedReadiness } from '../lib/r1/staged-readiness.js';
import { env } from '../lib/env.js';
import { requireRole } from '../lib/rbac.js';
import { auditAccessDenied, recordAudit } from '../lib/audit.js';
import { projectRecordingContext } from '../lib/r1/recording/context.js';
import { toCanonicalUuid } from '../lib/r1/recording/keys.js';
import { withRecordingAttempts } from '../lib/r1/recording/summary.js';
import { parseR1QueueQuery, readR1Queue, readR1RoundResults } from '../lib/r1/queue.js';
import { readR1ReviewNext } from '../lib/r1/review-next.js';
import { requireServerCandidateList } from './candidate-list.js';
import { STAFF_LOCALE, readR1Review } from '../lib/r1/review.js';
import { Queue } from '../lib/queue/index.js';
import { PgAdapter } from '../lib/queue/pg-adapter.js';
import { notifyR1MeetAttemptEnded, type R1MeetAttemptEndedDeps } from '../lib/r1/meet/attempt-ended.js';
import { parseR1IntegrityRulesPatch, withEffectiveIntegrityRules } from '../lib/r1/meet/integrity/settings.js';
// M044 contracts 1.6 R26: the master switch's word (env only, never the raw value) on the settings GET.
import { r1IntegritySwitch } from '../lib/r1/meet/integrity/switch.js';
import { createLogger } from '../lib/logger.js';

export const r1Router = Router();
export const r1InternalRouter = Router();
/** Structured Lexy bots: closed words only, never an id (design v3 3.4). */
const structuredContextLog = createLogger('r1-structured');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const activePhone = new Set(['pending_prereqs', 'eligible', 'scheduled', 'dialing', 'in_call', 'reconnecting', 'awaiting_retry']);
const terminal = new Set(['completed', 'expired', 'cancelled']);
/** The trusted worker event types r1_admin_log accepts (0122 added session_facts). */
const ADMIN_LOG_EVENTS = ['need_revealed','family_delivered','push_delivered','counter_delivered','discount_detected','guard_hit','time_cue','session_facts'];

function r1Enabled(res: Response): boolean {
  const c = getR1Config();
  if (!c.enabled) { res.status(409).json({ error: 'r1_disabled', r1_status: c.status }); return false; }
  return true;
}
async function candidateAccess(req: Request, res: Response, candidateId: string, write = false): Promise<any | null> {
  const { data: candidate, error } = await supabase.from('candidates').select('id,owner_id,status,decision_use_blocked_at').eq('id', candidateId).maybeSingle();
  if (error || !candidate) { res.status(404).json({ error: 'not_found' }); return null; }
  const actor = req.authUser!;
  if (actor.appRole === 'admin') return candidate;
  if (actor.appRole === 'viewer') { if (write) { res.status(403).json({ error: 'access_denied' }); return null; } return candidate; }
  if (candidate.owner_id === actor.id) return candidate;
  if (write && candidate.owner_id === null) {
    const { data: claimed } = await supabase.from('candidates').update({ owner_id: actor.id }).eq('id', candidate.id).is('owner_id', null).select('id,owner_id,status,decision_use_blocked_at');
    if (claimed?.length === 1) return claimed[0];
    res.status(409).json({ error: 'candidate_ownership_conflict' }); return null;
  }
  res.status(403).json({ error: 'access_denied' }); return null;
}
async function roundAccess(req: Request, res: Response, roundId: string, write = true): Promise<any | null> {
  const { data: round } = await supabase.from('interview_rounds').select('id,candidate_id,created_by,status,attempts_allowed,attempts_counted,expires_at,version').eq('id', roundId).maybeSingle();
  if (!round) { res.status(404).json({ error: 'not_found' }); return null; }
  const actor = req.authUser!;
  if (actor.appRole === 'admin' || (actor.appRole === 'interviewer' && round.created_by === actor.id)) return round;
  if (!write && actor.appRole === 'viewer') return round;
  res.status(403).json({ error: 'access_denied' }); return null;
}
function joinUrl(token: string): string { return `${(process.env.WEB_ORIGIN ?? 'http://localhost:5173').split(',')[0].replace(/\/+$/, '')}/candidate/r1#${token}`; }

r1Router.post('/candidates/:id/interview-rounds', requireRole('interviewer'), async (req, res, next) => {
  try {
    if (!r1Enabled(res)) return;
    if (!UUID.test(req.params.id) || req.body?.india_location_attested !== true) return res.status(400).json({ error: 'india_location_attestation_required' });
    const candidate = await candidateAccess(req, res, req.params.id, true); if (!candidate) return;
    if (candidate.decision_use_blocked_at) return res.status(409).json({ error: 'decision_use_blocked' });
    const { data: role } = await supabase.from('roles').select('id').eq('interview_kind', 'sales_r1').maybeSingle();
    if (!role) return res.status(409).json({ error: 'r1_role_not_configured', message: 'Sales R1 role has not been seeded' });
    // Structured Lexy bots (design 3.2, 3.6, 8.1): `r1_bot_id` is read only while R1_STRUCTURED_INTERVIEWS
    // is on; then the round is made by `r1_send_round_with_bot` (bot checks, the unchanged r1_send_round,
    // the send tie, one transaction). Off, or without it, today's call below is made byte for byte.
    const requestedBot: unknown = req.body?.r1_bot_id;
    const botId = requestedBot !== undefined && requestedBot !== null && r1StructuredInterviewsEnabled()
      ? (typeof requestedBot === 'string' && UUID.test(requestedBot) ? requestedBot.toLowerCase() : '') : null;
    if (botId === '') return res.status(409).json({ error: 'bot_not_found' });
    const token = generateInviteToken();
    // DB-backed eligibility and the 65-minute reservation are one transaction.
    const { data: created, error } = botId === null
      ? await supabase.rpc('r1_send_round', { p_candidate_id: candidate.id, p_role_id: role.id, p_created_by: req.authUser!.id, p_link_token_digest: hashInviteToken(token), p_candidate_status_at_send: candidate.status, p_expires_at: new Date(Date.now() + 72 * 3600_000).toISOString() })
      : await supabase.rpc('r1_send_round_with_bot', { p_candidate_id: candidate.id, p_role_id: role.id, p_created_by: req.authUser!.id, p_link_token_digest: hashInviteToken(token), p_candidate_status_at_send: candidate.status, p_expires_at: new Date(Date.now() + 72 * 3600_000).toISOString(), p_bot_id: botId });
    if (error) return res.status(503).json({ error: 'service_unavailable' });
    if (created?.status !== 'ok') { const code = created?.status ?? 'round_create_failed'; return res.status(409).json({ error: ['capacity_exhausted','paused','disabled'].includes(code) ? `r1_${code}` : code }); }
    const round = { id: created.id, status: created.round_status, expires_at: created.expires_at };
    // The personalised questions are prepared in the background (design 4); nothing waits for them.
    if (botId !== null) void enqueueStructuredPreparation({ round_id: String(round.id) });
    await recordAudit(req, 'resource.create', 201, { metadata: { resource: 'interview_round', round_id: round.id, ...(botId !== null ? { r1_bot_id: botId } : {}) } });
    // Which interview was made (for the send dialog's warning): only while the interviews switch is on
    // and the request named a bot (`botId` is then set). Switch off, or a plain role-play send: exactly
    // today's body, no `bot` key; the dashboard reads "asked for a bot, no bot in the answer" as "the
    // mock call was made".
    const tiedBot = botId !== null && typeof created.bot_id === 'string' ? created.bot_id : null;
    const answeredBot = botId !== null
      ? { bot: tiedBot === null ? null : { id: tiedBot, name: await sentBotName(tiedBot) } }
      : {};
    res.setHeader('Cache-Control', 'no-store'); res.status(201).json({ ...round, join_url: joinUrl(token), ...answeredBot });
  } catch (e) { next(e); }
});

/** The name of the bot a send just tied its round to; null when it cannot be read (the send stands). */
async function sentBotName(botId: string): Promise<string | null> {
  try {
    const { data, error } = await supabase.from('r1_bots').select('name').eq('id', botId).maybeSingle();
    if (error) structuredContextLog.warn('unknown_event', { error_category: 'r1_send_bot_name_unreadable' });
    return !error && typeof (data as { name?: unknown } | null)?.name === 'string' ? (data as { name: string }).name : null;
  } catch {
    return null;
  }
}

r1Router.get('/candidates/:id/interview-rounds', requireRole('viewer'), async (req, res, next) => { try {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
  const candidate = await candidateAccess(req, res, req.params.id, false); if (!candidate) return;
  const { data, error } = await supabase.from('interview_rounds').select('id,status,expires_at,attempts_allowed,attempts_counted,recommendation,overall,status_write,pending_reject_until,consent_locale,created_at,created_by,channel,assessment_id,r1_bot_id,r1_bot_version_id').eq('candidate_id', req.params.id).order('created_at', { ascending: false });
  if (error) throw error;
  // Structured Lexy bots (design 3.5, slice S6): a round tied to or run on a bot carries
  // `bot: {id, name, version}` (version null until the pin); a role-play round has no `bot` key and
  // makes no extra read. The two raw columns never leave. A failed bot read never fails the tab: the
  // rounds come back without `bot` and one closed line is logged.
  const botsRead = await readRoundBots(supabase as never, data ?? []);
  if (!botsRead.ok) structuredContextLog.warn('unknown_event', { error_category: 'r1_round_bots_unreadable' });
  const bots = botsRead.ok ? botsRead : { byRound: new Map<string, never>() };
  // A staff dry run promises no decision use, so the page must be able to tell it from the candidate's own.
  // `channel` (0142, M034): a Meet round is booked in Ashby and its link is never reissued, so the page
  // marks it and offers no reissue. Only the two closed words leave; anything else reads as our browser link.
  // It is not a verdict, so the appeal mapping below keeps it.
  // `result`: what the round's result reads as (lib/r1/verdict.ts r1ShownVerdict, owner 2026-11-26 /
  // 2026-12-02): an older round whose verdict a failed check withheld shows it by display only. Read only
  // when results may be shown; a failed read leaves `result` out and the page reads the round as before.
  const blocked = candidate.decision_use_blocked_at != null;
  const results = blocked ? null : await readR1RoundResults(supabase as never, data ?? []);
  const marked = (data ?? []).map(({ consent_locale, channel, assessment_id: _assessment, r1_bot_id: _bot, r1_bot_version_id: _version, ...round }) => ({ ...round, is_staff_dry_run: consent_locale === STAFF_LOCALE, channel: channel === 'meet' ? 'meet' as const : 'browser' as const, ...(results ? { result: results.get(String(round.id)) ?? null } : {}), ...(bots.byRound.has(String(round.id)) ? { bot: bots.byRound.get(String(round.id))! } : {}) }));
  // While an appeal blocks decision use the result is withheld at read time, as the phone list does
  // (latest_recommendation / latest_score in routes/candidates.ts); the stored round is untouched.
  // status_write and pending_reject_until go with them: each gives the verdict away (0115 allows
  // pending_reject_until only on a reject). `scores_withheld` tells a reader that the nulls mean
  // withheld, not unscored, even if its copy of the candidate predates the appeal.
  const rounds = blocked ? marked.map((round) => ({ ...round, recommendation: null, overall: null, status_write: null, pending_reject_until: null, scores_withheld: true })) : marked;
  res.json({ rounds: await withRecordingAttempts(supabase as never, rounds) });
} catch (e) { next(e); } });

/**
 * The R1 queue, one server page at a time (lib/r1/queue.ts). Viewer and above, by the rule of the R1
 * video. `r1_deployed` is here because the sidebar hides the item on a server that does not run R1,
 * and a viewer cannot read availability. A list read, so unaudited like the candidates list; opening a
 * review is what is recorded.
 */
const answerR1Queue = async (req: Request, res: Response, next: NextFunction, searchText?: unknown) => { try {
  res.setHeader('Cache-Control', 'no-store');
  const query = parseR1QueueQuery(req.query, searchText);
  if (!query) return res.status(400).json({ error: 'invalid_query' });
  const actor = req.authUser!;
  const result = await readR1Queue(supabase as never, { id: actor.id, appRole: actor.appRole, active: actor.active }, query);
  if (result.kind === 'forbidden') {
    await auditAccessDenied(req, 'r1_queue_access_denied').catch(() => undefined);
    return res.status(403).json({ error: 'access_denied' });
  }
  if (result.kind === 'unavailable') return res.status(503).json({ error: 'service_unavailable' });
  res.json({ ...result.body, r1_deployed: getR1Config().enabled });
} catch (e) { next(e); } };

r1Router.get('/interview-rounds', requireRole('viewer'), (req, res, next) => answerR1Queue(req, res, next));

/**
 * M045 S10: "Next not reviewed" on the R1 review page, from the R1 list's query
 * (`view`, `sort`, `page`, `dry_runs`) and `current` (the round on screen): the next round of the "Not
 * reviewed" view and how many others are left, as pull request #551 worked them out in the browser
 * (lib/r1/review-next.ts). 404 unless CANDIDATE_LIST_MODE=server. Viewer and above, scoped like the
 * list (the same read). A list read: unaudited, like the list. Declared before the `/:id` routes.
 */
r1Router.get('/interview-rounds/review-next', requireServerCandidateList, requireRole('viewer'), async (req, res, next) => { try {
  res.setHeader('Cache-Control', 'no-store');
  const q = req.query as Record<string, unknown>;
  const current = typeof q.current === 'string' ? toCanonicalUuid(q.current) : null;
  const listOk = ['view', 'sort', 'page', 'dry_runs'].every((key) => q[key] === undefined || (typeof q[key] === 'string' && (q[key] as string).length <= 32));
  if (!current || !listOk) return res.status(400).json({ error: 'invalid_query' });
  const actor = req.authUser!;
  const result = await readR1ReviewNext(supabase as never, { id: actor.id, appRole: actor.appRole, active: actor.active }, q, current);
  if (result.kind === 'forbidden') {
    await auditAccessDenied(req, 'r1_queue_access_denied').catch(() => undefined);
    return res.status(403).json({ error: 'access_denied' });
  }
  if (result.kind === 'unavailable') return res.status(503).json({ error: 'service_unavailable' });
  res.json(result.body);
} catch (e) { next(e); } });

/**
 * The same read, searched by name. The text is a candidate's name, so it comes in this body and goes in no
 * URL, here or to PostgREST. It writes nothing, so a viewer may call it (`viewerReadOnly`).
 */
r1Router.post('/interview-rounds/search', requireRole('viewer'), (req, res, next) => answerR1Queue(req, res, next, req.body?.q ?? null));

/**
 * One round as a reviewer sees it (lib/r1/review.ts). Viewer and above, by the rule of the R1 video,
 * so this is where viewers gain R1 transcripts; the phone transcript route stays admin-only. It
 * carries a transcript, so it is never cached. A read event: the audit fails open.
 */
r1Router.get('/interview-rounds/:id/review', requireRole('viewer'), async (req, res, next) => { try {
  res.setHeader('Cache-Control', 'no-store');
  const roundId = toCanonicalUuid(req.params.id);
  if (!roundId) return res.status(400).json({ error: 'invalid_id' });
  const actor = req.authUser!;
  // Structured Lexy bots (m11): a shared viewer gets the reduced structured block; staff say so
  // explicitly (a missing flag reads as shared, the safe direction, in lib/r1/review.ts).
  const result = await readR1Review(supabase as never, { id: actor.id, appRole: actor.appRole, active: actor.active, shared: actor.shared === true }, roundId);
  if (result.kind === 'forbidden') {
    await auditAccessDenied(req, 'r1_review_access_denied').catch(() => undefined);
    return res.status(403).json({ error: 'access_denied' });
  }
  if (result.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
  if (result.kind === 'unavailable') return res.status(503).json({ error: 'service_unavailable' });
  await recordAudit(req, 'resource.read', 200, { metadata: { resource: 'r1_review', round_id: roundId, requested_by: actor.id, role: actor.appRole, scores_withheld: result.scoresWithheld, consent_withdrawn: result.consentWithdrawn } }).catch(() => undefined);
  res.json(result.body);
} catch (e) { next(e); } });

for (const action of ['cancel', 'reissue', 'grant-retake'] as const) r1Router.post(`/interview-rounds/:id/${action}`, requireRole('interviewer'), async (req, res, next) => { try {
  if (!r1Enabled(res) || !UUID.test(req.params.id)) return;
  const round = await roundAccess(req, res, req.params.id); if (!round) return;
  const token = action === 'reissue' ? generateInviteToken() : null;
  const { data: transition, error } = await supabase.rpc('r1_transition_round', { p_round_id: round.id, p_action: action, p_expected_version: round.version, p_link_token_digest: token ? hashInviteToken(token) : null, p_expires_at: action === 'reissue' || action === 'grant-retake' ? new Date(Date.now() + 72 * 3600_000).toISOString() : null });
  if (error) return res.status(503).json({ error: 'service_unavailable' });
  // Reissuing a link that had already lapsed re-enters its hold, so it can be refused for capacity (0119).
  if (transition?.status !== 'ok') return res.status(409).json({ error: transition?.status === 'retake_not_allowed' ? 'retake_not_allowed' : transition?.status === 'capacity_exhausted' ? 'r1_capacity_exhausted' : 'round_transition_conflict' });
  if (token) { res.setHeader('Cache-Control', 'no-store'); await recordAudit(req, 'resource.update', 200, { metadata: { resource: 'interview_round_reissue', round_id: round.id } }); return res.json({ id: round.id, join_url: joinUrl(token) }); }
  await recordAudit(req, 'resource.update', 200, { metadata: { resource: `interview_round_${action}`, round_id: round.id } }); res.json({ ok: true });
} catch (e) { next(e); } });

/**
 * HR cancels the 24 h pending reject R1 opened (plan 6.5). Admin or the owning interviewer, like
 * the other round actions. Deliberately NOT gated on R1_ENABLED: cancelling a pending reject is
 * always the safe direction, even while R1 is switched off. The cancellation is an audited
 * override of the R1 interview's own status (0156: never the candidate's screening status): the RPC
 * records it on the round in audit_events and feeds the override monitor, which switches
 * auto-status off at >10% over a rolling 20.
 */
r1Router.post('/interview-rounds/:id/cancel-pending-reject', requireRole('interviewer'), async (req, res, next) => { try {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
  const round = await roundAccess(req, res, req.params.id); if (!round) return;
  const { data, error } = await supabase.rpc('r1_cancel_pending_reject', { p_round_id: round.id, p_actor: req.authUser!.id });
  if (error) return res.status(503).json({ error: 'service_unavailable' });
  if (data?.status === 'not_pending') return res.status(409).json({ error: 'not_pending' });
  if (data?.status !== 'ok') return res.status(409).json({ error: 'round_transition_conflict' });
  await recordAudit(req, 'resource.update', 200, { metadata: { resource: 'interview_round_cancel_pending_reject', round_id: round.id } });
  res.json({ ok: true, auto_status_disabled: data?.override?.disabled === true });
} catch (e) { next(e); } });

/**
 * The browser worker pool admission counts (0131): every `voice_worker_leases` row of the R1 worker
 * app and pipeline `browser`, whatever its state, exactly as `r1_admit_attempt` counts it. The app
 * name is 0131's literal (`BROWSER_FLY_APP` in worker-orchestration-runtime.ts; a test pins the
 * three together). Null when the read fails or throws: the GET still answers, the PUT fails closed.
 */
export const R1_BROWSER_WORKER_APP = 'project-hello-voice';
async function browserWorkerPoolSize(): Promise<number | null> {
  try {
    const { data, error } = await supabase.from('voice_worker_leases').select('machine_id').eq('app', R1_BROWSER_WORKER_APP).eq('pipeline', 'browser');
    if (error || !Array.isArray(data)) return null;
    return data.length;
  } catch { return null; }
}
/** The live R1 limit the setting may name (0131's CHECK). */
const R1_MAX_CONCURRENT_SESSIONS = 15;
// `browser_worker_pool_size` is read-only and informational: admission caps the setting at it, and
// the PUT refuses to raise the setting above it. Null when it could not be read.
// M044 S02: `integrity_rules` is answered as the EFFECTIVE rules (lib/r1/meet/integrity/settings.ts).
const integritySettingsLogger = createLogger('r1-integrity');
const integritySettingsLog = { error: (meta: { error_category: string; error_type?: string }) => integritySettingsLogger.error('unknown_event', meta) };
r1Router.get('/admin/r1/settings', requireRole('admin'), async (_req, res, next) => { try { const { data, error } = await supabase.from('r1_settings').select('*').eq('singleton', true).single(); if (error) throw error; res.json({ ...withEffectiveIntegrityRules(data, integritySettingsLog), browser_worker_pool_size: await browserWorkerPoolSize(), runtime: { ...getR1Config(), integrity_mode: r1IntegritySwitch().setting } }); } catch (e) { next(e); } });
// Settings meaning (0119): `monthly_cap_minutes` is the owner-approved R1 allocation in minutes (sessions x 65)
// and applies in BOTH livekit targets; `pause_line_minutes` is the total Cloud-pool pause line and applies only
// while `livekit_target` is 'cloud'. A dashboard reading is stamped by the database (its own clock and its own
// pool estimate, atomically, via r1_stamp_dashboard_reading): this route never computes either value and a
// client can never supply them.
// 0115 created `monthly_cap_minutes` with a default of 4000, which was the total Cloud-pool pause line. It now means
// the R1 allocation, so an untouched default must never go live by accident: enabling R1 is refused while the stored
// allocation is still that default, it has never been saved (`allocation_set_at` is NULL) and this request does not
// set the allocation itself. `allocation_set_at` is stamped by the database only when a write names
// `monthly_cap_minutes` (a deliberate save of 4000 counts); any other write, including a dashboard reading or an
// empty save, records `updated_by` but does not lift the guard. A client can never supply it.
const R1_DEFAULT_ALLOCATION_MINUTES = 4000;
const R1_SETTINGS_FIELDS = ['enabled', 'paused', 'monthly_cap_minutes', 'pause_line_minutes', 'advance_threshold', 'hold_threshold', 'auto_status_enabled', 'livekit_target', 'recording_mode', 'max_concurrent_sessions'] as const;
const validMinutes = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 99999999.99;
r1Router.put('/admin/r1/settings', requireRole('admin'), async (req, res, next) => { try {
  const body = req.body ?? {};
  if ('dashboard_read_at' in body || 'dashboard_estimate_baseline' in body || 'allocation_set_at' in body || 'browser_worker_pool_size' in body) return res.status(400).json({ error: 'invalid_r1_settings' });
  const patch: Record<string, unknown> = { updated_by: req.authUser!.id };
  for (const k of R1_SETTINGS_FIELDS) if (k in body) patch[k] = body[k];
  const validInt = (v: unknown) => Number.isInteger(v) && Number(v) > 0;
  const validScore = (v: unknown) => Number.isFinite(v) && Number(v) >= 0 && Number(v) <= 100;
  const dashboard = 'dashboard_minutes' in body;
  // The 0115 settings audit trigger does not carry `recording_mode`; the route audit does (R1-REC).
  // Nor `max_concurrent_sessions` (0131): the route audit carries its new value the same way.
  const settingsAuditExtra: Record<string, unknown> = {
    ...(patch.recording_mode !== undefined ? { recording_mode: patch.recording_mode } : {}),
    ...(patch.max_concurrent_sessions !== undefined ? { max_concurrent_sessions: patch.max_concurrent_sessions } : {}),
  };
  // A whole number 1..15 (0131's CHECK); a string, a fraction or null is refused, never coerced.
  const validConcurrency = (v: unknown) => Number.isInteger(v) && Number(v) >= 1 && Number(v) <= R1_MAX_CONCURRENT_SESSIONS;
  // M044 S02 (contracts 9.4): a partial object of COMPLETE rules; unknown ids and out-of-range values
  // are refused before anything is written. The route audit carries the rule ids it changed.
  let integrityPatch: Record<string, unknown> | null = null;
  if ('integrity_rules' in body) {
    const parsed = parseR1IntegrityRulesPatch(body.integrity_rules);
    if (!parsed.ok) return res.status(400).json({ error: 'invalid_r1_settings', field: parsed.field });
    integrityPatch = parsed.patch;
    settingsAuditExtra.integrity_rules = Object.keys(parsed.patch).sort().join(',');
  }
  if ((patch.monthly_cap_minutes !== undefined && !validInt(patch.monthly_cap_minutes)) || (patch.pause_line_minutes !== undefined && !validInt(patch.pause_line_minutes)) || (dashboard && !validMinutes(body.dashboard_minutes)) || (patch.advance_threshold !== undefined && !validScore(patch.advance_threshold)) || (patch.hold_threshold !== undefined && !validScore(patch.hold_threshold)) || (patch.livekit_target !== undefined && !['cloud', 'r1'].includes(String(patch.livekit_target))) || (patch.recording_mode !== undefined && !(typeof patch.recording_mode === 'string' && ['off', 'audio', 'av'].includes(patch.recording_mode))) || (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') || (patch.max_concurrent_sessions !== undefined && !validConcurrency(patch.max_concurrent_sessions))) return res.status(400).json({ error: 'invalid_r1_settings' });
  // More live interviews than there are browser worker machines can never run (one session per
  // machine, 0079), and admission would cap the setting at the pool anyway (0131). So a value above
  // 1 is refused while the pool is smaller, and when the pool cannot be read (fail closed). Lowering
  // to 1 is always allowed: it is the safe direction.
  // Interlock: above 1 also needs BROWSER_REQUIRE_MACHINE_AGENT_NAME on. Without per-machine dispatch
  // names two concurrent interviews share one agent name, so a job can land on the machine leased to
  // the OTHER interview, whose release then stops it mid-call.
  if (typeof patch.max_concurrent_sessions === 'number' && patch.max_concurrent_sessions > 1) {
    if (!env.browserRequireMachineAgentName) return res.status(409).json({ error: 'r1_concurrency_needs_machine_names' });
    const pool = await browserWorkerPoolSize();
    if (pool === null) return res.status(503).json({ error: 'service_unavailable' });
    if (patch.max_concurrent_sessions > pool) return res.status(409).json({ error: 'r1_concurrency_above_worker_pool', browser_worker_pool_size: pool });
  }
  if (patch.enabled === true && !('monthly_cap_minutes' in body)) {
    const { data: current, error: currentError } = await supabase.from('r1_settings').select('monthly_cap_minutes,allocation_set_at').eq('singleton', true).single();
    if (currentError || !current) return res.status(503).json({ error: 'service_unavailable' });
    if (current.monthly_cap_minutes === R1_DEFAULT_ALLOCATION_MINUTES && !current.allocation_set_at) return res.status(409).json({ error: 'r1_allocation_not_set' });
  }
  let settings: unknown = null;
  // A body carrying only a dashboard reading has nothing for the table update to do; nor does one
  // carrying only integrity rules (their own merge below writes the row).
  const applied = Object.keys(patch).length > 1 || (!dashboard && integrityPatch === null);
  if (applied) {
    const { data, error } = await supabase.from('r1_settings').update(patch).eq('singleton', true).select('*').single();
    if (error) return res.status(400).json({ error: 'invalid_r1_settings' });
    settings = data;
  }
  if (integrityPatch !== null) {
    const { error } = await supabase.rpc('r1_integrity_set_rules', { p_rules: integrityPatch, p_updated_by: req.authUser!.id });
    if (error) {
      // Other validated fields may already be saved: keep the audit trail honest before failing.
      if (applied) await recordAudit(req, 'resource.update', 200, { metadata: { resource: 'r1_settings', ...settingsAuditExtra, integrity_rules: '' } });
      return res.status(503).json({ error: 'service_unavailable' });
    }
    const { data, error: readError } = await supabase.from('r1_settings').select('*').eq('singleton', true).single();
    if (readError) {
      await recordAudit(req, 'resource.update', 200, { metadata: { resource: 'r1_settings', ...settingsAuditExtra } });
      return res.status(503).json({ error: 'service_unavailable' });
    }
    settings = data;
  }
  if (dashboard) {
    const { data: stamped, error } = await supabase.rpc('r1_stamp_dashboard_reading', { p_dashboard_minutes: Number(body.dashboard_minutes), p_updated_by: req.authUser!.id });
    if (error || stamped?.status !== 'ok') {
      // Other validated fields may already be saved: keep the audit trail honest before failing.
      if (applied) await recordAudit(req, 'resource.update', 200, { metadata: { resource: 'r1_settings', ...settingsAuditExtra } });
      return stamped?.status === 'invalid_request' ? res.status(400).json({ error: 'invalid_r1_settings' }) : res.status(503).json({ error: 'service_unavailable' });
    }
    settings = stamped.settings;
  }
  await recordAudit(req, 'resource.update', 200, { metadata: { resource: 'r1_settings', ...settingsAuditExtra } });
  res.json(withEffectiveIntegrityRules(settings, integritySettingsLog));
} catch (e) { next(e); } });

export function workerAuth(req: Request, res: Response, next: NextFunction): void { const secret = process.env.WORKER_CONTEXT_SECRET; const token = req.header('authorization')?.replace(/^Bearer /, ''); if (!secret || secret.length < 32) { res.status(503).json({ error: 'worker_auth_not_configured' }); return; } if (!token) { res.status(401).json({ error: 'authentication_required' }); return; } const a = Buffer.from(secret), b = Buffer.from(token); if (a.length !== b.length || !timingSafeEqual(a, b)) { res.status(403).json({ error: 'access_denied' }); return; } next(); }
async function r1Session(req: Request, res: Response): Promise<any | null> { const room = req.body?.room; if (typeof room !== 'string' || !/^screening-[0-9a-f-]{36}$/i.test(room)) { res.status(400).json({ error: 'invalid_r1_room' }); return null; } const { data, error } = await supabase.from('call_sessions').select('id,candidate_id,interview_round_id,status,external_call_id,mode').eq('external_call_id', room).maybeSingle(); if (error) { res.status(503).json({ error: 'service_unavailable' }); return null; } if (!data || data.mode !== 'browser' || !data.interview_round_id || !['waiting','in_progress'].includes(data.status) || data.external_call_id !== room) { res.status(409).json({ error: 'r1_session' }); return null; } return data; }
/**
 * The worker's start context. FAIL CLOSED: if any of the three reads fails, or the attempt the
 * admission created for this session is missing, the answer is 503 and the worker aborts or
 * retries cleanly (`context_failed`). It must never be a 200 with `attempt: null`: the worker
 * then falls back to a seed-picked persona that differs from the one recorded in
 * `interview_round_attempts.persona_id`, and persona rotation and least-used accounting drift.
 */
/**
 * STRUCTURED LEXY BOTS (design v3 3.4, slice S6). The attempt read embeds the round's pinned version
 * (`interview_rounds(r1_bot_version_id)`, the one foreign key from attempts to rounds), so the pin is
 * read in EVERY switch state in the same single request; the embedded object never leaves.
 *   - Not pinned (every role-play round): today's body byte for byte, no extra request, no write. The
 *     staged readiness check (staged role-play flag) runs for these rounds only.
 *   - Pinned, and the worker declared `structured_v1` in `capabilities`: today's body plus
 *     `interview_mode` and `structured` (lib/r1/structured/context.ts), never `roleplay_mode`.
 *   - Pinned, and the worker did not declare it (an older voice app): the start is given back
 *     (`r1_structured_return_start`) and the answer is 409 `r1_structured_worker_missing`, so the mock
 *     call never runs for a structured round and a voice rollback burns no start.
 *   - Pinned to a version that cannot be read: 503 (the worker retries or aborts cleanly); one that is
 *     missing or does not parse can never run, so its start is given back as well.
 * `r1Session` still reads only `room`; `capabilities` is read here and every other key is ignored.
 */
/** The embedded round of the attempt read: an object, or a one-element list from an older PostgREST. */
function pinnedVersionOf(embedded: unknown): string | null {
  const row = Array.isArray(embedded) ? embedded[0] : embedded;
  const id = row !== null && typeof row === 'object' ? (row as { r1_bot_version_id?: unknown }).r1_bot_version_id : null;
  return typeof id === 'string' && id !== '' ? id : null;
}
/** Give the start back for a session of a pinned structured round. Never throws; true when given back. */
async function returnStructuredStart(sessionId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase.rpc('r1_structured_return_start', { p_session_id: sessionId });
    return !error && (data as { returned?: unknown } | null)?.returned === true;
  } catch { return false; }
}
r1InternalRouter.post('/context', workerAuth, async (req, res, next) => { try { const session = await r1Session(req, res); if (!session) return; const staged = r1StagedRoleplayEnabled(); const [{ data: candidate, error: candidateError }, { data: attemptRow, error: attemptError }, { data: settings, error: settingsError }] = await Promise.all([supabase.from('candidates').select('name').eq('id', session.candidate_id).single(), supabase.from('interview_round_attempts').select('round_id,attempt_number,persona_id,persona_version,persona_variant,content_sha,interview_rounds(r1_bot_version_id)').eq('session_id', session.id).single(), supabase.from('r1_settings').select('enabled,paused,advance_threshold,hold_threshold,livekit_target').eq('singleton', true).single()]); if (candidateError || attemptError || settingsError || !attemptRow || !settings) return res.status(503).json({ error: 'service_unavailable' }); const { interview_rounds: embeddedRound, ...attempt } = attemptRow as Record<string, unknown>; const pinnedVersion = pinnedVersionOf(embeddedRound); if (pinnedVersion === null && staged && !(await readR1StagedReadiness(supabase)).ready) return res.status(503).json({ error: 'r1_staged_not_ready' }); const raw = typeof candidate?.name === 'string' ? candidate.name.trim().split(/\s+/)[0] : ''; const first_name = /^[A-Za-z '-]{1,24}$/.test(raw) ? raw : 'there'; if (pinnedVersion === null) return res.json({ first_name, round_id: session.interview_round_id, attempt_id: session.id, attempt, settings, recording: await projectRecordingContext(supabase as never, session.interview_round_id), ...(staged ? { roleplay_mode: 'staged_v1' as const } : {}) });
  const capabilities: unknown = req.body?.capabilities;
  if (!Array.isArray(capabilities) || !capabilities.includes(STRUCTURED_INTERVIEW_MODE)) {
    const returned = await returnStructuredStart(session.id);
    structuredContextLog.error('unknown_event', { error_category: 'r1_structured_worker_missing', error_type: returned ? 'start_returned' : 'start_not_returned' });
    return res.status(409).json({ error: 'r1_structured_worker_missing' });
  }
  const read = await readStructuredContext(supabase as never, String(session.interview_round_id), pinnedVersion);
  if (!read.ok) {
    if (read.reason !== 'version_unreadable') {
      const returned = await returnStructuredStart(session.id);
      structuredContextLog.error('unknown_event', { error_category: `r1_structured_${read.reason}`, error_type: returned ? 'start_returned' : 'start_not_returned' });
    }
    return res.status(503).json({ error: 'service_unavailable' });
  }
  if (read.prepared === 'unreadable') structuredContextLog.warn('unknown_event', { error_category: 'r1_structured_preparation_unreadable' });
  res.json({ first_name, round_id: session.interview_round_id, attempt_id: session.id, attempt, settings, recording: await projectRecordingContext(supabase as never, session.interview_round_id), interview_mode: STRUCTURED_INTERVIEW_MODE, structured: read.structured });
} catch (e) { next(e); } });
/**
 * The longest a non-preflight ledger row may report (the DB bound `chk_r1_usage_event_bounds`
 * and `r1_record_usage` both enforce it, 0128). A legacy session is capped at 2160 s of residency
 * (the 20-minute role-play; staged: 2460 s, below), but the worker measures a residency-timeout exit AFTER the closing line,
 * the ended attribute and the transcript drain, so it can legitimately report a little more (about
 * 2190 s plus event-loop lag). Such a row is CLAMPED to the maximum, not refused: refusing it (400) lost the session's
 * agent-minutes ledger row. A negative or non-finite value is still refused.
 */
const R1_USAGE_MAX_SECONDS = 2190;
/**
 * The staged role-play's bound (M037 S08, migration 0147): residency 2460 s + 30. Used only while
 * R1_STAGED_ROLEPLAY_ENABLED is on, which is switched on together with the database's hold 85 (the
 * hold at which `r1_record_usage` accepts up to 2490 s). Off, the legacy 2190 s clamp is unchanged.
 */
const R1_STAGED_USAGE_MAX_SECONDS = 2490;
/** A preflight row is a 10 s reservation made by the API; it is never clamped. */
const R1_USAGE_PREFLIGHT_MAX_SECONDS = 15;
/**
 * The ledger write's business answer, checked like every other usage and settlement RPC here
 * (`r1_record_usage`, 0147): `ok` is 201, or 200 for a replay of an event key already recorded; the
 * session no longer live is 409 `r1_session`; a row the database bound refuses is 400 `invalid_usage`;
 * anything else (no status) is 503. A refusal recorded nothing, so it is never answered 201.
 *
 * The bound pairing (2490 s here only while R1_STAGED_ROLEPLAY_ENABLED is on; 2490 s in the database
 * only at hold 85) cannot change under a live call: the hold moves only through
 * `r1_set_admission_hold`, which refuses while any R1 session is live or recently ended and unsettled,
 * and the worker posts usage before its terminal write. The API flag unset during a live staged call
 * only clamps that row to 2190 s (an undercount), never a refusal.
 */
function r1UsageAnswer(res: Response, data: unknown): Response {
  const answer = (data ?? {}) as { status?: unknown; duplicate?: unknown };
  if (answer.status === 'ok') {
    const duplicate = answer.duplicate === true;
    return res.status(duplicate ? 200 : 201).json({ ok: true, duplicate });
  }
  if (answer.status === 'session_invalid') return res.status(409).json({ error: 'r1_session' });
  if (answer.status === 'invalid_usage') return res.status(400).json({ error: 'invalid_usage' });
  return res.status(503).json({ error: 'service_unavailable' });
}
r1InternalRouter.post('/usage', workerAuth, async (req, res, next) => { try { const session = await r1Session(req, res); if (!session) return; const body = req.body ?? {}; const key = typeof body.event_key === 'string' ? body.event_key : ''; const preflight = body.participant_kind === 'preflight'; const max = preflight ? R1_USAGE_PREFLIGHT_MAX_SECONDS : r1StagedRoleplayEnabled() ? R1_STAGED_USAGE_MAX_SECONDS : R1_USAGE_MAX_SECONDS; const occurred = body.occurred_at ? new Date(body.occurred_at).getTime() : Date.now(); if (!['candidate','agent','preflight','manual_test'].includes(body.participant_kind) || !Number.isFinite(body.seconds) || body.seconds < 0 || (preflight && body.seconds > max) || !/^[A-Za-z0-9:_-]{1,128}$/.test(key) || !Number.isFinite(occurred) || Math.abs(Date.now() - occurred) > 120_000) return res.status(400).json({ error: 'invalid_usage' }); const seconds = Math.min(body.seconds, max); const { data, error } = await supabase.rpc('r1_record_usage', { p_session_id: session.id, p_round_id: session.interview_round_id, p_participant_kind: body.participant_kind, p_event: body.event === 'disconnect' ? 'disconnect' : 'connect', p_seconds: seconds, p_event_key: key }); if (error) return res.status(503).json({ error: 'service_unavailable' }); return r1UsageAnswer(res, data); } catch (e) { next(e); } });
r1InternalRouter.post('/admin-log', workerAuth, async (req, res, next) => { try { const session = await r1Session(req, res); if (!session) return; const body = req.body ?? {}; if (!ADMIN_LOG_EVENTS.includes(body.event_type) || (body.turn_index !== undefined && body.turn_index !== null && (!Number.isInteger(body.turn_index) || body.turn_index < 0)) || (body.payload !== undefined && (typeof body.payload !== 'object' || Array.isArray(body.payload)))) return res.status(400).json({ error: 'invalid_admin_log' }); const { error } = await supabase.from('r1_admin_log').insert({ session_id: session.id, round_id: session.interview_round_id, event_type: body.event_type, turn_index: body.turn_index ?? null, family_id: typeof body.family_id === 'string' ? body.family_id.slice(0, 64) : null, payload: body.payload ?? {} }); if (error) throw error; res.status(201).json({ ok: true }); } catch (e) { next(e); } });

/**
 * Worker-reported attempt outcome (PR-3; payload fixed by r1_persistence.py on
 * origin/r1/pr4a-worker-core: `{ attempt_id, outcome }`, posted after the
 * durable terminal write, best-effort).
 *
 * `attempt_id` is the attempt's `session_id`. The count-or-not decision (plan
 * D1: an attempt counts once TRANSITION has started; no-shows, early exits and
 * system failures never count) is made by `r1_settle_attempt` in one
 * transaction with the round's `attempts_counted`, so a retry can neither
 * double-count nor lose a count. The route is deliberately NOT gated on
 * R1_ENABLED: a worker must always be able to settle.
 *
 * The SESSION must be settled too (plan 8.3: the session is an R1 session in an
 * allowed state). `r1_settle_attempt` refuses, atomically with its locks, an
 * outcome for a session that is not a terminal browser session of the attempt's
 * own round, and `complete` for one that is not `completed`. The worker secret
 * is shared with the phone worker, and the R1 worker posts an outcome even when
 * its terminal write failed; counting a live or failed session as complete
 * would close the round with nothing to score. Refused outcomes are 409
 * `r1_session_not_settled` and change nothing, which the worker logs and moves
 * past (fail safe: not counted).
 *
 * 201 first settlement, 200 identical replay, 409 a different outcome for an
 * already-settled attempt or a session that is not settled, 404 unknown attempt
 * (the worker treats it as a logged, non-fatal compatibility condition).
 */
const R1_ATTEMPT_OUTCOMES: ReadonlySet<string> = new Set([
  'complete',
  'candidate_left',
  'no_show',
  'provider_error',
  'residency_timeout',
  'shutdown_forced',
  'configuration_failed',
  'context_failed',
  // 0159 (Meet, R1_MEET_MEDIA_REQUIRED): the interviewer ended it, the camera or microphone stayed off.
  'media_off',
]);

/**
 * M034 S06 (dark): a settled attempt of a Meet round reaches its call through one `r1-meet` job (a
 * counted one makes the Recall bot leave; one that did not count re-arms the bridge while the round
 * has a start left). Fire-and-forget and never thrown (lib/r1/meet/attempt-ended.ts): with Meet off it reads nothing,
 * and nothing it does can change this route's answer. The queue is built on first use, as in
 * routes/r1-recording.ts.
 */
let meetQueue: Queue | null = null;
const meetAttemptEnded: R1MeetAttemptEndedDeps = {
  client: supabase,
  enqueue: (name, payload, options) => {
    meetQueue ??= new Queue(new PgAdapter(supabase as unknown as SupabaseClient), { defaultMaxAttempts: 5 });
    return meetQueue.enqueue(name, payload, options);
  },
};

r1InternalRouter.post('/attempt-outcome', workerAuth, async (req, res, next) => {
  try {
    const body = req.body ?? {};
    if (
      typeof body.attempt_id !== 'string'
      || !UUID.test(body.attempt_id)
      || typeof body.outcome !== 'string'
      || !R1_ATTEMPT_OUTCOMES.has(body.outcome)
    ) {
      return res.status(400).json({ error: 'invalid_attempt_outcome' });
    }
    const { data, error } = await supabase.rpc('r1_settle_attempt', {
      p_session_id: body.attempt_id,
      p_outcome: body.outcome,
    });
    if (error || !data) return res.status(503).json({ error: 'service_unavailable' });
    if (data.status === 'ok') {
      void notifyR1MeetAttemptEnded(body.attempt_id, meetAttemptEnded);
      return res.status(201).json({ ok: true, counted: data.counted === true, duplicate: false });
    }
    if (data.status === 'duplicate') {
      // A replay may be the retry of an outcome whose leave was never queued; the dedup key collapses it.
      void notifyR1MeetAttemptEnded(body.attempt_id, meetAttemptEnded);
      return res.status(200).json({ ok: true, counted: data.counted === true, duplicate: true });
    }
    if (data.status === 'attempt_not_found') {
      return res.status(404).json({ error: 'r1_attempt_not_found' });
    }
    if (data.status === 'outcome_conflict') {
      return res.status(409).json({ error: 'r1_outcome_conflict' });
    }
    if (data.status === 'session_not_settled') {
      return res.status(409).json({ error: 'r1_session_not_settled' });
    }
    if (data.status === 'invalid_outcome') {
      return res.status(400).json({ error: 'invalid_attempt_outcome' });
    }
    return res.status(503).json({ error: 'service_unavailable' });
  } catch (e) { next(e); }
});
