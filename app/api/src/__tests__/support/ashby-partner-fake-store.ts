/**
 * An in-memory PartnerRouteStore for the Ashby partner API tests (part A routes, part B slice S3).
 *
 * It models what the route layer relies on: keys and connections, types, the request log, and
 * `partner_start_r1_invitation` (0166) with its checks in the SQL order:
 *   inputs -> connection live -> type -> home: a live link (home_not_imported), the precheck
 *   (non-UUID -> application_id_unbookable; any refusal but capacity_exhausted) | partner: any link
 *   (custom_integration_owns), invitation id, UUID-shaped application -> guard 4 (a closed row is
 *   settled and the start goes on; replay within 10 minutes; else already_assessing) -> daily cap
 *   per IST day -> live cap (open rows only) -> R1 switch -> partner person rule (already_scheduled,
 *   r1_completed) -> suppressed address -> candidate (home adopted; partner reused for the same
 *   address, else new) + assessment + ONE outbox row + ONE job on ashby-partner-mail.
 * `partner_assessment_closed_code` decides open versus closed exactly as the SQL does, and
 * `partner_assessment_view` reads the newest booking made since the assessment and its round. The SQL
 * itself is executed only by app/supabase/tests/ashby_partner_b_assert.sql in CI.
 *
 * `calls` counts every method call, so a dark test can prove zero database work. Invented data only.
 *
 * Slice S3b (0211): the connection's `inviteMailBy` and the mode stored on each assessment. The start
 * reads the mode after the connection check exactly as the SQL does: 'ashby' (home only) writes no
 * outbox row and no mail job and skips the suppression list; 'hiku' with no HMACs answers
 * `mail_unavailable` and writes nothing; ok and replay answer the mode; the view carries both modes.
 *
 * Slice S6: it is also the PartnerUpdateStore of the Ashby update sender: the connection's key settings
 * (source, status, sealed key, fingerprint, pause), what Ashby was last told, the mail's sent time and
 * delivery event, the round's scored assessment (in the R1_SHOWN_VERDICT_COLUMNS shape) and the
 * candidate's decision block, and the 0210 writes (record sent / failed, requeue) with every write
 * scoped by the connection id.
 *
 * Christy's phone screening (0213 and the review rulings): `partner_start_phone_assessment` (home
 * connection, phone type, replay / already_assessing, the job check that respects the link (R-F), a DSAR
 * hold on the link's candidate, daily cap; never a candidate, never a call),
 * `partner_cancel_phone_assessment` + `partner_stop_phone` (finished once a result is in; otherwise
 * settled cancelled_in_ashby with a pending stop: no link or no cycle yet -> pending (dropped 7 days
 * on), a waiting cycle -> stopped (the cycle becomes cancelled / cancelled_in_ashby), a call in progress
 * -> pending, a closed cycle -> nothing_to_stop), `partner_reconcile_phone_assessments` (R-B: only open
 * rows or a pending stop; works pending stops, the 30-day phone_expired and the 7-day phone_unscored
 * (R-A), queues an update job when the facts changed) and the view's `phone` key: the RAW
 * `partner_phone_facts` a test sets (`phoneFacts`), parsed by the production parser. The facts are per
 * assessment and are the ones a test sets: the fake does not choose between cycles (R-C is SQL only).
 */

import { randomUUID } from 'node:crypto';
import type {
  InviteMailBy,
  AshbyKeySource,
  AshbyKeyStatus,
  AssessmentViewAnswer,
  PartnerKeyMaterial,
  PartnerUpdateStore,
  ReconcileAnswer,
  RecordFailedAnswer,
  RecordSentAnswer,
  RecordSentArgs,
  RequeueAnswer,
  CancelPhoneAnswer,
  CallNowOutcome,
  CallNowPressAnswer,
  CallNowReconcileAnswer,
  PhoneReconcileAnswer,
  StartPhoneAnswer,
  StartPhoneArgs,
  PartnerAssessmentRow,
  PartnerAuthRecord,
  PartnerRequestLogEntry,
  PartnerRoundRow,
  PartnerRouteStore,
  PartnerTypeRow,
  StartInvitationAnswer,
  StartR1InvitationArgs,
} from '../../integrations/ashby-partner/store.js';
import { parsePhoneFacts } from '../../integrations/ashby-partner/store.js';

export interface FakeConnection {
  id: string;
  status: string;
  products: string[];
  dailyStartCap: number;
  maxLive?: number;
  isHome?: boolean;
  inviteTtlHours?: number;
  keySource?: AshbyKeySource;
  keyStatus?: AshbyKeyStatus;
  sealed?: string | null;
  fingerprint?: string | null;
  updatesPaused?: boolean;
  /** Who sends the invitation mail (0211); absent = 'hiku'. 'ashby' takes effect only on a home row. */
  inviteMailBy?: InviteMailBy;
}

export interface FakeKey {
  id: string;
  keyId: string;
  secretSha256: string;
  status: string;
  connectionId: string;
  lastUsedAt: string | null;
}

export interface FakeAssessment {
  id: string;
  connectionId: string;
  typeId: string;
  applicationId: string;
  externalCandidateId: string;
  digest: string;
  state: string;
  cancelCode: string | null;
  candidateId: string;
  /** The STORED round id (only the reconcile pass fills it on /book). */
  roundId: string | null;
  /** Absent = 'r1'. A phone row has channel 'phone' and origin 'home_link' (0213). */
  product?: 'r1' | 'phone';
  channel: 'book' | 'browser' | 'phone';
  origin: 'partner' | 'home_link';
  inviteId: string | null;
  inviteGeneration: number;
  inviteExpiresAtMs: number;
  inviteEmail: string;
  createdAtMs: number;
  updatedAtMs?: number;
  ashbyViewCode?: string | null;
  ashbyViewDigest?: string | null;
  ashbySentAtMs?: number | null;
  ashbyFailedAtMs?: number | null;
  /** The mode the assessment was started in (0211); absent = 'hiku'. */
  inviteMailBy?: InviteMailBy;
  /** 0214: a Call now row's request (absent on every other row). */
  callNow?: { requestedAtMs: number; day: string; outcome: CallNowOutcome | null };
}

export interface FakeRound {
  id: string;
  candidateId: string | null;
  status: string;
  version: number;
  attemptsCounted: number;
  expiresAtMs: number;
  /** The scored `assessments` row attached to the round (r1_attach_assessment), or null. */
  assessmentId?: string | null;
}

export interface FakeBooking {
  id: string;
  candidateId: string;
  applicationId: string;
  roundId: string;
  status: string;
  createdAtMs: number;
  reason?: string;
  startAtMs?: number;
}

export interface FakeCandidate {
  id: string;
  name: string;
  email: string;
  atsSource: string;
  atsExternalId: string;
  status: string;
  decisionUseBlockedAtMs?: number | null;
}

export interface FakeOutbox {
  id: string;
  connectionId: string;
  assessmentId: string;
  purpose: 'invite' | 'resend';
  seq: number;
  status: string;
  sentAtMs?: number | null;
  deliveryEvent?: string | null;
}

export interface FakeJob {
  name: string;
  payload: Record<string, unknown>;
  dedup: string;
}

const IST_OFFSET_MS = 330 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64 = /^[a-f0-9]{64}$/;
const LIVE_BOOKING = new Set(['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call']);
const LIVE_STATE = new Set(['starting', 'active']);

function istDayStartMs(nowMs: number): number {
  const local = nowMs + IST_OFFSET_MS;
  return local - (local % 86_400_000) - IST_OFFSET_MS;
}

/** 0214 `phone_ist_window_open`: 09:00 to 21:00 IST. */
function istWindowOpenMs(nowMs: number): boolean {
  const minutes = Math.floor(((nowMs + IST_OFFSET_MS) % 86_400_000) / 60_000);
  return minutes >= 9 * 60 && minutes < 21 * 60;
}

/** 0214 `partner_call_now_day`: today while calling hours are open or not yet open, else tomorrow. */
function callNowDay(nowMs: number): string {
  const local = nowMs + IST_OFFSET_MS;
  const minutes = Math.floor((local % 86_400_000) / 60_000);
  const day = minutes >= 21 * 60 ? local + 86_400_000 : local;
  return new Date(day).toISOString().slice(0, 10);
}

/** 0214 `partner_call_now_open`. */
function callNowOpen(outcome: CallNowOutcome | null): boolean {
  return outcome === null || outcome === 'stamped' || outcome.startsWith('waiting_');
}

export class FakePartnerStore implements PartnerRouteStore, PartnerUpdateStore {
  calls: string[] = [];
  connections = new Map<string, FakeConnection>();
  keys = new Map<string, FakeKey>();
  types = new Map<string, PartnerTypeRow & { connectionId: string }>();
  assessments = new Map<string, FakeAssessment>();
  rounds = new Map<string, FakeRound>();
  bookings: FakeBooking[] = [];
  candidates = new Map<string, FakeCandidate>();
  /** Ashby application ids with ANY ashby_application_links row (the custom integration owns them). */
  customLinks = new Set<string>();
  /** The home organisation's live links: Ashby application id -> the imported candidate. */
  homeLinks = new Map<string, string>();
  /** What `r1_meet_public_precheck` answers for a home candidate: a refusal code, or null (eligible). */
  homePrecheck: (candidateId: string, applicationId: string) => string | null = () => null;
  /** Suppressed address HMACs (partner_mail_suppressions). */
  suppressed = new Set<string>();
  outbox: FakeOutbox[] = [];
  jobs: FakeJob[] = [];
  logs: PartnerRequestLogEntry[] = [];
  startArgs: StartR1InvitationArgs[] = [];
  touches: string[] = [];
  /** Next answers of r1_transition_round(cancel); default: cancel the round. */
  cancelAnswers: string[] = [];
  /** Runs right after a settle (tests use it to land a booking in that instant). */
  afterSettle: ((assessmentId: string) => void) | null = null;
  /** Make a method throw (a database failure). */
  failing = new Set<string>();
  /** Scored assessments (R1_SHOWN_VERDICT_COLUMNS shape) by assessments.id. */
  verdicts = new Map<string, Record<string, unknown>>();
  /** Every S6 write, with the connection id it was scoped by. */
  recorded: Array<{ fn: string; connectionId: string; assessmentId: string }> = [];
  /** 0213: Ashby job ids set up for Christy (a routing lane with an agent) on the home connection. */
  phoneJobs = new Set<string>();
  /** 0213: Ashby application ids whose (linked) candidate is under a DSAR hold. */
  dsarHolds = new Set<string>();
  /**
   * R-F: the job mapping of an IMPORTED application (by Ashby application id). Absent for a linked
   * application = a screening, phone_primary, enabled mapping. `engagement`: the link already has a phone
   * engagement (which keeps a paused or non-phone mapping startable).
   */
  linkMappings = new Map<string, { screening: boolean; phonePrimary: boolean; engagement: boolean }>();
  /** A pending stop, by assessment id: when the cancel asked for it (0213 phone_stop_requested_at). */
  phoneStopPending = new Map<string, number>();
  /** R-A: when the chosen cycle ended (its terminal_at), by assessment id. */
  phoneTerminalAt = new Map<string, number>();
  /** 0213: the RAW `partner_phone_facts` per phone assessment (a test may set anything here). */
  phoneFacts = new Map<string, unknown>();
  /** 0213: phone starts per connection per IST day (the SQL's safety cap). */
  phoneDailyCap = 2000;
  /** 0213: every phone start's arguments, as the store received them. */
  phoneStartArgs: StartPhoneArgs[] = [];
  /** 0213: what each phone cancel did to Christy's calls, by assessment id. */
  phoneStops = new Map<string, 'stopped' | 'pending' | 'nothing_to_stop' | 'withdrawn'>();
  /** 0214: Ashby application ids with an attempt created after their Call now request (`called`). */
  callNowCalled = new Set<string>();
  /**
   * 0214: what an `eligible` or `awaiting_retry` cycle answers to a press, set by a test (default
   * `stamped`). The fake does NOT model the SQL's checks on that branch (do-not-call, number, dials,
   * routing, consent, holds, the dials of the day, Guards A and B, the session): those are proven by
   * app/supabase/tests/ashby_partner_call_now_assert.sql only.
   */
  callNowEligible = new Map<string, CallNowOutcome>();
  /** 0214: every press, in order (assessment ids). */
  callNowPresses: string[] = [];

  private hit(name: string): void {
    this.calls.push(name);
    if (this.failing.has(name)) throw new Error('fake_db_down');
  }

  // ── test helpers (no call recorded) ─────────────────────────────────────────

  /** A home applicant the custom integration imported: a candidate and a live link. */
  addHomeApplicant(applicationId: string, email: string): string {
    const id = randomUUID();
    this.candidates.set(id, { id, name: 'Home Applicant', email, atsSource: 'ashby', atsExternalId: `home-${id.slice(0, 8)}`, status: 'new' });
    this.homeLinks.set(applicationId, id);
    return id;
  }

  /** A /book booking for a candidate and application, with its own round. */
  addBooking(candidateId: string, applicationId: string, o: {
    bookingStatus?: string; roundStatus?: string; createdAtMs: number; attemptsCounted?: number;
  }): { bookingId: string; roundId: string } {
    const roundId = randomUUID();
    this.rounds.set(roundId, {
      id: roundId, candidateId, status: o.roundStatus ?? 'invited', version: 1,
      attemptsCounted: o.attemptsCounted ?? 0, expiresAtMs: o.createdAtMs + 14 * 86_400_000,
    });
    const bookingId = randomUUID();
    this.bookings.push({ id: bookingId, candidateId, applicationId, roundId, status: o.bookingStatus ?? 'pending', createdAtMs: o.createdAtMs });
    return { bookingId, roundId };
  }

  outboxOf(assessmentId: string): FakeOutbox[] {
    return this.outbox.filter((o) => o.assessmentId === assessmentId);
  }

  mailJobsOf(assessmentId: string): FakeJob[] {
    const ids = new Set(this.outboxOf(assessmentId).map((o) => o.id));
    return this.jobs.filter((j) => j.name === 'ashby-partner-mail' && ids.has(String(j.payload.outbox_id)));
  }

  // ── partner_assessment_closed_code (0166) ───────────────────────────────────

  private newestBookingSince(a: FakeAssessment): FakeBooking | undefined {
    return this.bookings
      .filter((b) => b.candidateId === a.candidateId && b.applicationId.toLowerCase() === a.applicationId.toLowerCase()
        && b.createdAtMs >= a.createdAtMs)
      .sort((x, y) => y.createdAtMs - x.createdAtMs)[0];
  }

  closedCode(a: FakeAssessment, nowMs: number): string | null {
    if (!LIVE_STATE.has(a.state)) return 'not_live';
    if (a.channel === 'book') {
      const live = this.bookings.some((b) => b.candidateId === a.candidateId
        && b.applicationId.toLowerCase() === a.applicationId.toLowerCase() && LIVE_BOOKING.has(b.status));
      if (live) return null;
      const roundId = this.newestBookingSince(a)?.roundId ?? a.roundId;
      const status = roundId ? this.rounds.get(roundId)?.status : undefined;
      if (status === 'completed') return 'round_completed';
      if (status === 'in_progress') return null;
      if (a.inviteExpiresAtMs > nowMs) return null;
      return status === 'expired' ? 'round_expired' : status === 'cancelled' ? 'round_cancelled' : 'invite_expired';
    }
    const status = a.roundId ? this.rounds.get(a.roundId)?.status : undefined;
    return status === 'completed' ? 'round_completed' : status === 'expired' ? 'round_expired'
      : status === 'cancelled' ? 'round_cancelled' : null;
  }

  // ── PartnerStore ────────────────────────────────────────────────────────────

  async findKey(keyId: string): Promise<PartnerAuthRecord | null> {
    this.hit('findKey');
    const key = [...this.keys.values()].find((k) => k.keyId === keyId);
    if (!key) return null;
    const conn = this.connections.get(key.connectionId)!;
    return {
      keyRowId: key.id,
      keyId: key.keyId,
      secretSha256: key.secretSha256,
      keyStatus: key.status,
      connection: {
        id: conn.id,
        status: conn.status,
        products: [...conn.products],
        inviteMailBy: conn.inviteMailBy ?? 'hiku',
      },
    };
  }

  async touchKey(keyRowId: string, now: string): Promise<void> {
    this.hit('touchKey');
    this.touches.push(keyRowId);
    const key = [...this.keys.values()].find((k) => k.id === keyRowId);
    if (key) key.lastUsedAt = now;
  }

  async listActiveTypes(connectionId: string): Promise<PartnerTypeRow[]> {
    this.hit('listActiveTypes');
    return [...this.types.values()].filter((t) => t.connectionId === connectionId && t.active).map(strip);
  }

  async findType(connectionId: string, typeId: string): Promise<PartnerTypeRow | null> {
    this.hit('findType');
    const t = this.types.get(typeId);
    return t && t.connectionId === connectionId ? strip(t) : null;
  }

  async findAssessment(connectionId: string, assessmentId: string): Promise<PartnerAssessmentRow | null> {
    this.hit('findAssessment');
    const x = this.assessments.get(assessmentId);
    if (!x || x.connectionId !== connectionId) return null;
    return { id: x.id, state: x.state, product: x.product ?? 'r1', interviewRoundId: x.roundId };
  }

  async readRound(roundId: string): Promise<PartnerRoundRow | null> {
    this.hit('readRound');
    const r = this.rounds.get(roundId);
    return r ? { id: r.id, status: r.status, version: r.version } : null;
  }

  async cancelRound(roundId: string, expectedVersion: number): Promise<string> {
    this.hit('cancelRound');
    const scripted = this.cancelAnswers.shift();
    const r = this.rounds.get(roundId);
    if (scripted) {
      if (scripted === 'version_conflict' && r) r.version += 1;
      return scripted;
    }
    if (!r || r.version !== expectedVersion) return 'version_conflict';
    if (['completed', 'expired', 'cancelled'].includes(r.status)) return 'round_terminal';
    r.status = 'cancelled';
    r.version += 1;
    // round_cancelled jobs cancel the round's live Meet booking (0142)
    for (const b of this.bookings) if (b.roundId === r.id && LIVE_BOOKING.has(b.status)) b.status = 'cancelled';
    return 'ok';
  }

  async settleAssessment(
    connectionId: string,
    assessmentId: string,
    state: 'completed' | 'cancelled' | 'failed',
    cancelCode: string | null,
  ): Promise<boolean> {
    this.hit('settleAssessment');
    const x = this.assessments.get(assessmentId);
    if (!x || x.connectionId !== connectionId || !LIVE_STATE.has(x.state)) return false;
    x.state = state;
    x.cancelCode = cancelCode;
    this.afterSettle?.(assessmentId);
    return true;
  }

  async logRequest(entry: PartnerRequestLogEntry): Promise<void> {
    this.hit('logRequest');
    this.logs.push(entry);
  }

  // ── partner_start_r1_invitation (0166) ──────────────────────────────────────

  async startR1Invitation(a: StartR1InvitationArgs): Promise<StartInvitationAnswer> {
    this.hit('startR1Invitation');
    this.startArgs.push(a);
    const nowMs = Date.parse(a.now);
    const e = a.inviteEmail;
    if (!Number.isFinite(nowMs) || !HEX64.test(a.requestDigest) || !a.candidateEmail.includes('@')
        || e.length < 3 || e.length > 254 || e.indexOf('@') < 1 || e !== e.trim() || /[A-Z\s]/.test(e)
        || a.suppressionHmacs.length > 2 || !a.suppressionHmacs.every((h) => HEX64.test(h))) {
      return { status: 'invalid_request' };
    }
    const conn = this.connections.get(a.connectionId);
    if (!conn || !['sandbox', 'active'].includes(conn.status)) return { status: 'connection_inactive' };
    // 0211: the mode, read under the (here implicit) connection lock.
    const mailBy: InviteMailBy = conn.inviteMailBy === 'ashby' && conn.isHome ? 'ashby' : 'hiku';
    if (mailBy === 'hiku' && a.suppressionHmacs.length === 0) return { status: 'mail_unavailable' };
    const type = this.types.get(a.assessmentTypeId);
    if (!type || type.connectionId !== a.connectionId || !type.active || type.product !== 'r1' || !conn.products.includes('r1')) {
      return { status: 'type_unavailable' };
    }

    const origin: 'home_link' | 'partner' = conn.isHome ? 'home_link' : 'partner';
    let candidateId: string | undefined;
    if (origin === 'home_link') {
      candidateId = this.homeLinks.get(a.applicationId);
      if (!candidateId) return { status: 'home_not_imported' };
      if (!UUID_RE.test(a.applicationId)) return { status: 'application_id_unbookable' };
      const code = this.homePrecheck(candidateId, a.applicationId);
      if (code !== null && code !== 'capacity_exhausted') return { status: code } as StartInvitationAnswer;
    } else {
      if (this.customLinks.has(a.applicationId) || this.homeLinks.has(a.applicationId)) return { status: 'custom_integration_owns' };
      if (!a.inviteId) return { status: 'invalid_request' };
      if (!UUID_RE.test(a.applicationId)) return { status: 'application_id_unbookable' };
    }

    // 4
    const live = [...this.assessments.values()].find((x) =>
      x.connectionId === a.connectionId && x.applicationId === a.applicationId && x.typeId === a.assessmentTypeId
      && LIVE_STATE.has(x.state));
    if (live) {
      const closed = this.closedCode(live, nowMs);
      if (closed !== null && closed !== 'not_live') {
        live.state = closed === 'round_completed' ? 'completed' : 'cancelled';
        live.cancelCode = closed === 'round_completed' ? null : closed;
      } else {
        if (live.digest === a.requestDigest && live.createdAtMs > nowMs - 10 * 60_000) {
          return { status: 'replay', assessmentId: live.id, inviteMailBy: live.inviteMailBy ?? 'hiku' };
        }
        return { status: 'already_assessing' };
      }
    }

    // 5 (0213: both caps count R1 rows only)
    const dayStart = istDayStartMs(nowMs);
    const r1Rows = [...this.assessments.values()].filter((x) => x.connectionId === a.connectionId && (x.product ?? 'r1') === 'r1');
    const today = r1Rows.filter((x) => x.createdAtMs >= dayStart).length;
    if (today >= conn.dailyStartCap) return { status: 'daily_cap_reached' };
    const open = r1Rows.filter((x) => LIVE_STATE.has(x.state) && this.closedCode(x, nowMs) === null).length;
    if (open >= (conn.maxLive ?? 5)) return { status: 'live_cap_reached' };

    // 6
    if (!a.r1Enabled) return { status: 'r1_unavailable' };

    if (origin === 'partner') {
      const person = [...this.assessments.values()].filter((x) =>
        x.connectionId === a.connectionId && x.externalCandidateId.toLowerCase() === a.candidateExternalId.toLowerCase());
      const roundsOf = (cand: string) => [...this.rounds.values()].filter((r) => r.candidateId === cand);
      if (person.some((x) => this.bookings.some((b) => b.candidateId === x.candidateId && LIVE_BOOKING.has(b.status))
          || roundsOf(x.candidateId).some((r) => r.status === 'in_progress' || (r.status === 'invited' && r.expiresAtMs > nowMs)))) {
        return { status: 'already_scheduled' };
      }
      if (person.some((x) => roundsOf(x.candidateId).some((r) => r.status === 'completed' || r.attemptsCounted > 0))) {
        return { status: 'r1_completed' };
      }
    }

    if (mailBy === 'hiku' && a.suppressionHmacs.some((h) => this.suppressed.has(h))) return { status: 'email_suppressed' };

    // 7
    if (origin === 'partner') {
      candidateId = [...this.assessments.values()]
        .filter((x) => x.connectionId === a.connectionId && x.applicationId === a.applicationId && x.origin === 'partner')
        .sort((x, y) => y.createdAtMs - x.createdAtMs)
        .map((x) => this.candidates.get(x.candidateId))
        .find((c) => c && c.atsSource === 'ashby_partner'
          && c.email.trim().toLowerCase() === a.candidateEmail.trim().toLowerCase())?.id;
      if (!candidateId) {
        candidateId = randomUUID();
        this.candidates.set(candidateId, {
          id: candidateId,
          name: a.candidateName.trim(),
          email: a.candidateEmail.trim(),
          atsSource: 'ashby_partner',
          atsExternalId: a.candidateExternalId,
          status: 'new',
        });
      }
    }
    const id = randomUUID();
    const expiresAtMs = nowMs + (conn.inviteTtlHours ?? 168) * 3600_000;
    this.assessments.set(id, {
      id,
      connectionId: a.connectionId,
      typeId: a.assessmentTypeId,
      applicationId: a.applicationId,
      externalCandidateId: a.candidateExternalId,
      digest: a.requestDigest,
      state: 'active',
      cancelCode: null,
      candidateId: candidateId!,
      roundId: null,
      channel: 'book',
      origin,
      inviteId: origin === 'partner' ? a.inviteId : null,
      inviteGeneration: 1,
      inviteExpiresAtMs: expiresAtMs,
      inviteEmail: a.inviteEmail,
      createdAtMs: nowMs,
      inviteMailBy: mailBy,
    });
    let outboxId: string | null = null;
    if (mailBy === 'hiku') {
      outboxId = randomUUID();
      this.outbox.push({ id: outboxId, connectionId: a.connectionId, assessmentId: id, purpose: 'invite', seq: 1, status: 'pending' });
      this.jobs.push({ name: 'ashby-partner-mail', payload: { kind: 'mail', outbox_id: outboxId }, dedup: `ashby-partner:mail:${outboxId}` });
    }
    return {
      status: 'ok',
      assessmentId: id,
      candidateId: candidateId!,
      origin,
      outboxId,
      inviteExpiresAt: new Date(expiresAtMs).toISOString(),
      inviteMailBy: mailBy,
    };
  }

  // ── partner_assessment_view (0166) ──────────────────────────────────────────

  async readAssessmentView(connectionId: string, assessmentId: string): Promise<AssessmentViewAnswer> {
    this.hit('readAssessmentView');
    const a = this.assessments.get(assessmentId);
    if (!a || a.connectionId !== connectionId) return { status: 'not_found' };
    const conn = this.connections.get(connectionId)!;
    if (a.product === 'phone') return this.phoneView(a, conn);
    const booking = a.channel === 'book' ? this.newestBookingSince(a) : undefined;
    const roundId = booking?.roundId ?? a.roundId;
    const round = roundId ? this.rounds.get(roundId) : undefined;
    const mail = this.outboxOf(a.id).sort((x, y) => y.seq - x.seq)[0];
    const iso = (ms: number) => new Date(ms).toISOString();
    return {
      status: 'ok',
      view: {
        assessment: {
          id: a.id, state: a.state, cancelCode: a.cancelCode, product: 'r1', channel: a.channel, origin: a.origin,
          candidateId: a.candidateId, inviteGeneration: a.inviteGeneration, inviteExpiresAt: iso(a.inviteExpiresAtMs),
          interviewRoundId: roundId ?? null, bookingId: booking?.id ?? null, ashbyViewCode: a.ashbyViewCode ?? null,
          ashbyViewDigest: a.ashbyViewDigest ?? null, ashbySentAt: a.ashbySentAtMs == null ? null : iso(a.ashbySentAtMs),
          ashbyFailedAt: a.ashbyFailedAtMs == null ? null : iso(a.ashbyFailedAtMs),
          createdAt: iso(a.createdAtMs), updatedAt: iso(a.updatedAtMs ?? a.createdAtMs),
          inviteMailBy: a.inviteMailBy ?? 'hiku',
        },
        connection: {
          id: conn.id, status: conn.status, isHome: conn.isHome === true, ashbyKeySource: conn.keySource ?? 'none',
          ashbyKeyStatus: conn.keyStatus ?? 'unset', updatesPaused: conn.updatesPaused === true,
          inviteMailBy: conn.inviteMailBy ?? 'hiku',
        },
        mail: mail
          ? {
              seq: mail.seq, purpose: mail.purpose, status: mail.status, failureCode: null,
              deliveryEvent: mail.deliveryEvent ?? null, sentAt: mail.sentAtMs == null ? null : iso(mail.sentAtMs),
            }
          : null,
        booking: booking
          ? (() => {
              const start = booking.startAtMs ?? booking.createdAtMs + 86_400_000;
              return { id: booking.id, status: booking.status, reason: booking.reason ?? (LIVE_BOOKING.has(booking.status) ? 'eligible' : booking.status), startAt: iso(start), endAt: iso(start + 45 * 60_000) };
            })()
          : null,
        round: round
          ? { id: round.id, status: round.status, attemptsCounted: round.attemptsCounted, attemptsAllowed: 2, assessmentId: round.assessmentId ?? null, expiresAt: iso(round.expiresAtMs) }
          : null,
        verdict: round?.assessmentId ? (this.verdicts.get(round.assessmentId) ?? null) : null,
        decisionUseBlockedAt: (() => {
          const at = this.candidates.get(a.candidateId)?.decisionUseBlockedAtMs;
          return at == null ? null : iso(at);
        })(),
      },
    };
  }

  // ── Christy's phone screening (0213) ──────────────────────────────────────────

  /** The facts of a fresh phone row: linked when the application was already imported. */
  defaultPhoneFacts(a: FakeAssessment): Record<string, unknown> {
    const linked = a.candidateId !== '';
    return {
      linked,
      late: false,
      candidate_id: linked ? a.candidateId : null,
      block: null,
      engagement: null,
      calls_made: 0,
      calls_max: 3,
      call_at: null,
      result: null,
      decision_blocked: false,
    };
  }

  private phoneView(a: FakeAssessment, conn: FakeConnection): AssessmentViewAnswer {
    const iso = (ms: number) => new Date(ms).toISOString();
    return {
      status: 'ok',
      view: {
        assessment: {
          id: a.id, state: a.state, cancelCode: a.cancelCode, product: 'phone', channel: 'phone', origin: 'home_link',
          candidateId: a.candidateId === '' ? null : a.candidateId, inviteGeneration: 1, inviteExpiresAt: null,
          interviewRoundId: null, bookingId: null, ashbyViewCode: a.ashbyViewCode ?? null,
          ashbyViewDigest: a.ashbyViewDigest ?? null, ashbySentAt: a.ashbySentAtMs == null ? null : iso(a.ashbySentAtMs),
          ashbyFailedAt: a.ashbyFailedAtMs == null ? null : iso(a.ashbyFailedAtMs),
          createdAt: iso(a.createdAtMs), updatedAt: iso(a.updatedAtMs ?? a.createdAtMs),
          inviteMailBy: 'ashby',
        },
        connection: {
          id: conn.id, status: conn.status, isHome: conn.isHome === true, ashbyKeySource: conn.keySource ?? 'none',
          ashbyKeyStatus: conn.keyStatus ?? 'unset', updatesPaused: conn.updatesPaused === true,
          inviteMailBy: conn.inviteMailBy ?? 'hiku',
        },
        mail: null,
        booking: null,
        round: null,
        verdict: null,
        decisionUseBlockedAt: null,
        phone: parsePhoneFacts(this.phoneFacts.has(a.id) ? this.phoneFacts.get(a.id) : this.defaultPhoneFacts(a)),
        ...(a.callNow === undefined ? {} : {
          callNow: {
            ok: true as const,
            requestedAt: new Date(a.callNow.requestedAtMs).toISOString(),
            day: a.callNow.day,
            outcome: a.callNow.outcome,
            callAt: null,
            // 09:00 IST on the request's day (the SQL answers phone_next_window_open(now)).
            opensAt: `${a.callNow.day}T03:30:00.000Z`,
            holdUntil: null,
            askedLater: false,
          },
        }),
      },
    };
  }

  async isHomeConnection(connectionId: string): Promise<boolean> {
    this.hit('isHomeConnection');
    return this.connections.get(connectionId)?.isHome === true;
  }

  async startPhoneAssessment(a: StartPhoneArgs): Promise<StartPhoneAnswer> {
    this.hit('startPhoneAssessment');
    this.phoneStartArgs.push(a);
    const nowMs = Date.parse(a.now);
    if (!Number.isFinite(nowMs) || !HEX64.test(a.requestDigest) || !a.applicationId || !a.jobId) return { status: 'invalid_request' };
    const conn = this.connections.get(a.connectionId);
    if (!conn || !['sandbox', 'active'].includes(conn.status)) return { status: 'connection_inactive' };
    const type = this.types.get(a.assessmentTypeId);
    if (!conn.isHome || !type || type.connectionId !== a.connectionId || !type.active || type.product !== 'phone'
        || !conn.products.includes('phone')) {
      return { status: 'type_unavailable' };
    }
    // 0213 order: the live row (replay / 409) before the job, the DSAR hold and the cap.
    const live = [...this.assessments.values()].find((x) =>
      x.connectionId === a.connectionId && x.applicationId === a.applicationId && x.typeId === a.assessmentTypeId
      && LIVE_STATE.has(x.state));
    if (live) {
      // 0214 N11: a Call now type keeps ONE request per application; an ended request is asked again.
      if (type.callNow === true) {
        if (live.callNow !== undefined && !callNowOpen(live.callNow.outcome)) {
          if (this.callNowRequests(a.connectionId, nowMs) >= 100) return { status: 'call_now_cap_reached' };
          live.callNow = { requestedAtMs: nowMs, day: callNowDay(nowMs), outcome: null };
          live.updatedAtMs = nowMs;
        }
        return { status: 'replay', assessmentId: live.id, attached: this.homeLinks.has(a.applicationId) };
      }
      if (live.digest === a.requestDigest && live.createdAtMs > nowMs - 10 * 60_000) {
        return { status: 'replay', assessmentId: live.id, attached: this.homeLinks.has(a.applicationId) };
      }
      return { status: 'already_assessing' };
    }
    // R-F: no link -> the request's job must have a phone_primary mapping; a link -> ITS mapping is a
    // screening one and (phone_primary, enabled) or the link already has a phone engagement.
    const linked = this.homeLinks.has(a.applicationId);
    if (!linked) {
      if (!this.phoneJobs.has(a.jobId)) return { status: 'phone_job_not_set_up' };
    } else {
      const m = this.linkMappings.get(a.applicationId) ?? { screening: true, phonePrimary: true, engagement: false };
      if (!m.screening || (!m.phonePrimary && !m.engagement)) return { status: 'phone_job_not_set_up' };
    }
    // 0130's predicate on the LINK's candidate: an application not imported yet has none to check.
    if (linked && this.dsarHolds.has(a.applicationId)) return { status: 'dsar_hold' };
    // A safety cap of phone starts only (a start costs nothing); R1 rows never count.
    const dayStart = istDayStartMs(nowMs);
    const today = [...this.assessments.values()].filter((x) => x.connectionId === a.connectionId
      && x.product === 'phone' && x.createdAtMs >= dayStart).length;
    if (today >= this.phoneDailyCap) return { status: 'daily_cap_reached' };
    if (type.callNow === true && this.callNowRequests(a.connectionId, nowMs) >= 100) return { status: 'call_now_cap_reached' };
    const id = randomUUID();
    const candidateId = this.homeLinks.get(a.applicationId) ?? '';
    // A new start means "report again", not "stop": older pending stops of the application are cleared.
    for (const x of this.assessments.values()) {
      if (x.connectionId === a.connectionId && x.applicationId === a.applicationId) this.phoneStopPending.delete(x.id);
    }
    this.assessments.set(id, {
      id,
      connectionId: a.connectionId,
      typeId: a.assessmentTypeId,
      applicationId: a.applicationId,
      externalCandidateId: a.candidateExternalId,
      digest: a.requestDigest,
      state: 'active',
      cancelCode: null,
      candidateId,
      roundId: null,
      product: 'phone',
      channel: 'phone',
      origin: 'home_link',
      inviteId: null,
      inviteGeneration: 1,
      inviteExpiresAtMs: nowMs,
      inviteEmail: '',
      createdAtMs: nowMs,
      inviteMailBy: 'ashby',
      ...(type.callNow === true ? { callNow: { requestedAtMs: nowMs, day: callNowDay(nowMs), outcome: null } } : {}),
    });
    return { status: 'ok', assessmentId: id, attached: candidateId !== '' };
  }

  /** 0214 `partner_call_now_requests`: Call now rows of the connection requested since the IST day began. */
  callNowRequests(connectionId: string, nowMs: number): number {
    const dayStart = istDayStartMs(nowMs);
    return [...this.assessments.values()].filter((x) => x.connectionId === connectionId
      && x.callNow !== undefined && x.callNow.requestedAtMs >= dayStart).length;
  }

  /**
   * 0214 `partner_press_call_now`, reduced to the row's facts (the SQL reads the link's newest cycle):
   * the SQL's first-match order up to the cycle's state, the same closed outcomes, one update job when
   * the outcome changed. Past that it answers what the test set in `callNowEligible` (or the window),
   * so it proves the API around the press, never the press's own checks (the SQL assert file does).
   */
  async pressCallNow(connectionId: string, assessmentId: string, now: string): Promise<CallNowPressAnswer> {
    this.hit('pressCallNow');
    this.callNowPresses.push(assessmentId);
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs) || !UUID_RE.test(assessmentId)) return { status: 'invalid_request' };
    const x = this.assessments.get(assessmentId);
    if (!x || x.connectionId !== connectionId || x.product !== 'phone' || x.callNow === undefined) return { status: 'not_found' };
    const req = x.callNow;
    if (!callNowOpen(req.outcome)) return { status: 'final', outcome: req.outcome as CallNowOutcome };
    const facts = (this.phoneFacts.get(x.id) ?? this.defaultPhoneFacts(x)) as Record<string, unknown>;
    const engagement = facts.engagement as { state?: string } | null;
    const state = engagement?.state;
    let outcome: CallNowOutcome;
    if (this.callNowCalled.has(x.applicationId)) outcome = 'called';
    else if (!LIVE_STATE.has(x.state)) outcome = 'closed';
    else if (callNowDay(nowMs) > req.day) outcome = 'lapsed';
    else if (!facts.linked) outcome = 'waiting_not_imported';
    else if (!state) outcome = 'waiting_stage';
    else if (['dialing', 'in_call', 'reconnecting'].includes(state)) outcome = 'waiting_in_call';
    else if (state === 'abandoned_no_answer') outcome = 'refused_three_calls';
    else if (state === 'opted_out') outcome = 'refused_do_not_call';
    else if (state === 'wrong_number') outcome = 'refused_no_number';
    else if (['completed', 'failed', 'cancelled'].includes(state)) outcome = 'refused_finished';
    else if (state === 'scheduled' || facts.call_at) outcome = 'refused_booked';
    else if (state !== 'eligible' && state !== 'awaiting_retry') outcome = 'waiting_prereqs';
    else if (!istWindowOpenMs(nowMs)) outcome = this.callNowEligible.get(x.applicationId) ?? 'waiting_window';
    else outcome = this.callNowEligible.get(x.applicationId) ?? 'stamped';
    // N15: a retry that is stamped is moved to eligible (the SQL also writes its ledger row and,
    // when the request ends without a call, puts its time back: N19, SQL only).
    if (outcome === 'stamped' && state === 'awaiting_retry' && engagement) {
      this.phoneFacts.set(x.id, { ...facts, engagement: { ...engagement, state: 'eligible' } });
    }
    const changed = req.outcome !== outcome;
    if (changed) {
      req.outcome = outcome;
      x.updatedAtMs = nowMs;
      this.queueUpdate(x.id);
    }
    return { status: 'ok', outcome, changed };
  }

  /** 0214 `partner_reconcile_call_now`: the open requests, first requested first, ids only (N21). */
  async reconcileCallNow(now: string, limit: number): Promise<CallNowReconcileAnswer> {
    this.hit('reconcileCallNow');
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs) || !Number.isInteger(limit) || limit < 1 || limit > 1000) return { status: 'invalid_request' };
    const requests = [...this.assessments.values()]
      .filter((x) => x.callNow !== undefined && callNowOpen(x.callNow.outcome))
      .sort((p, q) => (p.callNow!.requestedAtMs - q.callNow!.requestedAtMs) || p.id.localeCompare(q.id))
      .slice(0, limit)
      .map((x) => ({ connectionId: x.connectionId, assessmentId: x.id }));
    return { status: 'ok', requests };
  }

  async cancelPhoneAssessment(connectionId: string, assessmentId: string, now: string): Promise<CancelPhoneAnswer> {
    this.hit('cancelPhoneAssessment');
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs) || !UUID_RE.test(assessmentId)) return { status: 'invalid_request' };
    const x = this.assessments.get(assessmentId);
    if (!x || x.connectionId !== connectionId || x.product !== 'phone') return { status: 'not_found' };
    if (!LIVE_STATE.has(x.state)) return x.state === 'cancelled' ? { status: 'cancelled', stop: null } : { status: 'finished' };
    const facts = (this.phoneFacts.get(x.id) ?? this.defaultPhoneFacts(x)) as Record<string, unknown>;
    // A result already in: finished, nothing touched (the update sender completes it).
    if (facts.result) return { status: 'finished' };
    x.state = 'cancelled';
    x.cancelCode = 'cancelled_in_ashby';
    x.updatedAtMs = nowMs;
    // 0214 N17: a Call now row only withdraws its request (its stamp cleared in the SQL): never a
    // stop, never a stop pending, whatever else is open.
    if (x.callNow !== undefined) {
      if (callNowOpen(x.callNow.outcome)) x.callNow.outcome = 'cancelled';
      this.phoneStops.set(x.id, 'withdrawn');
      return { status: 'cancelled', stop: 'withdrawn' };
    }
    this.phoneStopPending.set(x.id, nowMs);
    return { status: 'cancelled', stop: this.workStop(x, nowMs) };
  }

  /** `partner_stop_phone`, reduced to the assessment's own facts (the link's latest cycle in the SQL). */
  private workStop(x: FakeAssessment, nowMs: number): 'stopped' | 'pending' | 'nothing_to_stop' {
    const requestedAt = this.phoneStopPending.get(x.id);
    if (requestedAt === undefined) return 'nothing_to_stop';
    const facts = (this.phoneFacts.get(x.id) ?? this.defaultPhoneFacts(x)) as Record<string, unknown>;
    const engagement = facts.engagement as { state?: string; reason?: string | null } | null;
    let stop: 'stopped' | 'pending' | 'nothing_to_stop';
    if (!facts.linked || !engagement || !engagement.state) {
      // The import may still come: pending, dropped 7 days after the cancel.
      stop = requestedAt <= nowMs - 7 * 86_400_000 ? 'nothing_to_stop' : 'pending';
    } else if (['pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry'].includes(engagement.state)) {
      this.phoneFacts.set(x.id, { ...facts, engagement: { ...engagement, state: 'cancelled', reason: 'cancelled_in_ashby' } });
      stop = 'stopped';
    } else if (['dialing', 'in_call', 'reconnecting'].includes(engagement.state)) {
      stop = 'pending';
    } else {
      stop = 'nothing_to_stop';
    }
    if (stop !== 'pending') this.phoneStopPending.delete(x.id);
    this.phoneStops.set(x.id, stop);
    return stop;
  }

  phoneReconcileSeen = new Map<string, string>();

  /** 0213 reconcile, reduced: pending stops whose call ended, 30-day expiry, an update job on change. */
  async reconcilePhoneAssessments(now: string, limit: number): Promise<PhoneReconcileAnswer> {
    this.hit('reconcilePhoneAssessments');
    const nowMs = Date.parse(now);
    let scanned = 0;
    let queued = 0;
    let stopped = 0;
    let expired = 0;
    for (const a of this.assessments.values()) {
      if (scanned >= limit) break;
      if (a.product !== 'phone') continue;
      // R-B: a settled row is final; only open rows and pending stops are scanned.
      if (!LIVE_STATE.has(a.state) && !this.phoneStopPending.has(a.id)) continue;
      scanned += 1;
      if (this.phoneStopPending.has(a.id) && this.workStop(a, nowMs) === 'stopped') stopped += 1;
      const facts = (this.phoneFacts.get(a.id) ?? this.defaultPhoneFacts(a)) as Record<string, unknown>;
      const engagement = facts.engagement as { state?: string } | null;
      if (LIVE_STATE.has(a.state) && !facts.result) {
        const waiting = !engagement || ['pending_prereqs', 'eligible', 'awaiting_retry', 'scheduled'].includes(engagement.state ?? '');
        const terminalAt = this.phoneTerminalAt.get(a.id);
        if (waiting && !facts.call_at && a.createdAtMs <= nowMs - 30 * 86_400_000) {
          a.state = 'cancelled';
          a.cancelCode = 'phone_expired';
          a.updatedAtMs = nowMs;
          expired += 1;
        } else if (engagement?.state === 'completed' && terminalAt !== undefined && terminalAt <= nowMs - 7 * 86_400_000) {
          // R-A: the call finished but no score came in 7 days.
          a.state = 'cancelled';
          a.cancelCode = 'phone_unscored';
          a.updatedAtMs = nowMs;
          expired += 1;
        }
      }
      if (a.cancelCode === 'cancelled_in_ashby') continue;
      const seen = JSON.stringify([a.state, a.cancelCode, facts]);
      if (this.phoneReconcileSeen.get(a.id) === seen) continue;
      this.phoneReconcileSeen.set(a.id, seen);
      if (this.queueUpdate(a.id)) queued += 1;
    }
    return { status: 'ok', scanned, linked: 0, queued, stopped, expired };
  }

  // ── PartnerUpdateStore (S6: 0210 and the update sender's reads) ─────────────

  async assessmentConnection(assessmentId: string): Promise<string | null> {
    this.hit('assessmentConnection');
    return this.assessments.get(assessmentId)?.connectionId ?? null;
  }

  async readKeyMaterial(connectionId: string): Promise<PartnerKeyMaterial | null> {
    this.hit('readKeyMaterial');
    const c = this.connections.get(connectionId);
    if (!c) return null;
    const source = c.keySource ?? 'none';
    return {
      connectionId: c.id,
      isHome: c.isHome === true,
      source,
      status: c.keyStatus ?? 'unset',
      sealed: source === 'stored' ? (c.sealed ?? null) : null,
      fingerprint: c.fingerprint ?? null,
    };
  }

  async recordSent(a: RecordSentArgs): Promise<RecordSentAnswer> {
    this.hit('recordSent');
    this.recorded.push({ fn: 'recordSent', connectionId: a.connectionId, assessmentId: a.assessmentId });
    if (!/^[a-z_]{1,48}$/.test(a.viewCode) || !HEX64.test(a.viewDigest)) return { status: 'invalid_request' };
    const x = this.assessments.get(a.assessmentId);
    if (!x || x.connectionId !== a.connectionId) return { status: 'not_found' };
    const nowMs = Date.parse(a.now);
    x.ashbyViewCode = a.viewCode;
    x.ashbyViewDigest = a.viewDigest;
    x.ashbySentAtMs = nowMs;
    x.ashbyFailedAtMs = null;
    if (a.complete && LIVE_STATE.has(x.state)) {
      x.state = 'completed';
      x.updatedAtMs = nowMs;
    }
    return { status: 'ok', state: x.state };
  }

  async recordFailed(connectionId: string, assessmentId: string, now: string): Promise<RecordFailedAnswer> {
    this.hit('recordFailed');
    this.recorded.push({ fn: 'recordFailed', connectionId, assessmentId });
    const x = this.assessments.get(assessmentId);
    if (!x || x.connectionId !== connectionId) return { status: 'not_found' };
    const first = x.ashbyFailedAtMs == null;
    x.ashbyFailedAtMs = Date.parse(now);
    return { status: 'ok', first };
  }

  async setKeyStatus(
    connectionId: string,
    used: { source: AshbyKeySource; fingerprint: string | null },
    status: 'ok' | 'invalid',
    _now?: string,
  ): Promise<boolean> {
    this.hit('setKeyStatus');
    const c = this.connections.get(connectionId);
    if (!c || (c.keySource ?? 'none') !== used.source || (c.fingerprint ?? null) !== used.fingerprint) return false;
    c.keyStatus = status;
    return true;
  }

  /** 0166 reconcile, reduced to what the update sender needs: queue a job when the booking/round changed. */
  async reconcileBookAssessments(now: string, limit: number): Promise<ReconcileAnswer> {
    this.hit('reconcileBookAssessments');
    const nowMs = Date.parse(now);
    let scanned = 0;
    let queued = 0;
    for (const a of this.assessments.values()) {
      if (scanned >= limit) break;
      if (a.channel !== 'book' || (!LIVE_STATE.has(a.state) && (a.updatedAtMs ?? a.createdAtMs) < nowMs - 48 * 3600_000)) continue;
      scanned += 1;
      const b = this.newestBookingSince(a);
      if (!b) continue;
      const r = this.rounds.get(b.roundId);
      const blocked = this.candidates.get(a.candidateId)?.decisionUseBlockedAtMs != null;
      const seen = [b.id, b.status, b.startAtMs ?? '', r?.status ?? '-', r?.assessmentId ?? '-', r?.attemptsCounted ?? '-', blocked].join('|');
      if (this.reconcileSeen.get(a.id) === seen) continue;
      this.reconcileSeen.set(a.id, seen);
      a.roundId = b.roundId;
      if (this.queueUpdate(a.id)) queued += 1;
    }
    return { status: 'ok', scanned, linked: 0, queued };
  }

  reconcileSeen = new Map<string, string>();

  /** 0210 backstop: a failure at least an hour old gets its update job again. */
  async requeueFailedUpdates(now: string, limit: number): Promise<RequeueAnswer> {
    this.hit('requeueFailedUpdates');
    const nowMs = Date.parse(now);
    let scanned = 0;
    let queued = 0;
    for (const a of this.assessments.values()) {
      if (scanned >= limit) break;
      if ((a.channel !== 'book' && a.channel !== 'phone') || a.ashbyFailedAtMs == null || a.ashbyFailedAtMs > nowMs - 3600_000) continue;
      if (!LIVE_STATE.has(a.state) && (a.updatedAtMs ?? a.createdAtMs) < nowMs - 48 * 3600_000) continue;
      scanned += 1;
      if (this.queueUpdate(a.id)) queued += 1;
    }
    return { status: 'ok', scanned, queued };
  }

  /** One `ashby-partner-update` job per assessment while one is waiting (the dedup key). */
  queueUpdate(assessmentId: string): boolean {
    const dedup = `ashby-partner:update:${assessmentId}`;
    if (this.jobs.some((j) => j.dedup === dedup)) return false;
    this.jobs.push({ name: 'ashby-partner-update', payload: { kind: 'update', assessment_id: assessmentId }, dedup });
    return true;
  }

  /** Takes every waiting update job (a test drains them through the handler). */
  takeUpdateJobs(): FakeJob[] {
    const taken = this.jobs.filter((j) => j.name === 'ashby-partner-update');
    this.jobs = this.jobs.filter((j) => j.name !== 'ashby-partner-update');
    return taken;
  }
}

function strip(t: PartnerTypeRow & { connectionId: string }): PartnerTypeRow {
  return {
    id: t.id, name: t.name, description: t.description, product: t.product, active: t.active,
    ...(t.callNow === undefined ? {} : { callNow: t.callNow }),
  };
}
