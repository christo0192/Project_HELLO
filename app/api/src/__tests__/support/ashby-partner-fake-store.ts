/**
 * An in-memory PartnerStore for the Ashby partner API tests.
 *
 * It models what the route layer relies on: keys and connections, types, the
 * request log, and `partner_start_r1_assessment` (0165) with its checks in the
 * SQL order (connection live, type, custom-integration link, replay/409, daily
 * cap per IST day, live cap, R1 switch, India attestation, then r1_send_round), and
 * guard 4's settling of a row whose round already finished. The SQL
 * itself is executed only by app/supabase/tests/ashby_partner_assert.sql in CI.
 *
 * `r1SendRound` stands in for the existing r1_send_round: return its status. A
 * refusal leaves no candidate and no assessment behind, as the SQL's
 * sub-transaction does. Every stored candidate row is kept so tests can prove no
 * plaintext token was written.
 *
 * `calls` counts every method call, so a dark test can prove zero database work.
 * Invented data only.
 */

import { randomUUID } from 'node:crypto';
import type {
  PartnerAssessmentRow,
  PartnerAuthRecord,
  PartnerRequestLogEntry,
  PartnerRoundRow,
  PartnerStore,
  PartnerTypeRow,
  StartR1Args,
} from '../../integrations/ashby-partner/store.js';

export interface FakeConnection {
  id: string;
  status: string;
  products: string[];
  dailyStartCap: number;
  maxLive?: number;
  indiaAttested: boolean;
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
  digest: string;
  state: string;
  cancelCode: string | null;
  candidateId: string;
  roundId: string | null;
  createdAtMs: number;
}

export interface FakeRound {
  id: string;
  status: string;
  version: number;
  linkTokenDigest: string;
}

export interface FakeCandidate {
  id: string;
  name: string;
  email: string;
  atsSource: string;
  atsExternalId: string;
  status: string;
}

const IST_OFFSET_MS = 330 * 60_000;

function istDayStartMs(nowMs: number): number {
  const local = nowMs + IST_OFFSET_MS;
  return local - (local % 86_400_000) - IST_OFFSET_MS;
}

export class FakePartnerStore implements PartnerStore {
  calls: string[] = [];
  connections = new Map<string, FakeConnection>();
  keys = new Map<string, FakeKey>();
  types = new Map<string, PartnerTypeRow & { connectionId: string }>();
  assessments = new Map<string, FakeAssessment>();
  rounds = new Map<string, FakeRound>();
  candidates = new Map<string, FakeCandidate>();
  /** Ashby application ids the custom integration already owns (ashby_application_links). */
  customLinks = new Set<string>();
  logs: PartnerRequestLogEntry[] = [];
  startArgs: StartR1Args[] = [];
  touches: string[] = [];
  /** What the existing r1_send_round answers. */
  r1SendRound: () => string = () => 'ok';
  /** Next answers of r1_transition_round(cancel); default: cancel the round. */
  cancelAnswers: string[] = [];
  /** Make a method throw (a database failure). */
  failing = new Set<string>();

  private hit(name: string): void {
    this.calls.push(name);
    if (this.failing.has(name)) throw new Error('fake_db_down');
  }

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
      connection: { id: conn.id, status: conn.status, products: [...conn.products] },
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

  async startR1(a: StartR1Args): Promise<Record<string, unknown>> {
    this.hit('startR1');
    this.startArgs.push(a);
    const nowMs = Date.parse(a.now);
    const conn = this.connections.get(a.connectionId);
    if (!conn || !['sandbox', 'active'].includes(conn.status)) return { status: 'connection_inactive' };
    const type = this.types.get(a.assessmentTypeId);
    if (!type || type.connectionId !== a.connectionId || !type.active || type.product !== 'r1' || !conn.products.includes('r1')) {
      return { status: 'type_unavailable' };
    }
    if (this.customLinks.has(a.applicationId)) return { status: 'custom_integration_owns' };
    const live = [...this.assessments.values()].find((x) =>
      x.connectionId === a.connectionId && x.applicationId === a.applicationId && x.typeId === a.assessmentTypeId
      && ['starting', 'active'].includes(x.state));
    if (live) {
      const roundStatus = live.roundId ? this.rounds.get(live.roundId)?.status : undefined;
      if (roundStatus === 'completed' || roundStatus === 'expired' || roundStatus === 'cancelled') {
        live.state = roundStatus === 'completed' ? 'completed' : 'cancelled';
        live.cancelCode = roundStatus === 'completed' ? null : roundStatus === 'expired' ? 'round_expired' : 'round_cancelled';
      } else {
        if (live.digest === a.requestDigest && live.createdAtMs > nowMs - 10 * 60_000) {
          return { status: 'replay', assessment_id: live.id };
        }
        return { status: 'already_assessing' };
      }
    }
    const dayStart = istDayStartMs(nowMs);
    const today = [...this.assessments.values()].filter((x) => x.connectionId === a.connectionId && x.createdAtMs >= dayStart).length;
    if (today >= conn.dailyStartCap) return { status: 'daily_cap_reached' };
    const liveCount = [...this.assessments.values()].filter((x) => x.connectionId === a.connectionId
      && ['starting', 'active'].includes(x.state)
      && (!x.roundId || ['invited', 'in_progress'].includes(this.rounds.get(x.roundId)?.status ?? ''))).length;
    if (liveCount >= (conn.maxLive ?? 5)) return { status: 'live_cap_reached' };
    if (!a.r1Enabled) return { status: 'r1_unavailable' };
    if (!conn.indiaAttested) return { status: 'india_not_attested' };
    const code = this.r1SendRound();
    if (code !== 'ok') return { status: code };
    const candidateId = randomUUID();
    this.candidates.set(candidateId, {
      id: candidateId,
      name: a.candidateName,
      email: a.candidateEmail,
      atsSource: 'ashby_partner',
      atsExternalId: a.candidateExternalId,
      status: 'new',
    });
    const roundId = randomUUID();
    this.rounds.set(roundId, { id: roundId, status: 'invited', version: 1, linkTokenDigest: a.linkTokenDigest });
    const id = randomUUID();
    this.assessments.set(id, {
      id,
      connectionId: a.connectionId,
      typeId: a.assessmentTypeId,
      applicationId: a.applicationId,
      digest: a.requestDigest,
      state: 'active',
      cancelCode: null,
      candidateId,
      roundId,
      createdAtMs: nowMs,
    });
    return { status: 'ok', assessment_id: id, candidate_id: candidateId, interview_round_id: roundId, expires_at: a.expiresAt };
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
    if (!x || x.connectionId !== connectionId || !['starting', 'active'].includes(x.state)) return false;
    x.state = state;
    x.cancelCode = cancelCode;
    return true;
  }

  async logRequest(entry: PartnerRequestLogEntry): Promise<void> {
    this.hit('logRequest');
    this.logs.push(entry);
  }
}

function strip(t: PartnerTypeRow & { connectionId: string }): PartnerTypeRow {
  return { id: t.id, name: t.name, description: t.description, product: t.product, active: t.active };
}
