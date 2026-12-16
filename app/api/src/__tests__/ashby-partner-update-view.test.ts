/**
 * M042 part B, S6: what Ashby is told (integrations/ashby-partner/view.ts), as a table over every row
 * of design 5.1, for both origins (home and partner), plus: the digest ignores the timestamp and key
 * order and changes with anything shown; a result while a decision block is set is withheld, and its
 * release sends the result; every body validates against Ashby's AssessmentUpdateRequest (the contract
 * fixture) and its two conditional rules; no body carries a name, an address, a phone number, a token
 * or a link other than the report link; the words say "mock call", never "role-play". Invented data.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { PartnerAssessmentView } from '../integrations/ashby-partner/store.js';
import {
  ASHBY_VIEW_WORDS,
  ashbyUpdateRequest,
  ashbyViewDigest,
  canonicalJson,
  computeAshbyView,
  hikuReportLink,
  type AshbyUpdateBody,
  type AshbyView,
} from '../integrations/ashby-partner/view.js';
import { validateSchema, type Schema } from './support/json-schema-lite.js';

const contract = JSON.parse(
  readFileSync(new URL('../integrations/ashby-partner/contract/ashby-assessment-partner.json', import.meta.url), 'utf8'),
) as Record<string, any>;
const UPDATE_REQUEST: Schema = { $ref: '#/components/AssessmentUpdateRequest' };

const ASSESS = '6d000000-0000-4000-8000-0000000000a1';
const CONN = '6d000000-0000-4000-8000-000000000001';
const CAND = '6d000000-0000-4000-8000-0000000000c1';
const ROUND = '6d000000-0000-4000-8000-0000000000d1';
const SCORED = '6d000000-0000-4000-8000-0000000000e1';
const BOOKING = '6d000000-0000-4000-8000-0000000000f1';
const ORIGIN = 'https://hiku.example.com';
const T = '2026-12-09T06:00:00.000Z';
const EXPIRES = '2026-12-16T06:00:00.000Z';
const START = '2026-12-10T09:30:00.000Z';

type Over = {
  assessment?: Partial<PartnerAssessmentView['assessment']>;
  connection?: Partial<PartnerAssessmentView['connection']>;
  mail?: PartnerAssessmentView['mail'];
  booking?: PartnerAssessmentView['booking'];
  round?: PartnerAssessmentView['round'];
  verdict?: Record<string, unknown> | null;
  decisionUseBlockedAt?: string | null;
};

function view(origin: 'partner' | 'home_link', o: Over = {}): PartnerAssessmentView {
  return {
    assessment: {
      id: ASSESS, state: 'active', cancelCode: null, product: 'r1', channel: 'book', origin, candidateId: CAND,
      inviteGeneration: 1, inviteExpiresAt: EXPIRES, interviewRoundId: null, bookingId: null, ashbyViewCode: null,
      ashbyViewDigest: null, ashbySentAt: null, ashbyFailedAt: null, createdAt: T, updatedAt: T, inviteMailBy: 'hiku',
      ...(o.assessment ?? {}),
    },
    connection: {
      id: CONN, status: 'sandbox', isHome: origin === 'home_link', ashbyKeySource: 'stored', ashbyKeyStatus: 'ok',
      updatesPaused: false, inviteMailBy: 'hiku', ...(o.connection ?? {}),
    },
    mail: o.mail === undefined ? null : o.mail,
    booking: o.booking === undefined ? null : o.booking,
    round: o.round === undefined ? null : o.round,
    verdict: o.verdict === undefined ? null : o.verdict,
    decisionUseBlockedAt: o.decisionUseBlockedAt === undefined ? null : o.decisionUseBlockedAt,
  };
}

const sent = { seq: 1, purpose: 'invite', status: 'sent', failureCode: null, deliveryEvent: null, sentAt: '2026-12-09T06:05:00.000Z' };
const booking = (status: string, reason = 'eligible', startAt = START) => ({ id: BOOKING, status, reason, startAt, endAt: START });
const round = (status: string, attemptsCounted = 0, assessmentId: string | null = null) =>
  ({ id: ROUND, status, attemptsCounted, attemptsAllowed: 2, assessmentId, expiresAt: EXPIRES });
const verdict = (rec: string, overall: number, extra: Record<string, unknown> = {}) => ({
  id: SCORED, recommendation: rec, overall_score: overall, r1_outcome: 'scored', r1_scored_recommendation: rec,
  r1_valid: true, r1_gate_failures: [], r1_runs_agree: true, r1_qualifying_turns: 9, ...extra,
});

function compute(v: PartnerAssessmentView, alwaysActs = true): AshbyView {
  return computeAshbyView({ view: v, alwaysActs, webOrigin: `${ORIGIN},https://other.example.com` });
}

function statusOf(b: AshbyUpdateBody | null): unknown {
  return b?.assessment_status?.value ?? null;
}

function meta(b: AshbyUpdateBody | null): Record<string, unknown> {
  return Object.fromEntries((b?.metadata ?? []).map((m) => [m.identifier, m.value]));
}

describe.each(['partner', 'home_link'] as const)('the view table (%s origin)', (origin) => {
  const bookBy = origin === 'partner' ? { book_by: Date.parse(EXPIRES) } : {};

  it('invited: nothing has happened yet (no mail row, or a mail still pending or sending)', () => {
    for (const mail of [null, { ...sent, status: 'pending', sentAt: null }, { ...sent, status: 'sending', sentAt: null }]) {
      const r = compute(view(origin, { mail }));
      expect(r.code).toBe('invited');
      expect(statusOf(r.body)).toBe('Invited');
      expect(r.complete).toBe(false);
    }
  });

  it('invite_emailed: the time it was sent, and the deadline for a partner invitation only', () => {
    const r = compute(view(origin, { mail: sent }));
    expect(r.code).toBe('invite_emailed');
    expect(statusOf(r.body)).toBe('Invitation emailed');
    expect(meta(r.body)).toEqual({ invite_sent_at: Date.parse(sent.sentAt), ...bookBy });
  });

  it('invite_failed: failed, suppressed, bounced, complained (with the recruiter help text)', () => {
    for (const mail of [
      { ...sent, status: 'failed', failureCode: 'invalid_recipient', sentAt: null },
      { ...sent, status: 'suppressed', sentAt: null },
      { ...sent, deliveryEvent: 'bounced' },
      { ...sent, deliveryEvent: 'complained' },
    ]) {
      const r = compute(view(origin, { mail }));
      expect(r.code).toBe('invite_failed');
      expect(r.body?.assessment_status).toEqual({
        identifier: 'status', label: 'Status', type: 'string', value: ASHBY_VIEW_WORDS.inviteFailed, description: ASHBY_VIEW_WORDS.inviteFailedHelp,
      });
    }
    expect(compute(view(origin, { mail: { ...sent, deliveryEvent: 'delivered' } })).code).toBe('invite_emailed');
  });

  it('booked: every live booking status, with the interview time; a moved booking sends the new time', () => {
    for (const s of ['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call']) {
      const r = compute(view(origin, { mail: sent, booking: booking(s, s === 'blocked' ? 'capacity_exhausted' : 'eligible'), round: round('invited') }));
      expect(r.code).toBe('booked');
      expect(statusOf(r.body)).toBe('Interview booked');
      expect(meta(r.body)).toEqual({ interview_at: Date.parse(START) });
    }
    const first = compute(view(origin, { mail: sent, booking: booking('pending'), round: round('invited') }));
    const moved = compute(view(origin, { mail: sent, booking: booking('pending', 'eligible', '2026-12-11T04:00:00.000Z'), round: round('invited') }));
    expect(meta(moved.body)).toEqual({ interview_at: Date.parse('2026-12-11T04:00:00.000Z') });
    expect(ashbyViewDigest(moved.body!)).not.toBe(ashbyViewDigest(first.body!));
  });

  it('booking_cancelled: the candidate cancelled; the deadline is shown for a partner invitation', () => {
    const r = compute(view(origin, { mail: sent, booking: booking('cancelled', 'cancelled'), round: round('cancelled') }));
    expect(r.code).toBe('booking_cancelled');
    expect(statusOf(r.body)).toBe('Booking cancelled by the candidate');
    expect(meta(r.body)).toEqual(bookBy);
  });

  it('missed: the booking failed, was drained or was cancelled by HIKU, or the round expired, before an attempt', () => {
    for (const [b, r] of [
      [booking('failed', 'no_show'), round('invited')],
      [booking('failed', 'round_expired'), round('expired')],
      [booking('drained', 'flag_off'), round('invited')],
      [booking('cancelled', 'dex_absent'), round('invited')],
      [booking('unmatched_application', 'application_unknown'), round('expired')],
    ] as const) {
      const out = compute(view(origin, { mail: sent, booking: b, round: r }));
      expect(out.code, `${b.status}/${r.status}`).toBe('missed');
      expect(statusOf(out.body)).toBe('Interview did not take place');
      expect(meta(out.body)).toEqual(bookBy);
    }
  });

  it('started: the round is running, finished without a score yet, or an attempt counted', () => {
    for (const [b, r] of [
      [booking('in_call'), round('in_progress')],
      [booking('completed', 'attempt_settled'), round('completed')],
      [booking('failed', 'bot_fatal'), round('invited', 1)],
      [booking('completed', 'attempt_settled'), round('invited')],
    ] as const) {
      const out = compute(view(origin, { mail: sent, booking: b, round: r }));
      expect(out.code).toBe('started');
      expect(out.body).toEqual({ assessment_id: ASSESS, assessment_status: { identifier: 'status', label: 'Status', type: 'string', value: 'Started' } });
    }
  });

  it('result: Completed, the overall as a numeric score, the report link, the words, and the checks when warned', () => {
    const base = { mail: sent, booking: booking('completed', 'attempt_settled'), round: round('completed', 1, SCORED) };
    const r = compute(view(origin, { ...base, verdict: verdict('advance', 72.345) }));
    expect(r.code).toBe('result');
    expect(r.complete).toBe(true);
    expect(r.body).toEqual({
      assessment_id: ASSESS,
      assessment_status: { identifier: 'status', label: 'Status', type: 'string', value: 'Completed' },
      assessment_result: { identifier: 'hiku_score', label: 'HIKU score', type: 'numeric_score', value: 72.3 },
      assessment_profile_url: { identifier: 'hiku_report', label: 'Open in HIKU', type: 'url', value: `${ORIGIN}/interviews/${ROUND}` },
      metadata: [{ identifier: 'hiku_recommendation', label: 'HIKU recommendation', type: 'string', value: 'Select' }],
    });
    expect(meta(compute(view(origin, { ...base, verdict: verdict('hold', 50) })).body)).toEqual({ hiku_recommendation: 'Borderline' });
    expect(meta(compute(view(origin, { ...base, verdict: verdict('reject', 20) })).body)).toEqual({ hiku_recommendation: 'Reject' });
    const warned = compute(view(origin, { ...base, verdict: verdict('advance', 70, { r1_runs_agree: false }) }));
    expect(meta(warned.body)).toEqual({ hiku_recommendation: 'Select', hiku_checks: 'Checks to review' });
  });

  it('not_scored: too little of the mock call, or no verdict at all; Completed with a link and no number', () => {
    const base = { mail: sent, booking: booking('completed', 'attempt_settled'), round: round('completed', 1, SCORED) };
    const short = compute(view(origin, { ...base, verdict: { id: SCORED, recommendation: null, overall_score: null, r1_outcome: 'too_little_roleplay', r1_qualifying_turns: 2 } }));
    expect(short.code).toBe('not_scored');
    expect(short.complete).toBe(true);
    expect(short.body?.assessment_result).toEqual({ identifier: 'hiku_score', label: 'HIKU score', type: 'string', value: 'Not scored: too little of the mock call' });
    expect(short.body?.assessment_profile_url?.value).toBe(`${ORIGIN}/interviews/${ROUND}`);
    expect(statusOf(short.body)).toBe('Completed');
    const none = compute(view(origin, { ...base, verdict: { id: SCORED, recommendation: null, overall_score: null, r1_outcome: 'failed' } }));
    expect(none.code).toBe('not_scored');
    expect(none.body?.assessment_result?.value).toBe('Not scored');
    // The switch off: a withheld (human review) verdict reads as not scored, as on the staff pages.
    const human = compute(view(origin, { ...base, verdict: verdict('human_review', 60) }), false);
    expect(human.code).toBe('not_scored');
  });

  it('withheld: a result while the decision use is blocked; the release sends the result', () => {
    const base = { mail: sent, booking: booking('completed', 'attempt_settled'), round: round('completed', 1, SCORED), verdict: verdict('advance', 80) };
    const held = compute(view(origin, { ...base, decisionUseBlockedAt: T }));
    expect(held.code).toBe('withheld');
    expect(held.complete).toBe(false);
    expect(held.body).toEqual({ assessment_id: ASSESS, assessment_status: { identifier: 'status', label: 'Status', type: 'string', value: 'Result under review' } });
    const released = compute(view(origin, base));
    expect(released.code).toBe('result');
    expect(ashbyViewDigest(released.body!)).not.toBe(ashbyViewDigest(held.body!));
    // A block before any result changes nothing visible.
    expect(compute(view(origin, { mail: sent, decisionUseBlockedAt: T })).code).toBe('invite_emailed');
  });

  it('expired, cancelled_here and cancelled_in_ashby', () => {
    const closed = (cancelCode: string, state = 'cancelled') => compute(view(origin, { assessment: { state, cancelCode }, mail: sent }));
    expect(closed('invite_expired').body?.cancelled_reason).toEqual({ identifier: 'cancelled_reason', label: 'Cancelled', type: 'string', value: 'Invitation expired before the candidate booked' });
    expect(closed('invite_expired').code).toBe('expired');
    expect(closed('round_expired').code).toBe('expired');
    expect(closed('round_expired').body?.cancelled_reason?.value).toBe(ASHBY_VIEW_WORDS.expiredAfterBooking);
    for (const code of ['round_cancelled', 'round_missing']) {
      expect(closed(code).code).toBe('cancelled_here');
      expect(closed(code).body?.cancelled_reason?.value).toBe('Cancelled in HIKU');
      expect(closed(code).body?.assessment_status).toBeUndefined();
    }
    expect(closed('cancelled_in_ashby')).toEqual({ code: 'cancelled_in_ashby', body: null, complete: false });
  });
});

describe('view edges', () => {
  it('a part A browser row, another product or a malformed id sends nothing', () => {
    expect(compute(view('partner', { assessment: { channel: 'browser' } })).code).toBe('unsupported');
    expect(compute(view('partner', { assessment: { product: 'other' } })).code).toBe('unsupported');
    expect(compute(view('partner', { assessment: { id: 'not-a-uuid' } })).body).toBeNull();
  });

  it('a result needs a usable WEB_ORIGIN for its report link, else nothing is sent', () => {
    const v = view('partner', { round: round('completed', 1, SCORED), verdict: verdict('advance', 70) });
    for (const bad of ['', 'javascript:alert(1)', 'http://evil.example.com', 'https://hiku.example.com/path']) {
      expect(computeAshbyView({ view: v, alwaysActs: true, webOrigin: bad }).code).toBe('report_link_unavailable');
    }
    expect(hikuReportLink('http://localhost:5173', ROUND)).toBe(`http://localhost:5173/interviews/${ROUND}`);
    expect(hikuReportLink(ORIGIN, '../x')).toBeNull();
  });

  it('a result attached but its row unreadable reads as started, never as a guess', () => {
    expect(compute(view('partner', { round: round('completed', 1, SCORED), verdict: null })).code).toBe('started');
  });
});

describe('the digest', () => {
  const body = compute(view('partner', { mail: sent })).body!;

  it('ignores the timestamp and the key order', () => {
    expect(ashbyViewDigest(ashbyUpdateRequest(body, 1))).toBe(ashbyViewDigest(body));
    expect(ashbyViewDigest(ashbyUpdateRequest(body, 2))).toBe(ashbyViewDigest(body));
    const reordered = Object.fromEntries(Object.entries(body).reverse()) as unknown as AshbyUpdateBody;
    expect(ashbyViewDigest(reordered)).toBe(ashbyViewDigest(body));
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
    expect(ashbyViewDigest(body)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('changes with anything Ashby would show', () => {
    const later = compute(view('partner', { mail: { ...sent, sentAt: '2026-12-09T07:00:00.000Z' } })).body!;
    expect(ashbyViewDigest(later)).not.toBe(ashbyViewDigest(body));
  });

  it('is stable across calls (a state-based view)', () => {
    expect(ashbyViewDigest(compute(view('partner', { mail: sent })).body!)).toBe(ashbyViewDigest(body));
  });
});

/** Every body the view can produce, for both origins. */
function everyBody(): AshbyUpdateBody[] {
  const out: AshbyUpdateBody[] = [];
  for (const origin of ['partner', 'home_link'] as const) {
    const cases: Over[] = [
      {}, { mail: sent }, { mail: { ...sent, status: 'failed', sentAt: null } },
      { mail: sent, booking: booking('pending'), round: round('invited') },
      { mail: sent, booking: booking('cancelled', 'cancelled'), round: round('cancelled') },
      { mail: sent, booking: booking('failed', 'no_show'), round: round('invited') },
      { mail: sent, booking: booking('in_call'), round: round('in_progress') },
      { round: round('completed', 1, SCORED), verdict: verdict('advance', 66.66, { r1_valid: false }) },
      { round: round('completed', 1, SCORED), verdict: { id: SCORED, r1_outcome: 'too_little_roleplay' } },
      { round: round('completed', 1, SCORED), verdict: verdict('advance', 70), decisionUseBlockedAt: T },
      { assessment: { state: 'cancelled', cancelCode: 'invite_expired' } },
      { assessment: { state: 'cancelled', cancelCode: 'round_cancelled' } },
    ];
    for (const c of cases) {
      const r = compute(view(origin, c));
      if (r.body) out.push(r.body);
    }
  }
  return out;
}

describe("every body against Ashby's AssessmentUpdateRequest (contract fixture)", () => {
  it('the fixture records assessment.update as read today', () => {
    expect(contract.source['assessment.update']).toBe('https://developers.ashbyhq.com/reference/assessmentupdate');
    expect(contract.operations['assessment.update'].permission).toBe('candidatesWrite');
    expect(validateSchema(contract, UPDATE_REQUEST, contract.operations['assessment.update'].example)).toEqual([]);
    expect(validateSchema(contract, UPDATE_REQUEST, { assessment_id: ASSESS })).toEqual(['$.timestamp: required']);
    expect(validateSchema(contract, UPDATE_REQUEST, { assessment_id: ASSESS, timestamp: 1, assessment_status: { identifier: 's', label: 'S', type: 'text', value: 'x' } }))
      .toEqual(['$.assessment_status.type: not in enum']);
  });

  it('every body plus a timestamp is valid, follows the two conditional rules, and never sets isInternal', () => {
    const bodies = everyBody();
    expect(bodies.length).toBe(24);
    for (const b of bodies) {
      const req = ashbyUpdateRequest(b, Date.parse(T));
      expect(validateSchema(contract, UPDATE_REQUEST, req), JSON.stringify(b)).toEqual([]);
      // assessment_status is required unless cancelled_reason is set.
      expect(req.assessment_status !== undefined || req.cancelled_reason !== undefined).toBe(true);
      // assessment_profile_url (type url) is required with assessment_result.
      if (req.assessment_result) expect(req.assessment_profile_url?.type).toBe('url');
      // metadata identifiers are unique.
      const ids = (req.metadata ?? []).map((m) => m.identifier);
      expect(new Set(ids).size).toBe(ids.length);
      expect(JSON.stringify(req)).not.toContain('isInternal');
      expect(Number.isInteger(req.timestamp)).toBe(true);
    }
  });

  it('no body carries personal data, a token or a link other than the report link; no role-play wording', () => {
    for (const b of everyBody()) {
      const text = JSON.stringify(b);
      expect(text).not.toMatch(/@/);
      const strings: string[] = [];
      JSON.stringify(b, (_k, v: unknown) => { if (typeof v === 'string') strings.push(v); return v; });
      for (const s of strings) expect(s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '')).not.toMatch(/\+?\d[\d -]{8,}\d/);
      expect(text).not.toMatch(/#i=|\/book|meet\.google|manage/);
      expect(text).not.toMatch(/role-?play/i);
      expect(text).not.toContain(CAND);
      expect(text).not.toContain(BOOKING);
      for (const url of text.match(/https?:\/\/[^"]+/g) ?? []) expect(url).toBe(`${ORIGIN}/interviews/${ROUND}`);
    }
  });
});
