/**
 * Christy's phone screening in the Ashby partner API (migration 0213): the routes, the store adapters and
 * the fake Ashby's phone run.
 *
 * Routes: dark by default (with today's switches the phone type is neither listed nor startable and no
 * phone function is called); listed and startable only with the env list, the connection's list, the
 * HOME connection and the update switch all on; a start drops the candidate's name and email (its
 * replay key leaves them out) and answers the first computed status inline; replay, 409 and every
 * refusal; a cancel goes by the STORED product and works after the product is switched off; the R1
 * paths are untouched. No body, log line or request-log row carries a name, an address or a number.
 * Store: one 0213 function per method with exactly its parameter names, closed answers, closed facts.
 * Invented data only.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { SupabaseClient } from '@supabase/supabase-js';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALREADY_ASSESSING_MESSAGE,
  PHONE_START_REFUSAL_MESSAGES,
  START_REFUSAL_MESSAGES,
} from '../integrations/ashby-partner/errors.js';
import { parseStartRequest } from '../integrations/ashby-partner/schemas.js';
import { PHONE_ENGAGEMENT_STATES } from '../lib/phone-screening/vocabulary.js';
import {
  PHONE_BLOCKS,
  PHONE_CANCEL_CODES,
  PHONE_FACT_ENGAGEMENT_STATES,
  PHONE_START_REFUSALS,
  createSupabasePartnerInvitationStore,
  createSupabasePartnerPhoneStore,
  parsePhoneFacts,
} from '../integrations/ashby-partner/store.js';
import { computeAshbyView } from '../integrations/ashby-partner/view.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { runFakeAshbyPhone } from '../../scripts/ashby-partner-fake.js';
import { validateSchema, type Schema } from './support/json-schema-lite.js';
import {
  CONN_A,
  CONN_H,
  MOUNT,
  NOW_MS,
  PHONE_JOB,
  PHONE_TYPE_NAME,
  TYPE_H,
  TYPE_HP,
  appId,
  basicUser,
  partnerWorld,
  startBody,
  type PartnerWorld,
} from './support/ashby-partner-world.js';

const contract = JSON.parse(
  readFileSync(new URL('../integrations/ashby-partner/contract/ashby-assessment-partner.json', import.meta.url), 'utf8'),
) as Record<string, any>;
const op = (name: string) => contract.operations[name];
const component = (name: string): Schema => ({ $ref: `#/components/${name}` });
const check = (schema: Schema, value: unknown) => validateSchema(contract, schema, value);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const MIGRATION = readFileSync(path.join(REPO, 'app/supabase/migrations/0213_hiku_ashby_christy.sql'), 'utf8').replace(/\r\n/g, '\n');
/** 0214 re-declares the phone start (Call now): the statuses it writes are the newest declaration's. */
const MIGRATION_0214 = readFileSync(path.join(REPO, 'app/supabase/migrations/0214_hiku_ashby_call_now.sql'), 'utf8').replace(/\r\n/g, '\n');
/** A phone type on a NON-home connection (to prove the home rule). */
const TYPE_AP = '6a000000-0000-4000-8000-0000000000a3';
const ENG = '6a000000-0000-4000-8000-0000000000e1';
const SCORED = '6a000000-0000-4000-8000-0000000000e2';
/** The invented person in every start body: none of it may leave the process. */
const PERSON = ['Asha', 'asha.example@example.com', 'riya.example@example.com', 'Riya'];

let w: PartnerWorld;
beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  w = partnerWorld();
});

/** Every switch the phone product needs, on. */
function phoneOn(world: PartnerWorld = w): void {
  world.env.products = new Set(['r1', 'phone']);
  world.updates.enabled = true;
  world.store.connections.get(CONN_H)!.products = ['r1', 'phone'];
  world.store.phoneJobs.add(PHONE_JOB);
}
const post = (route: string, body: unknown, key = w.keyH) =>
  request(w.app).post(`${MOUNT}/${route}`).set('Authorization', basicUser(key)).send(body as object);
const phoneBody = (n = 1, over: Parameters<typeof startBody>[0] = {}) => startBody({ type: TYPE_HP, application: appId(n), ...over });
const listedIds = async (key = w.keyH) => ((await post('assessment.list', {}, key)).body.results as Array<{ assessment_type_id: string }>)
  .map((t) => t.assessment_type_id);
const phoneCalls = () => w.store.calls.filter((c) => /phone|isHome/i.test(c));
const waiting = { identifier: 'status', label: 'Status', type: 'string', value: 'Waiting for Christy' };

function noPerson(...things: unknown[]): void {
  const text = JSON.stringify(things);
  for (const p of PERSON) expect(text).not.toContain(p);
  expect(text).not.toMatch(/@example\.com/);
}

describe('dark by default', () => {
  it('with today\'s switches the phone type is not listed, a start is refused, and no phone function runs', async () => {
    expect(await listedIds()).toEqual([TYPE_H]);
    const res = await post('assessment.start', phoneBody());
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: START_REFUSAL_MESSAGES.type_unavailable });
    expect(phoneCalls()).toEqual([]);
    expect(w.store.calls).not.toContain('startR1Invitation');
  });

  it('every gate alone keeps it off: the env list, the connection list, the update switch, the home connection', async () => {
    const gates: Array<[string, (x: PartnerWorld) => void]> = [
      ['env list', (x) => { x.env.products = new Set(['r1']); }],
      ['connection list', (x) => { x.store.connections.get(CONN_H)!.products = ['r1']; }],
      ['update switch', (x) => { x.updates.enabled = false; }],
      ['home connection', (x) => { x.store.connections.get(CONN_H)!.isHome = false; }],
    ];
    for (const [name, off] of gates) {
      w = partnerWorld();
      phoneOn();
      off(w);
      expect(await listedIds(), name).toEqual([TYPE_H]);
      const res = await post('assessment.start', phoneBody());
      expect(res.status, name).toBe(422);
      expect(res.body, name).toEqual({ message: PHONE_START_REFUSAL_MESSAGES.type_unavailable });
      expect(w.store.calls, name).not.toContain('startPhoneAssessment');
      // The home read happens only when everything else is on.
      if (name !== 'home connection') expect(w.store.calls, name).not.toContain('isHomeConnection');
    }
  });

  it('a phone type on a customer connection is never offered, even with every switch on', async () => {
    phoneOn();
    w.store.connections.get(CONN_A)!.products = ['r1', 'phone'];
    w.store.types.set(TYPE_AP, { id: TYPE_AP, connectionId: CONN_A, name: PHONE_TYPE_NAME, description: null, product: 'phone', active: true });
    expect(await listedIds(w.keyA)).not.toContain(TYPE_AP);
    const res = await post('assessment.start', startBody({ type: TYPE_AP }), w.keyA);
    expect(res.status).toBe(422);
    expect(w.store.calls).not.toContain('startPhoneAssessment');
  });

  it('with the phone product off, R1 lists and starts exactly as before (no phone read)', async () => {
    w.store.addHomeApplicant(appId(1), 'home-1@example.com');
    const res = await post('assessment.start', startBody({ type: TYPE_H, application: appId(1) }));
    expect(res.status).toBe(200);
    expect(phoneCalls()).toEqual([]);
  });
});

describe('assessment.list', () => {
  it('lists the phone type beside R1 on the home connection when everything is on (contract-valid)', async () => {
    phoneOn();
    const res = await post('assessment.list', {});
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      expect.objectContaining({ assessment_type_id: TYPE_H }),
      { assessment_type_id: TYPE_HP, name: 'AI phone screening (Christy)', description: expect.stringContaining('does not place a call') },
    ]);
    expect(check(op('assessment.list').responses['200'], res.body)).toEqual([]);
  });

  it('the phone type alone (env and connection list only phone)', async () => {
    phoneOn();
    w.env.products = new Set(['phone']);
    expect(await listedIds()).toEqual([TYPE_HP]);
    const r1 = await post('assessment.start', startBody({ type: TYPE_H }));
    expect(r1.body).toEqual({ message: START_REFUSAL_MESSAGES.type_unavailable });
  });
});

describe('assessment.start (phone)', () => {
  beforeEach(() => phoneOn());

  it('not imported yet: 200 with the id and "Waiting for Christy"; no name or email reaches the store; nothing dialled', async () => {
    const res = await post('assessment.start', phoneBody());
    expect(res.status).toBe(200);
    const id = res.body.results.assessment_id as string;
    expect(res.body).toEqual({
      success: true,
      results: { assessment_id: id, update_request: { assessment_id: id, timestamp: NOW_MS, assessment_status: waiting } },
    });
    expect(check(op('assessment.start').responses['200'], res.body)).toEqual([]);
    expect(check(component('OverlayAssessmentUpdateRequest'), res.body.results.update_request)).toEqual([]);
    const args = w.store.phoneStartArgs[0]!;
    const parsed = parseStartRequest(phoneBody());
    if (!parsed.ok) throw new Error('parse');
    expect(args).toEqual({
      connectionId: CONN_H, assessmentTypeId: TYPE_HP, applicationId: appId(1), candidateExternalId: 'cand-example-0001',
      jobId: PHONE_JOB, jobName: 'Inside Sales Associate', requestDigest: parsed.request.phoneDigest, now: new Date(NOW_MS).toISOString(),
    });
    noPerson(w.store.phoneStartArgs);
    // Only the start function: no read (nothing to read yet), no R1 start, no candidate.
    expect(w.store.calls.filter((c) => !['findKey', 'touchKey', 'logRequest', 'isHomeConnection', 'findType'].includes(c))).toEqual(['startPhoneAssessment']);
    expect(w.store.candidates.size).toBe(0);
    expect(w.store.jobs).toEqual([]);
    expect(w.store.logs.at(-1)).toMatchObject({ endpoint: 'assessment.start', outcome: 'started', httpStatus: 200, connectionId: CONN_H });
  });

  it('already imported: the inline status is what the phone rows say now (one view read)', async () => {
    const cand = w.store.addHomeApplicant(appId(2), 'home-2@example.com');
    const id = (await post('assessment.start', phoneBody(2))).body.results.assessment_id as string;
    expect(w.store.assessments.get(id)!.candidateId).toBe(cand);
    w.store.phoneFacts.set(id, {
      linked: true, late: false, candidate_id: cand, block: null, engagement: { id: ENG, cycle: 1, state: 'dialing', reason: null },
      calls_made: 0, calls_max: 3, call_at: null, result: null, decision_blocked: false,
    });
    const replay = await post('assessment.start', phoneBody(2));
    expect(replay.body.results.update_request.assessment_status).toEqual({ ...waiting, value: 'Christy is calling' });
    expect(w.store.logs.at(-1)).toMatchObject({ outcome: 'replayed' });
    // A block reads "Not being called" with its sentence, and still validates as an inline status.
    w.store.phoneFacts.set(id, {
      linked: true, late: false, candidate_id: cand, block: 'job_paused', engagement: null,
      calls_made: 0, calls_max: 3, call_at: null, result: null, decision_blocked: false,
    });
    const paused = await post('assessment.start', phoneBody(2));
    expect(paused.body.results.update_request.assessment_status).toMatchObject({ value: 'Not being called' });
    expect(check(component('OverlayAssessmentUpdateRequest'), paused.body.results.update_request)).toEqual([]);
  });

  it('a failed or unreadable view read still answers 200 with "Waiting for Christy" (the sender corrects it)', async () => {
    w.store.addHomeApplicant(appId(3), 'home-3@example.com');
    w.store.failing.add('readAssessmentView');
    const res = await post('assessment.start', phoneBody(3));
    expect(res.status).toBe(200);
    expect(res.body.results.update_request.assessment_status).toEqual(waiting);
    w.store.failing.clear();
    w.store.phoneFacts.set(res.body.results.assessment_id, { linked: 'yes' });
    const again = await post('assessment.start', phoneBody(3));
    expect(again.body.results.update_request.assessment_status).toEqual(waiting);
  });

  it('replay: the same request (even with another name or email) answers the same id; a changed job is 409', async () => {
    const id = (await post('assessment.start', phoneBody())).body.results.assessment_id;
    const renamed = phoneBody(1, { email: 'someone.else@example.com' });
    (renamed.candidate as Record<string, unknown>).first_name = 'Other';
    const replay = await post('assessment.start', renamed);
    expect(replay.status).toBe(200);
    expect(replay.body.results.assessment_id).toBe(id);
    const conflict = await post('assessment.start', phoneBody(1, { jobName: 'Account Executive' }));
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({ message: ALREADY_ASSESSING_MESSAGE });
    expect(w.store.logs.at(-1)).toMatchObject({ outcome: 'already_assessing', httpStatus: 409 });
  });

  it('Lead is accepted (New Lead); Hired and Archived are refused before any phone call', async () => {
    expect((await post('assessment.start', phoneBody(4, { status: 'Lead' }))).status).toBe(200);
    for (const s of ['Hired', 'Archived']) {
      const before = w.store.calls.filter((c) => c === 'startPhoneAssessment').length;
      const res = await post('assessment.start', phoneBody(5, { status: s }));
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message: 'The application is not active.' });
      expect(w.store.calls.filter((c) => c === 'startPhoneAssessment')).toHaveLength(before);
    }
  });

  it('each refusal of 0213 answers 422 in plain phone words', async () => {
    w.store.phoneJobs.clear();
    let res = await post('assessment.start', phoneBody(6));
    expect(res.body).toEqual({ message: "This job is not set up for Christy's phone screening in HIKU." });
    w.store.phoneJobs.add(PHONE_JOB);
    // 0130's predicate is on the LINK's candidate, so the hold needs the application imported.
    w.store.addHomeApplicant(appId(6), 'home-6@example.com');
    w.store.dsarHolds.add(appId(6));
    res = await post('assessment.start', phoneBody(6));
    expect(res.body).toEqual({ message: 'This candidate cannot be screened right now.' });
    w.store.phoneDailyCap = 0;
    res = await post('assessment.start', phoneBody(7));
    expect(res.body).toEqual({ message: 'Daily limit reached; it resets at midnight IST.' });
    expect(res.status).toBe(422);
    expect(check(op('assessment.start').responses['422'], res.body)).toEqual([]);
    for (const status of ['invalid_request', 'unexpected', 'connection_inactive', 'type_unavailable'] as const) {
      w.store.startPhoneAssessment = async () => ({ status });
      res = await post('assessment.start', phoneBody(8));
      expect(res.status).toBe(422);
      expect(res.body.message).toBe(status === 'unexpected' ? PHONE_START_REFUSAL_MESSAGES.start_failed : PHONE_START_REFUSAL_MESSAGES[status]);
      expect(w.store.logs.at(-1)!.outcome).toBe(status === 'unexpected' ? 'start_failed' : status);
    }
  });

  it('every refusal 0213 can answer has a message; none says role-play, interview or invited, or uses an em dash', () => {
    for (const code of PHONE_START_REFUSALS) expect(PHONE_START_REFUSAL_MESSAGES[code], code).toBeTruthy();
    for (const text of Object.values(PHONE_START_REFUSAL_MESSAGES)) {
      expect(text).not.toMatch(/role-?play|interview|invite/i);
      expect(text).not.toContain('—');
    }
    // The R1 messages are untouched.
    expect(START_REFUSAL_MESSAGES.dsar_hold).toBe('This candidate cannot be invited right now.');
  });

  it('a database failure is a closed 500', async () => {
    w.store.failing.add('startPhoneAssessment');
    const res = await post('assessment.start', phoneBody(9));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, errors: ['internal_error'], errorInfo: { code: 'internal_error' } });
    w.store.failing.clear();
    w.store.failing.add('isHomeConnection');
    expect((await post('assessment.list', {})).status).toBe(500);
  });
});

describe('assessment.cancel (phone)', () => {
  beforeEach(() => phoneOn());
  const cancelled = (id: string) => ({
    success: true,
    results: {
      assessment_id: id,
      update_request: {
        assessment_id: id, timestamp: NOW_MS,
        cancelled_reason: { identifier: 'cancelled_reason', label: 'Cancelled', type: 'string', value: 'Cancelled in Ashby' },
      },
    },
  });
  const engaged = (id: string, state: string, extra: Record<string, unknown> = {}) => w.store.phoneFacts.set(id, {
    linked: true, late: false, candidate_id: null, block: null, engagement: { id: ENG, cycle: 1, state, reason: null },
    calls_made: 0, calls_max: 3, call_at: null, result: null, decision_blocked: false, ...extra,
  });

  it('settles cancelled_in_ashby and stops Christy for that application, by the STORED product (one view read)', async () => {
    const id = (await post('assessment.start', phoneBody())).body.results.assessment_id as string;
    engaged(id, 'eligible');
    w.store.calls = [];
    const res = await post('assessment.cancel', { assessment_id: id });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(cancelled(id));
    expect(check(op('assessment.cancel').responses['200'], res.body)).toEqual([]);
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'cancelled', cancelCode: 'cancelled_in_ashby' });
    expect(w.store.phoneStops.get(id)).toBe('stopped');
    expect(w.store.calls.filter((c) => !['findKey', 'touchKey', 'logRequest'].includes(c))).toEqual(['readAssessmentView', 'cancelPhoneAssessment']);
    expect(w.store.logs.at(-1)).toMatchObject({ endpoint: 'assessment.cancel', outcome: 'cancelled' });
    // Again: idempotent.
    const again = await post('assessment.cancel', { assessment_id: id });
    expect(again.body).toEqual(cancelled(id));
  });

  it('a call in progress is never cut: the stop stays pending', async () => {
    const id = (await post('assessment.start', phoneBody(2))).body.results.assessment_id as string;
    engaged(id, 'in_call');
    expect((await post('assessment.cancel', { assessment_id: id })).body).toEqual(cancelled(id));
    expect(w.store.phoneStops.get(id)).toBe('pending');
  });

  it('works after the phone product, the update switch and the connection list are all switched off', async () => {
    const id = (await post('assessment.start', phoneBody(3))).body.results.assessment_id as string;
    w.env.products = new Set(['r1']);
    w.updates.enabled = false;
    w.store.connections.get(CONN_H)!.products = ['r1'];
    const res = await post('assessment.cancel', { assessment_id: id });
    expect(res.body).toEqual(cancelled(id));
    // Not imported yet, so no cycle: the import may still come, so the stop stays PENDING (0213's
    // partner_stop_phone), not nothing_to_stop as this test pinned before (ruling R-J).
    expect(w.store.phoneStops.get(id)).toBe('pending');
    expect(w.store.phoneStopPending.has(id)).toBe(true);
  });

  it('a result already in: finished (just the id), nothing touched', async () => {
    const id = (await post('assessment.start', phoneBody(4))).body.results.assessment_id as string;
    engaged(id, 'completed', { result: { assessment_id: SCORED, recommendation: 'advance', overall_score: 70, thin: false } });
    const res = await post('assessment.cancel', { assessment_id: id });
    expect(res.body).toEqual({ success: true, results: { assessment_id: id } });
    expect(check(op('assessment.cancel').responses['200'], res.body)).toEqual([]);
    expect(w.store.assessments.get(id)!.state).toBe('active');
    expect(w.store.phoneStops.has(id)).toBe(false);
  });

  it('unknown, another connection\'s, or an answer the API does not know', async () => {
    const id = (await post('assessment.start', phoneBody(5))).body.results.assessment_id as string;
    const unknown = await post('assessment.cancel', { assessment_id: '6a000000-0000-4000-8000-0000000000dd' });
    expect(unknown.body.errorInfo.code).toBe('not_found');
    const other = await post('assessment.cancel', { assessment_id: id }, w.keyA);
    expect(other.body.errorInfo.code).toBe('not_found');
    expect(w.store.assessments.get(id)!.state).toBe('active');
    w.store.cancelPhoneAssessment = async () => ({ status: 'unexpected' });
    expect((await post('assessment.cancel', { assessment_id: id })).status).toBe(500);
    w.store.cancelPhoneAssessment = async () => ({ status: 'invalid_request' });
    expect((await post('assessment.cancel', { assessment_id: id })).body.errorInfo.code).toBe('not_found');
  });

  it('an R1 cancel never calls the phone cancel (and reads the view once, as before)', async () => {
    w.store.addHomeApplicant(appId(6), 'home-6@example.com');
    const id = (await post('assessment.start', startBody({ type: TYPE_H, application: appId(6) }))).body.results.assessment_id as string;
    w.store.calls = [];
    const res = await post('assessment.cancel', { assessment_id: id });
    expect(res.status).toBe(200);
    expect(w.store.calls).not.toContain('cancelPhoneAssessment');
    // The route's one read is handed to the R1 cancel (no second "first" read); the R1 cancel's own
    // re-read after it settles is unchanged: two reads in all, as before.
    expect(w.store.calls.filter((c) => c === 'readAssessmentView')).toHaveLength(2);
    expect(w.store.calls).not.toContain('findAssessment');
  });
});

describe('the fake answers as 0213 and the rulings do (R-J)', () => {
  beforeEach(() => phoneOn());
  const DAY = 86_400_000;
  const setFacts = (id: string, o: Record<string, unknown>) => w.store.phoneFacts.set(id, {
    linked: true, late: false, candidate_id: null, block: null, engagement: null, calls_made: 0, calls_max: 3,
    call_at: null, result: null, decision_blocked: false, ...o,
  });
  const reconcile = async (atMs: number) => {
    const answer = await w.store.reconcilePhoneAssessments(new Date(atMs).toISOString(), 200);
    if (answer.status !== 'ok') throw new Error('reconcile');
    return answer;
  };
  const cancel = async (id: string) => (await post('assessment.cancel', { assessment_id: id })).status;
  const startId = async (n: number) => (await post('assessment.start', phoneBody(n))).body.results.assessment_id as string;

  it('the stop: no cycle -> pending, dropped 7 days on; a waiting cycle -> stopped and cancelled_in_ashby; closed -> nothing_to_stop', async () => {
    const noCycle = await startId(11);
    setFacts(noCycle, { engagement: null });
    expect(await cancel(noCycle)).toBe(200);
    expect(w.store.phoneStops.get(noCycle)).toBe('pending');
    await reconcile(NOW_MS + 6 * DAY);
    expect(w.store.phoneStops.get(noCycle)).toBe('pending');
    await reconcile(NOW_MS + 7 * DAY);
    expect(w.store.phoneStops.get(noCycle)).toBe('nothing_to_stop');
    expect(w.store.phoneStopPending.has(noCycle)).toBe(false);

    const waiting = await startId(12);
    setFacts(waiting, { engagement: { id: ENG, cycle: 1, state: 'scheduled', reason: null } });
    await cancel(waiting);
    expect(w.store.phoneStops.get(waiting)).toBe('stopped');
    expect((w.store.phoneFacts.get(waiting) as { engagement: unknown }).engagement)
      .toEqual({ id: ENG, cycle: 1, state: 'cancelled', reason: 'cancelled_in_ashby' });

    const closed = await startId(13);
    setFacts(closed, { engagement: { id: ENG, cycle: 1, state: 'opted_out', reason: null } });
    await cancel(closed);
    expect(w.store.phoneStops.get(closed)).toBe('nothing_to_stop');
  });

  it('a call in progress: pending until the reconcile sees the cycle waiting again, then stopped', async () => {
    const id = await startId(14);
    setFacts(id, { engagement: { id: ENG, cycle: 1, state: 'in_call', reason: null } });
    await cancel(id);
    expect(w.store.phoneStops.get(id)).toBe('pending');
    expect((await reconcile(NOW_MS + 60_000)).stopped).toBe(0);
    setFacts(id, { engagement: { id: ENG, cycle: 1, state: 'awaiting_retry', reason: null } });
    expect((await reconcile(NOW_MS + 120_000)).stopped).toBe(1);
    expect(w.store.phoneStops.get(id)).toBe('stopped');
  });

  it('a new start of the same application clears an older pending stop ("report again", not "stop")', async () => {
    const old = await startId(15);
    await cancel(old);
    expect(w.store.phoneStopPending.has(old)).toBe(true);
    await startId(15);
    expect(w.store.phoneStopPending.has(old)).toBe(false);
  });

  it('R-F: with a link, the job check uses the LINK\'s mapping, not the request\'s job id', async () => {
    w.store.phoneJobs.clear();
    // Not imported: the request's job must be set up.
    expect((await post('assessment.start', phoneBody(16))).body.message).toBe("This job is not set up for Christy's phone screening in HIKU.");
    // Imported: its own (screening, phone_primary) mapping is enough, whatever job id the request names.
    w.store.addHomeApplicant(appId(16), 'home-16@example.com');
    expect((await post('assessment.start', phoneBody(16))).status).toBe(200);
    // A link whose mapping is not a screening one: refused even with the request's job set up.
    w.store.phoneJobs.add(PHONE_JOB);
    w.store.addHomeApplicant(appId(17), 'home-17@example.com');
    w.store.linkMappings.set(appId(17), { screening: false, phonePrimary: true, engagement: true });
    expect((await post('assessment.start', phoneBody(17))).status).toBe(422);
    // A screening mapping that is not (or no longer) phone_primary: only with a phone engagement on the link.
    w.store.addHomeApplicant(appId(18), 'home-18@example.com');
    w.store.linkMappings.set(appId(18), { screening: true, phonePrimary: false, engagement: false });
    expect((await post('assessment.start', phoneBody(18))).status).toBe(422);
    w.store.linkMappings.set(appId(18), { screening: true, phonePrimary: false, engagement: true });
    expect((await post('assessment.start', phoneBody(18))).status).toBe(200);
  });

  it('R-A: a call finished and not scored 7 days after its end -> cancelled / phone_unscored; not before', async () => {
    const id = await startId(19);
    setFacts(id, { engagement: { id: ENG, cycle: 1, state: 'completed', reason: null } });
    w.store.phoneTerminalAt.set(id, NOW_MS);
    expect((await reconcile(NOW_MS + 7 * DAY - 1)).expired).toBe(0);
    expect(w.store.assessments.get(id)!.state).toBe('active');
    expect((await reconcile(NOW_MS + 7 * DAY)).expired).toBe(1);
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'cancelled', cancelCode: 'phone_unscored' });
    // And Ashby is told, in plain words.
    const read = await w.store.readAssessmentView(CONN_H, id);
    if (read.status !== 'ok') throw new Error('view');
    expect(computeAshbyView({ view: read.view, alwaysActs: true, webOrigin: 'https://hiku.example.com' }).body?.cancelled_reason?.value)
      .toBe('The call was not scored in 7 days. Ask for a re-screen in HIKU.');
  });

  it('the 30-day expiry: only when nothing happened (a waiting or no cycle, no booked call, no result)', async () => {
    const quiet = await startId(20);
    const booked = await startId(21);
    const scoring = await startId(22);
    setFacts(quiet, { engagement: { id: ENG, cycle: 1, state: 'awaiting_retry', reason: null } });
    setFacts(booked, { engagement: { id: ENG, cycle: 1, state: 'scheduled', reason: null }, call_at: '2027-01-20T05:30:00+00:00' });
    setFacts(scoring, { engagement: { id: ENG, cycle: 1, state: 'completed', reason: null } });
    await reconcile(NOW_MS + 30 * DAY);
    expect(w.store.assessments.get(quiet)).toMatchObject({ state: 'cancelled', cancelCode: 'phone_expired' });
    expect(w.store.assessments.get(booked)!.state).toBe('active');
    expect(w.store.assessments.get(scoring)!.state).toBe('active');
  });

  it('R-B: the reconcile scans only open rows and pending stops; a settled row is never queued again', async () => {
    const id = await startId(23);
    w.store.assessments.get(id)!.state = 'completed';
    setFacts(id, { engagement: { id: ENG, cycle: 2, state: 'eligible', reason: null } });
    const answer = await reconcile(NOW_MS + 60_000);
    expect(answer).toMatchObject({ scanned: 0, queued: 0 });
  });
});

describe('nothing personal leaves the process', () => {
  it('no response, log line or request-log row of a phone run carries a name, an address or the hiring team', async () => {
    phoneOn();
    const bodies: unknown[] = [];
    const keep = async (p: Promise<request.Response>) => { const r = await p; bodies.push(r.body); return r; };
    await keep(post('assessment.list', {}));
    const id = (await keep(post('assessment.start', phoneBody()))).body.results.assessment_id;
    await keep(post('assessment.start', phoneBody()));
    await keep(post('assessment.start', phoneBody(1, { jobName: 'Changed' })));
    w.store.phoneJobs.clear();
    await keep(post('assessment.start', phoneBody(2)));
    await keep(post('assessment.cancel', { assessment_id: id }));
    noPerson(bodies, w.lines, w.store.logs, w.store.phoneStartArgs, [...w.store.assessments.values()]);
    expect(JSON.stringify(w.lines)).not.toContain(PHONE_JOB);
  });
});

// ── The store adapters (0213) ─────────────────────────────────────────────────────────────────────

function sqlParams(fn: string): string[] {
  const start = MIGRATION.indexOf(`create or replace function screening_v2.${fn}(`);
  expect(start, fn).toBeGreaterThan(-1);
  const head = MIGRATION.slice(start, MIGRATION.indexOf(') returns', start));
  return [...head.matchAll(/\b(p_\w+)\s+(?:uuid|text|timestamptz|integer)/g)].map((m) => m[1]!);
}

/** Every status literal a function of 0213 can answer. */
function sqlStatuses(fn: string, migration: string = MIGRATION): string[] {
  const start = migration.indexOf(`create or replace function screening_v2.${fn}(`);
  const body = migration.slice(start, migration.indexOf('\n$$;', start));
  return [...new Set([...body.matchAll(/'status', '([a-z_]+)'/g)].map((m) => m[1]!))];
}

function rpcClient(answer: unknown, error: unknown = null) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const client = { rpc: async (fn: string, args: Record<string, unknown>) => { calls.push({ fn, args }); return { data: answer, error }; } } as unknown as SupabaseClient;
  return { calls, store: createSupabasePartnerPhoneStore(client) };
}

const A = '6a000000-0000-4000-8000-0000000000aa';
const NOW = '2026-12-16T06:00:00.000Z';
const START_ARGS = {
  connectionId: CONN_H, assessmentTypeId: TYPE_HP, applicationId: appId(1), candidateExternalId: 'cand-1', jobId: 'job-1',
  jobName: 'Inside Sales Associate', requestDigest: 'a'.repeat(64), now: NOW,
};

describe('the phone store: one 0213 function per method, with its exact parameters', () => {
  it('start, cancel and reconcile call their functions with exactly the migration\'s parameter names', async () => {
    const cases: Array<[string, (s: ReturnType<typeof rpcClient>['store']) => Promise<unknown>]> = [
      ['partner_start_phone_assessment', (s) => s.startPhoneAssessment(START_ARGS)],
      ['partner_cancel_phone_assessment', (s) => s.cancelPhoneAssessment(CONN_H, A, NOW)],
      ['partner_reconcile_phone_assessments', (s) => s.reconcilePhoneAssessments(NOW, 200)],
    ];
    for (const [fn, invoke] of cases) {
      const { calls, store } = rpcClient({ status: 'invalid_request' });
      await invoke(store);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.fn).toBe(fn);
      expect(Object.keys(calls[0]!.args)).toEqual(sqlParams(fn));
    }
    const { calls, store } = rpcClient({ status: 'invalid_request' });
    await store.startPhoneAssessment(START_ARGS);
    expect(calls[0]!.args).toEqual({
      p_connection_id: CONN_H, p_assessment_type_id: TYPE_HP, p_external_application_id: appId(1), p_external_candidate_id: 'cand-1',
      p_external_job_id: 'job-1', p_job_name: 'Inside Sales Associate', p_request_digest: 'a'.repeat(64), p_now: NOW,
    });
  });

  it('start: ok and replay with the id and attached; every refusal the migration writes; anything else unexpected', async () => {
    const start = async (row: unknown) => rpcClient(row).store.startPhoneAssessment(START_ARGS);
    expect(await start({ status: 'ok', assessment_id: A.toUpperCase(), attached: false })).toEqual({ status: 'ok', assessmentId: A, attached: false });
    expect(await start({ status: 'replay', assessment_id: A, attached: true })).toEqual({ status: 'replay', assessmentId: A, attached: true });
    expect(await start({ status: 'ok', assessment_id: A })).toEqual({ status: 'unexpected' });
    expect(await start({ status: 'ok', assessment_id: 'nope', attached: true })).toEqual({ status: 'unexpected' });
    expect(await start({ status: 'already_assessing' })).toEqual({ status: 'already_assessing' });
    for (const s of PHONE_START_REFUSALS) expect(await start({ status: s })).toEqual({ status: s });
    for (const bad of [{ status: 'mail_unavailable' }, { status: 'weird' }, null, 'ok', []]) expect(await start(bad)).toEqual({ status: 'unexpected' });
    // 0213 wrote every refusal but the Call now cap; 0214 (the live declaration) writes them all.
    expect(sqlStatuses('partner_start_phone_assessment').sort())
      .toEqual([...PHONE_START_REFUSALS.filter((r) => r !== 'call_now_cap_reached'), 'already_assessing', 'ok', 'replay'].sort());
    const written = sqlStatuses('partner_start_phone_assessment', MIGRATION_0214);
    expect(written.sort()).toEqual([...PHONE_START_REFUSALS, 'already_assessing', 'ok', 'replay'].sort());
  });

  it('cancel: cancelled with each stop outcome (or none), finished, not_found, invalid_request; anything else unexpected', async () => {
    const cancel = async (row: unknown) => rpcClient(row).store.cancelPhoneAssessment(CONN_H, A, NOW);
    for (const stop of ['stopped', 'pending', 'nothing_to_stop'] as const) {
      expect(await cancel({ status: 'cancelled', stop })).toEqual({ status: 'cancelled', stop });
    }
    expect(await cancel({ status: 'cancelled' })).toEqual({ status: 'cancelled', stop: null });
    expect(await cancel({ status: 'cancelled', stop: 'not_found' })).toEqual({ status: 'unexpected' });
    expect(await cancel({ status: 'finished' })).toEqual({ status: 'finished' });
    expect(await cancel({ status: 'not_found' })).toEqual({ status: 'not_found' });
    expect(await cancel({ status: 'invalid_request' })).toEqual({ status: 'invalid_request' });
    expect(await cancel({ status: 'weird' })).toEqual({ status: 'unexpected' });
    expect(sqlStatuses('partner_cancel_phone_assessment').sort()).toEqual(['cancelled', 'finished', 'invalid_request', 'not_found']);
    expect(sqlStatuses('partner_stop_phone').sort()).toEqual(['invalid_request', 'not_found', 'nothing_to_stop', 'pending', 'stopped']);
  });

  it('reconcile: counts only; a missing or negative count is unexpected', async () => {
    const run = async (row: unknown) => rpcClient(row).store.reconcilePhoneAssessments(NOW, 200);
    expect(await run({ status: 'ok', scanned: 3, linked: 1, queued: 2, stopped: 1, expired: 0 }))
      .toEqual({ status: 'ok', scanned: 3, linked: 1, queued: 2, stopped: 1, expired: 0 });
    expect(await run({ status: 'ok', scanned: 3, linked: 1, queued: 2, stopped: 1 })).toEqual({ status: 'unexpected' });
    expect(await run({ status: 'ok', scanned: -1, linked: 0, queued: 0, stopped: 0, expired: 0 })).toEqual({ status: 'unexpected' });
    expect(await run({ status: 'invalid_request' })).toEqual({ status: 'invalid_request' });
  });

  it('a PostgREST error is one fixed message (no text of the error)', async () => {
    const err = { message: 'secret detail 9876543210' };
    await expect(rpcClient(null, err).store.startPhoneAssessment(START_ARGS)).rejects.toThrow(/^ashby_partner_phone_start_rpc_error$/);
    await expect(rpcClient(null, err).store.cancelPhoneAssessment(CONN_H, A, NOW)).rejects.toThrow(/^ashby_partner_phone_cancel_rpc_error$/);
    await expect(rpcClient(null, err).store.reconcilePhoneAssessments(NOW, 1)).rejects.toThrow(/^ashby_partner_phone_reconcile_rpc_error$/);
  });

  it('isHomeConnection reads is_home of that one connection; an error is a fixed message', async () => {
    const reads: string[] = [];
    const make = (data: unknown, error: unknown = null) => createSupabasePartnerPhoneStore({
      from: (t: string) => ({ select: (c: string) => ({ eq: (k: string, v: string) => ({ maybeSingle: async () => { reads.push(`${t}.${c}.${k}=${v}`); return { data, error }; } }) }) }),
    } as unknown as SupabaseClient);
    expect(await make({ is_home: true }).isHomeConnection(CONN_H)).toBe(true);
    expect(await make({ is_home: false }).isHomeConnection(CONN_H)).toBe(false);
    expect(await make(null).isHomeConnection(CONN_H)).toBe(false);
    expect(reads[0]).toBe(`partner_connections.is_home.id=${CONN_H}`);
    await expect(make(null, { message: 'x' }).isHomeConnection(CONN_H)).rejects.toThrow(/^ashby_partner_connection_read_error$/);
  });
});

describe('the phone cancel codes (R-A)', () => {
  it('the closed list is exactly 0213\'s chk_partner_assessments_phone_cancel_code', () => {
    const check = MIGRATION.match(/add constraint chk_partner_assessments_phone_cancel_code check \(([\s\S]*?)\) not valid;/);
    expect(check, 'the phone cancel-code check').not.toBeNull();
    const codes = [...check![1]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!).filter((c) => c !== 'phone');
    expect(codes).toEqual([...PHONE_CANCEL_CODES]);
  });
});

describe('partner_phone_facts parsed closed', () => {
  const good = {
    linked: true, late: false, candidate_id: A, block: null, engagement: { id: A, cycle: 2, state: 'awaiting_retry', reason: 'window_closed' },
    calls_made: 1, calls_max: 3, call_at: '2026-12-17T05:30:00+00:00', result: { assessment_id: A, recommendation: 'hold', overall_score: 61.25, thin: true },
    decision_blocked: false,
  };

  it('every key the migration builds is what the parser expects', () => {
    const start = MIGRATION.indexOf('create or replace function screening_v2.partner_phone_facts(');
    const body = MIGRATION.slice(start, MIGRATION.indexOf('\n$$;', start));
    const built = body.slice(body.lastIndexOf('return jsonb_build_object('));
    // Top-level keys only (the nested engagement object's line starts with 'id', v_eng.id).
    const keys = [...built.matchAll(/^\s+'([a-z_]+)', (?!v_eng\.)/gm)].map((m) => m[1]!);
    expect(keys).toEqual(Object.keys(good));
    expect([...built.matchAll(/'(id|cycle|state|reason)', v_eng/g)].map((m) => m[1])).toEqual(['id', 'cycle', 'state', 'reason']);
    for (const b of PHONE_BLOCKS) expect(body).toContain(`'${b}'`);
    expect(parsePhoneFacts(good)).toEqual({
      ok: true,
      facts: {
        linked: true, late: false, candidateId: A, block: null, engagement: { id: A, cycle: 2, state: 'awaiting_retry', reason: 'window_closed' },
        callsMade: 1, callsMax: 3, callAt: '2026-12-17T05:30:00+00:00', result: { assessmentId: A, recommendation: 'hold', overallScore: 61.25, thin: true },
        decisionBlocked: false,
      },
    });
  });

  it('the local engagement states are exactly the phone lane\'s 0042 list (the store does not import it)', () => {
    expect([...PHONE_FACT_ENGAGEMENT_STATES]).toEqual([...PHONE_ENGAGEMENT_STATES]);
    const src = readFileSync(new URL('../integrations/ashby-partner/store.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from\s+['"][^'"]*phone-screening[^'"]*['"]/);
  });

  it('a missing or extra key, an unknown code, free text, a bad id or a bad number is never shown', () => {
    const bad: unknown[] = [
      null, [], 'x',
      { ...good, extra: 1 },
      ...Object.keys(good).map((k) => Object.fromEntries(Object.entries(good).filter(([key]) => key !== k))),
      { ...good, linked: 'true' },
      { ...good, block: 'lane_unknown' },
      { ...good, candidate_id: 'cand-1' },
      { ...good, engagement: { ...good.engagement, state: 'ringing' } },
      { ...good, engagement: { ...good.engagement, reason: 'sip said: Jane Doe busy' } },
      { ...good, engagement: { ...good.engagement, cycle: 0 } },
      { ...good, engagement: { ...good.engagement, extra: 1 } },
      { ...good, result: { ...good.result, recommendation: 'strong_yes' } },
      { ...good, result: { ...good.result, overall_score: '61.25' } },
      { ...good, result: { ...good.result, transcript: 'hello' } },
      { ...good, calls_made: -1 },
      { ...good, calls_max: 1.5 },
      { ...good, call_at: 'tomorrow' },
    ];
    for (const b of bad) expect(parsePhoneFacts(b), JSON.stringify(b)).toEqual({ ok: false });
    expect(parsePhoneFacts({ ...good, engagement: null, result: null, call_at: null, candidate_id: null }).ok).toBe(true);
    expect(parsePhoneFacts({ ...good, result: { ...good.result, recommendation: null, overall_score: null } }).ok).toBe(true);
  });

  it('the view read: a phone row may have no candidate yet and carries its facts; an R1 row has no phone key', async () => {
    const readView = async (assessment: Record<string, unknown>, phone: unknown) => createSupabasePartnerInvitationStore({
      rpc: async () => ({ data: {
        status: 'ok',
        assessment: { id: A, state: 'active', product: 'r1', channel: 'book', origin: 'home_link', candidate_id: A, created_at: NOW, updated_at: NOW, ...assessment },
        connection: { id: CONN_H, status: 'active', is_home: true }, phone,
      }, error: null }),
    } as unknown as SupabaseClient).readAssessmentView(CONN_H, A);
    const phone = await readView({ product: 'phone', channel: 'phone', candidate_id: null }, good);
    if (phone.status !== 'ok') throw new Error('phone view');
    expect(phone.view.assessment.candidateId).toBeNull();
    expect(phone.view.phone).toEqual(parsePhoneFacts(good));
    const unreadable = await readView({ product: 'phone', channel: 'phone' }, { linked: true });
    expect(unreadable.status === 'ok' && unreadable.view.phone).toEqual({ ok: false });
    expect(await readView({ candidate_id: null }, null)).toEqual({ status: 'unexpected' });
    const r1 = await readView({}, null);
    expect(r1.status === 'ok' && 'phone' in r1.view).toBe(false);
  });
});

// ── The fake Ashby's phone run (scripts/ashby-partner-fake.ts --phone) ───────────────────────────

describe('ashby-partner-fake --phone against the router on a local server', () => {
  let server: import('node:http').Server | undefined;
  afterEach(async () => {
    if (server) await new Promise((r) => server!.close(r));
    server = undefined;
  });
  async function serve(world: PartnerWorld) {
    server = world.app.listen(0, '127.0.0.1');
    await new Promise((r) => server!.once('listening', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('list -> job not set up (422) -> start -> replay -> 409 -> cancel ("Cancelled in Ashby") -> cancel again', async () => {
    phoneOn();
    const base = await serve(w);
    const out: string[] = [];
    const steps = await runFakeAshbyPhone({ base, key: w.keyH, jobId: PHONE_JOB, fetch: (u, i) => fetch(u, i), out: (l) => out.push(l), runId: 'p1' });
    expect(steps.filter((x) => !x.ok), out.join('\n')).toEqual([]);
    expect(steps.map((s) => [s.step, s.ok])).toEqual([
      ['list', true], ['start for a job not set up', true], ['start', true], ['start again (same body)', true],
      ['start again (changed body)', true], ['cancel', true], ['cancel again', true],
    ]);
    expect(out.join('\n')).not.toContain(w.keyH);
    expect(out.join('\n')).not.toMatch(/@example\.com/);
  });

  it('fails when the phone type is not offered (dark)', async () => {
    const base = await serve(w);
    const steps = await runFakeAshbyPhone({ base, key: w.keyH, jobId: PHONE_JOB, fetch: (u, i) => fetch(u, i), out: () => undefined });
    expect(steps).toHaveLength(1);
    expect(steps[0]!.ok).toBe(false);
  });
});
