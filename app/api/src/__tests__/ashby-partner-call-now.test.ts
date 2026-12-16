/**
 * Call now (Christy) (0214) on the partner side: the switch, the routes, the store adapters, the view
 * line, the reconcile tick and the admin script. The fake store answers as the SQL does
 * (support/ashby-partner-fake-store.ts); the SQL itself is proven by ashby_partner_call_now_assert.sql.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAshbyPartnerCallNowEnabled } from '../integrations/ashby-partner/config.js';
import { PHONE_START_REFUSAL_MESSAGES, START_REFUSAL_MESSAGES } from '../integrations/ashby-partner/errors.js';
import { createAshbyPartnerRuntime } from '../integrations/ashby-partner/runtime.js';
import {
  CALL_NOW_OUTCOMES,
  createSupabasePartnerPhoneStore,
  mapCallNowPress,
  mapCallNowReconcile,
  parseCallNowFacts,
  type CallNowOutcome,
  type PartnerAssessmentView,
} from '../integrations/ashby-partner/store.js';
import { computeAshbyView as computeView } from '../integrations/ashby-partner/view.js';
import { CALL_NOW_SENTENCES, callNowSentence, istDayTime } from '../integrations/ashby-partner/view-phone.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import { FakePartnerStore } from './support/ashby-partner-fake-store.js';
import {
  CONN_H,
  MOUNT,
  PHONE_JOB,
  TYPE_H,
  TYPE_HP,
  appId,
  basicUser,
  partnerWorld,
  startBody,
  type PartnerWorld,
} from './support/ashby-partner-world.js';

/** The Call now type on the HOME connection (added per test; the shared world has none). */
const TYPE_HC = '6a000000-0000-4000-8000-0000000000c3';
const ENG = '6a000000-0000-4000-8000-0000000000e1';
const CAND = '6a000000-0000-4000-8000-0000000000d1';

let w: PartnerWorld;
beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  w = partnerWorld();
  w.store.types.set(TYPE_HC, {
    id: TYPE_HC, connectionId: CONN_H, name: 'Call now (Christy)', description: 'Asks Christy to call now.',
    product: 'phone', active: true, callNow: true,
  });
});

/** Every switch the phone product needs, on; Call now as given. */
function on(callNow: boolean): void {
  w.env.products = new Set(['r1', 'phone']);
  w.updates.enabled = true;
  w.callNow.enabled = callNow;
  w.store.connections.get(CONN_H)!.products = ['r1', 'phone'];
  w.store.phoneJobs.add(PHONE_JOB);
}
const post = (route: string, body: unknown) =>
  request(w.app).post(`${MOUNT}/${route}`).set('Authorization', basicUser(w.keyH)).send(body as object);
const listed = async () => ((await post('assessment.list', {})).body.results as Array<{ assessment_type_id: string }>)
  .map((t) => t.assessment_type_id);
const callNowBody = (n = 1, over: Parameters<typeof startBody>[0] = {}) =>
  startBody({ type: TYPE_HC, application: appId(n), ...over });

describe('the switch', () => {
  it('needs the partner switch and its own, both the literal "true"', () => {
    expect(loadAshbyPartnerCallNowEnabled({})).toBe(false);
    expect(loadAshbyPartnerCallNowEnabled({ ASHBY_PARTNER_CALL_NOW_ENABLED: 'true' })).toBe(false);
    expect(loadAshbyPartnerCallNowEnabled({ ASHBY_PARTNER_ENABLED: 'true' })).toBe(false);
    expect(loadAshbyPartnerCallNowEnabled({ ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_CALL_NOW_ENABLED: 'TRUE' })).toBe(false);
    expect(loadAshbyPartnerCallNowEnabled({ ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_CALL_NOW_ENABLED: '1' })).toBe(false);
    expect(loadAshbyPartnerCallNowEnabled({ ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_CALL_NOW_ENABLED: 'true' })).toBe(true);
  });
});

describe('routes: dark by default', () => {
  it('switch off: the type is not listed and a start is type_unavailable with no call-now or phone function run', async () => {
    on(false);
    expect(await listed()).toEqual([TYPE_H, TYPE_HP]);
    w.store.calls = [];
    const res = await post('assessment.start', callNowBody());
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: START_REFUSAL_MESSAGES.type_unavailable });
    expect(w.store.calls).not.toContain('startPhoneAssessment');
    expect(w.store.calls).not.toContain('pressCallNow');
    expect(w.store.callNowPresses).toEqual([]);
  });

  it('switch on but the phone product off: still not offered', async () => {
    w.callNow.enabled = true;
    expect(await listed()).toEqual([TYPE_H]);
    const res = await post('assessment.start', callNowBody());
    expect(res.status).toBe(422);
    expect(w.store.calls).not.toContain('pressCallNow');
  });

  it('the ordinary phone type is unchanged with the switch on: no press', async () => {
    on(true);
    const res = await post('assessment.start', startBody({ type: TYPE_HP, application: appId(1) }));
    expect(res.status).toBe(200);
    expect(w.store.calls).not.toContain('pressCallNow');
  });
});

describe('routes: switch on', () => {
  it('lists the type and a start presses once', async () => {
    on(true);
    expect(await listed()).toEqual([TYPE_H, TYPE_HP, TYPE_HC]);
    const res = await post('assessment.start', callNowBody());
    expect(res.status).toBe(200);
    const id = res.body.results.assessment_id as string;
    expect(w.store.callNowPresses).toEqual([id]);
    const row = w.store.assessments.get(id)!;
    expect(row.callNow).toEqual({ requestedAtMs: w.clock.now, day: '2026-12-08', outcome: 'waiting_not_imported' });
  });

  it('a repeated start answers with the same row and keeps the time of the first press', async () => {
    on(true);
    const first = await post('assessment.start', callNowBody());
    const id = first.body.results.assessment_id as string;
    w.clock.now += 5 * 60_000;
    const again = await post('assessment.start', callNowBody(1, { candidateName: 'Someone Else' } as never));
    expect(again.status).toBe(200);
    expect(again.body.results.assessment_id).toBe(id);
    expect(w.store.assessments.get(id)!.callNow!.requestedAtMs).toBe(w.clock.now - 5 * 60_000);
  });

  it('the 101st request of the IST day is refused with a plain sentence', async () => {
    on(true);
    // 99 requests already made today (seeded: the rate limit would stop 100 HTTP starts first).
    for (let n = 1; n <= 99; n += 1) {
      const id = `6a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      w.store.assessments.set(id, {
        id, connectionId: CONN_H, typeId: TYPE_HC, applicationId: `seed-${n}`, externalCandidateId: 'c', digest: 'a'.repeat(64),
        state: 'cancelled', cancelCode: 'cancelled_in_ashby', candidateId: '', roundId: null, product: 'phone', channel: 'phone',
        origin: 'home_link', inviteId: null, inviteGeneration: 1, inviteExpiresAtMs: w.clock.now, inviteEmail: '',
        createdAtMs: w.clock.now - 60_000, callNow: { requestedAtMs: w.clock.now - 60_000, day: '2026-12-08', outcome: 'cancelled' },
      });
    }
    expect((await post('assessment.start', callNowBody(100))).status).toBe(200);
    const res = await post('assessment.start', callNowBody(101));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: PHONE_START_REFUSAL_MESSAGES.call_now_cap_reached });
    expect(PHONE_START_REFUSAL_MESSAGES.call_now_cap_reached).not.toMatch(/\u2014|role-play/i);
  });

  it('a failed press never changes the start answer', async () => {
    on(true);
    w.store.failing.add('pressCallNow');
    const res = await post('assessment.start', callNowBody());
    expect(res.status).toBe(200);
    expect(res.body.results.assessment_id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('cancel (N10, fake store as the SQL)', () => {
  it('a Call now cancel beside the open ordinary row drops only its request', async () => {
    on(true);
    w.store.homeLinks.set(appId(1), CAND);
    const ord = (await post('assessment.start', startBody({ type: TYPE_HP, application: appId(1) }))).body.results.assessment_id as string;
    const cn = (await post('assessment.start', callNowBody(1))).body.results.assessment_id as string;
    w.store.phoneFacts.set(cn, { ...w.store.defaultPhoneFacts(w.store.assessments.get(cn)!), engagement: { id: ENG, cycle: 1, state: 'eligible', reason: null } });
    const res = await post('assessment.cancel', { assessment_id: cn });
    expect(res.status).toBe(200);
    expect(w.store.assessments.get(cn)!.callNow!.outcome).toBe('cancelled');
    expect(w.store.phoneStops.get(cn)).toBe('nothing_to_stop');
    expect(w.store.assessments.get(ord)!.state).toBe('active');
  });

  it('alone, a Call now cancel stops Christy as the first type does', async () => {
    on(true);
    w.store.homeLinks.set(appId(2), CAND);
    const cn = (await post('assessment.start', callNowBody(2))).body.results.assessment_id as string;
    w.store.phoneFacts.set(cn, { ...w.store.defaultPhoneFacts(w.store.assessments.get(cn)!), engagement: { id: ENG, cycle: 1, state: 'eligible', reason: null } });
    await post('assessment.cancel', { assessment_id: cn });
    expect(w.store.phoneStops.get(cn)).toBe('stopped');
  });
});

describe('N15 in the fake store (as the SQL)', () => {
  it('a missed call\'s retry (awaiting_retry) is brought forward to eligible and stamped', async () => {
    on(true);
    w.store.homeLinks.set(appId(3), CAND);
    const id = (await post('assessment.start', callNowBody(3))).body.results.assessment_id as string;
    w.store.phoneFacts.set(id, { ...w.store.defaultPhoneFacts(w.store.assessments.get(id)!),
      engagement: { id: ENG, cycle: 1, state: 'awaiting_retry', reason: null } });
    const r = await w.store.pressCallNow(CONN_H, id, new Date(w.clock.now).toISOString());
    expect(r).toEqual({ status: 'ok', outcome: 'stamped', changed: true });
    expect((w.store.phoneFacts.get(id) as { engagement: { state: string } }).engagement.state).toBe('eligible');
  });

  it('a retry that cannot move keeps its state and says why', async () => {
    on(true);
    w.store.homeLinks.set(appId(4), CAND);
    const id = (await post('assessment.start', callNowBody(4))).body.results.assessment_id as string;
    w.store.phoneFacts.set(id, { ...w.store.defaultPhoneFacts(w.store.assessments.get(id)!),
      engagement: { id: ENG, cycle: 1, state: 'awaiting_retry', reason: null } });
    w.store.callNowEligible.set(appId(4), 'refused_two_today');
    const r = await w.store.pressCallNow(CONN_H, id, new Date(w.clock.now).toISOString());
    expect(r).toMatchObject({ outcome: 'refused_two_today' });
    expect((w.store.phoneFacts.get(id) as { engagement: { state: string } }).engagement.state).toBe('awaiting_retry');
  });
});

describe('the store adapters', () => {
  const rpc = (answer: unknown, error: unknown = null) => {
    const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const client = { rpc: async (fn: string, args: Record<string, unknown>) => { calls.push({ fn, args }); return { data: answer, error }; } } as unknown as SupabaseClient;
    return { calls, store: createSupabasePartnerPhoneStore(client) };
  };
  const A = '6a000000-0000-4000-8000-0000000000aa';
  const NOW = '2026-12-16T06:00:00.000Z';

  it('press: one function, exact parameters, closed answers', async () => {
    const { calls, store } = rpc({ status: 'ok', outcome: 'stamped', changed: true });
    expect(await store.pressCallNow!(CONN_H, A, NOW)).toEqual({ status: 'ok', outcome: 'stamped', changed: true });
    expect(calls).toEqual([{ fn: 'partner_press_call_now', args: { p_connection_id: CONN_H, p_assessment_id: A, p_now: NOW } }]);
    for (const o of CALL_NOW_OUTCOMES) {
      expect(mapCallNowPress({ status: 'final', outcome: o })).toEqual({ status: 'final', outcome: o });
    }
    expect(mapCallNowPress({ status: 'ok', outcome: 'stamped' })).toEqual({ status: 'unexpected' });
    expect(mapCallNowPress({ status: 'ok', outcome: 'dialled', changed: true })).toEqual({ status: 'unexpected' });
    expect(mapCallNowPress({ status: 'not_found' })).toEqual({ status: 'not_found' });
    expect(mapCallNowPress({ status: 'weird' })).toEqual({ status: 'unexpected' });
    await expect(rpc(null, { message: 'x' }).store.pressCallNow!(CONN_H, A, NOW)).rejects.toThrow('ashby_partner_call_now_press_rpc_error');
  });

  it('reconcile: one function, counts only', async () => {
    const { calls, store } = rpc({ status: 'ok', scanned: 3, stamped: 1, changed: 2 });
    expect(await store.reconcileCallNow!(NOW, 200)).toEqual({ status: 'ok', scanned: 3, stamped: 1, changed: 2 });
    expect(calls).toEqual([{ fn: 'partner_reconcile_call_now', args: { p_now: NOW, p_limit: 200 } }]);
    expect(mapCallNowReconcile({ status: 'ok', scanned: -1, stamped: 0, changed: 0 })).toEqual({ status: 'unexpected' });
    expect(mapCallNowReconcile({ status: 'invalid_request' })).toEqual({ status: 'invalid_request' });
  });

  it('the outcome list is the SQL check, in order', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../../supabase/migrations/0214_hiku_ashby_call_now.sql', import.meta.url), 'utf8');
    const check = sql.slice(sql.indexOf('add constraint chk_partner_assessments_call_now_outcome'));
    const listed = [...check.slice(0, check.indexOf('not valid')).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(listed).toEqual([...CALL_NOW_OUTCOMES]);
  });

  it('the view facts parse closed', () => {
    const good = { requested_at: NOW, day: '2026-12-16', outcome: 'stamped', call_at: null, opens_at: NOW };
    expect(parseCallNowFacts(good)).toEqual({ ok: true, requestedAt: NOW, day: '2026-12-16', outcome: 'stamped', callAt: null, opensAt: NOW });
    expect(parseCallNowFacts({ ...good, outcome: null })).toMatchObject({ ok: true, outcome: null });
    for (const bad of [
      { ...good, outcome: 'dialled' },
      { ...good, extra: 1 },
      { ...good, day: '16/12/2026' },
      { ...good, call_at: 'soon' },
      null, [], 'x',
    ]) expect(parseCallNowFacts(bad)).toEqual({ ok: false });
  });
});

const computeAshbyView = (view: PartnerAssessmentView, _id: string, webOrigin: string) =>
  computeView({ view: { ...view, assessment: { ...view.assessment, id: _id } }, webOrigin } as Parameters<typeof computeView>[0]);

describe('what the TA reads (N12)', () => {
  it('every sentence is plain: no em dash, no role-play, no digits but the 9 AM and 3 calls', () => {
    for (const [o, s] of Object.entries(CALL_NOW_SENTENCES)) {
      if (s === null) continue;
      expect(s, o).not.toMatch(/\u2014|\u2013|role-play|roleplay/i);
      expect(s.endsWith('.'), o).toBe(true);
    }
    expect(Object.keys(CALL_NOW_SENTENCES).sort()).toEqual([...CALL_NOW_OUTCOMES].sort());
    expect(CALL_NOW_SENTENCES.lapsed).toBe('No call went out today. Start Call now again tomorrow.');
    expect(CALL_NOW_SENTENCES.refused_three_calls).toBe('Already called 3 times. Ask for a re-screen in HIKU.');
    expect(CALL_NOW_SENTENCES.stamped).toBe('Christy is calling next.');
    // Final for the request, not for Christy: her ordinary queue may call on the next IST day.
    expect(CALL_NOW_SENTENCES.refused_two_today).toBe('Already called twice today. Christy can try again tomorrow.');
    // Guard B counts any other cycle of the person or line, so the sentence names no job.
    expect(CALL_NOW_SENTENCES.refused_called_today).toBe('Christy already called this person today. She can try again tomorrow.');
  });

  it('a booked call is worded with its IST day and time', () => {
    expect(istDayTime('2026-12-17T10:00:00.000Z')).toBe('Thu 17 Dec, 3:30 PM');
    expect(istDayTime('2026-12-17T18:45:00.000Z')).toBe('Fri 18 Dec, 12:15 AM');
    expect(callNowSentence({ ok: true, requestedAt: 'x', day: '2026-12-17', outcome: 'refused_booked', callAt: '2026-12-17T10:00:00.000Z', opensAt: 'x' }))
      .toBe('The candidate booked a call for Thu 17 Dec, 3:30 PM IST.');
    expect(callNowSentence({ ok: true, requestedAt: 'x', day: '2026-12-17', outcome: 'refused_booked', callAt: null, opensAt: 'x' }))
      .toBe('The candidate booked a call.');
    expect(callNowSentence({ ok: true, requestedAt: 'x', day: '2026-12-17', outcome: null, callAt: null, opensAt: 'x' })).toBeNull();
  });

  const view = (outcome: CallNowOutcome | null, engagementState: string | null, callNow = true): PartnerAssessmentView => ({
    assessment: {
      id: 'a', state: 'active', cancelCode: null, product: 'phone', channel: 'phone', origin: 'home_link',
      candidateId: CAND, inviteGeneration: 1, inviteExpiresAt: null, interviewRoundId: null, bookingId: null,
      ashbyViewCode: null, ashbyViewDigest: null, ashbySentAt: null, ashbyFailedAt: null,
      createdAt: '2026-12-16T06:00:00.000Z', updatedAt: '2026-12-16T06:00:00.000Z', inviteMailBy: 'ashby',
    },
    connection: { id: CONN_H, status: 'active', isHome: true, ashbyKeySource: 'home_env', ashbyKeyStatus: 'ok', updatesPaused: false, inviteMailBy: 'ashby' },
    mail: null, booking: null, round: null, verdict: null, decisionUseBlockedAt: null,
    phone: {
      ok: true,
      facts: {
        linked: true, late: false, candidateId: CAND, block: null,
        engagement: engagementState === null ? null : { id: ENG, cycle: 1, state: engagementState as never, reason: null },
        callsMade: 0, callsMax: 3, callAt: null, result: null, decisionBlocked: false,
      },
    } as never,
    ...(callNow ? {
      callNow: { ok: true as const, requestedAt: '2026-12-16T06:00:00.000Z', day: '2026-12-16', outcome, callAt: null, opensAt: '2026-12-17T03:30:00.000Z' },
    } : {}),
  });
  const ASSESSMENT = '6a000000-0000-4000-8000-0000000000ab';
  const lineOf = (v: PartnerAssessmentView) => {
    const out = computeAshbyView(v, ASSESSMENT, 'https://hiku.example.com');
    const meta = (out.body as { metadata?: Array<{ identifier: string; value: unknown }> } | null)?.metadata ?? [];
    return { out, line: meta.find((m) => m.identifier === 'call_now')?.value ?? null };
  };

  it('an open Call now row carries one "Call now" line beside the first type\'s status', () => {
    const { out, line } = lineOf(view('stamped', 'eligible'));
    expect(line).toBe('Christy is calling next.');
    // The status is the first type's.
    const plain = computeAshbyView(view('stamped', 'eligible', false), ASSESSMENT, 'https://hiku.example.com');
    expect((out.body as { assessment_status: unknown }).assessment_status)
      .toEqual((plain.body as { assessment_status: unknown }).assessment_status);
    expect(out.code).toBe(plain.code);
    expect(lineOf(view('waiting_window', 'eligible')).line).toBe('Christy will call when calling hours open at 9 AM.');
    expect(lineOf(view('waiting_cold_off', 'eligible')).line).toBe('Cold calling is off.');
    expect(lineOf(view('lapsed', 'eligible')).line).toBe('No call went out today. Start Call now again tomorrow.');
  });

  it('no line before the first press, after the call, on an ended cycle, or for an ordinary row', () => {
    expect(lineOf(view(null, 'eligible')).line).toBeNull();
    expect(lineOf(view('called', 'awaiting_retry')).line).toBeNull();
    expect(lineOf(view('refused_do_not_call', 'opted_out')).line).toBeNull();
    // Scoring (completed, no result yet) is not ended: the request's answer is still shown.
    expect(lineOf(view('refused_finished', 'completed')).line).toBe('The screening is finished. Ask for a re-screen in HIKU.');
    expect(lineOf(view('refused_three_calls', 'abandoned_no_answer')).line).toBeNull();
    expect(lineOf(view('stamped', 'eligible', false)).line).toBeNull();
  });
});

describe('the reconcile tick', () => {
  const build = (env: NodeJS.ProcessEnv, store: FakePartnerStore) => createAshbyPartnerRuntime({
    env: () => env,
    queue: new Queue(new MemoryAdapter()),
    invitationStore: {
      claimMail: async () => ({ status: 'not_found' }),
      settleMail: async () => ({ status: 'not_found' }),
      releaseMail: async () => ({ status: 'not_found' }),
      expireInvitations: async () => ({ status: 'ok', closed: 0 }),
    },
    mailStore: { readOutbox: async () => null, readRenderFacts: async () => null, countSentSince: async () => 0, isSuppressed: async () => false },
    updateStore: store,
    now: () => new Date('2026-12-16T06:00:00.000Z'),
    logger: { writer: () => undefined },
    updateLog: () => undefined,
    mailLog: () => undefined,
  })!;

  it('presses open requests only while the call-now switch is on', async () => {
    const store = new FakePartnerStore();
    const spy = vi.spyOn(store, 'reconcileCallNow');
    const env: NodeJS.ProcessEnv = { ASHBY_PARTNER_ENABLED: 'true' };
    const rt = build(env, store);
    await rt.tickAll();
    expect(spy).not.toHaveBeenCalled();
    env.ASHBY_PARTNER_CALL_NOW_ENABLED = 'true';
    await rt.tickAll();
    expect(spy).toHaveBeenCalledWith('2026-12-16T06:00:00.000Z', 200);
    await rt.stop();
  });

  it('a failing call-now pass never stops the phone reconcile', async () => {
    const store = new FakePartnerStore();
    store.failing.add('reconcileCallNow');
    const phone = vi.spyOn(store, 'reconcilePhoneAssessments');
    const rt = build({ ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_CALL_NOW_ENABLED: 'true' }, store);
    await rt.tickAll();
    await rt.tickAll();
    expect(phone).toHaveBeenCalledTimes(2);
    await rt.stop();
  });
});
