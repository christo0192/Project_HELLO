/**
 * Christy's phone screening in the Ashby partner API (migration 0213): what Ashby is told for a phone
 * assessment (integrations/ashby-partner/view-phone.ts), one test per row of the design's view table,
 * first match. Every body validates against Ashby's AssessmentUpdateRequest (the contract fixture) and
 * its conditional rules, and carries no name, address, phone number, transcript or link other than the
 * candidate's HIKU page. The R1 table never sees a phone row and the phone table never sees an R1 row.
 * Invented data only.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { PartnerAssessmentView, PhoneFactsRead } from '../integrations/ashby-partner/store.js';
import {
  ashbyUpdateRequest,
  ashbyViewDigest,
  computeAshbyView,
  hikuReportLink,
  type AshbyUpdateBody,
  type AshbyView,
} from '../integrations/ashby-partner/view.js';
import {
  PHONE_BLOCK_SENTENCES,
  PHONE_VIEW_CODES,
  PHONE_VIEW_WORDS,
  ashbyPhoneStartStatus,
  hikuCandidateLink,
} from '../integrations/ashby-partner/view-phone.js';
import { PHONE_BLOCKS, PHONE_CANCEL_CODES, parsePhoneFacts } from '../integrations/ashby-partner/store.js';
import { validateSchema, type Schema } from './support/json-schema-lite.js';

const contract = JSON.parse(
  readFileSync(new URL('../integrations/ashby-partner/contract/ashby-assessment-partner.json', import.meta.url), 'utf8'),
) as Record<string, any>;
const UPDATE_REQUEST: Schema = { $ref: '#/components/AssessmentUpdateRequest' };
const OVERLAY_VALUE: Schema = { $ref: '#/components/OverlayAssessmentDataValue' };

const ASSESS = '6e000000-0000-4000-8000-0000000000a1';
const CONN = '6e000000-0000-4000-8000-000000000001';
const CAND = '6e000000-0000-4000-8000-0000000000c1';
const ENG = '6e000000-0000-4000-8000-0000000000e1';
const SCORED = '6e000000-0000-4000-8000-0000000000f1';
const ORIGIN = 'https://hiku.example.com';
const T = '2026-12-16T06:00:00.000Z';
const CALL_AT = '2026-12-17T05:30:00+00:00';
const LINK = `${ORIGIN}/candidates/${CAND}`;

type Facts = Record<string, unknown>;

/** The raw `partner_phone_facts` shape (0213), all closed values. */
function facts(o: Facts = {}): Facts {
  return {
    linked: true, late: false, candidate_id: CAND, block: null, engagement: null, calls_made: 0, calls_max: 3,
    call_at: null, result: null, decision_blocked: false, ...o,
  };
}
const eng = (state: string, reason: string | null = null, cycle = 1) => ({ id: ENG, cycle, state, reason });
const result = (recommendation: string | null, overall: number | null, thin = false) =>
  ({ assessment_id: SCORED, recommendation, overall_score: overall, thin });

function read(raw: Facts): PhoneFactsRead {
  // Through the production parser, exactly as the store does; every fixture here must parse.
  const parsed = parsePhoneFacts(raw);
  expect(parsed.ok, JSON.stringify(raw)).toBe(true);
  return parsed;
}

function view(raw: Facts | PhoneFactsRead | null, a: Partial<PartnerAssessmentView['assessment']> = {}): PartnerAssessmentView {
  const phone = raw === null ? null : 'ok' in raw ? (raw as PhoneFactsRead) : read(raw as Facts);
  return {
    assessment: {
      id: ASSESS, state: 'active', cancelCode: null, product: 'phone', channel: 'phone', origin: 'home_link', candidateId: CAND,
      inviteGeneration: 1, inviteExpiresAt: null, interviewRoundId: null, bookingId: null, ashbyViewCode: null,
      ashbyViewDigest: null, ashbySentAt: null, ashbyFailedAt: null, createdAt: T, updatedAt: T, inviteMailBy: 'ashby', ...a,
    },
    connection: {
      id: CONN, status: 'active', isHome: true, ashbyKeySource: 'home_env', ashbyKeyStatus: 'ok', updatesPaused: false, inviteMailBy: 'ashby',
    },
    mail: null, booking: null, round: null, verdict: null, decisionUseBlockedAt: null, phone,
  };
}

const BODIES: AshbyUpdateBody[] = [];
function compute(v: PartnerAssessmentView, webOrigin = `${ORIGIN},https://other.example.com`): AshbyView {
  const r = computeAshbyView({ view: v, alwaysActs: true, webOrigin });
  if (r.body) BODIES.push(r.body);
  return r;
}
const statusOf = (b: AshbyUpdateBody | null) => b?.assessment_status ?? null;
const meta = (b: AshbyUpdateBody | null) => Object.fromEntries((b?.metadata ?? []).map((m) => [m.identifier, m.value]));
const status = (value: string, description?: string) =>
  ({ identifier: 'status', label: 'Status', type: 'string', value, ...(description === undefined ? {} : { description }) });
const link = { identifier: 'hiku_report', label: 'Open in HIKU', type: 'url', value: LINK };

/** Every row's body validates; a result carries the url; metadata ids are unique. */
function valid(b: AshbyUpdateBody | null): void {
  expect(b).not.toBeNull();
  const req = ashbyUpdateRequest(b!, Date.parse(T));
  expect(validateSchema(contract, UPDATE_REQUEST, req), JSON.stringify(b)).toEqual([]);
  expect(req.assessment_status !== undefined || req.cancelled_reason !== undefined).toBe(true);
  if (req.assessment_result) expect(req.assessment_profile_url?.type).toBe('url');
  const ids = (req.metadata ?? []).map((m) => m.identifier);
  expect(new Set(ids).size).toBe(ids.length);
}

describe('closed assessments (reported even when the phone facts cannot be read)', () => {
  it('cancelled_in_ashby: nothing is sent (Ashby cancelled it)', () => {
    for (const phone of [facts(), { ok: false } as PhoneFactsRead, null]) {
      const r = compute(view(phone, { state: 'cancelled', cancelCode: 'cancelled_in_ashby' }));
      expect(r).toEqual({ code: 'cancelled_in_ashby', body: null, complete: false });
    }
  });

  it('phone_expired: "No screening took place in 30 days"', () => {
    const r = compute(view({ ok: false }, { state: 'cancelled', cancelCode: 'phone_expired' }));
    expect(r.code).toBe('phone_expired');
    expect(r.body).toEqual({
      assessment_id: ASSESS,
      cancelled_reason: { identifier: 'cancelled_reason', label: 'Cancelled', type: 'string', value: 'No screening took place in 30 days' },
    });
    expect(r.complete).toBe(false);
    valid(r.body);
  });

  it('phone_unscored (R-A): "The call was not scored in 7 days. Ask for a re-screen in HIKU."', () => {
    for (const phone of [facts({ engagement: eng('completed') }), { ok: false } as PhoneFactsRead, null]) {
      const r = compute(view(phone, { state: 'cancelled', cancelCode: 'phone_unscored' }));
      expect(r.code).toBe('phone_unscored');
      expect(r.body).toEqual({
        assessment_id: ASSESS,
        cancelled_reason: { identifier: 'cancelled_reason', label: 'Cancelled', type: 'string', value: 'The call was not scored in 7 days. Ask for a re-screen in HIKU.' },
      });
      expect(r.complete).toBe(false);
      valid(r.body);
    }
  });

  it('every phone cancel code has its own words; only cancelled_in_ashby sends nothing', () => {
    const words = PHONE_CANCEL_CODES.map((cancelCode) => compute(view(facts(), { state: 'cancelled', cancelCode })));
    expect(words.map((r) => r.code)).toEqual(['cancelled_in_ashby', 'phone_expired', 'phone_unscored']);
    expect(words.map((r) => r.body?.cancelled_reason?.value ?? null)).toEqual([
      null, 'No screening took place in 30 days', 'The call was not scored in 7 days. Ask for a re-screen in HIKU.',
    ]);
  });

  it('cancelled_here: any other close in HIKU, "Cancelled in HIKU"', () => {
    for (const a of [{ state: 'cancelled', cancelCode: null }, { state: 'cancelled', cancelCode: 'link_closed' }, { state: 'failed', cancelCode: null }]) {
      const r = compute(view(facts(), a));
      expect(r.code).toBe('cancelled_here');
      expect(r.body?.cancelled_reason?.value).toBe('Cancelled in HIKU');
      expect(r.body?.assessment_status).toBeUndefined();
      valid(r.body);
    }
  });
});

describe('a result', () => {
  it('withheld: a result while the candidate\'s decision use is blocked, "Result under review" (no score, not complete)', () => {
    const r = compute(view(facts({ result: result('advance', 72), decision_blocked: true, engagement: eng('completed') })));
    expect(r.code).toBe('withheld');
    expect(r.body).toEqual({ assessment_id: ASSESS, assessment_status: status('Result under review') });
    expect(r.complete).toBe(false);
    valid(r.body);
  });

  it('result: Completed, the score, the HIKU recommendation and the "Open in HIKU" link (complete)', () => {
    const words: Record<string, string> = { advance: 'Select', hold: 'Borderline', reject: 'Reject' };
    for (const [rec, word] of Object.entries(words)) {
      const r = compute(view(facts({ result: result(rec, 72.36), engagement: eng('completed') })));
      expect(r.code).toBe('result');
      expect(r.complete).toBe(true);
      expect(r.body).toEqual({
        assessment_id: ASSESS,
        assessment_status: status('Completed'),
        assessment_result: { identifier: 'hiku_score', label: 'HIKU score', type: 'numeric_score', value: 72.4 },
        assessment_profile_url: link,
        metadata: [{ identifier: 'hiku_recommendation', label: 'HIKU recommendation', type: 'string', value: word }],
      });
      valid(r.body);
    }
  });

  it('result, thin: a "Checks" line "Short call: limited evidence"', () => {
    const r = compute(view(facts({ result: result('hold', 55, true), engagement: eng('completed') })));
    expect(r.code).toBe('result');
    expect(meta(r.body)).toEqual({ hiku_recommendation: 'Borderline', hiku_checks: 'Short call: limited evidence' });
    valid(r.body);
  });

  it('a result with no usable WEB_ORIGIN or candidate sends nothing (report_link_unavailable)', () => {
    for (const [origin, cand] of [['', CAND], ['ftp://x', CAND], [ORIGIN, null]] as const) {
      const r = compute(view(facts({ result: result('advance', 70), candidate_id: cand }), { candidateId: cand }), origin);
      expect(r).toEqual({ code: 'report_link_unavailable', body: null, complete: false });
    }
  });

  it('not_scored: a result without a verdict or a score, Completed / "Not scored" with the link (complete)', () => {
    for (const res of [result(null, 60), result('advance', null), result(null, null)]) {
      const r = compute(view(facts({ result: res, engagement: eng('completed') })));
      expect(r.code).toBe('not_scored');
      expect(r.complete).toBe(true);
      expect(r.body).toEqual({
        assessment_id: ASSESS,
        assessment_status: status('Completed'),
        assessment_result: { identifier: 'hiku_score', label: 'HIKU score', type: 'string', value: 'Not scored' },
        assessment_profile_url: link,
      });
      valid(r.body);
    }
  });

  it('a result wins over any engagement state or block (a re-screen in progress never hides it)', () => {
    for (const e of [eng('dialing', null, 2), eng('cancelled', 'cancelled_in_ashby', 2), eng('scheduled', null, 2)]) {
      expect(compute(view(facts({ result: result('advance', 70), engagement: e, block: 'stage_conflict' }))).code).toBe('result');
    }
  });
});

describe('not imported yet', () => {
  it('phone_waiting: within 30 minutes of the start, "Waiting for Christy"', () => {
    const r = compute(view(facts({ linked: false, candidate_id: null }), { candidateId: null }));
    expect(r.code).toBe('phone_waiting');
    expect(r.body).toEqual({ assessment_id: ASSESS, assessment_status: status('Waiting for Christy') });
    expect(r.complete).toBe(false);
    valid(r.body);
  });

  it('phone_not_received: 30 minutes on, "Not received by HIKU yet" with what to check', () => {
    const r = compute(view(facts({ linked: false, late: true, candidate_id: null }), { candidateId: null }));
    expect(r.code).toBe('phone_not_received');
    expect(r.body).toEqual({
      assessment_id: ASSESS,
      assessment_status: status('Not received by HIKU yet',
        'Christy calls candidates in the Hello Christy stage, and in New Lead when cold calling is on. Check the stage and the job.'),
    });
    expect(r.complete).toBe(false);
    valid(r.body);
  });
});

describe('ended cycles (complete, with the "Open in HIKU" link)', () => {
  const ended = (raw: Facts, code: string, s: Record<string, unknown>, metadata?: unknown[]) => {
    const r = compute(view(raw));
    expect(r.code).toBe(code);
    expect(r.complete).toBe(true);
    expect(r.body).toEqual({
      assessment_id: ASSESS,
      assessment_status: s,
      assessment_profile_url: link,
      ...(metadata ? { metadata } : {}),
    });
    valid(r.body);
    return r;
  };

  it('phone_not_interested: "Candidate is not interested"', () => {
    ended(facts({ engagement: eng('cancelled', 'candidate_not_interested') }), 'phone_not_interested', status('Candidate is not interested'));
  });

  it('phone_not_called (stage conflict): "Not called", moved between New Lead and Hello Christy', () => {
    ended(facts({ engagement: eng('cancelled', 'stage_conflict') }), 'phone_not_called',
      status('Not called', 'The candidate moved between New Lead and Hello Christy.'));
  });

  it('phone_stopped from Ashby: "Calls stopped from Ashby", ask for a re-screen', () => {
    ended(facts({ engagement: eng('cancelled', 'cancelled_in_ashby') }), 'phone_stopped',
      status('Calls stopped from Ashby', 'Ask for a re-screen in HIKU to call again.'));
  });

  it('phone_stopped in HIKU: any other cancelled cycle, "Screening cancelled in HIKU"', () => {
    for (const reason of ['hr_cancelled', 'emergency_stop', 'identity_unconfirmed', null]) {
      ended(facts({ engagement: eng('cancelled', reason) }), 'phone_stopped', status('Screening cancelled in HIKU'));
    }
  });

  it('phone_not_reached: "Not reached" with the calls made, or the hang-up explanation', () => {
    ended(facts({ engagement: eng('abandoned_no_answer', 'no_answer_budget_exhausted'), calls_made: 3 }), 'phone_not_reached',
      status('Not reached'), [{ identifier: 'calls_made', label: 'Calls made', type: 'string', value: '3 of 3' }]);
    ended(facts({ engagement: eng('abandoned_no_answer', 'pre_consent_hangup_limit'), calls_made: 3 }), 'phone_not_reached',
      status('Not reached', 'The candidate hung up before the screening started.'),
      [{ identifier: 'calls_made', label: 'Calls made', type: 'string', value: '3 of 3' }]);
  });

  it('phone_declined: "Candidate declined the AI call"', () => {
    ended(facts({ engagement: eng('opted_out', 'candidate_opt_out') }), 'phone_declined', status('Candidate declined the AI call'));
  });

  it('phone_wrong_number: "Wrong number", correct it and ask for a re-screen', () => {
    ended(facts({ engagement: eng('wrong_number', 'wrong_number') }), 'phone_wrong_number',
      status('Wrong number', 'Correct the number, then ask for a re-screen in HIKU.'));
  });

  it('phone_left_early: failed / screening_abandoned, "Candidate left the call early"', () => {
    ended(facts({ engagement: eng('failed', 'screening_abandoned') }), 'phone_left_early', status('Candidate left the call early'));
  });

  it('phone_failed: any other failure, "Screening could not be completed"', () => {
    for (const reason of ['assessment_aborted', 'consent_gate_failed', null]) {
      ended(facts({ engagement: eng('failed', reason) }), 'phone_failed',
        status('Screening could not be completed', 'Ask for a re-screen in HIKU.'));
    }
  });

  it('an ended row with no candidate id has no link (and still validates)', () => {
    const r = compute(view(facts({ engagement: eng('opted_out'), candidate_id: null }), { candidateId: null }));
    expect(r.code).toBe('phone_declined');
    expect(r.body?.assessment_profile_url).toBeUndefined();
    valid(r.body);
  });
});

describe('open cycles (not complete, no link)', () => {
  const open = (raw: Facts, code: string, s: Record<string, unknown>, metadata?: unknown[]) => {
    const r = compute(view(raw));
    expect(r.code).toBe(code);
    expect(r.complete).toBe(false);
    expect(r.body).toEqual({ assessment_id: ASSESS, assessment_status: s, ...(metadata ? { metadata } : {}) });
    valid(r.body);
  };

  it('phone_not_called while waiting with a stage conflict (not complete until the cycle closes)', () => {
    for (const e of [null, eng('eligible'), eng('awaiting_retry'), eng('scheduled')]) {
      open(facts({ block: 'stage_conflict', engagement: e }), 'phone_not_called',
        status('Not called', 'The candidate moved between New Lead and Hello Christy.'));
    }
  });

  it('phone_scoring: the call finished and no result yet, "Call finished, scoring"', () => {
    open(facts({ engagement: eng('completed') }), 'phone_scoring', status('Call finished, scoring'));
  });

  it('phone_calling: dialing, in a call or reconnecting, "Christy is calling" (a block never hides a live call)', () => {
    for (const s of ['dialing', 'in_call', 'reconnecting']) {
      open(facts({ engagement: eng(s) }), 'phone_calling', status('Christy is calling'));
      open(facts({ engagement: eng(s), block: 'stage_conflict' }), 'phone_calling', status('Christy is calling'));
      open(facts({ engagement: eng(s), block: 'lane_off' }), 'phone_calling', status('Christy is calling'));
    }
  });

  it('phone_not_called for every other block: "Not being called" with one plain sentence per code', () => {
    for (const block of PHONE_BLOCKS.filter((b) => b !== 'stage_conflict')) {
      open(facts({ block, engagement: eng('eligible') }), 'phone_not_called', status('Not being called', PHONE_BLOCK_SENTENCES[block]));
      open(facts({ block, engagement: null }), 'phone_not_called', status('Not being called', PHONE_BLOCK_SENTENCES[block]));
    }
  });

  it('phone_booked: "Call booked" with the call time; a moved call sends again', () => {
    open(facts({ engagement: eng('scheduled'), call_at: CALL_AT }), 'phone_booked', status('Call booked'),
      [{ identifier: 'call_at', label: 'Call time', type: 'numeric_timestamp_milliseconds', value: Date.parse(CALL_AT) }]);
    open(facts({ engagement: eng('scheduled') }), 'phone_booked', status('Call booked'));
    const a = compute(view(facts({ engagement: eng('scheduled'), call_at: CALL_AT })));
    const b = compute(view(facts({ engagement: eng('scheduled'), call_at: '2026-12-18T05:30:00+00:00' })));
    expect(ashbyViewDigest(a.body!)).not.toBe(ashbyViewDigest(b.body!));
  });

  it('phone_retry: waiting after a call, "Christy will call again" and "Calls made 1 of 3"', () => {
    for (const s of ['awaiting_retry', 'eligible']) {
      open(facts({ engagement: eng(s), calls_made: 1 }), 'phone_retry', status('Christy will call again'),
        [{ identifier: 'calls_made', label: 'Calls made', type: 'string', value: '1 of 3' }]);
    }
  });

  it('phone_waiting: linked, no call yet', () => {
    for (const e of [null, eng('pending_prereqs'), eng('eligible'), eng('awaiting_retry')]) {
      open(facts({ engagement: e }), 'phone_waiting', status('Waiting for Christy'));
    }
  });
});

describe('a settled (completed) row is final (R-B)', () => {
  it('what is not final now (a re-screen waiting, calling, booked, scoring; a later hold) sends nothing: phone_settled', () => {
    const settled = { state: 'completed' } as const;
    for (const raw of [
      facts({ engagement: { ...eng('eligible'), cycle: 2 } }),
      facts({ engagement: { ...eng('dialing'), cycle: 2 } }),
      facts({ engagement: { ...eng('scheduled'), cycle: 2 }, call_at: CALL_AT }),
      facts({ engagement: { ...eng('awaiting_retry'), cycle: 2 }, calls_made: 1 }),
      facts({ engagement: eng('completed') }),
      facts({ engagement: eng('eligible'), block: 'stage_conflict' }),
      facts({ engagement: eng('eligible'), block: 'job_paused' }),
      facts({ linked: false, candidate_id: null }),
      facts({ engagement: eng('completed'), result: result('advance', 70), decision_blocked: true }),
    ]) {
      expect(compute(view(raw, settled)), JSON.stringify(raw)).toEqual({ code: 'phone_settled', body: null, complete: false });
    }
    // Unreadable facts on a settled row: settled too (never retried).
    expect(compute(view({ ok: false }, settled))).toEqual({ code: 'phone_settled', body: null, complete: false });
  });

  it('a final answer is still computed for a settled row (the same digest: nothing new to send)', () => {
    const final = facts({ engagement: eng('completed'), result: result('advance', 70) });
    const open = compute(view(final));
    const settled = compute(view(final, { state: 'completed' }));
    expect(settled).toEqual(open);
    expect(settled.complete).toBe(true);
    expect(compute(view(facts({ engagement: eng('opted_out') }), { state: 'completed' })).code).toBe('phone_declined');
  });
});

describe('the edges', () => {
  it('phone facts that do not parse are never guessed at: nothing sent (phone_facts_unreadable)', () => {
    for (const phone of [{ ok: false } as PhoneFactsRead, null]) {
      expect(compute(view(phone))).toEqual({ code: 'phone_facts_unreadable', body: null, complete: false });
    }
  });

  it('the R1 table never sees a phone row, and a phone row needs product AND channel phone', () => {
    expect(compute(view(facts(), { channel: 'book' })).code).toBe('unsupported');
    expect(compute(view(facts(), { product: 'r1', channel: 'phone' })).code).toBe('unsupported');
    expect(compute(view(facts(), { id: 'not-a-uuid' })).code).toBe('unsupported');
  });

  it('only what is shown changes the digest', () => {
    const a = compute(view(facts({ engagement: eng('eligible', 'x') })));
    const b = compute(view(facts({ engagement: { ...eng('eligible', 'y'), id: SCORED } })));
    expect(ashbyViewDigest(a.body!)).toBe(ashbyViewDigest(b.body!));
    const c = compute(view(facts({ engagement: eng('awaiting_retry'), calls_made: 2 })));
    const d = compute(view(facts({ engagement: eng('awaiting_retry'), calls_made: 1 })));
    expect(ashbyViewDigest(c.body!)).not.toBe(ashbyViewDigest(d.body!));
  });

  it('the inline start status is the status the view computes now; closed or unreadable: none', () => {
    expect(ashbyPhoneStartStatus(view(facts({ linked: false, candidate_id: null })))).toEqual(status('Waiting for Christy'));
    expect(ashbyPhoneStartStatus(view(facts({ engagement: eng('dialing') })))).toEqual(status('Christy is calling'));
    expect(ashbyPhoneStartStatus(view(facts({ block: 'job_paused' })))).toEqual(status('Not being called', PHONE_BLOCK_SENTENCES.job_paused));
    expect(ashbyPhoneStartStatus(view({ ok: false }))).toBeNull();
    expect(ashbyPhoneStartStatus(view(facts(), { state: 'cancelled', cancelCode: 'cancelled_in_ashby' }))).toBeNull();
    for (const s of [status('Waiting for Christy'), status('Not being called', PHONE_BLOCK_SENTENCES.no_phone)]) {
      expect(validateSchema(contract, OVERLAY_VALUE, s)).toEqual([]);
    }
  });

  it('the candidate link follows the same origin rule as the R1 report link', () => {
    for (const origin of [ORIGIN, `${ORIGIN},https://b.example.com`, 'http://localhost:5173', 'http://evil.example.com',
      'https://hiku.example.com/path', 'javascript:alert(1)', '', 'https://user@hiku.example.com']) {
      expect(hikuCandidateLink(origin, CAND) === null, origin).toBe(hikuReportLink(origin, SCORED) === null);
    }
    expect(hikuCandidateLink(ORIGIN, CAND.toUpperCase())).toBe(LINK);
    expect(hikuCandidateLink(ORIGIN, 'not-a-uuid')).toBeNull();
    expect(hikuCandidateLink(ORIGIN, null)).toBeNull();
  });

  it('every view code fits the 0210 column rule', () => {
    for (const code of [...PHONE_VIEW_CODES, 'withheld', 'result', 'not_scored', 'cancelled_here']) expect(code).toMatch(/^[a-z_]{1,48}$/);
  });
});

describe('every phone body', () => {
  it('validates, and carries no personal data, transcript, token or other link; the words are plain', () => {
    expect(BODIES.length).toBeGreaterThan(40);
    for (const b of BODIES) {
      valid(b);
      const text = JSON.stringify(b);
      expect(text).not.toMatch(/@/);
      const strings: string[] = [];
      JSON.stringify(b, (_k, v: unknown) => { if (typeof v === 'string') strings.push(v); return v; });
      for (const s of strings) {
        expect(s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '')).not.toMatch(/\+?\d[\d -]{8,}\d/);
        expect(s).not.toContain('—');
      }
      expect(text).not.toMatch(/role-?play|transcript|#i=|\/book|meet\.google/i);
      expect(text).not.toContain(ENG);
      expect(text).not.toContain(SCORED);
      expect(text.replace(LINK, '')).not.toContain(CAND);
      for (const url of text.match(/https?:\/\/[^"]+/g) ?? []) expect(url).toBe(LINK);
    }
  });

  it('every recruiter-visible phone word is plain (no em dash, no role-play)', () => {
    for (const w of [...Object.values(PHONE_VIEW_WORDS), ...Object.values(PHONE_BLOCK_SENTENCES)]) {
      expect(w).not.toContain('—');
      expect(w).not.toMatch(/role-?play/i);
      expect(w.length).toBeGreaterThan(0);
    }
  });
});
