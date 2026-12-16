/**
 * Christy's phone screening (migration 0213): the `ashby-partner-update` worker on a phone assessment, the
 * "every finished view completes" rule a restart depends on, and the partner runtime's phone rules.
 *
 * Worker: a phone row is sent through the same sender (key, digest, record) with the phone table's body;
 * a finished view is recorded with complete = true, so the assessment completes and Ashby can start a new
 * one for the same application (0213's start does not settle an old live row); facts that do not parse
 * defer an hour with an error line and send nothing; a cancel from Ashby sends nothing; a settled
 * (completed) row whose facts are no longer final sends nothing and is not retried (ruling R-B, also for
 * a re-screen); no body or log line carries a name, an address or a number.
 * Runtime (ruling R-G): built whenever the partner switch is on; with that switch alone a tick runs the
 * phone reconcile (pending stops) and nothing else; with it off there is no runtime and no query.
 * Invented data only.
 */
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { QueueJob } from '../lib/queue/types.js';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import { loadAshbyPartnerUpdatesConfig } from '../integrations/ashby-partner/config.js';
import { createAshbyUpdateClient } from '../integrations/ashby-partner/ashby-update.js';
import { HIKU_UPDATE_QUEUE, createHikuUpdateHandler, type HikuUpdateLogLine } from '../integrations/ashby-partner/update-worker.js';
import { HIKU_MAIL_QUEUE } from '../integrations/ashby-partner/mail/worker.js';
import { createAshbyPartnerRuntime } from '../integrations/ashby-partner/runtime.js';
import { computeAshbyView } from '../integrations/ashby-partner/view.js';
import { createFakeAshby } from '../../scripts/ashby-partner-fake.js';
import { FakePartnerStore } from './support/ashby-partner-fake-store.js';
import { CONN_H, MOUNT, PHONE_JOB, TYPE_HP, appId, basicUser, partnerWorld, startBody } from './support/ashby-partner-world.js';

const ORIGIN = 'https://hiku.example.com';
const KEY_HOME = ['inv', 'ented', '-h-', 'c'.repeat(24)].join('');
const ENG = '71000000-0000-4000-8000-0000000000e1';
const SCORED = '71000000-0000-4000-8000-0000000000e2';
const PERSON = { name: 'Zoya Inventedname', email: 'zoya.invented@example.org', phone: '+91 98765 43210' };
const ENGAGEMENT_STATES = [
  'pending_prereqs', 'eligible', 'scheduled', 'dialing', 'in_call', 'reconnecting', 'awaiting_retry',
  'completed', 'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled',
];
const TERMINAL = new Set(['completed', 'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled']);

type Facts = Record<string, unknown>;
const facts = (cand: string | null, o: Facts = {}): Facts => ({
  linked: cand !== null, late: false, candidate_id: cand, block: null, engagement: null, calls_made: 0, calls_max: 3,
  call_at: null, result: null, decision_blocked: false, ...o,
});
const eng = (state: string, reason: string | null = null) => ({ id: ENG, cycle: 1, state, reason });

/** The partner world (routes) with the update sender on the same store. */
function world() {
  const pw = partnerWorld();
  pw.env.products = new Set(['r1', 'phone']);
  pw.updates.enabled = true;
  const conn = pw.store.connections.get(CONN_H)!;
  conn.products = ['r1', 'phone'];
  Object.assign(conn, { keySource: 'home_env', keyStatus: 'unset', fingerprint: null });
  pw.store.phoneJobs.add(PHONE_JOB);
  const ashby = createFakeAshby();
  const lines: HikuUpdateLogLine[] = [];
  const env = { ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_UPDATES_ENABLED: 'true', ASHBY_PARTNER_SECRET_KEY: Buffer.alloc(32, 3).toString('base64') };
  const handler = createHikuUpdateHandler({
    store: pw.store,
    partnerEnabled: () => true,
    updatesConfig: () => loadAshbyPartnerUpdatesConfig(env),
    homeWritesActive: () => true,
    homeApiKey: () => KEY_HOME,
    alwaysActs: () => true,
    webOrigin: () => ORIGIN,
    client: createAshbyUpdateClient({ transport: ashby.transport, nodeEnv: 'test' }),
    now: () => new Date(pw.clock.now),
    log: (l) => lines.push(l),
  });
  const run = (id: string) => handler({
    id: 'job-1', name: HIKU_UPDATE_QUEUE, payload: { kind: 'update', assessment_id: id }, status: 'active', attempts: 1, maxAttempts: 8,
    priority: 0, scheduledAt: new Date(pw.clock.now).toISOString(), createdAt: new Date(pw.clock.now).toISOString(),
  } as QueueJob<unknown>);
  const start = async (n: number) => {
    const res = await request(pw.app).post(`${MOUNT}/assessment.start`).set('Authorization', basicUser(pw.keyH))
      .send(startBody({ type: TYPE_HP, application: appId(n) }));
    return res;
  };
  /** An imported application whose candidate holds invented personal data. */
  const applicant = (n: number) => {
    const cand = pw.store.addHomeApplicant(appId(n), PERSON.email);
    Object.assign(pw.store.candidates.get(cand)!, { name: PERSON.name });
    return cand;
  };
  return { pw, store: pw.store, ashby, lines, run, start, applicant };
}

describe('every finished phone view completes the assessment (a restart depends on it)', () => {
  const view = (raw: Facts) => {
    return computeAshbyView({
      alwaysActs: true,
      webOrigin: ORIGIN,
      view: {
        assessment: {
          id: '71000000-0000-4000-8000-0000000000a1', state: 'active', cancelCode: null, product: 'phone', channel: 'phone',
          origin: 'home_link', candidateId: '71000000-0000-4000-8000-0000000000c1', inviteGeneration: 1, inviteExpiresAt: null,
          interviewRoundId: null, bookingId: null, ashbyViewCode: null, ashbyViewDigest: null, ashbySentAt: null, ashbyFailedAt: null,
          createdAt: '2026-12-16T06:00:00.000Z', updatedAt: '2026-12-16T06:00:00.000Z', inviteMailBy: 'ashby',
        },
        connection: { id: CONN_H, status: 'active', isHome: true, ashbyKeySource: 'home_env', ashbyKeyStatus: 'ok', updatesPaused: false, inviteMailBy: 'ashby' },
        mail: null, booking: null, round: null, verdict: null, decisionUseBlockedAt: null,
        phone: { ok: true, facts: {
          linked: true, late: false, candidateId: '71000000-0000-4000-8000-0000000000c1', block: raw.block as never ?? null,
          engagement: raw.engagement as never ?? null, callsMade: 3, callsMax: 3, callAt: null,
          result: (raw.result as never) ?? null, decisionBlocked: raw.decisionBlocked === true,
        } },
      },
    });
  };

  it('every terminal cycle state completes, except a finished call still being scored; no open state completes', () => {
    for (const state of ENGAGEMENT_STATES) {
      for (const reason of [null, 'candidate_not_interested', 'stage_conflict', 'cancelled_in_ashby', 'screening_abandoned', 'pre_consent_hangup_limit']) {
        for (const block of [null, 'stage_conflict', 'lane_off']) {
          const r = view({ engagement: eng(state, reason), block });
          const finished = TERMINAL.has(state) && state !== 'completed';
          expect(r.complete, `${state}/${reason}/${block} -> ${r.code}`).toBe(finished);
          expect(r.body, `${state}/${reason}`).not.toBeNull();
        }
      }
    }
  });

  it('a result completes (scored or not scored); a withheld result does not, until the block is released', () => {
    const res = { assessmentId: SCORED, recommendation: 'advance', overallScore: 70, thin: false };
    expect(view({ engagement: eng('completed'), result: res }).complete).toBe(true);
    expect(view({ engagement: eng('completed'), result: { ...res, recommendation: null } }).complete).toBe(true);
    expect(view({ engagement: eng('completed'), result: res, decisionBlocked: true }).complete).toBe(false);
  });
});

describe('the update worker on a phone assessment', () => {
  it('sends each change once, completes on a final answer, and then Ashby can start the application again', async () => {
    const w = world();
    const cand = w.applicant(1);
    const started = await w.start(1);
    expect(started.status).toBe(200);
    const id = started.body.results.assessment_id as string;

    // First pass: the waiting status (the start's inline status), sent and recorded, not complete.
    await w.run(id);
    expect(w.ashby.updates.map((u) => u.status)).toEqual(['Waiting for Christy']);
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'active', ashbyViewCode: 'phone_waiting' });
    // Unchanged: nothing sent.
    await w.run(id);
    expect(w.ashby.updates).toHaveLength(1);

    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('dialing') }));
    await w.run(id);
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('completed') }));
    await w.run(id);
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('completed'), result: { assessment_id: SCORED, recommendation: 'hold', overall_score: 58.04, thin: true } }));
    await w.run(id);
    expect(w.ashby.updates.map((u) => u.status)).toEqual(['Waiting for Christy', 'Christy is calling', 'Call finished, scoring', 'Completed']);
    const last = w.ashby.updates.at(-1)!.body as Record<string, any>;
    expect(last.assessment_result).toEqual({ identifier: 'hiku_score', label: 'HIKU score', type: 'numeric_score', value: 58 });
    expect(last.assessment_profile_url.value).toBe(`${ORIGIN}/candidates/${cand}`);
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'completed', ashbyViewCode: 'result' });

    // The old row is settled, so a new start for the same application is a new assessment, not a 409.
    const again = await w.start(1);
    expect(again.status).toBe(200);
    expect(again.body.results.assessment_id).not.toBe(id);
  });

  it('an ended cycle without a result completes too, so the application can be started again', async () => {
    const w = world();
    const cand = w.applicant(2);
    const id = (await w.start(2)).body.results.assessment_id as string;
    expect((await w.start(2)).body.results.assessment_id).toBe(id);
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('abandoned_no_answer', 'no_answer_budget_exhausted'), calls_made: 3 }));
    await w.run(id);
    expect(w.ashby.updates.at(-1)!.status).toBe('Not reached');
    expect(w.store.assessments.get(id)!.state).toBe('completed');
    // A changed request on the same application would be a 409 while the row was live; now it starts.
    const res = await request(w.pw.app).post(`${MOUNT}/assessment.start`).set('Authorization', basicUser(w.pw.keyH))
      .send(startBody({ type: TYPE_HP, application: appId(2), jobName: 'Another job title' }));
    expect(res.status).toBe(200);
  });

  it('R-B: a settled row is final; a re-screen on the same application is never sent to it, and the job settles quietly', async () => {
    const w = world();
    const cand = w.applicant(5);
    const id = (await w.start(5)).body.results.assessment_id as string;
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('abandoned_no_answer', 'no_answer_budget_exhausted'), calls_made: 3 }));
    expect(await w.run(id)).toBeUndefined();
    expect(w.store.assessments.get(id)!.state).toBe('completed');
    expect(w.ashby.updates.map((u) => u.status)).toEqual(['Not reached']);
    const settledLines = () => w.lines.filter((l) => l.view === 'phone_settled');
    // HR asks for a re-screen in HIKU: cycle 2 waits, then calls, then is booked. None of it reaches the
    // settled assessment: no send, no retry, no defer, no error line.
    for (const e of [{ ...eng('eligible'), cycle: 2 }, { ...eng('dialing'), cycle: 2 }, { ...eng('scheduled'), cycle: 2 }, { ...eng('completed'), cycle: 2 }]) {
      w.store.phoneFacts.set(id, facts(cand, { engagement: e }));
      expect(await w.run(id), e.state).toBeUndefined();
    }
    expect(w.ashby.updates).toHaveLength(1);
    expect(settledLines()).toHaveLength(4);
    expect(settledLines().every((l) => l.level === 'info' && l.outcome === 'update_nothing_to_send')).toBe(true);
    expect(w.lines.filter((l) => l.level === 'error')).toEqual([]);
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'completed', ashbyViewCode: 'phone_not_reached' });
    // Unreadable facts on a settled row: not retried either.
    w.store.phoneFacts.set(id, { linked: 'yes' });
    expect(await w.run(id)).toBeUndefined();
    expect(w.lines.at(-1)).toMatchObject({ level: 'info', outcome: 'update_nothing_to_send', view: 'phone_settled' });
  });

  it('R-B never blocks a final status that did not reach Ashby: a requeued phone_unscored row sends its reason', async () => {
    const w = world();
    const cand = w.applicant(8);
    const id = (await w.start(8)).body.results.assessment_id as string;
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('completed') }));
    w.store.phoneTerminalAt.set(id, w.pw.clock.now);
    w.pw.clock.now += 7 * 86_400_000;
    await w.store.reconcilePhoneAssessments(new Date(w.pw.clock.now).toISOString(), 200);
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'cancelled', cancelCode: 'phone_unscored' });
    // The send of the final reason is refused once: recorded as failed.
    w.ashby.scripted.push({ status: 200, body: { success: false, errors: [{ message: 'try later' }] } });
    await w.run(id);
    expect(w.ashby.updates).toHaveLength(0);
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).toEqual(expect.any(Number));
    // 0213's requeue picks the settled row up within 48 hours; the job sends the reason.
    w.pw.clock.now += 2 * 3600_000;
    const requeued = await w.store.requeueFailedUpdates(new Date(w.pw.clock.now).toISOString(), 100);
    // Picked up (the reconcile's own job for the row may still be waiting: one job per row).
    expect(requeued).toMatchObject({ status: 'ok', scanned: 1 });
    expect(await w.run(id)).toBeUndefined();
    expect(w.ashby.updates).toHaveLength(1);
    expect((w.ashby.updates[0]!.body as Record<string, any>).cancelled_reason.value)
      .toBe('The call was not scored in 7 days. Ask for a re-screen in HIKU.');
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).toBeNull();
  });

  it('R-B never blocks a COMPLETE view on a completed row: a failed final send is sent on the requeue', async () => {
    const w = world();
    const cand = w.applicant(9);
    const id = (await w.start(9)).body.results.assessment_id as string;
    const res = { assessment_id: SCORED, recommendation: 'advance', overall_score: 70, thin: false };
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('completed'), result: res }));
    await w.run(id);
    expect(w.store.assessments.get(id)!.state).toBe('completed');
    // The result is re-scored; its send is refused once and recorded as failed.
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('completed'), result: { ...res, overall_score: 72 } }));
    w.ashby.scripted.push({ status: 200, body: { success: false, errors: [{ message: 'try later' }] } });
    await w.run(id);
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).toEqual(expect.any(Number));
    w.pw.clock.now += 2 * 3600_000;
    expect(await w.store.requeueFailedUpdates(new Date(w.pw.clock.now).toISOString(), 100)).toMatchObject({ scanned: 1 });
    await w.run(id);
    expect((w.ashby.updates.at(-1)!.body as Record<string, any>).assessment_result.value).toBe(72);
    expect(w.store.assessments.get(id)!.ashbyFailedAtMs).toBeNull();
  });

  it('R-B: a completed result that is later put on hold (decision use blocked) is not taken back', async () => {
    const w = world();
    const cand = w.applicant(6);
    const id = (await w.start(6)).body.results.assessment_id as string;
    const res = { assessment_id: SCORED, recommendation: 'advance', overall_score: 77, thin: false };
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('completed'), result: res }));
    await w.run(id);
    expect(w.store.assessments.get(id)!.state).toBe('completed');
    w.store.phoneFacts.set(id, facts(cand, { engagement: eng('completed'), result: res, decision_blocked: true }));
    expect(await w.run(id)).toBeUndefined();
    expect(w.ashby.updates.map((u) => u.status)).toEqual(['Completed']);
    expect(w.lines.at(-1)).toMatchObject({ outcome: 'update_nothing_to_send', view: 'phone_settled' });
  });

  it('an OPEN row whose result is on hold still says "Result under review" (R-B is for settled rows only)', async () => {
    const w = world();
    const cand = w.applicant(7);
    const id = (await w.start(7)).body.results.assessment_id as string;
    w.store.phoneFacts.set(id, facts(cand, {
      engagement: eng('completed'), decision_blocked: true,
      result: { assessment_id: SCORED, recommendation: 'advance', overall_score: 77, thin: false },
    }));
    await w.run(id);
    expect(w.ashby.updates.map((u) => u.status)).toEqual(['Result under review']);
    expect(w.store.assessments.get(id)!.state).toBe('active');
  });

  it('facts that do not parse: an error line, deferred an hour, nothing sent; a cancel from Ashby: nothing sent', async () => {
    const w = world();
    const cand = w.applicant(3);
    const id = (await w.start(3)).body.results.assessment_id as string;
    w.store.phoneFacts.set(id, { ...facts(cand), engagement: { id: ENG, cycle: 1, state: 'ringing', reason: null } });
    expect(await w.run(id)).toEqual({ outcome: 'defer', reasonCode: 'hiku_update_phone_facts', delaySeconds: 3600 });
    expect(w.ashby.updates).toHaveLength(0);
    expect(w.lines.at(-1)).toMatchObject({ level: 'error', outcome: 'update_deferred', code: 'phone_facts_unreadable' });
    w.store.phoneFacts.delete(id);
    await request(w.pw.app).post(`${MOUNT}/assessment.cancel`).set('Authorization', basicUser(w.pw.keyH)).send({ assessment_id: id });
    await w.run(id);
    expect(w.ashby.updates).toHaveLength(0);
  });

  it('no body or log line carries a name, an address or a number; the only link is the candidate page', async () => {
    const w = world();
    const cand = w.applicant(4);
    const id = (await w.start(4)).body.results.assessment_id as string;
    for (const f of [
      facts(cand, { engagement: eng('scheduled'), call_at: '2026-12-17T05:30:00+00:00' }),
      facts(cand, { engagement: eng('awaiting_retry'), calls_made: 1 }),
      facts(cand, { engagement: eng('wrong_number', 'wrong_number') }),
    ]) {
      w.store.phoneFacts.set(id, f);
      w.store.assessments.get(id)!.state = 'active';
      await w.run(id);
    }
    expect(w.ashby.updates.map((u) => u.status)).toEqual(['Call booked', 'Christy will call again', 'Wrong number']);
    const text = JSON.stringify([w.ashby.updates.map((u) => u.body), w.lines]);
    for (const p of Object.values(PERSON)) expect(text).not.toContain(p);
    expect(text).not.toContain(KEY_HOME);
    for (const url of text.match(/https?:\/\/[^"\\]+/g) ?? []) expect(url).toBe(`${ORIGIN}/candidates/${cand}`);
  });
});

describe('the partner runtime and the phone reconcile (R-G)', () => {
  const recordingClient = () => {
    const calls: string[] = [];
    const handler: ProxyHandler<object> = {
      get: (_t, prop) => { calls.push(String(prop)); return new Proxy(() => undefined, handler); },
      apply: () => { calls.push('call'); return new Proxy(() => undefined, handler); },
    };
    return { client: new Proxy(() => undefined, handler) as never, calls };
  };

  it('R-G: null with the partner switch off (no query, whatever else is on); built with the partner switch alone', () => {
    for (const e of [
      {},
      { ASHBY_PARTNER_PRODUCTS: 'phone' },
      { ASHBY_PARTNER_ENABLED: 'false', ASHBY_PARTNER_PRODUCTS: 'r1,phone', ASHBY_PARTNER_UPDATES_ENABLED: 'true', ASHBY_PARTNER_MAIL_ENABLED: 'true' },
      { ASHBY_PARTNER_ENABLED: 'TRUE' },
    ]) {
      const { client, calls } = recordingClient();
      expect(createAshbyPartnerRuntime({ env: () => e, client }), JSON.stringify(e)).toBeNull();
      expect(calls).toEqual([]);
    }
    for (const e of [
      { ASHBY_PARTNER_ENABLED: 'true' },
      { ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_PRODUCTS: 'r1' },
      { ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_PRODUCTS: 'r1,phone' },
    ]) {
      const { client, calls } = recordingClient();
      const rt = createAshbyPartnerRuntime({ env: () => e, client });
      expect(rt, JSON.stringify(e)).not.toBeNull();
      expect(calls).toEqual([]);
      expect([rt!.shouldClaim(HIKU_MAIL_QUEUE), rt!.shouldClaim(HIKU_UPDATE_QUEUE)]).toEqual([false, false]);
    }
  });

  it('R-G: the partner switch alone, a tick runs the phone reconcile (pending stops) and nothing else; updates on, all three passes', async () => {
    const store = new FakePartnerStore();
    const ashby = createFakeAshby();
    const T = Date.parse('2026-12-16T06:00:00.000Z');
    const clock = () => new Date(T).toISOString();
    const queue = new Queue(new MemoryAdapter({ clock }), { clock });
    const claim = vi.spyOn(queue, 'claim');
    const phone = vi.spyOn(store, 'reconcilePhoneAssessments');
    const book = vi.spyOn(store, 'reconcileBookAssessments');
    const requeue = vi.spyOn(store, 'requeueFailedUpdates');
    const expired: string[] = [];
    const mailReads: string[] = [];
    // The partner switch alone: no products, no mail, no updates.
    let env: NodeJS.ProcessEnv = { ASHBY_PARTNER_ENABLED: 'true' };
    const rt = createAshbyPartnerRuntime({
      env: () => env,
      queue,
      invitationStore: {
        claimMail: async () => { mailReads.push('claimMail'); return { status: 'not_found' }; },
        settleMail: async () => ({ status: 'not_found' }),
        releaseMail: async () => ({ status: 'not_found' }),
        expireInvitations: async (now) => { expired.push(now); return { status: 'ok', closed: 0 }; },
      },
      mailStore: {
        readOutbox: async () => { mailReads.push('readOutbox'); return null; },
        readRenderFacts: async () => null, countSentSince: async () => 0, isSuppressed: async () => false,
      },
      updateStore: store,
      ashbyClient: createAshbyUpdateClient({ transport: ashby.transport, nodeEnv: 'test' }),
      now: () => new Date(T),
      logger: { writer: () => undefined },
      updateLog: () => undefined,
      mailLog: () => undefined,
    })!;
    // A cancelled phone row whose stop is pending (a call was in progress).
    const id = '71000000-0000-4000-8000-0000000000a9';
    store.connections.set(CONN_H, { id: CONN_H, status: 'active', products: ['phone'], dailyStartCap: 20, isHome: true });
    store.assessments.set(id, {
      id, connectionId: CONN_H, typeId: TYPE_HP, applicationId: appId(9), externalCandidateId: 'c9', digest: 'a'.repeat(64),
      state: 'cancelled', cancelCode: 'cancelled_in_ashby', candidateId: '', roundId: null, product: 'phone', channel: 'phone',
      origin: 'home_link', inviteId: null, inviteGeneration: 1, inviteExpiresAtMs: T, inviteEmail: '', createdAtMs: T - 3600_000,
    });
    // The cancel ran while a call was in progress; the cycle is now waiting again.
    store.phoneStopPending.set(id, T - 3600_000);
    store.phoneStops.set(id, 'pending');
    store.phoneFacts.set(id, facts(null, { linked: true, engagement: eng('awaiting_retry') }));
    await queue.enqueue(HIKU_UPDATE_QUEUE, { kind: 'update', assessment_id: id }, { maxAttempts: 8 });
    store.calls = [];
    await rt.tickAll();
    expect(phone).toHaveBeenCalledWith(clock(), 200);
    expect(store.phoneStops.get(id)).toBe('stopped');
    expect(store.phoneStopPending.has(id)).toBe(false);
    // Nothing else: the one phone function, no queue claim, no mail, no expiry, no /book pass, no requeue,
    // no view read, nothing sent to Ashby.
    expect(store.calls).toEqual(['reconcilePhoneAssessments']);
    expect(claim).not.toHaveBeenCalled();
    expect(mailReads).toEqual([]);
    expect(book).not.toHaveBeenCalled();
    expect(requeue).not.toHaveBeenCalled();
    expect(expired).toEqual([]);
    expect(ashby.requests).toHaveLength(0);
    // With updates on, all three passes run.
    env = { ...env, ASHBY_PARTNER_UPDATES_ENABLED: 'true' };
    await rt.tickAll();
    expect(book).toHaveBeenCalledTimes(1);
    expect(requeue).toHaveBeenCalledTimes(1);
    expect(phone).toHaveBeenCalledTimes(2);
    await rt.stop();
  });

  it('a failing phone pass never stops the /book pass or the requeue (each in its own try)', async () => {
    const store = new FakePartnerStore();
    store.failing.add('reconcilePhoneAssessments');
    const book = vi.spyOn(store, 'reconcileBookAssessments');
    const requeue = vi.spyOn(store, 'requeueFailedUpdates');
    const lines: string[] = [];
    const rt = createAshbyPartnerRuntime({
      env: () => ({ ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_UPDATES_ENABLED: 'true', ASHBY_PARTNER_PRODUCTS: 'phone' }),
      queue: new Queue(new MemoryAdapter()),
      invitationStore: {
        claimMail: async () => ({ status: 'not_found' }), settleMail: async () => ({ status: 'not_found' }),
        releaseMail: async () => ({ status: 'not_found' }), expireInvitations: async () => ({ status: 'ok', closed: 0 }),
      },
      mailStore: { readOutbox: async () => null, readRenderFacts: async () => null, countSentSince: async () => 0, isSuppressed: async () => false },
      updateStore: store,
      logger: { writer: (l) => lines.push(l) },
      updateLog: () => undefined,
      mailLog: () => undefined,
    })!;
    await rt.tickAll();
    expect(book).toHaveBeenCalledTimes(1);
    expect(requeue).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).toContain('hiku_phone_reconcile_throw');
    await rt.stop();
  });
});
