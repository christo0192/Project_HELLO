/**
 * routes/ashby-phone-routing.ts: the "Calling rules" of the Ashby Live Jobs
 * page (0208). Mounted inside the Mission Control router, so every path is
 * under /api/integrations/ashby/mission-control and the global recruiter auth
 * and viewer read-only middleware already ran.
 *
 *   GET  /routing                    interviewer: both switches, each live job's
 *                                    cold and warm bot (effective agent and why it
 *                                    cannot call), queued counts, running tests,
 *                                    and the agents the pickers offer
 *   POST /routing/switch             admin: {lane, on, expected_version}
 *   POST /mappings/:id/lanes         admin: {cold_role_id, warm_role_id} (null detaches)
 *   POST /routing/tests              admin: {mapping_id, lane, ashby_link, minutes?}
 *                                    looks the candidate up in Ashby FIRST, arms a test
 *                                    for that ONE confirmed candidate, and, when they are
 *                                    in the lane's stage, schedules the same signal a
 *                                    webhook queues about 20 s later (the lane cache)
 *   POST /routing/tests/:id/check    admin: "Check again" (the same lookup)
 *   POST /routing/tests/:id/end      admin: end a test now
 *
 * Every write answers 409 `routing_lanes_disabled` while ASHBY_ROUTING_LANES
 * is off, and 503 `routing_unavailable` while the database has no 0208.
 * The candidate's name is read from Ashby only to show it back once; it is
 * never stored, logged or audited. Ids, codes, counts and times only
 * otherwise.
 */
import { Router, type Request, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import { createLogger } from '../lib/logger.js';
import { ashbyRoutingLanesEnabled } from '../integrations/ashby/routing-lanes.js';
import { extractApplicationInfo, stageDedupId, CANDIDATE_STAGE_CHANGE_ACTION } from '../integrations/ashby/extractors.js';
import { buildSignalEnqueueSpec } from '../integrations/ashby/signal-worker.js';
import { createAshbySignalQueue, createReceiptStore } from '../integrations/ashby/stores.js';
import { admitStageAfterActivation, type ApplicationHistoryLister } from '../integrations/ashby/activation-admission.js';
import type { ReceiptStore } from '../integrations/ashby/ports.js';
import type { AshbyResult, OpaqueRecord } from '../integrations/ashby/types.js';

const logger = createLogger('ashby-routing');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,256}$/;
/** Test length: 10 minutes to 12 hours, 2 hours by default (0208 refuses outside). */
export const TEST_MINUTES_MIN = 10;
export const TEST_MINUTES_MAX = 720;
export const TEST_MINUTES_DEFAULT = 120;
/** At most this many of a candidate's applications are read to find the job's. */
const MAX_APPLICATIONS_READ = 20;

/**
 * The Ashby candidate id from what an admin pasted: a bare id, or an Ashby
 * candidate link (https, an Ashby host, a `candidates/<id>` path segment).
 * Nothing else: a job or application link carries other ids, and guessing
 * "the only id in the path" would arm a test on the wrong person. Never
 * echoed back.
 */
export function candidateIdFromAshbyLink(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text.length === 0 || text.length > 2_000) return null;
  if (UUID_RE.test(text)) return text.toLowerCase();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (host !== 'ashbyhq.com' && !host.endsWith('.ashbyhq.com')) return null;
  const segments = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponentSafe(s));
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i].toLowerCase() === 'candidates' && UUID_RE.test(segments[i + 1])) return segments[i + 1].toLowerCase();
  }
  return null;
}

function decodeURIComponentSafe(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** The candidate's display name from candidate.info, bounded; shown once, never kept. */
export function candidateNameOf(results: unknown): string | null {
  if (results === null || typeof results !== 'object') return null;
  const root = results as Record<string, unknown>;
  const c = (root.candidate && typeof root.candidate === 'object' ? root.candidate : root) as Record<string, unknown>;
  const name = typeof c.name === 'string' ? c.name.trim() : '';
  return name ? name.slice(0, 120) : null;
}

/** The candidate id candidate.info answered with, lower-cased, or null. */
export function candidateIdOf(results: unknown): string | null {
  if (results === null || typeof results !== 'object') return null;
  const root = results as Record<string, unknown>;
  const c = (root.candidate && typeof root.candidate === 'object' ? root.candidate : root) as Record<string, unknown>;
  return typeof c.id === 'string' && UUID_RE.test(c.id) ? c.id.toLowerCase() : null;
}

/** Ashby answered, and the answer is "no such candidate" (not an outage). */
export function isNotACandidate(err: unknown): boolean {
  const e = err as { retriable?: unknown; category?: unknown } | null;
  return Boolean(e) && e!.retriable === false
    && (e!.category === 'logical_failure' || e!.category === 'http_client_error' || e!.category === 'invalid_request');
}

/**
 * How long after arming a test the signal is scheduled. The import worker reads
 * the cold lanes through a 15 s cache (routing-lanes.ts), so a signal handled at
 * once could still see the lanes from before the pass and skip the person.
 */
export const TEST_SIGNAL_DELAY_MS = 20_000;

/** The candidate's application ids from candidate.info, bounded. */
export function applicationIdsOf(results: unknown): string[] {
  if (results === null || typeof results !== 'object') return [];
  const root = results as Record<string, unknown>;
  const c = (root.candidate && typeof root.candidate === 'object' ? root.candidate : root) as Record<string, unknown>;
  const raw = Array.isArray(c.applicationIds) ? c.applicationIds
    : Array.isArray(c.applications) ? (c.applications as unknown[]).map((a) => (a && typeof a === 'object' ? (a as Record<string, unknown>).id : a))
      : [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v === 'string' && OPAQUE_ID_RE.test(v) && !out.includes(v)) out.push(v);
    if (out.length >= MAX_APPLICATIONS_READ) break;
  }
  return out;
}

/** Narrow Ashby reader (the Mission Control probe client satisfies it). */
export interface RoutingAshbyReader extends Partial<ApplicationHistoryLister> {
  candidateInfo<T = OpaqueRecord>(candidateId: string): Promise<AshbyResult<T>>;
  applicationInfo<T = OpaqueRecord>(applicationId: string): Promise<AshbyResult<T>>;
}

/** One picker entry: an active phone agent of type cold or warm. */
export interface RoutingAgent {
  id: string;
  name: string;
  bot_type: 'cold' | 'warm';
}

export interface RoutingMappingRow {
  id: string;
  externalJobId: string;
  aiStageId: string | null;
  /** When the job went live in HIKU (Hello Christy's "newly added" fence). */
  activationAt: string | null;
  live: boolean;
}

export interface RoutingPassRow {
  id: string;
  mappingId: string;
  lane: 'cold' | 'warm';
  externalCandidateId: string;
  armedAt: string | null;
  active: boolean;
}

export interface PhoneRoutingRouteDeps {
  /** Kill switch (default: ASHBY_ROUTING_LANES). */
  lanesEnabled?: () => boolean;
  /** The 0208 functions (default: the service-role client). */
  rpc?: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
  /** The Ashby reader for the test lookup; null = Ashby not configured. */
  reader?: () => RoutingAshbyReader | null;
  receipts?: () => Pick<ReceiptStore, 'record'>;
  readAgents?: () => Promise<RoutingAgent[]>;
  readMapping?: (mappingId: string) => Promise<RoutingMappingRow | null>;
  readPass?: (passId: string) => Promise<RoutingPassRow | null>;
  /** The signal queue, for a signal scheduled a little later (default: the service-role queue). */
  signalQueue?: () => { enqueue(name: string, payload: unknown, options: { dedupKey?: string; maxAttempts?: number; scheduledAt?: Date }): Promise<unknown> };
  /** Has HIKU already imported this Ashby application? */
  linkExists?: (externalApplicationId: string) => Promise<boolean>;
  now?: () => Date;
}

const DEFAULT_DEPS: Required<Omit<PhoneRoutingRouteDeps, 'reader'>> = {
  lanesEnabled: () => ashbyRoutingLanesEnabled(process.env),
  rpc: async (fn, args) => {
    const { data, error } = await supabase.rpc(fn, args);
    return { data, error };
  },
  receipts: () => createReceiptStore(supabase as never),
  readAgents: async () => {
    const { data, error } = await supabase
      .from('roles')
      .select('id, agent_name, title, bot_type, is_active, interview_kind')
      .in('bot_type', ['cold', 'warm'])
      .order('created_at', { ascending: false })
      .limit(500);
    if (error) throw new Error('routing_agents_read_error');
    const out: RoutingAgent[] = [];
    for (const r of (data ?? []) as Array<Record<string, unknown>>) {
      if (r.is_active === false || r.interview_kind != null) continue;
      if (typeof r.id !== 'string' || (r.bot_type !== 'cold' && r.bot_type !== 'warm')) continue;
      const name = typeof r.agent_name === 'string' && r.agent_name.trim()
        ? r.agent_name.trim()
        : typeof r.title === 'string' ? r.title : 'Agent';
      out.push({ id: r.id, name, bot_type: r.bot_type });
    }
    return out;
  },
  readMapping: async (mappingId) => {
    const { data, error } = await supabase
      .from('ashby_job_mappings')
      .select('id, external_job_id, ai_screening_stage_id, activation_at, status, archived_at, mapping_kind')
      .eq('id', mappingId)
      .maybeSingle();
    if (error) throw new Error('routing_mapping_read_error');
    if (!data) return null;
    const r = data as Record<string, unknown>;
    return {
      id: String(r.id),
      externalJobId: String(r.external_job_id),
      aiStageId: typeof r.ai_screening_stage_id === 'string' ? r.ai_screening_stage_id : null,
      activationAt: typeof r.activation_at === 'string' ? r.activation_at : null,
      live: r.archived_at == null && r.mapping_kind !== 'r1_interview',
    };
  },
  readPass: async (passId) => {
    const { data, error } = await supabase
      .from('phone_routing_test_passes')
      .select('id, mapping_id, lane, external_candidate_id, armed_at, expires_at, ended_at')
      .eq('id', passId)
      .maybeSingle();
    if (error) throw new Error('routing_pass_read_error');
    if (!data) return null;
    const r = data as Record<string, unknown>;
    const expires = typeof r.expires_at === 'string' ? Date.parse(r.expires_at) : Number.NaN;
    return {
      id: String(r.id),
      mappingId: String(r.mapping_id),
      lane: r.lane === 'warm' ? 'warm' : 'cold',
      externalCandidateId: String(r.external_candidate_id),
      armedAt: typeof r.armed_at === 'string' ? r.armed_at : null,
      active: r.ended_at == null && Number.isFinite(expires) && expires > Date.now(),
    };
  },
  signalQueue: () => createAshbySignalQueue(supabase as never),
  linkExists: async (externalApplicationId) => {
    const { data, error } = await supabase
      .from('ashby_application_links')
      .select('id')
      .eq('provider', 'ashby')
      .eq('external_application_id', externalApplicationId)
      .limit(1);
    if (error) throw new Error('routing_link_read_error');
    return Array.isArray(data) && data.length > 0;
  },
  now: () => new Date(),
};

function statusOf(data: unknown): string | null {
  const s = (data as { status?: unknown } | null)?.status;
  return typeof s === 'string' ? s : null;
}

/** Codes whose refusal is the caller's (409); anything unknown is a 409 too, never a 500 with a reason. */
const NOT_FOUND = new Set(['not_found', 'pass_not_found', 'mapping_not_found']);

async function trail(req: Request, metadata: Record<string, unknown>): Promise<void> {
  try {
    await recordAudit(req, 'resource.update', 200, { metadata });
  } catch {
    logger.error('error_unhandled', { error_type: 'audit_sink_failure' });
  }
}

/** Is the RPC simply absent (a database before 0208)? */
function missingFunction(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return code === 'PGRST202' || code === '42883' || code === 'PGRST205' || code === '42P01';
}

export function createPhoneRoutingRouter(input: PhoneRoutingRouteDeps = {}): Router {
  const deps = { ...DEFAULT_DEPS, ...input };
  const router = Router();

  function lanesOff(res: Response): boolean {
    if (deps.lanesEnabled()) return false;
    res.status(409).json({ ok: false, error: 'routing_lanes_disabled' });
    return true;
  }

  function actorOf(req: Request): string | null {
    const id = req.authUser?.id;
    return typeof id === 'string' && UUID_RE.test(id) ? id : null;
  }

  /** Answer an RPC result: ok -> 200 body, not found -> 404, other -> 409, error -> 503/500. */
  function answer(res: Response, result: { data: unknown; error: unknown }, okStatus = 200): boolean {
    if (result.error) {
      if (missingFunction(result.error)) res.status(503).json({ ok: false, error: 'routing_unavailable' });
      else res.status(500).json({ ok: false, error: 'routing_action_error' });
      return false;
    }
    const status = statusOf(result.data);
    if (status === 'ok' || status === 'unchanged' || status === 'already') {
      res.status(okStatus).json({ ok: true, ...(result.data as Record<string, unknown>) });
      return true;
    }
    const code = status ?? 'routing_refused';
    res.status(NOT_FOUND.has(code) ? 404 : 409).json({ ok: false, error: code, detail: result.data });
    return false;
  }

  // ── Read ───────────────────────────────────────────────────────────────
  router.get('/routing', requireRole('interviewer'), async (_req: Request, res: Response) => {
    const lanesEnabled = deps.lanesEnabled();
    let overview: { data: unknown; error: unknown };
    try {
      overview = await deps.rpc('phone_routing_overview', { p_now: deps.now().toISOString() });
    } catch {
      overview = { data: null, error: { code: 'thrown' } };
    }
    if (overview.error || statusOf(overview.data) !== 'ok') {
      // A database before 0208, or a failed read: say so, never guess a state.
      return res.json({
        ok: true,
        available: false,
        lanesEnabled,
        reason: overview.error && missingFunction(overview.error) ? 'database_not_ready' : 'read_failed',
      });
    }
    let agents: RoutingAgent[] = [];
    try {
      agents = await deps.readAgents();
    } catch {
      agents = [];
    }
    return res.json({ ok: true, available: true, lanesEnabled, ...(overview.data as Record<string, unknown>), agents });
  });

  // ── Switches ───────────────────────────────────────────────────────────
  router.post('/routing/switch', requireRole('admin'), async (req: Request, res: Response) => {
    if (lanesOff(res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lane = body.lane;
    const on = body.on;
    const version = body.expected_version;
    if ((lane !== 'cold' && lane !== 'warm') || typeof on !== 'boolean'
        || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      return res.status(400).json({ ok: false, error: 'invalid_body' });
    }
    const actor = actorOf(req);
    if (!actor) return res.status(403).json({ ok: false, error: 'actor_required' });
    try {
      const result = await deps.rpc('set_phone_routing_switch', {
        p_lane: lane, p_on: on, p_expected_version: version, p_actor_id: actor,
      });
      if (answer(res, result)) await trail(req, { action: 'phone_routing_switch', lane, on });
    } catch {
      res.status(500).json({ ok: false, error: 'routing_action_error' });
    }
  });

  // ── Cold / warm bot per job ────────────────────────────────────────────
  router.post('/mappings/:id/lanes', requireRole('admin'), async (req: Request, res: Response) => {
    if (lanesOff(res)) return;
    const mappingId = req.params.id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const keys = Object.keys(body);
    const roleOrNull = (v: unknown): string | null | false =>
      v === null ? null : typeof v === 'string' && UUID_RE.test(v) ? v : false;
    const cold = roleOrNull(body.cold_role_id);
    const warm = roleOrNull(body.warm_role_id);
    if (!UUID_RE.test(String(mappingId)) || cold === false || warm === false
        || !keys.every((k) => k === 'cold_role_id' || k === 'warm_role_id')
        || !('cold_role_id' in body) || !('warm_role_id' in body)) {
      return res.status(400).json({ ok: false, error: 'invalid_body' });
    }
    const actor = actorOf(req);
    if (!actor) return res.status(403).json({ ok: false, error: 'actor_required' });
    try {
      const result = await deps.rpc('set_ashby_mapping_lanes', {
        p_mapping_id: mappingId, p_cold_role_id: cold, p_warm_role_id: warm, p_actor_id: actor,
      });
      if (answer(res, result)) {
        await trail(req, { action: 'phone_routing_lanes', mapping_id: mappingId, cold_set: cold !== null, warm_set: warm !== null });
      }
    } catch {
      res.status(500).json({ ok: false, error: 'routing_action_error' });
    }
  });

  // ── Test for one candidate ─────────────────────────────────────────────
  type CandidateRead =
    | { status: 'ok'; results: unknown; name: string | null }
    | { status: 'not_a_candidate' | 'ashby_unavailable' };

  /** candidate.info for the pasted id: it must answer, and answer with that candidate. */
  async function readCandidate(candidateId: string): Promise<CandidateRead> {
    const reader = deps.reader ? deps.reader() : null;
    if (!reader) return { status: 'ashby_unavailable' };
    try {
      const r = await reader.candidateInfo(candidateId);
      if (candidateIdOf(r.results) !== candidateId) return { status: 'not_a_candidate' };
      return { status: 'ok', results: r.results, name: candidateNameOf(r.results) };
    } catch (err) {
      return { status: isNotACandidate(err) ? 'not_a_candidate' : 'ashby_unavailable' };
    }
  }

  type TestCheck = 'found_in_stage' | 'not_in_stage' | 'no_application' | 'entered_before_live' | 'ashby_unavailable';

  /**
   * Find the candidate's application on the job and, when it sits in the
   * lane's stage, schedule the same signal a webhook queues, no earlier than
   * `notBefore` (see TEST_SIGNAL_DELAY_MS). A warm test of someone who entered
   * Hello Christy before the job went live in HIKU, and was never imported, is
   * said as such: today's intake will not import them, so nothing is queued.
   */
  async function findAndQueue(input: {
    candidateResults: unknown;
    lane: 'cold' | 'warm';
    mapping: RoutingMappingRow;
    newLeadStageIds: string[];
    notBefore: number;
  }): Promise<TestCheck> {
    const reader = deps.reader ? deps.reader() : null;
    if (!reader) return 'ashby_unavailable';
    for (const appId of applicationIdsOf(input.candidateResults)) {
      let info: AshbyResult<OpaqueRecord>;
      try {
        info = await reader.applicationInfo(appId);
      } catch {
        return 'ashby_unavailable';
      }
      const view = extractApplicationInfo(info.results);
      if (view.jobId !== input.mapping.externalJobId) continue;
      const stageId = view.currentStageId ?? null;
      const inStage = stageId !== null && (input.lane === 'cold'
        ? input.newLeadStageIds.includes(stageId)
        : stageId === input.mapping.aiStageId);
      if (!inStage || !view.applicationId) return 'not_in_stage';
      if (input.lane === 'warm' && input.mapping.activationAt && reader.applicationListHistory
          && !(await deps.linkExists(view.applicationId))) {
        try {
          const verdict = await admitStageAfterActivation(reader as ApplicationHistoryLister, {
            applicationId: view.applicationId, stageId, activationAt: input.mapping.activationAt,
          });
          if (verdict !== 'admit') return 'entered_before_live';
        } catch {
          // Unanswerable history: the import worker decides, as for a webhook.
        }
      }
      const webhookActionId = stageDedupId(view.applicationId, stageId);
      const spec = buildSignalEnqueueSpec({
        webhookActionId,
        action: CANDIDATE_STAGE_CHANGE_ACTION,
        externalApplicationId: view.applicationId,
        source: 'reconcile',
      });
      // The receipt now (no job), the job itself a little later.
      await deps.receipts().record({ webhookActionId, action: CANDIDATE_STAGE_CHANGE_ACTION, metadata: { source: 'routing_test' } });
      await deps.signalQueue().enqueue(spec.queueName, spec.payload, {
        dedupKey: spec.dedupKey,
        maxAttempts: spec.maxAttempts ?? 5,
        scheduledAt: new Date(Math.max(deps.now().getTime(), input.notBefore)),
      });
      return 'found_in_stage';
    }
    return 'no_application';
  }

  async function newLeadStageIds(): Promise<string[]> {
    try {
      const r = await deps.rpc('phone_routing_overview', { p_now: deps.now().toISOString() });
      const ids = (r.data as { control?: { new_lead_stage_ids?: unknown } } | null)?.control?.new_lead_stage_ids;
      return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  router.post('/routing/tests', requireRole('admin'), async (req: Request, res: Response) => {
    if (lanesOff(res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lane = body.lane;
    const mappingId = body.mapping_id;
    const minutes = body.minutes === undefined ? TEST_MINUTES_DEFAULT : body.minutes;
    if ((lane !== 'cold' && lane !== 'warm') || typeof mappingId !== 'string' || !UUID_RE.test(mappingId)
        || typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < TEST_MINUTES_MIN || minutes > TEST_MINUTES_MAX) {
      return res.status(400).json({ ok: false, error: 'invalid_body' });
    }
    const candidateId = candidateIdFromAshbyLink(body.ashby_link);
    if (!candidateId) return res.status(400).json({ ok: false, error: 'ashby_link_invalid' });
    const actor = actorOf(req);
    if (!actor) return res.status(403).json({ ok: false, error: 'actor_required' });
    try {
      const mapping = await deps.readMapping(mappingId);
      if (!mapping || !mapping.live) return res.status(404).json({ ok: false, error: 'mapping_not_found' });
      // Ashby first: a test is armed only for an id Ashby confirms is a candidate.
      const candidate = await readCandidate(candidateId);
      if (candidate.status === 'not_a_candidate') return res.status(404).json({ ok: false, error: 'candidate_not_found' });
      if (candidate.status !== 'ok') return res.status(502).json({ ok: false, error: 'ashby_unavailable' });
      const armedAt = deps.now().getTime();
      const armed = await deps.rpc('arm_phone_routing_test', {
        p_mapping_id: mappingId, p_lane: lane, p_external_candidate_id: candidateId,
        p_minutes: minutes, p_actor_id: actor,
      });
      if (armed.error) {
        return res.status(missingFunction(armed.error) ? 503 : 500)
          .json({ ok: false, error: missingFunction(armed.error) ? 'routing_unavailable' : 'routing_action_error' });
      }
      const status = statusOf(armed.data);
      if (status !== 'ok') {
        return res.status(409).json({ ok: false, error: status ?? 'routing_refused', detail: armed.data });
      }
      await trail(req, { action: 'phone_routing_test_armed', mapping_id: mappingId, lane, minutes });
      const check = await findAndQueue({
        candidateResults: candidate.results, lane, mapping,
        newLeadStageIds: await newLeadStageIds(), notBefore: armedAt + TEST_SIGNAL_DELAY_MS,
      });
      return res.json({
        ok: true,
        test: armed.data,
        check,
        // Shown once so the admin can see it is the right person. Never stored.
        candidate_name: candidate.name,
      });
    } catch {
      return res.status(500).json({ ok: false, error: 'routing_action_error' });
    }
  });

  router.post('/routing/tests/:id/check', requireRole('admin'), async (req: Request, res: Response) => {
    if (lanesOff(res)) return;
    const passId = req.params.id;
    if (!UUID_RE.test(String(passId))) return res.status(400).json({ ok: false, error: 'invalid_id' });
    try {
      const pass = await deps.readPass(passId);
      if (!pass) return res.status(404).json({ ok: false, error: 'pass_not_found' });
      if (!pass.active) return res.status(409).json({ ok: false, error: 'pass_not_active' });
      const mapping = await deps.readMapping(pass.mappingId);
      if (!mapping || !mapping.live) return res.status(404).json({ ok: false, error: 'mapping_not_found' });
      const candidate = await readCandidate(pass.externalCandidateId.toLowerCase());
      if (candidate.status !== 'ok') return res.json({ ok: true, check: 'ashby_unavailable', candidate_name: null });
      const armedMs = pass.armedAt ? Date.parse(pass.armedAt) : Number.NaN;
      const check = await findAndQueue({
        candidateResults: candidate.results, lane: pass.lane, mapping, newLeadStageIds: await newLeadStageIds(),
        // A pass younger than the lane cache: still wait out the cache.
        notBefore: Number.isFinite(armedMs) ? armedMs + TEST_SIGNAL_DELAY_MS : 0,
      });
      return res.json({ ok: true, check, candidate_name: candidate.name });
    } catch {
      return res.status(500).json({ ok: false, error: 'routing_action_error' });
    }
  });

  router.post('/routing/tests/:id/end', requireRole('admin'), async (req: Request, res: Response) => {
    if (lanesOff(res)) return;
    const passId = req.params.id;
    if (!UUID_RE.test(String(passId))) return res.status(400).json({ ok: false, error: 'invalid_id' });
    const actor = actorOf(req);
    if (!actor) return res.status(403).json({ ok: false, error: 'actor_required' });
    try {
      const result = await deps.rpc('end_phone_routing_test', { p_pass_id: passId, p_actor_id: actor });
      if (answer(res, result)) await trail(req, { action: 'phone_routing_test_ended', pass_id: passId });
    } catch {
      res.status(500).json({ ok: false, error: 'routing_action_error' });
    }
  });

  return router;
}
