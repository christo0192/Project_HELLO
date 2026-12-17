/**
 * ashby-partner/store.ts — the database port of the partner API, and its Supabase adapter.
 *
 * TENANT SCOPING. Every read or write of a partner table takes the connection id
 * the authenticated key resolved to and filters by it; there is no method that
 * reaches a partner row by id alone. The only unscoped reads are the key lookup
 * (by its public key id, which is how the connection is found) and the R1 round
 * read/transition, whose round id comes from a partner_assessments row that was
 * itself read scoped to the connection.
 *
 * Errors are re-thrown as one fixed message per method: no PostgREST text, value
 * or id ever leaves this file.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { PartnerEndpoint } from './errors.js';

export type PartnerConnectionStatus = 'sandbox' | 'active' | 'suspended' | 'revoked';

/**
 * Who sends the HIKU invitation mail (0211): `hiku` (our sender, the personal /book link) or `ashby`
 * (the recruiter sends the plain /book link with Ashby's own email; the home connection only).
 */
export type InviteMailBy = 'hiku' | 'ashby';

/** A stored mode; anything else reads as `hiku`, the mode that needs our own mail to start. */
export function inviteMailByOf(value: unknown): InviteMailBy {
  return value === 'ashby' ? 'ashby' : 'hiku';
}

export interface PartnerAuthRecord {
  keyRowId: string;
  keyId: string;
  secretSha256: string;
  keyStatus: string;
  connection: {
    id: string;
    status: string;
    products: readonly string[];
    /** Who sends the invitation mail for a start on this connection (0211). */
    inviteMailBy: InviteMailBy;
  };
}

export interface PartnerTypeRow {
  id: string;
  name: string;
  description: string | null;
  product: string;
  active: boolean;
  /** 0214: a "Call now (Christy)" phone type. Absent reads as false. */
  callNow?: boolean;
}

export interface PartnerAssessmentRow {
  id: string;
  state: string;
  product: string;
  interviewRoundId: string | null;
}

export interface PartnerRoundRow {
  id: string;
  status: string;
  version: number;
}

export interface PartnerRequestLogEntry {
  connectionId: string | null;
  endpoint: PartnerEndpoint;
  outcome: string;
  httpStatus: number;
  ipHash: string | null;
  at: string;
}

export interface PartnerStore {
  /** The key and its connection, by the PUBLIC key id. Null when unknown. */
  findKey(keyId: string): Promise<PartnerAuthRecord | null>;
  /** last_used_at = now unless it is already newer than `staleBefore`. */
  touchKey(keyRowId: string, now: string, staleBefore: string): Promise<void>;
  listActiveTypes(connectionId: string): Promise<PartnerTypeRow[]>;
  findType(connectionId: string, typeId: string): Promise<PartnerTypeRow | null>;
  // Part A's browser start (`partner_start_r1_assessment`, 0165) is retired: slice S3 starts on /book
  // (`PartnerInvitationStore.startR1Invitation`) and 0167 revoked the browser start's grant (R6).
  /** Part A's read, kept for the cancel of a `browser` channel row. */
  findAssessment(connectionId: string, assessmentId: string): Promise<PartnerAssessmentRow | null>;
  readRound(roundId: string): Promise<PartnerRoundRow | null>;
  /** `r1_transition_round(round, 'cancel', version, null, null)`, as routes/r1.ts calls it; its status. */
  cancelRound(roundId: string, expectedVersion: number): Promise<string>;
  /** Moves a starting/active assessment to a final state. False when it was not live. */
  settleAssessment(
    connectionId: string,
    assessmentId: string,
    state: 'completed' | 'cancelled' | 'failed',
    cancelCode: string | null,
    now: string,
  ): Promise<boolean>;
  logRequest(entry: PartnerRequestLogEntry): Promise<void>;
}

type Row = Record<string, unknown>;

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function createSupabasePartnerStore(client: SupabaseClient): PartnerStore {
  return {
    async findKey(keyId) {
      const { data, error } = await client
        .from('partner_api_keys')
        .select('id,key_id,secret_sha256,status,connection:partner_connections(id,status,products,invite_mail_by)')
        .eq('key_id', keyId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_key_read_error');
      if (!data) return null;
      const row = data as Row;
      const conn = (Array.isArray(row.connection) ? row.connection[0] : row.connection) as Row | null | undefined;
      if (!conn) return null;
      return {
        keyRowId: String(row.id),
        keyId: String(row.key_id),
        secretSha256: String(row.secret_sha256),
        keyStatus: String(row.status),
        connection: {
          id: String(conn.id),
          status: String(conn.status),
          products: Array.isArray(conn.products) ? conn.products.map(String) : [],
          inviteMailBy: inviteMailByOf(conn.invite_mail_by),
        },
      };
    },

    async touchKey(keyRowId, now, staleBefore) {
      const { error } = await client
        .from('partner_api_keys')
        .update({ last_used_at: now })
        .eq('id', keyRowId)
        .or(`last_used_at.is.null,last_used_at.lt."${staleBefore}"`);
      if (error) throw new Error('ashby_partner_key_touch_error');
    },

    async listActiveTypes(connectionId) {
      const { data, error } = await client
        .from('partner_assessment_types')
        .select('id,name,description,product,active,call_now')
        .eq('connection_id', connectionId)
        .eq('active', true)
        .order('created_at', { ascending: true })
        .limit(100);
      if (error) throw new Error('ashby_partner_types_read_error');
      return (Array.isArray(data) ? (data as Row[]) : []).map(mapType);
    },

    async findType(connectionId, typeId) {
      const { data, error } = await client
        .from('partner_assessment_types')
        .select('id,name,description,product,active,call_now')
        .eq('connection_id', connectionId)
        .eq('id', typeId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_type_read_error');
      return data ? mapType(data as Row) : null;
    },

    async findAssessment(connectionId, assessmentId) {
      const { data, error } = await client
        .from('partner_assessments')
        .select('id,state,product,interview_round_id')
        .eq('connection_id', connectionId)
        .eq('id', assessmentId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_assessment_read_error');
      if (!data) return null;
      const row = data as Row;
      return {
        id: String(row.id),
        state: String(row.state),
        product: String(row.product),
        interviewRoundId: str(row.interview_round_id),
      };
    },

    async readRound(roundId) {
      const { data, error } = await client
        .from('interview_rounds')
        .select('id,status,version')
        .eq('id', roundId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_round_read_error');
      if (!data) return null;
      const row = data as Row;
      return { id: String(row.id), status: String(row.status), version: Number(row.version) };
    },

    async cancelRound(roundId, expectedVersion) {
      const { data, error } = await client.rpc('r1_transition_round', {
        p_round_id: roundId,
        p_action: 'cancel',
        p_expected_version: expectedVersion,
        p_link_token_digest: null,
        p_expires_at: null,
      });
      if (error) throw new Error('ashby_partner_round_cancel_error');
      const status = (data as Row | null)?.status;
      return typeof status === 'string' ? status : 'unknown';
    },

    async settleAssessment(connectionId, assessmentId, state, cancelCode, now) {
      const { data, error } = await client
        .from('partner_assessments')
        .update({ state, cancel_code: cancelCode, updated_at: now })
        .eq('connection_id', connectionId)
        .eq('id', assessmentId)
        .in('state', ['starting', 'active'])
        .select('id');
      if (error) throw new Error('ashby_partner_assessment_write_error');
      return Array.isArray(data) && data.length === 1;
    },

    async logRequest(e) {
      const { error } = await client.from('partner_request_log').insert({
        connection_id: e.connectionId,
        endpoint: e.endpoint,
        outcome: e.outcome,
        http_status: e.httpStatus,
        ip_hash: e.ipHash,
        at: e.at,
      });
      if (error) throw new Error('ashby_partner_request_log_error');
    },
  };
}

function mapType(row: Row): PartnerTypeRow {
  return {
    id: String(row.id),
    name: String(row.name),
    description: str(row.description),
    product: String(row.product),
    active: row.active === true,
    callNow: row.call_now === true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════════
// Part B (migration 0166): HIKU invitations on /book, the mail outbox, reconcile and the view.
// ═══════════════════════════════════════════════════════════════════════════════════════════
//
// A separate port, so part A's routes and in-memory store stay as they are until slice S3 moves
// the start to the /book channel. Every method calls ONE SECURITY DEFINER function and maps its
// closed jsonb answer to a closed TypeScript answer: an unknown status becomes `unexpected`, an
// unknown refusal code the same. No answer carries an address, a name, a link or a token; the
// typed address goes INTO `matchInvitation` and the invitation address into `startR1Invitation`
// only. Errors are re-thrown as one fixed message per method (no PostgREST text leaves the file).

/** Every refusal `partner_start_r1_invitation` can answer (its own, and the 0143 precheck's codes). */
export const START_INVITATION_REFUSALS = [
  'invalid_request',
  'connection_inactive',
  'type_unavailable',
  'home_not_imported',
  'application_id_unbookable',
  'custom_integration_owns',
  'already_assessing',
  'daily_cap_reached',
  'live_cap_reached',
  'r1_unavailable',
  'already_scheduled',
  'r1_completed',
  'email_suppressed',
  // 0211: a 'hiku' connection called without the suppression HMACs (the API read the 'ashby' mode)
  'mail_unavailable',
  // the home branch: r1_meet_public_precheck refusals (capacity_exhausted is not one)
  'application_unknown',
  'application_terminal',
  'mapping_unavailable',
  'dsar_hold',
  'candidate_ineligible',
  'already_booked',
  'phone_engagement_active',
  'phone_assessment_pending',
  'role_not_configured',
  'consent_template_unavailable',
  'disabled',
  'paused',
] as const;
export type StartInvitationRefusal = (typeof START_INVITATION_REFUSALS)[number];

export type InvitationOrigin = 'home_link' | 'partner';

export interface StartR1InvitationArgs {
  connectionId: string;
  assessmentTypeId: string;
  applicationId: string;
  candidateExternalId: string;
  jobId: string;
  jobName: string | null;
  requestDigest: string;
  candidateName: string;
  candidateEmail: string;
  /** The invitation address, normalised exactly as /book normalises a typed address. */
  inviteEmail: string;
  /**
   * HMAC of `inviteEmail` under the current key, and under the previous key when one is set. Empty in
   * the `ashby` mode (0211: no HIKU mail, no suppression check); a `hiku` connection then answers
   * `mail_unavailable` and writes nothing.
   */
  suppressionHmacs: readonly string[];
  /** The random id the /book link carries (partner origin); ignored for the home connection. */
  inviteId: string;
  r1Enabled: boolean;
  now: string;
}

export type StartInvitationAnswer =
  | {
      status: 'ok';
      assessmentId: string;
      candidateId: string;
      origin: InvitationOrigin;
      /** The invitation outbox row; null in the `ashby` mode (no HIKU mail). */
      outboxId: string | null;
      inviteExpiresAt: string;
      /** The mode read from the locked connection row and stored on the assessment (0211). */
      inviteMailBy: InviteMailBy;
    }
  /** The replayed assessment and the mode it was started in. */
  | { status: 'replay'; assessmentId: string; inviteMailBy: InviteMailBy }
  | { status: StartInvitationRefusal }
  | { status: 'unexpected' };

export type InvitationMatchAnswer =
  | { status: 'ok'; candidateId: string; applicationId: string }
  | { status: 'already_booked' | 'not_found' | 'invalid_request' | 'unexpected' };

export const PERSON_REFUSALS = ['application_unknown', 'dsar_hold', 'candidate_ineligible', 'already_booked', 'r1_completed'] as const;
export type PersonRefusal = (typeof PERSON_REFUSALS)[number];
export type PersonCheckAnswer =
  | { status: 'eligible' }
  | { status: 'refused'; code: PersonRefusal }
  | { status: 'invalid_request' | 'unexpected' };

export type MailPurpose = 'invite' | 'resend';
export type MailOutboxStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'suppressed' | 'skipped';
const MAIL_OUTBOX_STATUSES: readonly MailOutboxStatus[] = ['pending', 'sending', 'sent', 'failed', 'suppressed', 'skipped'];

export type MailClaimAnswer =
  | {
      status: 'ok';
      outboxId: string;
      assessmentId: string;
      connectionId: string;
      purpose: MailPurpose;
      seq: number;
      attempts: number;
      origin: InvitationOrigin;
      inviteGeneration: number;
      inviteExpiresAt: string;
      /** Mails sent to this invitation's address in the last 24 hours (any connection). */
      addressSent24h: number;
      /** Mails sent today (IST) across every connection. */
      sentTodayIst: number;
    }
  | { status: 'already_settled'; outboxStatus: MailOutboxStatus }
  | { status: 'skipped' | 'outcome_unknown' | 'retry_exhausted' | 'not_found' | 'invalid_request' | 'unexpected' };

export interface MailSettleArgs {
  outboxId: string;
  status: 'sent' | 'failed' | 'suppressed';
  failureCode: string | null;
  provider: 'resend' | 'gmail' | 'fake' | null;
  messageId: string | null;
  now: string;
}

export type MailSettleAnswer =
  | { status: 'ok' | 'not_sending'; outboxStatus: MailOutboxStatus }
  | { status: 'not_found' | 'invalid_request' | 'unexpected' };

/** `partner_mail_release` (0167): `ok` = back to pending with the attempt given back. */
export type MailReleaseAnswer =
  | { status: 'ok'; attempts: number }
  | { status: 'not_sending'; outboxStatus: MailOutboxStatus }
  | { status: 'not_found' | 'invalid_request' | 'unexpected' };

export const RESEND_REFUSALS = [
  'invalid_request',
  'not_found',
  'not_book',
  'assessment_closed',
  'mail_limit_reached',
  'mail_in_flight',
  'rotate_unavailable',
  'rotate_limit_reached',
] as const;
export type ResendRefusal = (typeof RESEND_REFUSALS)[number];
export type MailResendAnswer =
  | { status: 'ok'; outboxId: string; inviteGeneration: number }
  | { status: ResendRefusal | 'unexpected' };

export type ExpireAnswer = { status: 'ok'; closed: number } | { status: 'invalid_request' | 'unexpected' };
export type ReconcileAnswer =
  | { status: 'ok'; scanned: number; linked: number; queued: number }
  | { status: 'invalid_request' | 'unexpected' };

/** `partner_assessment_view`: what the Ashby update sender needs, ids/codes/numbers/instants only. */
export interface PartnerAssessmentView {
  assessment: {
    id: string;
    state: string;
    cancelCode: string | null;
    product: string;
    channel: string;
    origin: string;
    /** Null only for a phone row whose application HIKU has not imported yet (0213). */
    candidateId: string | null;
    inviteGeneration: number;
    inviteExpiresAt: string | null;
    interviewRoundId: string | null;
    bookingId: string | null;
    ashbyViewCode: string | null;
    ashbyViewDigest: string | null;
    ashbySentAt: string | null;
    ashbyFailedAt: string | null;
    createdAt: string;
    updatedAt: string;
    /** Who was to send this invitation, fixed at start (0211); the Ashby wording follows THIS value. */
    inviteMailBy: InviteMailBy;
  };
  connection: {
    id: string;
    status: string;
    isHome: boolean;
    ashbyKeySource: string;
    ashbyKeyStatus: string;
    updatesPaused: boolean;
    /** The connection's CURRENT mode (0211): it governs later starts only. */
    inviteMailBy: InviteMailBy;
  };
  mail: {
    seq: number;
    purpose: string;
    status: string;
    failureCode: string | null;
    deliveryEvent: string | null;
    sentAt: string | null;
  } | null;
  booking: { id: string; status: string; reason: string; startAt: string; endAt: string } | null;
  round: {
    id: string;
    status: string;
    attemptsCounted: number;
    attemptsAllowed: number;
    assessmentId: string | null;
    expiresAt: string;
  } | null;
  /** The round's scored assessment in the R1_SHOWN_VERDICT_COLUMNS shape (lib/r1/verdict.ts), or null. */
  verdict: Record<string, unknown> | null;
  decisionUseBlockedAt: string | null;
  /**
   * `partner_phone_facts` (0213) for a phone row, parsed closed: `{ ok: false }` when any key is
   * missing or carries a value outside its closed set (never shown, view.ts). Absent or null for R1.
   */
  phone?: PhoneFactsRead | null;
  /**
   * 0214: a Call now row's request, parsed closed (`{ ok: false }` on any key or value outside its
   * set). Absent or null for every other row.
   */
  callNow?: CallNowFactsRead | null;
}

// ── Call now (Christy) (migration 0214) ─────────────────────────────────────────────────────────

/** `chk_partner_assessments_call_now_outcome` (0214), in the same order. */
export const CALL_NOW_OUTCOMES = [
  'stamped',
  'waiting_not_imported', 'waiting_stage', 'waiting_prereqs', 'waiting_window',
  'waiting_cold_off', 'waiting_warm_off', 'waiting_no_agent', 'waiting_job_paused',
  'waiting_in_call', 'waiting_retry', 'waiting_not_dialable', 'waiting_hold',
  'refused_booked', 'refused_finished', 'refused_three_calls', 'refused_two_today',
  'refused_called_today', 'refused_do_not_call', 'refused_no_number', 'refused_closed',
  'refused_stage_conflict',
  'called', 'lapsed', 'cancelled', 'closed',
] as const;
export type CallNowOutcome = (typeof CALL_NOW_OUTCOMES)[number];

export interface CallNowFacts {
  ok: true;
  requestedAt: string;
  /** The IST day (YYYY-MM-DD) the request is for. */
  day: string;
  /** Null until the first press decided it. */
  outcome: CallNowOutcome | null;
  /** The live appointment of the application's open cycle, if any. */
  callAt: string | null;
  /** When calling hours open next (`phone_next_window_open`). */
  opensAt: string;
  /** N18: the next try of the application's open cycle when it is later than now, else null. */
  holdUntil: string | null;
  /** N18: the candidate asked in the call to be called later (`callback_deferred_in_call`). */
  askedLater: boolean;
}
export type CallNowFactsRead = CallNowFacts | { ok: false };

const CALL_NOW_FACT_KEYS = ['requested_at', 'day', 'outcome', 'call_at', 'opens_at', 'hold_until', 'asked_later'] as const;

/** Parses the view's `call_now` object closed. */
export function parseCallNowFacts(value: unknown): CallNowFactsRead {
  const bad: CallNowFactsRead = { ok: false };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad;
  const f = value as Row;
  const keys = Object.keys(f);
  if (keys.length !== CALL_NOW_FACT_KEYS.length || !CALL_NOW_FACT_KEYS.every((k) => keys.includes(k))) return bad;
  const requestedAt = typeof f.requested_at === 'string' && Number.isFinite(Date.parse(f.requested_at)) ? f.requested_at : null;
  const opensAt = typeof f.opens_at === 'string' && Number.isFinite(Date.parse(f.opens_at)) ? f.opens_at : null;
  const day = typeof f.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f.day) ? f.day : null;
  const callAt = f.call_at === null ? null
    : typeof f.call_at === 'string' && Number.isFinite(Date.parse(f.call_at)) ? f.call_at : undefined;
  const holdUntil = f.hold_until === null ? null
    : typeof f.hold_until === 'string' && Number.isFinite(Date.parse(f.hold_until)) ? f.hold_until : undefined;
  const askedLater = typeof f.asked_later === 'boolean' ? f.asked_later : undefined;
  const outcome = f.outcome === null ? null : oneOf(f.outcome, CALL_NOW_OUTCOMES) ?? undefined;
  if (requestedAt === null || opensAt === null || day === null || callAt === undefined || outcome === undefined
      || holdUntil === undefined || askedLater === undefined) return bad;
  return { ok: true, requestedAt, day, outcome, callAt, opensAt, holdUntil, askedLater };
}

// ── Christy's phone screening (design-phone, migration 0213) ───────────────────────────────────

/**
 * `chk_phone_engagements_state` (0042): the engagement states `partner_phone_facts` can report. A local
 * copy, because the partner API does not import the phone lane's core (phone-screening-structural);
 * ashby-partner-phone-routes.test.ts pins it to lib/phone-screening/vocabulary.ts in both directions.
 */
export const PHONE_FACT_ENGAGEMENT_STATES = [
  'pending_prereqs',
  'eligible',
  'scheduled',
  'dialing',
  'in_call',
  'reconnecting',
  'awaiting_retry',
  'completed',
  'abandoned_no_answer',
  'opted_out',
  'wrong_number',
  'failed',
  'cancelled',
] as const;
export type PhoneFactEngagementState = (typeof PHONE_FACT_ENGAGEMENT_STATES)[number];

/**
 * The cancel codes 0213 writes on a phone assessment (closed list; view-phone.ts words each one, any
 * other close of a phone row reads "Cancelled in HIKU"):
 *   cancelled_in_ashby  Ashby cancelled it (nothing is sent back)
 *   phone_expired       nothing happened in 30 days
 *   phone_unscored      the call finished but was not scored within 7 days (ruling R-A)
 */
export const PHONE_CANCEL_CODES = ['cancelled_in_ashby', 'phone_expired', 'phone_unscored'] as const;
export type PhoneCancelCode = (typeof PHONE_CANCEL_CODES)[number];

/** Why the chosen cycle is not being called, first match (`partner_phone_facts.block`). */
export const PHONE_BLOCKS = [
  'link_closed',
  'stage_conflict',
  'job_paused',
  'no_phone',
  'duplicate',
  'do_not_call',
  'lane_off',
  'lane_no_agent',
  'lane_agent_type',
] as const;
export type PhoneBlock = (typeof PHONE_BLOCKS)[number];

export const PHONE_RECOMMENDATIONS = ['advance', 'hold', 'reject'] as const;
export type PhoneRecommendation = (typeof PHONE_RECOMMENDATIONS)[number];

/** `partner_phone_facts`: closed codes, numbers, booleans, opaque ids and instants only. */
export interface PhoneFacts {
  linked: boolean;
  /** Not linked and created more than 30 minutes ago (the only value that moves with time). */
  late: boolean;
  candidateId: string | null;
  block: PhoneBlock | null;
  engagement: { id: string; cycle: number; state: PhoneFactEngagementState; reason: string | null } | null;
  callsMade: number;
  callsMax: number;
  /** The live appointment's start, or null. */
  callAt: string | null;
  result: { assessmentId: string; recommendation: PhoneRecommendation | null; overallScore: number | null; thin: boolean } | null;
  decisionBlocked: boolean;
  /** 0217 (M050): the WhatsApp message before the call, when a thread exists for this application. */
  whatsapp?: PhoneWhatsappFacts;
}

/** `whatsapp_phone_facts` (0216) states, per lane. Closed: anything else makes the answer unreadable. */
export const PHONE_WHATSAPP_STATES = {
  cold: ['opted_out', 'late_yes', 'deferred', 'yes', 'no', 'undeliverable', 'no_reply', 'asked', 'not_asked'],
  warm: ['opted_out', 'no', 'deferred', 'notice_sent', 'notice_failed', 'notice_skipped'],
} as const;
export type PhoneWhatsappState =
  | (typeof PHONE_WHATSAPP_STATES.cold)[number]
  | (typeof PHONE_WHATSAPP_STATES.warm)[number];

export interface PhoneWhatsappFacts {
  lane: 'warm' | 'cold';
  state: PhoneWhatsappState;
  at: string | null;
  until: string | null;
  needsTeam: boolean;
}

/** The optional `whatsapp` key (0217), parsed closed; undefined when it does not fit. */
function parseWhatsappFacts(value: unknown): PhoneWhatsappFacts | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const w = value as Row;
  const keys = Object.keys(w);
  if (keys.length !== 5 || !['lane', 'state', 'at', 'until', 'needs_team'].every((k) => keys.includes(k))) return undefined;
  if (w.lane !== 'warm' && w.lane !== 'cold') return undefined;
  const states: readonly string[] = PHONE_WHATSAPP_STATES[w.lane];
  if (typeof w.state !== 'string' || !states.includes(w.state)) return undefined;
  const at = instantOrNull(w.at);
  const until = instantOrNull(w.until);
  if (at === undefined || until === undefined || typeof w.needs_team !== 'boolean') return undefined;
  return { lane: w.lane, state: w.state as PhoneWhatsappState, at, until, needsTeam: w.needs_team };
}

export type PhoneFactsRead = { ok: true; facts: PhoneFacts } | { ok: false };

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `chk_phone_engagements_reason` (0042): a code, never free text. */
const PHONE_REASON_SHAPE = /^[a-z0-9_.:-]{1,64}$/;
const PHONE_FACT_KEYS = [
  'linked', 'late', 'candidate_id', 'block', 'engagement', 'calls_made', 'calls_max', 'call_at', 'result', 'decision_blocked',
] as const;

function instantOrNull(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function uuidOrNull(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' && UUID_SHAPE.test(value) ? value.toLowerCase() : undefined;
}

function count(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : null;
}

/**
 * Parses `partner_phone_facts` closed. Every key must be present with a value of its own closed set;
 * any extra key, unknown code, free-text reason or malformed id makes the whole answer `{ ok: false }`.
 */
export function parsePhoneFacts(value: unknown): PhoneFactsRead {
  const bad: PhoneFactsRead = { ok: false };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad;
  const f = value as Row;
  const keys = Object.keys(f);
  // 0217: an eleventh key, `whatsapp`, only when a WhatsApp thread exists (absent otherwise, so the
  // answer is byte for byte the 0213 one while WhatsApp is dark).
  const hasWhatsapp = keys.includes('whatsapp');
  if (keys.length !== PHONE_FACT_KEYS.length + (hasWhatsapp ? 1 : 0) || !PHONE_FACT_KEYS.every((k) => keys.includes(k))) return bad;
  let whatsapp: PhoneWhatsappFacts | undefined;
  if (hasWhatsapp) {
    whatsapp = parseWhatsappFacts(f.whatsapp);
    if (whatsapp === undefined) return bad;
  }
  if (typeof f.linked !== 'boolean' || typeof f.late !== 'boolean' || typeof f.decision_blocked !== 'boolean') return bad;
  const candidateId = uuidOrNull(f.candidate_id);
  const callAt = instantOrNull(f.call_at);
  const callsMade = count(f.calls_made, 1000);
  const callsMax = count(f.calls_max, 1000);
  if (candidateId === undefined || callAt === undefined || callsMade === null || callsMax === null) return bad;
  let block: PhoneBlock | null = null;
  if (f.block !== null) {
    block = oneOf(f.block, PHONE_BLOCKS);
    if (block === null) return bad;
  }
  let engagement: PhoneFacts['engagement'] = null;
  if (f.engagement !== null) {
    const e = f.engagement;
    if (!e || typeof e !== 'object' || Array.isArray(e)) return bad;
    const er = e as Row;
    const id = uuidOrNull(er.id);
    const cycle = count(er.cycle, 1000);
    const state = oneOf(er.state, PHONE_FACT_ENGAGEMENT_STATES);
    const reason = er.reason === null ? null : typeof er.reason === 'string' && PHONE_REASON_SHAPE.test(er.reason) ? er.reason : undefined;
    if (!id || cycle === null || cycle < 1 || state === null || reason === undefined || Object.keys(er).length !== 4) return bad;
    engagement = { id, cycle, state, reason };
  }
  let result: PhoneFacts['result'] = null;
  if (f.result !== null) {
    const r = f.result;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return bad;
    const rr = r as Row;
    const assessmentId = uuidOrNull(rr.assessment_id);
    const recommendation = rr.recommendation === null ? null : oneOf(rr.recommendation, PHONE_RECOMMENDATIONS) ?? undefined;
    const overallScore = rr.overall_score === null ? null
      : typeof rr.overall_score === 'number' && Number.isFinite(rr.overall_score) ? rr.overall_score : undefined;
    if (!assessmentId || recommendation === undefined || overallScore === undefined || typeof rr.thin !== 'boolean'
        || Object.keys(rr).length !== 4) {
      return bad;
    }
    result = { assessmentId, recommendation, overallScore, thin: rr.thin };
  }
  return {
    ok: true,
    facts: {
      linked: f.linked,
      late: f.late,
      candidateId,
      block,
      engagement,
      callsMade,
      callsMax,
      callAt,
      result,
      decisionBlocked: f.decision_blocked,
      ...(whatsapp !== undefined ? { whatsapp } : {}),
    },
  };
}

export type AssessmentViewAnswer =
  | { status: 'ok'; view: PartnerAssessmentView }
  | { status: 'not_found' | 'invalid_request' | 'unexpected' };

export interface PartnerInvitationStore {
  /** `partner_start_r1_invitation` (0166, the mode since 0211): the /book start, one transaction. */
  startR1Invitation(args: StartR1InvitationArgs): Promise<StartInvitationAnswer>;
  /** `partner_r1_bookable` (0166): an open partner invitation for this candidate and application. */
  isR1Bookable(candidateId: string, applicationId: string, now: string): Promise<boolean>;
  /** `partner_r1_invitation_match` (0166): the typed (normalised) address against ONE invitation. */
  matchInvitation(inviteId: string, generation: number, typedEmail: string, now: string): Promise<InvitationMatchAnswer>;
  /** `partner_r1_person_check` (0166): one R1 per partner person. */
  personCheck(candidateId: string, now: string): Promise<PersonCheckAnswer>;
  /** `partner_mail_claim` (0166). */
  claimMail(outboxId: string, now: string): Promise<MailClaimAnswer>;
  /** `partner_mail_settle` (0166). */
  settleMail(args: MailSettleArgs): Promise<MailSettleAnswer>;
  /** `partner_mail_release` (0167): a claimed mail back to pending when the worker defers after its claim. */
  releaseMail(outboxId: string, now: string): Promise<MailReleaseAnswer>;
  /** `partner_mail_resend` (0166): operator CLI only. */
  resendMail(assessmentId: string, requestedBy: string, rotate: boolean, now: string): Promise<MailResendAnswer>;
  /** `partner_expire_invitations` (0166). */
  expireInvitations(now: string, limit: number): Promise<ExpireAnswer>;
  /** `partner_reconcile_book_assessments` (0166). */
  reconcileBookAssessments(now: string, limit: number): Promise<ReconcileAnswer>;
  /** `partner_assessment_view` (0166, both modes since 0211), scoped to the connection. */
  readAssessmentView(connectionId: string, assessmentId: string): Promise<AssessmentViewAnswer>;
}

function asRow(data: unknown): Row {
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Row) : {};
}

function int(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function origin(value: unknown): InvitationOrigin | null {
  return oneOf(value, ['home_link', 'partner'] as const);
}

/**
 * The mode of a start answer: absent is 0166's answer (always `hiku`); present, it must be one of the
 * two; anything else is null (the answer is then `unexpected`).
 */
function answerMode(value: unknown): InviteMailBy | null {
  if (value === undefined) return 'hiku';
  return oneOf(value, ['hiku', 'ashby'] as const);
}

function mapStartInvitation(row: Row): StartInvitationAnswer {
  const status = row.status;
  if (status === 'ok') {
    const assessmentId = str(row.assessment_id);
    const candidateId = str(row.candidate_id);
    const o = origin(row.origin);
    const outboxId = str(row.outbox_id);
    const inviteExpiresAt = str(row.invite_expires_at);
    const inviteMailBy = answerMode(row.invite_mail_by);
    if (!assessmentId || !candidateId || !o || !inviteExpiresAt || !inviteMailBy) return { status: 'unexpected' };
    // 'hiku' always has its outbox row; 'ashby' never has one.
    if ((inviteMailBy === 'hiku') !== (outboxId !== null)) return { status: 'unexpected' };
    return { status: 'ok', assessmentId, candidateId, origin: o, outboxId, inviteExpiresAt, inviteMailBy };
  }
  if (status === 'replay') {
    const assessmentId = str(row.assessment_id);
    const inviteMailBy = answerMode(row.invite_mail_by);
    return assessmentId && inviteMailBy ? { status: 'replay', assessmentId, inviteMailBy } : { status: 'unexpected' };
  }
  const refusal = oneOf(status, START_INVITATION_REFUSALS);
  return refusal ? { status: refusal } : { status: 'unexpected' };
}

function mapView(row: Row): AssessmentViewAnswer {
  if (row.status === 'not_found' || row.status === 'invalid_request') return { status: row.status };
  if (row.status !== 'ok') return { status: 'unexpected' };
  const a = asRow(row.assessment);
  const c = asRow(row.connection);
  const id = str(a.id);
  const connectionId = str(c.id);
  const candidateId = str(a.candidate_id);
  // 0213: a phone row may exist before its application is imported (no candidate yet); R1 never.
  const isPhone = a.product === 'phone';
  if (!id || !connectionId || (!candidateId && !isPhone)) return { status: 'unexpected' };
  const mail = row.mail ? asRow(row.mail) : null;
  const booking = row.booking ? asRow(row.booking) : null;
  const round = row.round ? asRow(row.round) : null;
  return {
    status: 'ok',
    view: {
      assessment: {
        id,
        state: String(a.state),
        cancelCode: str(a.cancel_code),
        product: String(a.product),
        channel: String(a.channel),
        origin: String(a.origin),
        candidateId,
        inviteGeneration: int(a.invite_generation) ?? 1,
        inviteExpiresAt: str(a.invite_expires_at),
        interviewRoundId: str(a.interview_round_id),
        bookingId: str(a.booking_id),
        ashbyViewCode: str(a.ashby_view_code),
        ashbyViewDigest: str(a.ashby_view_digest),
        ashbySentAt: str(a.ashby_sent_at),
        ashbyFailedAt: str(a.ashby_failed_at),
        createdAt: String(a.created_at),
        updatedAt: String(a.updated_at),
        inviteMailBy: inviteMailByOf(a.invite_mail_by),
      },
      connection: {
        id: connectionId,
        status: String(c.status),
        isHome: c.is_home === true,
        ashbyKeySource: String(c.ashby_key_source),
        ashbyKeyStatus: String(c.ashby_key_status),
        updatesPaused: c.updates_paused === true,
        inviteMailBy: inviteMailByOf(c.invite_mail_by),
      },
      mail: mail
        ? {
            seq: int(mail.seq) ?? 0,
            purpose: String(mail.purpose),
            status: String(mail.status),
            failureCode: str(mail.failure_code),
            deliveryEvent: str(mail.delivery_event),
            sentAt: str(mail.sent_at),
          }
        : null,
      booking: booking && str(booking.id)
        ? {
            id: String(booking.id),
            status: String(booking.status),
            reason: String(booking.reason),
            startAt: String(booking.start_at),
            endAt: String(booking.end_at),
          }
        : null,
      round: round && str(round.id)
        ? {
            id: String(round.id),
            status: String(round.status),
            attemptsCounted: int(round.attempts_counted) ?? 0,
            attemptsAllowed: int(round.attempts_allowed) ?? 0,
            assessmentId: str(round.assessment_id),
            expiresAt: String(round.expires_at),
          }
        : null,
      verdict: row.verdict && typeof row.verdict === 'object' ? (row.verdict as Record<string, unknown>) : null,
      decisionUseBlockedAt: str(row.decision_use_blocked_at),
      ...(isPhone ? { phone: parsePhoneFacts(row.phone) } : {}),
      ...(isPhone && row.call_now !== undefined && row.call_now !== null
        ? { callNow: parseCallNowFacts(row.call_now) }
        : {}),
    },
  };
}

export function createSupabasePartnerInvitationStore(client: SupabaseClient): PartnerInvitationStore {
  async function call(fn: string, args: Record<string, unknown>, failure: string): Promise<Row> {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(failure);
    return asRow(data);
  }

  return {
    async startR1Invitation(a) {
      const row = await call('partner_start_r1_invitation', {
        p_connection_id: a.connectionId,
        p_assessment_type_id: a.assessmentTypeId,
        p_external_application_id: a.applicationId,
        p_external_candidate_id: a.candidateExternalId,
        p_external_job_id: a.jobId,
        p_job_name: a.jobName,
        p_request_digest: a.requestDigest,
        p_candidate_name: a.candidateName,
        p_candidate_email: a.candidateEmail,
        p_invite_email: a.inviteEmail,
        p_suppression_hmacs: [...a.suppressionHmacs],
        p_invite_id: a.inviteId,
        p_r1_enabled: a.r1Enabled,
        p_now: a.now,
      }, 'ashby_partner_invite_start_rpc_error');
      return mapStartInvitation(row);
    },

    async isR1Bookable(candidateId, applicationId, now) {
      const { data, error } = await client.rpc('partner_r1_bookable', {
        p_candidate_id: candidateId,
        p_application_id: applicationId,
        p_now: now,
      });
      if (error) throw new Error('ashby_partner_bookable_rpc_error');
      return data === true;
    },

    async matchInvitation(inviteId, generation, typedEmail, now) {
      const row = await call('partner_r1_invitation_match', {
        p_invite_id: inviteId,
        p_generation: generation,
        p_invite_email: typedEmail,
        p_now: now,
      }, 'ashby_partner_invite_match_rpc_error');
      if (row.status === 'ok') {
        const candidateId = str(row.candidate_id);
        const applicationId = str(row.application_id);
        return candidateId && applicationId ? { status: 'ok', candidateId, applicationId } : { status: 'unexpected' };
      }
      const s = oneOf(row.status, ['already_booked', 'not_found', 'invalid_request'] as const);
      return { status: s ?? 'unexpected' };
    },

    async personCheck(candidateId, now) {
      const row = await call('partner_r1_person_check', { p_candidate_id: candidateId, p_now: now },
        'ashby_partner_person_check_rpc_error');
      if (row.status === 'eligible') return { status: 'eligible' };
      if (row.status === 'invalid_request') return { status: 'invalid_request' };
      if (row.status === 'refused') {
        const code = oneOf(row.code, PERSON_REFUSALS);
        return code ? { status: 'refused', code } : { status: 'unexpected' };
      }
      return { status: 'unexpected' };
    },

    async claimMail(outboxId, now) {
      const row = await call('partner_mail_claim', { p_outbox_id: outboxId, p_now: now }, 'ashby_partner_mail_claim_rpc_error');
      if (row.status === 'ok') {
        const ids = [str(row.outbox_id), str(row.assessment_id), str(row.connection_id)];
        const purpose = oneOf(row.purpose, ['invite', 'resend'] as const);
        const o = origin(row.origin);
        const seq = int(row.seq);
        const attempts = int(row.attempts);
        const gen = int(row.invite_generation);
        const expires = str(row.invite_expires_at);
        const perAddress = int(row.address_sent_24h);
        const today = int(row.sent_today_ist);
        if (ids.some((x) => x === null) || !purpose || !o || seq === null || attempts === null || gen === null
            || !expires || perAddress === null || today === null) {
          return { status: 'unexpected' };
        }
        return {
          status: 'ok',
          outboxId: ids[0]!,
          assessmentId: ids[1]!,
          connectionId: ids[2]!,
          purpose,
          seq,
          attempts,
          origin: o,
          inviteGeneration: gen,
          inviteExpiresAt: expires,
          addressSent24h: perAddress,
          sentTodayIst: today,
        };
      }
      if (row.status === 'already_settled') {
        const outboxStatus = oneOf(row.outbox_status, MAIL_OUTBOX_STATUSES);
        return outboxStatus ? { status: 'already_settled', outboxStatus } : { status: 'unexpected' };
      }
      const s = oneOf(row.status, ['skipped', 'outcome_unknown', 'retry_exhausted', 'not_found', 'invalid_request'] as const);
      return { status: s ?? 'unexpected' };
    },

    async settleMail(a) {
      const row = await call('partner_mail_settle', {
        p_outbox_id: a.outboxId,
        p_status: a.status,
        p_failure_code: a.failureCode,
        p_provider: a.provider,
        p_message_id: a.messageId,
        p_now: a.now,
      }, 'ashby_partner_mail_settle_rpc_error');
      if (row.status === 'ok' || row.status === 'not_sending') {
        const outboxStatus = oneOf(row.outbox_status, MAIL_OUTBOX_STATUSES);
        return outboxStatus ? { status: row.status, outboxStatus } : { status: 'unexpected' };
      }
      const s = oneOf(row.status, ['not_found', 'invalid_request'] as const);
      return { status: s ?? 'unexpected' };
    },

    async releaseMail(outboxId, now) {
      const row = await call('partner_mail_release', { p_outbox_id: outboxId, p_now: now },
        'ashby_partner_mail_release_rpc_error');
      if (row.status === 'ok') {
        const attempts = int(row.attempts);
        return attempts === null || row.outbox_status !== 'pending' ? { status: 'unexpected' } : { status: 'ok', attempts };
      }
      if (row.status === 'not_sending') {
        const outboxStatus = oneOf(row.outbox_status, MAIL_OUTBOX_STATUSES);
        return outboxStatus ? { status: 'not_sending', outboxStatus } : { status: 'unexpected' };
      }
      const s = oneOf(row.status, ['not_found', 'invalid_request'] as const);
      return { status: s ?? 'unexpected' };
    },

    async resendMail(assessmentId, requestedBy, rotate, now) {
      const row = await call('partner_mail_resend', {
        p_assessment_id: assessmentId,
        p_requested_by: requestedBy,
        p_rotate: rotate,
        p_now: now,
      }, 'ashby_partner_mail_resend_rpc_error');
      if (row.status === 'ok') {
        const outboxId = str(row.outbox_id);
        const gen = int(row.invite_generation);
        return outboxId && gen !== null ? { status: 'ok', outboxId, inviteGeneration: gen } : { status: 'unexpected' };
      }
      return { status: oneOf(row.status, RESEND_REFUSALS) ?? 'unexpected' };
    },

    async expireInvitations(now, limit) {
      const row = await call('partner_expire_invitations', { p_now: now, p_limit: limit }, 'ashby_partner_expire_rpc_error');
      if (row.status === 'ok') {
        const closed = int(row.closed);
        return closed === null ? { status: 'unexpected' } : { status: 'ok', closed };
      }
      return { status: row.status === 'invalid_request' ? 'invalid_request' : 'unexpected' };
    },

    async reconcileBookAssessments(now, limit) {
      const row = await call('partner_reconcile_book_assessments', { p_now: now, p_limit: limit },
        'ashby_partner_reconcile_rpc_error');
      if (row.status === 'ok') {
        const scanned = int(row.scanned);
        const linked = int(row.linked);
        const queued = int(row.queued);
        return scanned === null || linked === null || queued === null
          ? { status: 'unexpected' }
          : { status: 'ok', scanned, linked, queued };
      }
      return { status: row.status === 'invalid_request' ? 'invalid_request' : 'unexpected' };
    },

    async readAssessmentView(connectionId, assessmentId) {
      const row = await call('partner_assessment_view', { p_connection_id: connectionId, p_assessment_id: assessmentId },
        'ashby_partner_view_rpc_error');
      return mapView(row);
    },
  };
}

// ── Christy's phone screening (migration 0213) ──────────────────────────────────────────────
//
// Three SECURITY DEFINER functions, each answering closed jsonb: the start (reporting only: it never
// dials, imports or changes an engagement), the cancel (settles the assessment and stops Christy for
// this application in ONE transaction) and the reconcile pass (counts only). Nothing here carries a
// name, an address or a number: the start is called WITHOUT the candidate's name and email.

/** Every refusal `partner_start_phone_assessment` can answer besides `already_assessing`. */
export const PHONE_START_REFUSALS = [
  'invalid_request',
  'connection_inactive',
  'type_unavailable',
  'phone_job_not_set_up',
  'dsar_hold',
  'daily_cap_reached',
  // 0214: the 101st Call now request of the connection's IST day.
  'call_now_cap_reached',
] as const;
export type PhoneStartRefusal = (typeof PHONE_START_REFUSALS)[number];

export interface StartPhoneArgs {
  connectionId: string;
  assessmentTypeId: string;
  applicationId: string;
  candidateExternalId: string;
  jobId: string;
  jobName: string | null;
  /** The phone replay key (schemas.ts `phoneDigest`): no name, no email. */
  requestDigest: string;
  now: string;
}

export type StartPhoneAnswer =
  /** `attached`: the application was already imported, so the row is linked to it now. */
  | { status: 'ok' | 'replay'; assessmentId: string; attached: boolean }
  | { status: 'already_assessing' }
  | { status: PhoneStartRefusal }
  | { status: 'unexpected' };

/** `withdrawn` (0214, N17): a Call now row's cancel only withdrew its request; Christy was not stopped. */
export const PHONE_STOP_OUTCOMES = ['stopped', 'pending', 'nothing_to_stop', 'withdrawn'] as const;
export type PhoneStopOutcome = (typeof PHONE_STOP_OUTCOMES)[number];

export type CancelPhoneAnswer =
  /** `stop`: what happened to Christy's calls (absent when the assessment was already settled). */
  | { status: 'cancelled'; stop: PhoneStopOutcome | null }
  | { status: 'finished' }
  | { status: 'not_found' | 'invalid_request' | 'unexpected' };

export type PhoneReconcileAnswer =
  | { status: 'ok'; scanned: number; linked: number; queued: number; stopped: number; expired: number }
  | { status: 'invalid_request' | 'unexpected' };

export interface PartnerPhoneStore {
  /**
   * `partner_connections.is_home`: Christy's phone product is offered on the HOME connection only. Read
   * by the routes only when `phone` is otherwise on (the env list and the connection's own list).
   */
  isHomeConnection(connectionId: string): Promise<boolean>;
  /** `partner_start_phone_assessment` (0213). */
  startPhoneAssessment(args: StartPhoneArgs): Promise<StartPhoneAnswer>;
  /** `partner_cancel_phone_assessment` (0213), scoped to the connection. */
  cancelPhoneAssessment(connectionId: string, assessmentId: string, now: string): Promise<CancelPhoneAnswer>;
  /** `partner_reconcile_phone_assessments` (0213). */
  reconcilePhoneAssessments(now: string, limit: number): Promise<PhoneReconcileAnswer>;
  /**
   * `partner_press_call_now` (0214): decides one Call now request. Called only while the call-now
   * switch is on. Optional so a store without it never presses.
   */
  pressCallNow?(connectionId: string, assessmentId: string, now: string): Promise<CallNowPressAnswer>;
  /**
   * `partner_reconcile_call_now` (0214): the open requests, first requested first, ids only (N21). The
   * caller presses each in its own transaction. Call-now switch on only.
   */
  reconcileCallNow?(now: string, limit: number): Promise<CallNowReconcileAnswer>;
}

export type CallNowPressAnswer =
  | { status: 'ok'; outcome: CallNowOutcome; changed: boolean }
  | { status: 'final'; outcome: CallNowOutcome }
  | { status: 'not_found' | 'invalid_request' | 'unexpected' };

export interface CallNowOpenRequest {
  connectionId: string;
  assessmentId: string;
}

export type CallNowReconcileAnswer =
  | { status: 'ok'; requests: CallNowOpenRequest[] }
  | { status: 'invalid_request' | 'unexpected' };

export function mapCallNowPress(row: Row): CallNowPressAnswer {
  if (row.status === 'ok' || row.status === 'final') {
    const outcome = oneOf(row.outcome, CALL_NOW_OUTCOMES);
    if (outcome === null) return { status: 'unexpected' };
    if (row.status === 'final') return { status: 'final', outcome };
    if (typeof row.changed !== 'boolean') return { status: 'unexpected' };
    return { status: 'ok', outcome, changed: row.changed };
  }
  return { status: oneOf(row.status, ['not_found', 'invalid_request'] as const) ?? 'unexpected' };
}

export function mapCallNowReconcile(row: Row): CallNowReconcileAnswer {
  if (row.status === 'ok') {
    if (!Array.isArray(row.requests)) return { status: 'unexpected' };
    const requests: CallNowOpenRequest[] = [];
    for (const item of row.requests as unknown[]) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return { status: 'unexpected' };
      const r = item as Row;
      const connectionId = str(r.connection_id);
      const assessmentId = str(r.assessment_id);
      if (!connectionId || !assessmentId || !UUID_SHAPE.test(connectionId) || !UUID_SHAPE.test(assessmentId)) {
        return { status: 'unexpected' };
      }
      requests.push({ connectionId: connectionId.toLowerCase(), assessmentId: assessmentId.toLowerCase() });
    }
    return { status: 'ok', requests };
  }
  return { status: row.status === 'invalid_request' ? 'invalid_request' : 'unexpected' };
}

function mapStartPhone(row: Row): StartPhoneAnswer {
  if (row.status === 'ok' || row.status === 'replay') {
    const id = str(row.assessment_id);
    if (!id || !UUID_SHAPE.test(id) || typeof row.attached !== 'boolean') return { status: 'unexpected' };
    return { status: row.status, assessmentId: id.toLowerCase(), attached: row.attached };
  }
  if (row.status === 'already_assessing') return { status: 'already_assessing' };
  const refusal = oneOf(row.status, PHONE_START_REFUSALS);
  return refusal ? { status: refusal } : { status: 'unexpected' };
}

function mapCancelPhone(row: Row): CancelPhoneAnswer {
  if (row.status === 'cancelled') {
    if (row.stop === undefined || row.stop === null) return { status: 'cancelled', stop: null };
    const stop = oneOf(row.stop, PHONE_STOP_OUTCOMES);
    return stop ? { status: 'cancelled', stop } : { status: 'unexpected' };
  }
  if (row.status === 'finished') return { status: 'finished' };
  return { status: oneOf(row.status, ['not_found', 'invalid_request'] as const) ?? 'unexpected' };
}

function mapPhoneReconcile(row: Row): PhoneReconcileAnswer {
  if (row.status === 'ok') {
    const n = [row.scanned, row.linked, row.queued, row.stopped, row.expired].map(int);
    if (n.some((x) => x === null || x < 0)) return { status: 'unexpected' };
    return { status: 'ok', scanned: n[0]!, linked: n[1]!, queued: n[2]!, stopped: n[3]!, expired: n[4]! };
  }
  return { status: row.status === 'invalid_request' ? 'invalid_request' : 'unexpected' };
}

export function createSupabasePartnerPhoneStore(client: SupabaseClient): PartnerPhoneStore {
  async function call(fn: string, args: Record<string, unknown>, failure: string): Promise<Row> {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(failure);
    return asRow(data);
  }
  return {
    async isHomeConnection(connectionId) {
      const { data, error } = await client
        .from('partner_connections')
        .select('is_home')
        .eq('id', connectionId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_connection_read_error');
      return asRow(data).is_home === true;
    },
    async startPhoneAssessment(a) {
      return mapStartPhone(await call('partner_start_phone_assessment', {
        p_connection_id: a.connectionId,
        p_assessment_type_id: a.assessmentTypeId,
        p_external_application_id: a.applicationId,
        p_external_candidate_id: a.candidateExternalId,
        p_external_job_id: a.jobId,
        p_job_name: a.jobName,
        p_request_digest: a.requestDigest,
        p_now: a.now,
      }, 'ashby_partner_phone_start_rpc_error'));
    },
    async cancelPhoneAssessment(connectionId, assessmentId, now) {
      return mapCancelPhone(await call('partner_cancel_phone_assessment', {
        p_connection_id: connectionId,
        p_assessment_id: assessmentId,
        p_now: now,
      }, 'ashby_partner_phone_cancel_rpc_error'));
    },
    async reconcilePhoneAssessments(now, limit) {
      return mapPhoneReconcile(await call('partner_reconcile_phone_assessments', { p_now: now, p_limit: limit },
        'ashby_partner_phone_reconcile_rpc_error'));
    },
    async pressCallNow(connectionId, assessmentId, now) {
      return mapCallNowPress(await call('partner_press_call_now', {
        p_connection_id: connectionId,
        p_assessment_id: assessmentId,
        p_now: now,
      }, 'ashby_partner_call_now_press_rpc_error'));
    },
    async reconcileCallNow(now, limit) {
      return mapCallNowReconcile(await call('partner_reconcile_call_now', { p_now: now, p_limit: limit },
        'ashby_partner_call_now_reconcile_rpc_error'));
    },
  };
}

/**
 * What the partner routes need (slice S3): part A's port, plus the /book start and the view the cancel
 * reads the assessment's current booking and round through (never the stored booking or round id),
 * plus Christy's phone start and cancel (0213).
 */
export type PartnerRouteStore = PartnerStore
  & Pick<PartnerInvitationStore, 'startR1Invitation' | 'readAssessmentView'>
  & Pick<PartnerPhoneStore, 'isHomeConnection' | 'startPhoneAssessment' | 'cancelPhoneAssessment' | 'pressCallNow'>;

/** The production route store: the Supabase adapters over one client. Building it does no I/O. */
export function createSupabasePartnerRouteStore(client: SupabaseClient): PartnerRouteStore {
  const invitations = createSupabasePartnerInvitationStore(client);
  const phone = createSupabasePartnerPhoneStore(client);
  return {
    ...createSupabasePartnerStore(client),
    startR1Invitation: (a) => invitations.startR1Invitation(a),
    readAssessmentView: (c, a) => invitations.readAssessmentView(c, a),
    isHomeConnection: (c) => phone.isHomeConnection(c),
    startPhoneAssessment: (a) => phone.startPhoneAssessment(a),
    cancelPhoneAssessment: (c, a, n) => phone.cancelPhoneAssessment(c, a, n),
    pressCallNow: (c, a, n) => (phone.pressCallNow as NonNullable<PartnerPhoneStore['pressCallNow']>)(c, a, n),
  };
}

// ── HIKU mail worker reads (M042 part B, S2) ───────────────────────────────────
//
// Narrow reads the mail worker needs besides the claim and settle RPCs. Each is scoped: the outbox
// row by its id (it comes from the worker's own job), every other row by the connection id that row
// carries. `readRenderFacts` is the ONLY read that returns personal data (the invitation address and
// the candidate's name); its answer goes to the renderer and the provider, never to a log, a row or an
// error. Errors are one fixed message per method.

export interface MailOutboxFacts {
  outboxId: string;
  connectionId: string;
  assessmentId: string;
  status: MailOutboxStatus;
  createdAt: string;
}

export interface MailRenderFacts {
  origin: InvitationOrigin;
  channel: string;
  inviteId: string | null;
  inviteGeneration: number;
  inviteExpiresAt: string | null;
  /** The invitation address (ruling R2). Personal data: renderer and provider only. */
  inviteEmail: string | null;
  jobName: string | null;
  /** The candidate's stored name. Personal data: renderer only. */
  candidateName: string | null;
  companyName: string | null;
  inviteTtlHours: number;
}

export interface PartnerMailStore {
  /** The outbox row's ids, status and creation time (no personal data). */
  readOutbox(outboxId: string): Promise<MailOutboxFacts | null>;
  /** What the invitation mail is rendered from, read from the current rows. */
  readRenderFacts(connectionId: string, assessmentId: string): Promise<MailRenderFacts | null>;
  /** Mails sent since the start of the given IST day (every connection). */
  countSentSince(sinceIso: string): Promise<number>;
  /** True when any of the given HMACs is suppressed. */
  isSuppressed(hmacs: readonly string[]): Promise<boolean>;
}

const HMAC_RE = /^[a-f0-9]{64}$/;

export function createSupabasePartnerMailStore(client: SupabaseClient): PartnerMailStore {
  return {
    async readOutbox(outboxId) {
      const { data, error } = await client.from('partner_mail_outbox')
        .select('id,connection_id,assessment_id,status,created_at')
        .eq('id', outboxId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_mail_outbox_read_error');
      if (!data) return null;
      const row = data as Row;
      const status = oneOf(row.status, MAIL_OUTBOX_STATUSES);
      const ids = [str(row.id), str(row.connection_id), str(row.assessment_id), str(row.created_at)];
      if (!status || ids.some((x) => x === null)) return null;
      return { outboxId: ids[0]!, connectionId: ids[1]!, assessmentId: ids[2]!, status, createdAt: ids[3]! };
    },

    async readRenderFacts(connectionId, assessmentId) {
      const a = await client.from('partner_assessments')
        .select('origin,channel,invite_id,invite_generation,invite_expires_at,invite_email,job_name,candidate_id')
        .eq('connection_id', connectionId)
        .eq('id', assessmentId)
        .maybeSingle();
      if (a.error) throw new Error('ashby_partner_mail_facts_read_error');
      if (!a.data) return null;
      const row = a.data as Row;
      const o = origin(row.origin);
      const candidateId = str(row.candidate_id);
      if (!o || !candidateId) return null;
      const [c, cand] = await Promise.all([
        client.from('partner_connections').select('company_display_name,invite_ttl_hours')
          .eq('id', connectionId).maybeSingle(),
        client.from('candidates').select('name').eq('id', candidateId).maybeSingle(),
      ]);
      if (c.error || cand.error) throw new Error('ashby_partner_mail_facts_read_error');
      if (!c.data) return null;
      const conn = c.data as Row;
      return {
        origin: o,
        channel: String(row.channel),
        inviteId: str(row.invite_id),
        inviteGeneration: int(row.invite_generation) ?? 1,
        inviteExpiresAt: str(row.invite_expires_at),
        inviteEmail: str(row.invite_email),
        jobName: str(row.job_name),
        candidateName: cand.data ? str((cand.data as Row).name) : null,
        companyName: str(conn.company_display_name),
        inviteTtlHours: int(conn.invite_ttl_hours) ?? 168,
      };
    },

    async countSentSince(sinceIso) {
      const { count, error } = await client.from('partner_mail_outbox')
        .select('id', { count: 'exact', head: true })
        .gte('sent_at', sinceIso);
      if (error || typeof count !== 'number') throw new Error('ashby_partner_mail_count_error');
      return count;
    },

    async isSuppressed(hmacs) {
      // At most two: the address hashed under the current and the previous key.
      const list = hmacs.filter((h) => HMAC_RE.test(h)).slice(0, 2);
      if (list.length === 0) return false;
      const { data, error } = await client.from('partner_mail_suppressions')
        .select('email_hmac')
        .in('email_hmac', list)
        .limit(1);
      if (error) throw new Error('ashby_partner_mail_suppression_read_error');
      return Array.isArray(data) && data.length > 0;
    },
  };
}

// ── Status and results back to Ashby (M042 part B, S6) ─────────────────────────
//
// What the update sender reads and writes besides `partner_assessment_view`. Every read or write
// after the first is scoped by the connection id; the first (`assessmentConnection`) finds the
// connection of the job's own assessment id. `readKeyMaterial` is the ONLY read that returns the
// sealed customer key: its answer goes to secrets.ts and nowhere else (never a log, a row or an error).

export type AshbyKeySource = 'none' | 'stored' | 'home_env';
export type AshbyKeyStatus = 'unset' | 'ok' | 'invalid';

export interface PartnerKeyMaterial {
  connectionId: string;
  isHome: boolean;
  source: AshbyKeySource;
  status: AshbyKeyStatus;
  /** The sealed key (`v1.` format) for source `stored`, else null. Secret at rest: secrets.ts only. */
  sealed: string | null;
  /** First 8 hex of sha256(Ashby key), or null. */
  fingerprint: string | null;
}

export interface RecordSentArgs {
  connectionId: string;
  assessmentId: string;
  viewCode: string;
  viewDigest: string;
  complete: boolean;
  now: string;
}

export type RecordSentAnswer = { status: 'ok'; state: string } | { status: 'not_found' | 'invalid_request' | 'unexpected' };
export type RecordFailedAnswer = { status: 'ok'; first: boolean } | { status: 'not_found' | 'invalid_request' | 'unexpected' };
export type RequeueAnswer = { status: 'ok'; scanned: number; queued: number } | { status: 'invalid_request' | 'unexpected' };

export interface PartnerUpdateStore {
  /** The connection of an assessment, by the update job's own assessment id; null when unknown. */
  assessmentConnection(assessmentId: string): Promise<string | null>;
  /** `partner_assessment_view` (0166), scoped to the connection. */
  readAssessmentView(connectionId: string, assessmentId: string): Promise<AssessmentViewAnswer>;
  /** The connection's key source, status, fingerprint and (stored) sealed key. */
  readKeyMaterial(connectionId: string): Promise<PartnerKeyMaterial | null>;
  /** `partner_update_record_sent` (0210). */
  recordSent(args: RecordSentArgs): Promise<RecordSentAnswer>;
  /** `partner_update_record_failed` (0210). */
  recordFailed(connectionId: string, assessmentId: string, now: string): Promise<RecordFailedAnswer>;
  /**
   * The key's status, only while the key is still the one that was used (same source, same
   * fingerprint): a key the operator replaced meanwhile is never marked by an old answer.
   */
  setKeyStatus(connectionId: string, used: { source: AshbyKeySource; fingerprint: string | null }, status: 'ok' | 'invalid', now: string): Promise<boolean>;
  /** `partner_reconcile_book_assessments` (0166). */
  reconcileBookAssessments(now: string, limit: number): Promise<ReconcileAnswer>;
  /** `partner_requeue_failed_updates` (0210; both channels since 0213). */
  requeueFailedUpdates(now: string, limit: number): Promise<RequeueAnswer>;
  /** `partner_reconcile_phone_assessments` (0213). */
  reconcilePhoneAssessments(now: string, limit: number): Promise<PhoneReconcileAnswer>;
  /** `partner_reconcile_call_now` (0214): open requests, ids only. Optional: absent, nothing is pressed. */
  reconcileCallNow?(now: string, limit: number): Promise<CallNowReconcileAnswer>;
  /** `partner_press_call_now` (0214): one request, one transaction (N21). Optional with the above. */
  pressCallNow?(connectionId: string, assessmentId: string, now: string): Promise<CallNowPressAnswer>;
}

const KEY_SOURCES: readonly AshbyKeySource[] = ['none', 'stored', 'home_env'];
const KEY_STATUSES: readonly AshbyKeyStatus[] = ['unset', 'ok', 'invalid'];
const FINGERPRINT_RE = /^[a-f0-9]{8}$/;

export function createSupabasePartnerUpdateStore(client: SupabaseClient): PartnerUpdateStore {
  const invitations = createSupabasePartnerInvitationStore(client);
  const phone = createSupabasePartnerPhoneStore(client);
  async function call(fn: string, args: Record<string, unknown>, failure: string): Promise<Row> {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(failure);
    return asRow(data);
  }
  return {
    async assessmentConnection(assessmentId) {
      const { data, error } = await client.from('partner_assessments')
        .select('connection_id')
        .eq('id', assessmentId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_update_assessment_read_error');
      return data ? str((data as Row).connection_id) : null;
    },

    readAssessmentView: (connectionId, assessmentId) => invitations.readAssessmentView(connectionId, assessmentId),

    async readKeyMaterial(connectionId) {
      const { data, error } = await client.from('partner_connections')
        .select('id,is_home,ashby_key_source,ashby_key_status,ashby_key_ciphertext,ashby_key_fingerprint')
        .eq('id', connectionId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_update_key_read_error');
      if (!data) return null;
      const row = data as Row;
      const source = oneOf(row.ashby_key_source, KEY_SOURCES);
      const status = oneOf(row.ashby_key_status, KEY_STATUSES);
      const id = str(row.id);
      if (!source || !status || !id) return null;
      const fp = str(row.ashby_key_fingerprint);
      return {
        connectionId: id,
        isHome: row.is_home === true,
        source,
        status,
        sealed: source === 'stored' ? str(row.ashby_key_ciphertext) : null,
        fingerprint: fp !== null && FINGERPRINT_RE.test(fp) ? fp : null,
      };
    },

    async recordSent(a) {
      const row = await call('partner_update_record_sent', {
        p_connection_id: a.connectionId,
        p_assessment_id: a.assessmentId,
        p_view_code: a.viewCode,
        p_view_digest: a.viewDigest,
        p_complete: a.complete,
        p_now: a.now,
      }, 'ashby_partner_update_record_sent_rpc_error');
      if (row.status === 'ok') {
        const state = str(row.state);
        return state ? { status: 'ok', state } : { status: 'unexpected' };
      }
      return { status: oneOf(row.status, ['not_found', 'invalid_request'] as const) ?? 'unexpected' };
    },

    async recordFailed(connectionId, assessmentId, now) {
      const row = await call('partner_update_record_failed', {
        p_connection_id: connectionId,
        p_assessment_id: assessmentId,
        p_now: now,
      }, 'ashby_partner_update_record_failed_rpc_error');
      if (row.status === 'ok') {
        return typeof row.first === 'boolean' ? { status: 'ok', first: row.first } : { status: 'unexpected' };
      }
      return { status: oneOf(row.status, ['not_found', 'invalid_request'] as const) ?? 'unexpected' };
    },

    async setKeyStatus(connectionId, used, status, now) {
      let q = client.from('partner_connections')
        .update({ ashby_key_status: status, updated_at: now })
        .eq('id', connectionId)
        .eq('ashby_key_source', used.source);
      q = used.fingerprint === null ? q.is('ashby_key_fingerprint', null) : q.eq('ashby_key_fingerprint', used.fingerprint);
      const { data, error } = await q.select('id');
      if (error) throw new Error('ashby_partner_update_key_status_error');
      return Array.isArray(data) && data.length === 1;
    },

    reconcileBookAssessments: (now, limit) => invitations.reconcileBookAssessments(now, limit),

    reconcilePhoneAssessments: (now, limit) => phone.reconcilePhoneAssessments(now, limit),

    reconcileCallNow: (now, limit) =>
      (phone.reconcileCallNow as NonNullable<PartnerPhoneStore['reconcileCallNow']>)(now, limit),

    pressCallNow: (connectionId, assessmentId, now) =>
      (phone.pressCallNow as NonNullable<PartnerPhoneStore['pressCallNow']>)(connectionId, assessmentId, now),

    async requeueFailedUpdates(now, limit) {
      const row = await call('partner_requeue_failed_updates', { p_now: now, p_limit: limit },
        'ashby_partner_update_requeue_rpc_error');
      if (row.status === 'ok') {
        const scanned = int(row.scanned);
        const queued = int(row.queued);
        return scanned === null || queued === null ? { status: 'unexpected' } : { status: 'ok', scanned, queued };
      }
      return { status: row.status === 'invalid_request' ? 'invalid_request' : 'unexpected' };
    },
  };
}
