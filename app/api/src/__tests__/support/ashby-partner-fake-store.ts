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
  PartnerAssessmentRow,
  PartnerAuthRecord,
  PartnerRequestLogEntry,
  PartnerRoundRow,
  PartnerRouteStore,
  PartnerTypeRow,
  StartInvitationAnswer,
  StartR1InvitationArgs,
} from '../../integrations/ashby-partner/store.js';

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
  channel: 'book' | 'browser';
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
      connection: { id: conn.id, status: conn.status, products: [...conn.products], inviteMailBy: conn.inviteMailBy ?? 'hiku' },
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
    return { id: x.id, state: x.state, product: 'r1', interviewRoundId: x.roundId };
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

    // 5
    const dayStart = istDayStartMs(nowMs);
    const today = [...this.assessments.values()].filter((x) => x.connectionId === a.connectionId && x.createdAtMs >= dayStart).length;
    if (today >= conn.dailyStartCap) return { status: 'daily_cap_reached' };
    const open = [...this.assessments.values()].filter((x) => x.connectionId === a.connectionId
      && LIVE_STATE.has(x.state) && this.closedCode(x, nowMs) === null).length;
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
      if (a.channel !== 'book' || a.ashbyFailedAtMs == null || a.ashbyFailedAtMs > nowMs - 3600_000) continue;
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
  return { id: t.id, name: t.name, description: t.description, product: t.product, active: t.active };
}
