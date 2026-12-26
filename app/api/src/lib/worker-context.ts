/**
 * Server-side worker context resolution.
 *
 * Worker context comes from authenticated server-side Supabase/persistence lookup
 * using strict session/room UUID binding — never from client-visible metadata.
 *
 * The worker (agent.py) receives only opaque identifiers (session_id, room_name)
 * and resolves context server-side via the API.
 */

import { createLogger } from './logger.js';
import { supabase } from './supabase.js';

const workerContextLog = createLogger('worker-context');

// ── Stable error codes ───────────────────────────────────────────────

export const ERR_SESSION_NOT_FOUND = 'ERR_SESSION_NOT_FOUND';
export const ERR_SESSION_NOT_ACTIVE = 'ERR_SESSION_NOT_ACTIVE';
export const ERR_BINDING_MISMATCH = 'ERR_BINDING_MISMATCH';
export const ERR_DB_FAILED = 'ERR_DB_FAILED';

// ── Types ────────────────────────────────────────────────────────────

export interface WorkerContext {
  session_id: string;
  candidate_id: string;
  role_id: string | null;
  candidate_name: string | null;
  room_name: string;
  status: string;
  role_title: string | null;
  role_focus: string | null;
  role_required_skills: string[];
  screening_template: unknown[];
  interviewer_instructions: string;
  /**
   * An allowlisted structured projection of parsed resume evidence for BOTH
   * screening lanes: phone rooms (phone-<uuid>) and browser rooms
   * (screening-<uuid>) receive the identical bounded payload so the shared
   * RESUME CHECK prompt directive can activate in either lane (owner-approved
   * 2026-09-07). Raw resume text and contact fields never cross.
   */
  candidate_evidence: Record<string, unknown>;
  /**
   * 0168: the agent's opening interest check (phone only; the worker applies it
   * only with PHONE_INTEREST_CHECK on). Always a boolean: false when the role
   * is absent, the column does not exist yet (any deploy order) or the read fails.
   */
  interest_check?: boolean;
  /**
   * 0168 (decision 5): this phone leg is a callback the candidate asked for, so
   * the opener asks a short "is now a good time?" instead of the full interest
   * line. Sent only when an opener runs for the agent: `interest_check` true
   * or (0169) `bot_type` warm / reactivation.
   */
  interest_callback_leg?: boolean;
  /**
   * 0169: the agent's phone bot type (phone only). Sent only when chosen; an
   * absent key is "not chosen" (today's call). An older worker ignores it.
   */
  bot_type?: BotType;
}

/** 0169: the three phone bot types. */
export type BotType = 'cold' | 'warm' | 'reactivation';
const BOT_TYPE_VALUES: readonly string[] = ['cold', 'warm', 'reactivation'];

export interface WorkerContextResultOk {
  ok: true;
  context: WorkerContext;
}

export interface WorkerContextResultErr {
  ok: false;
  code: string;
}

export type WorkerContextResult = WorkerContextResultOk | WorkerContextResultErr;

const PHONE_ROOM_RE = /^phone-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Browser/WebRTC rooms are named by roomNameForSession() in room-provisioning.ts
// (`screening-<sessionId>`); mirror the phone regex's strict UUID shape.
const BROWSER_ROOM_RE = /^screening-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Return only the structured resume fields the screening prompt is allowed to
 * see. Both lanes — phone (`phone-<uuid>`) and browser (`screening-<uuid>`) —
 * receive the SAME bounded allowlist, so the shared RESUME CHECK directive can
 * activate in the browser lane too (owner-approved 2026-09-07). Any other room
 * name yields an empty object.
 *
 * The agent must be constructed with its complete prompt before its first
 * generation; returning raw `candidates.parsed` would solve that timing
 * problem by creating a much larger privacy problem. Keep the allowlist next
 * to the authenticated worker-context boundary instead.
 */
function screeningCandidateEvidence(parsed: unknown, roomName: string): Record<string, unknown> {
  const allowedRoom = PHONE_ROOM_RE.test(roomName) || BROWSER_ROOM_RE.test(roomName);
  if (!allowedRoom || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  const source = parsed as Record<string, unknown>;
  const evidence: Record<string, unknown> = {};
  for (const key of ['name', 'current_role', 'experience_years']) {
    const value = source[key];
    if (typeof value === 'string') evidence[key] = value.slice(0, 300);
    else if (typeof value === 'number' && Number.isFinite(value)) evidence[key] = value;
  }
  if (typeof source.summary === 'string') evidence.summary = source.summary.slice(0, 500);
  if (Array.isArray(source.skills)) {
    evidence.skills = source.skills.filter((v): v is string => typeof v === 'string').slice(0, 12);
  }
  const projectRole = (value: unknown): Record<string, unknown> | null => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const role = value as Record<string, unknown>;
    const projected: Record<string, unknown> = {};
    for (const key of ['title', 'employer', 'period']) {
      if (typeof role[key] === 'string') projected[key] = role[key].slice(0, 300);
    }
    if (Array.isArray(role.highlights)) {
      projected.highlights = role.highlights
        .filter((v): v is string => typeof v === 'string')
        .slice(0, 2)
        .map((v) => v.slice(0, 500));
    }
    return projected;
  };
  const recentRole = projectRole(source.recent_role);
  if (recentRole) evidence.recent_role = recentRole;
  if (Array.isArray(source.prior_roles)) {
    evidence.prior_roles = source.prior_roles.slice(0, 2).map(projectRole).filter(Boolean);
  }
  if (Array.isArray(source.career_highlights)) {
    evidence.career_highlights = source.career_highlights
      .filter((v): v is string => typeof v === 'string')
      .slice(0, 3)
      .map((v) => v.slice(0, 500));
  }
  return evidence;
}

/**
 * Resolve worker context from a session_id and room_name.
 *
 * Validates:
 * - Session exists
 * - Room name (external_call_id) matches
 * - Session is in a valid active state (waiting, in_progress)
 *
 * Returns only server-verified interview context. It excludes candidate email,
 * phone and raw resume text while carrying role-scoped prompt guidance.
 */
export async function resolveWorkerContext(
  sessionId: string,
  roomName: string,
): Promise<WorkerContextResult> {
  const { data, error } = await supabase
    .from('call_sessions')
    .select('id, candidate_id, role_id, status, external_call_id')
    .eq('id', sessionId)
    .maybeSingle();

  // Distinguish a transient DB failure from a genuinely-absent session.
  // `.maybeSingle()` returns data:null WITHOUT an error when there is no row,
  // and populates `error` only on an actual query/connection failure. Conflating
  // the two (the previous `error || !data → NOT_FOUND`) made a cold-start DB blip
  // look like "session not found" — a 404 the worker treats as a permanent
  // failure, so the bot never activated. A transient error must be retryable.
  if (error) {
    return { ok: false, code: ERR_DB_FAILED };
  }
  if (!data) {
    return { ok: false, code: ERR_SESSION_NOT_FOUND };
  }

  // Verify room binding
  if (data.external_call_id !== roomName) {
    return { ok: false, code: ERR_BINDING_MISMATCH };
  }

  // Only allow active states
  const activeStates = new Set(['waiting', 'in_progress']);
  if (!activeStates.has(data.status as string)) {
    return { ok: false, code: ERR_SESSION_NOT_ACTIVE };
  }

  // Resolve name plus parsed structure. `screeningCandidateEvidence` immediately
  // projects the bounded allowlist; raw/contact fields never cross the API.
  const { data: candidate } = await supabase
    .from('candidates')
    .select('name,parsed')
    .eq('id', data.candidate_id)
    .single();

  let role: any = null;
  if (data.role_id) {
    const result = await supabase
      .from('roles')
      .select('title,jd,required_skills,screening_template,interviewer_instructions')
      .eq('id', data.role_id)
      .maybeSingle();
    if (result.error) return { ok: false, code: ERR_DB_FAILED };
    role = result.data;
  }
  // 0168: phone rooms only (the browser lane's payload is unchanged).
  const interestCheck = PHONE_ROOM_RE.test(roomName) && data.role_id
    ? await readInterestCheck(data.role_id as string) : false;
  // 0169: the bot type, on its own fail-soft read for the same reason (a
  // database before 0169 answers null = not chosen = today's call).
  const botType = PHONE_ROOM_RE.test(roomName) && data.role_id
    ? await readBotType(data.role_id as string) : null;
  const openerRuns = interestCheck || botType === 'warm' || botType === 'reactivation';
  // Read only for an agent with an opener, so every other call is unchanged.
  const callbackLeg = openerRuns ? await readCallbackLeg(data.id as string) : false;

  // 0256: a call the candidate placed. Empty for every other call.
  const inbound = PHONE_ROOM_RE.test(roomName) ? await readInboundContext(data.id as string) : {};

  return {
    ok: true,
    context: {
      session_id: data.id as string,
      candidate_id: data.candidate_id as string,
      role_id: data.role_id as string | null,
      candidate_name: candidate?.name as string | null ?? null,
      room_name: roomName,
      status: data.status as string,
      role_title: role?.title as string | null ?? null,
      role_focus: role?.jd as string | null ?? null,
      role_required_skills: Array.isArray(role?.required_skills) ? role.required_skills : [],
      screening_template: Array.isArray(role?.screening_template) ? role.screening_template : [],
      interviewer_instructions: typeof role?.interviewer_instructions === 'string' ? role.interviewer_instructions : '',
      candidate_evidence: screeningCandidateEvidence(candidate?.parsed, roomName),
      ...(PHONE_ROOM_RE.test(roomName) ? { interest_check: interestCheck } : {}),
      ...(openerRuns ? { interest_callback_leg: callbackLeg } : {}),
      ...(botType ? { bot_type: botType } : {}),
      ...inbound,
    },
  };
}

/** 0168 (decision 5): a callback leg the candidate asked for (false on any miss). */
async function readCallbackLeg(sessionId: string): Promise<boolean> {
  try {
    const { data, error } = await (supabase as unknown as {
      rpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }>;
    }).rpc('phone_session_callback_leg', { p_session_id: sessionId });
    return !error && data === true;
  } catch {
    return false;
  }
}

/** The worker-context fields of an inbound call (0256). Each is true, or not sent at all. */
export interface InboundWorkerContext {
  /** Sent only on a call the candidate placed. */
  call_direction?: 'inbound';
  /** We have dialled this application before. */
  inbound_dialled_before?: true;
  /** The person is on the do-not-call list: this call must not offer or book a call-back. */
  inbound_no_dial?: true;
}

/** The longest the call waits for its inbound facts: every phone room asks, outbound ones too. */
export const INBOUND_CONTEXT_TIMEOUT_MS = 800;

/**
 * 0256: the inbound facts of a session's live call. A database without the
 * function, a failed or slow read and every outbound call answer {}. Never throws.
 */
async function readInboundContext(sessionId: string): Promise<InboundWorkerContext> {
  const failed = (errorType: string): InboundWorkerContext => {
    workerContextLog.warn('unknown_event', { error_category: 'phone_inbound', error_type: errorType });
    return {};
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      (supabase as unknown as {
        rpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }>;
      }).rpc('phone_session_inbound_context', { p_session_id: sessionId }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), INBOUND_CONTEXT_TIMEOUT_MS); }),
    ]);
    if (answer === null) return failed('inbound_context_timeout');
    const { data, error } = answer;
    if (error) return failed('inbound_context_failed');
    if (data === null || typeof data !== 'object') return {};
    const row = data as Record<string, unknown>;
    if (row.call_direction !== 'inbound') return {};
    return {
      call_direction: 'inbound',
      ...(row.inbound_dialled_before === true ? { inbound_dialled_before: true as const } : {}),
      ...(row.inbound_no_dial === true ? { inbound_no_dial: true as const } : {}),
    };
  } catch {
    return failed('inbound_context_failed');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 0168: the role's interest-check flag, read on its own so that a database
 * without the column (an API deployed first) answers false instead of failing
 * the whole worker context. Never throws.
 */
async function readInterestCheck(roleId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase.from('roles').select('interest_check').eq('id', roleId).maybeSingle();
    if (error || !data) return false;
    return (data as Record<string, unknown>).interest_check === true;
  } catch {
    return false;
  }
}

/**
 * 0169: the role's phone bot type, or null (not chosen, an unknown value, a
 * database without the column, or any read failure). Never throws.
 */
async function readBotType(roleId: string): Promise<BotType | null> {
  try {
    const { data, error } = await supabase.from('roles').select('bot_type').eq('id', roleId).maybeSingle();
    if (error || !data) return null;
    const value = (data as Record<string, unknown>).bot_type;
    return typeof value === 'string' && BOT_TYPE_VALUES.includes(value) ? (value as BotType) : null;
  } catch {
    return null;
  }
}
