/**
 * M042 part B, slice S3b (migration 0211): who sends the invitation mail, per connection.
 *
 * 'hiku' (every connection by default): unchanged, `mail_unavailable` without the mail switch, a
 * provider or HIKU_INVITE_KEY. 'ashby' (the HOME connection only): the recruiter sends the /book link
 * with Ashby's own email, so a start needs none of them, writes no outbox row and no mail job, and
 * Ashby is told "Waiting for the candidate to book" (with the help text) instead of "Invited", inline
 * and in the first computed view, both valid against the contract fixture. The mode a start answers
 * is the one read under the connection lock (a switch in between is safe both ways), a replay keeps
 * the mode of its start, and a later switch changes nothing for a started assessment (the view words
 * from the ASSESSMENT's mode). The full Ashby timeline of a home 'ashby' assessment; the CLI
 * (`set-invite-mail`, refusals, `resend-invite` refusals, `list`); the fake caller; and no address,
 * name, token or link in any response, log line, request-log row or audit entry. Invented data only.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QueueJob } from '../lib/queue/types.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { loadAshbyPartnerUpdatesConfig } from '../integrations/ashby-partner/config.js';
import { createAshbyUpdateClient } from '../integrations/ashby-partner/ashby-update.js';
import { HIKU_UPDATE_QUEUE, createHikuUpdateHandler } from '../integrations/ashby-partner/update-worker.js';
import { ASHBY_VIEW_WORDS, ashbyStartStatus, computeAshbyView } from '../integrations/ashby-partner/view.js';
import type { PartnerAuthRecord } from '../integrations/ashby-partner/store.js';
import { createSupabasePartnerInvitationStore, createSupabasePartnerStore } from '../integrations/ashby-partner/store.js';
import {
  createSupabaseAdminMailStore,
  createSupabaseAdminStore,
  runAshbyPartnerAdmin,
  type AdminAudit,
  type AdminMailStore,
  type AdminStore,
} from '../../scripts/ashby-partner-admin.js';
import { FAKE_START_STATUS, createFakeAshby, runFakeAshby, runFakeAshbyTimeline } from '../../scripts/ashby-partner-fake.js';
import { loadHikuMailConfig } from '../integrations/ashby-partner/config.js';
import { validateSchema, type Schema } from './support/json-schema-lite.js';
import {
  CONN_A,
  CONN_H,
  MOUNT,
  NOW_MS,
  TYPE_H,
  appId,
  basicUser,
  partnerWorld,
  startBody,
  type PartnerWorld,
} from './support/ashby-partner-world.js';

const contract = JSON.parse(
  readFileSync(new URL('../integrations/ashby-partner/contract/ashby-assessment-partner.json', import.meta.url), 'utf8'),
) as Record<string, any>;
const check = (name: string, value: unknown) => validateSchema(contract, { $ref: `#/components/${name}` } as Schema, value);

const WAITING = 'Waiting for the candidate to book';
const WAITING_HELP = 'Send the candidate the HIKU booking link from Ashby if you have not yet.';
const ORIGIN = 'https://hiku.example.com';
/** Invented: never a long key literal (built from parts). */
const KEY_HOME = ['inv', 'ented', '-home-', 'k'.repeat(24)].join('');

let w: PartnerWorld;
beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  w = partnerWorld();
});

const homeBody = (n = 1, over: Parameters<typeof startBody>[0] = {}) => startBody({ type: TYPE_H, application: appId(n), ...over });
const startHome = (body: unknown = homeBody()) =>
  request(w.app).post(`${MOUNT}/assessment.start`).set('Authorization', basicUser(w.keyH)).send(body as object);
const startA = (body: unknown = startBody()) =>
  request(w.app).post(`${MOUNT}/assessment.start`).set('Authorization', basicUser(w.keyA)).send(body as object);
const homeApplicant = (n = 1) => w.store.addHomeApplicant(appId(n), `home-${n}@example.com`);
const byAshby = () => { w.store.connections.get(CONN_H)!.inviteMailBy = 'ashby'; };
/** Our own mail cannot be sent at all: no switch, no provider, no sender, no key. */
const noHikuMail = () => { Object.assign(w.mail, { enabled: false, provider: null, from: null, key: null, previous: null }); };

const WAITING_BODY = (id: string) => ({
  success: true,
  results: {
    assessment_id: id,
    update_request: {
      assessment_id: id,
      timestamp: NOW_MS,
      assessment_status: { identifier: 'status', label: 'Status', type: 'string', value: WAITING, description: WAITING_HELP },
    },
  },
});

describe("'ashby' mode on the home connection", () => {
  it('starts with the mail switch off and no provider or key: 200, the waiting status, no outbox row, no job', async () => {
    byAshby();
    noHikuMail();
    const cand = homeApplicant(1);
    const res = await startHome();
    expect(res.status).toBe(200);
    const id = res.body.results.assessment_id;
    expect(res.body).toEqual(WAITING_BODY(id));
    expect(w.store.assessments.get(id)).toMatchObject({
      connectionId: CONN_H, candidateId: cand, origin: 'home_link', channel: 'book', state: 'active', inviteMailBy: 'ashby',
      inviteEmail: 'asha.example@example.com', roundId: null,
    });
    expect(w.store.outbox).toHaveLength(0);
    expect(w.store.jobs).toHaveLength(0);
    // No HMAC is computed in this mode (the suppression list is our sender's).
    expect(w.store.startArgs[0]!.suppressionHmacs).toEqual([]);
    expect(w.store.logs.at(-1)).toMatchObject({ connectionId: CONN_H, endpoint: 'assessment.start', outcome: 'started', httpStatus: 200 });
  });

  it('with our mail configured too, still no HIKU mail and no HMAC', async () => {
    byAshby();
    homeApplicant(1);
    const res = await startHome();
    expect(res.body.results.update_request.assessment_status.value).toBe(WAITING);
    expect(w.store.startArgs[0]!.suppressionHmacs).toEqual([]);
    expect(w.store.outbox).toHaveLength(0);
  });

  it('a replay answers the same id and the same words; a changed body is 409; nothing more is written', async () => {
    byAshby();
    noHikuMail();
    homeApplicant(1);
    const first = await startHome();
    const replay = await startHome();
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(w.store.logs.at(-1)!.outcome).toBe('replayed');
    expect((await startHome(homeBody(1, { jobName: 'Another job title' }))).status).toBe(409);
    expect(w.store.assessments.size).toBe(1);
    expect(w.store.outbox).toHaveLength(0);
    expect(w.store.jobs).toHaveLength(0);
  });

  it('the home guards still answer in this mode (home_not_imported, a precheck refusal, the caps)', async () => {
    byAshby();
    noHikuMail();
    expect((await startHome()).body).toEqual({
      message: 'HIKU has not received this application yet. Check that the job is set up for AI interviews in HIKU, wait a minute, then try again.',
    });
    homeApplicant(2);
    w.store.homePrecheck = () => 'dsar_hold';
    expect((await startHome(homeBody(2))).body).toEqual({ message: 'This candidate cannot be invited right now.' });
    w.store.homePrecheck = () => null;
    w.store.connections.get(CONN_H)!.dailyStartCap = 1;
    expect((await startHome(homeBody(2))).status).toBe(200);
    homeApplicant(3);
    expect((await startHome(homeBody(3))).body).toEqual({ message: 'Daily limit reached; it resets at midnight IST.' });
  });

  it('an unusable address is still the incomplete-request answer, nothing written', async () => {
    byAshby();
    noHikuMail();
    homeApplicant(1);
    const res = await startHome(homeBody(1, { email: 'no-at-sign' }));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'The request from Ashby was incomplete (candidate.email).' });
    expect(w.store.assessments.size).toBe(0);
  });
});

describe("'hiku' mode is unchanged", () => {
  it('every connection defaults to hiku: without our mail a partner and a home start are mail_unavailable', async () => {
    noHikuMail();
    homeApplicant(1);
    for (const res of [await startA(), await startHome()]) {
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message: 'HIKU cannot send invitations right now. Please try again later.' });
    }
    expect(w.store.calls).not.toContain('startR1Invitation');
    expect(w.store.assessments.size).toBe(0);
  });

  it('with our mail: Invited, one outbox row, one mail job, the HMAC passed, the mode stored as hiku', async () => {
    homeApplicant(1);
    const res = await startHome();
    const id = res.body.results.assessment_id;
    expect(res.body.results.update_request.assessment_status).toEqual({ identifier: 'status', label: 'Status', type: 'string', value: 'Invited' });
    expect(w.store.assessments.get(id)!.inviteMailBy).toBe('hiku');
    expect(w.store.outboxOf(id)).toHaveLength(1);
    expect(w.store.mailJobsOf(id)).toHaveLength(1);
    expect(w.store.startArgs[0]!.suppressionHmacs).toHaveLength(1);
  });

  it('an ashby setting on a connection that is NOT home never skips our mail (the SQL treats it as hiku)', async () => {
    // The 0211 check refuses this row; even if one existed, nothing is written without our mail.
    w.store.connections.get(CONN_A)!.inviteMailBy = 'ashby';
    noHikuMail();
    const res = await startA();
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'HIKU cannot send invitations right now. Please try again later.' });
    expect(w.store.assessments.size).toBe(0);
    expect(w.store.outbox).toHaveLength(0);
  });
});

describe('a mode switched between the key lookup and the start function', () => {
  /** The key lookup reports `seen` while the connection row (what the start function locks) says otherwise. */
  const lookupSays = (seen: 'hiku' | 'ashby') => {
    const real = w.store.findKey.bind(w.store);
    w.store.findKey = async (keyId: string): Promise<PartnerAuthRecord | null> => {
      const r = await real(keyId);
      return r ? { ...r, connection: { ...r.connection, inviteMailBy: seen } } : r;
    };
  };

  it("read 'ashby', locked 'hiku': mail_unavailable and NOTHING written (no invitation nobody mails)", async () => {
    lookupSays('ashby');
    noHikuMail();
    homeApplicant(1);
    const res = await startHome();
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'HIKU cannot send invitations right now. Please try again later.' });
    expect(w.store.startArgs[0]!.suppressionHmacs).toEqual([]);
    expect(w.store.assessments.size).toBe(0);
    expect(w.store.outbox).toHaveLength(0);
    expect(w.store.jobs).toHaveLength(0);
    expect(w.store.logs.at(-1)!.outcome).toBe('mail_unavailable');
  });

  it("read 'hiku', locked 'ashby': started in ashby mode, worded from the answer, no mail", async () => {
    byAshby();
    lookupSays('hiku');
    homeApplicant(1);
    const res = await startHome();
    expect(res.status).toBe(200);
    expect(res.body.results.update_request.assessment_status.value).toBe(WAITING);
    expect(w.store.outbox).toHaveLength(0);
  });
});

describe('what Ashby is told', () => {
  it('the start answer and the first computed view say the same thing, in both modes, and validate', async () => {
    for (const mode of ['hiku', 'ashby'] as const) {
      w = partnerWorld();
      w.store.connections.get(CONN_H)!.inviteMailBy = mode;
      homeApplicant(1);
      const res = await startHome();
      const id = res.body.results.assessment_id;
      const read = await w.store.readAssessmentView(CONN_H, id);
      if (read.status !== 'ok') throw new Error('view');
      expect(read.view.assessment.inviteMailBy).toBe(mode);
      const first = computeAshbyView({ view: read.view, alwaysActs: true, webOrigin: ORIGIN });
      expect(first.code).toBe(mode === 'ashby' ? 'awaiting_booking' : 'invited');
      expect(first.body!.assessment_status).toEqual(res.body.results.update_request.assessment_status);
      expect(first.body!.assessment_status).toEqual(ashbyStartStatus(mode));
      expect(check('OverlayAssessmentUpdateRequest', res.body.results.update_request), mode).toEqual([]);
      expect(check('AssessmentUpdateRequest', { ...first.body, timestamp: NOW_MS }), mode).toEqual([]);
      expect(check('AssessmentStartResponse', res.body), mode).toEqual([]);
    }
  });

  it('the words: exact, a mock-call product, no em dash; never "Invited" in ashby mode', () => {
    expect(ASHBY_VIEW_WORDS.awaitingBooking).toBe(WAITING);
    expect(ASHBY_VIEW_WORDS.awaitingBookingHelp).toBe(WAITING_HELP);
    expect(ashbyStartStatus('ashby')).toEqual({ identifier: 'status', label: 'Status', type: 'string', value: WAITING, description: WAITING_HELP });
    expect(ashbyStartStatus('hiku')).toEqual({ identifier: 'status', label: 'Status', type: 'string', value: 'Invited' });
    for (const text of [WAITING, WAITING_HELP]) {
      expect(text).not.toContain('—');
      expect(text).not.toMatch(/role-?play|invited/i);
    }
  });

  it('a hiku assessment keeps its mail and its wording after the connection switches to ashby, and the reverse', async () => {
    homeApplicant(1);
    homeApplicant(2);
    const hikuId = (await startHome()).body.results.assessment_id;
    byAshby();
    const ashbyId = (await startHome(homeBody(2))).body.results.assessment_id;
    w.store.connections.get(CONN_H)!.inviteMailBy = 'hiku';
    // the hiku one under an ashby connection, the ashby one under a hiku connection
    w.store.connections.get(CONN_H)!.inviteMailBy = 'ashby';
    const h = await w.store.readAssessmentView(CONN_H, hikuId);
    if (h.status !== 'ok') throw new Error('view');
    expect(h.view.connection.inviteMailBy).toBe('ashby');
    expect(computeAshbyView({ view: h.view, alwaysActs: true, webOrigin: ORIGIN }).code).toBe('invited');
    expect(w.store.outboxOf(hikuId)).toEqual([expect.objectContaining({ status: 'pending' })]);
    expect(w.store.mailJobsOf(hikuId)).toHaveLength(1);
    // the hiku mail is sent later: Ashby then reads "Invitation emailed", as before
    Object.assign(w.store.outboxOf(hikuId)[0]!, { status: 'sent', sentAtMs: NOW_MS });
    const h2 = await w.store.readAssessmentView(CONN_H, hikuId);
    if (h2.status !== 'ok') throw new Error('view');
    expect(computeAshbyView({ view: h2.view, alwaysActs: true, webOrigin: ORIGIN }).body!.assessment_status!.value).toBe('Invitation emailed');
    w.store.connections.get(CONN_H)!.inviteMailBy = 'hiku';
    const a = await w.store.readAssessmentView(CONN_H, ashbyId);
    if (a.status !== 'ok') throw new Error('view');
    expect(a.view.connection.inviteMailBy).toBe('hiku');
    expect(computeAshbyView({ view: a.view, alwaysActs: true, webOrigin: ORIGIN }).code).toBe('awaiting_booking');
  });

  it('later states read as before in ashby mode: booked, cancelled by the candidate, missed, expired', async () => {
    byAshby();
    const cand = homeApplicant(1);
    const id = (await startHome()).body.results.assessment_id;
    const viewNow = async () => {
      const r = await w.store.readAssessmentView(CONN_H, id);
      if (r.status !== 'ok') throw new Error('view');
      return computeAshbyView({ view: r.view, alwaysActs: true, webOrigin: ORIGIN });
    };
    const { bookingId } = w.store.addBooking(cand, appId(1), { createdAtMs: NOW_MS + 60_000 });
    expect((await viewNow()).body!.assessment_status!.value).toBe('Interview booked');
    Object.assign(w.store.bookings.find((b) => b.id === bookingId)!, { status: 'cancelled', reason: 'cancelled' });
    expect((await viewNow()).body!.assessment_status!.value).toBe('Booking cancelled by the candidate');
    Object.assign(w.store.bookings.find((b) => b.id === bookingId)!, { status: 'failed', reason: 'failed' });
    expect((await viewNow()).body!.assessment_status!.value).toBe('Interview did not take place');
    Object.assign(w.store.assessments.get(id)!, { state: 'cancelled', cancelCode: 'invite_expired' });
    expect((await viewNow()).body!.cancelled_reason!.value).toBe('Invitation expired before the candidate booked');
  });
});

describe('the full Ashby timeline of a home ashby assessment (fake caller, real update handler)', () => {
  it('Waiting inline -> booked -> started -> completed, with no mail step, and nothing more', async () => {
    const ashby = createFakeAshby();
    const store = w.store;
    Object.assign(store.connections.get(CONN_H)!, { inviteMailBy: 'ashby', keySource: 'home_env', keyStatus: 'unset', fingerprint: null });
    noHikuMail();
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_UPDATES_ENABLED: 'true' };
    const handler = createHikuUpdateHandler({
      store, partnerEnabled: () => true, updatesConfig: () => loadAshbyPartnerUpdatesConfig(env), homeWritesActive: () => true,
      homeApiKey: () => KEY_HOME, alwaysActs: () => true, webOrigin: () => ORIGIN,
      client: createAshbyUpdateClient({ transport: ashby.transport, nodeEnv: 'test' }), now: () => new Date(w.clock.now), log: () => undefined,
    });
    const job = (payload: Record<string, unknown>) => ({ id: 'j', name: HIKU_UPDATE_QUEUE, payload, status: 'active', attempts: 1, maxAttempts: 8, priority: 0, scheduledAt: '', createdAt: '' }) as QueueJob<unknown>;
    const cand = homeApplicant(5);
    let round = '';
    const out: string[] = [];
    const steps = await runFakeAshbyTimeline({
      ashby,
      inviteMailBy: 'ashby',
      out: (l) => out.push(l),
      world: {
        async start() {
          const res = await startHome(homeBody(5));
          return { assessmentId: res.body.results.assessment_id, inlineStatus: res.body.results.update_request?.assessment_status?.value ?? null };
        },
        async mailSent() { throw new Error('no mail step in ashby mode'); },
        async booked() {
          w.clock.now += 60_000;
          round = store.addBooking(cand, appId(5), { createdAtMs: w.clock.now }).roundId;
        },
        async started() { store.rounds.get(round)!.status = 'in_progress'; },
        async scored() {
          Object.assign(store.rounds.get(round)!, { status: 'completed', attemptsCounted: 1, assessmentId: '6a000000-0000-4000-8000-00000000eeee' });
          store.bookings.find((b) => b.roundId === round)!.status = 'completed';
          store.verdicts.set('6a000000-0000-4000-8000-00000000eeee', { id: 'x', recommendation: 'advance', overall_score: 72, r1_outcome: 'scored', r1_valid: true, r1_runs_agree: true });
        },
        async deliver() {
          await store.reconcileBookAssessments(new Date(w.clock.now).toISOString(), 200);
          for (const j of store.takeUpdateJobs()) await handler(job(j.payload));
        },
      },
    });
    expect(steps.map((s) => [s.step, s.ok])).toEqual([['start', true], ['booked', true], ['started', true], ['scored', true], ['nothing new', true]]);
    expect(ashby.updates.map((u) => u.status)).toEqual(['Interview booked', 'Started', 'Completed']);
    expect(ashby.updates.every((u) => u.keyFingerprint === createHash('sha256').update(KEY_HOME, 'utf8').digest('hex').slice(0, 8))).toBe(true);
    expect(store.outbox).toHaveLength(0);
    expect(JSON.stringify([ashby.updates.map((u) => u.body), out])).not.toMatch(/asha\.example|Asha|@/);
  });
});

describe('the fake caller against a home ashby connection', () => {
  let server: import('node:http').Server | undefined;
  afterEach(async () => {
    if (server) await new Promise((r) => server!.close(r));
    server = undefined;
  });

  it('list, start (waiting), no HIKU mail, replay (same words), 409, cancel, cancel', async () => {
    byAshby();
    noHikuMail();
    homeApplicant(7);
    server = w.app.listen(0, '127.0.0.1');
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const steps = await runFakeAshby({
      base, key: w.keyH, applicationId: appId(7), fetch: (u, i) => fetch(u, i), out: () => undefined, runId: 'run7',
      probe: async (id) => ({ outbox: w.store.outboxOf(id).length, mailJobs: w.store.mailJobsOf(id).length }),
    });
    expect(steps.map((s) => [s.step, s.status, s.ok])).toEqual([
      ['list', 200, true],
      ['start', 200, true],
      ['no HIKU mail (Ashby sends the link)', 200, true],
      ['start again (same body)', 200, true],
      ['start again (changed body)', 409, true],
      ['cancel', 200, true],
      ['cancel again', 200, true],
    ]);
    expect(FAKE_START_STATUS.ashby).toBe(WAITING);
    expect(steps[1]!.detail).toContain(WAITING);
  });
});

describe('secrets never leave in ashby mode', () => {
  it('no address, name, token or link in any response, header, log line or request-log row', async () => {
    byAshby();
    noHikuMail();
    const address = ['zelda.invented', 'hiku-s3b.example.org'].join('@');
    w.store.addHomeApplicant(appId(9), address);
    const responses = [
      await startHome(homeBody(9, { email: address.toUpperCase() })),
      await startHome(homeBody(9, { email: address.toUpperCase() })),
      await startHome(homeBody(9, { email: address, jobName: 'Other' })),
    ];
    const id = responses[0]!.body.results.assessment_id;
    responses.push(await request(w.app).post(`${MOUNT}/assessment.cancel`).set('Authorization', basicUser(w.keyH)).send({ assessment_id: id }));
    expect(w.store.assessments.get(id)!.inviteEmail).toBe(address);
    const seen = JSON.stringify([responses.map((r) => [r.status, r.body, r.headers, r.text]), w.lines, w.store.logs]);
    for (const secret of [address, address.toUpperCase(), 'zelda', 'ZELDA', 'hiku-s3b', 'Asha', 'Example', '#i=', '/book']) {
      expect(seen, secret).not.toContain(secret);
    }
  });
});

describe('the store reads and maps the mode', () => {
  it('findKey selects invite_mail_by with the connection; an unknown value reads as hiku', async () => {
    const selected: string[] = [];
    const rows = [
      { id: 'k1', key_id: 'abcdefghijkl', secret_sha256: 'a'.repeat(64), status: 'active', connection: { id: 'c1', status: 'active', products: ['r1'], invite_mail_by: 'ashby' } },
      { id: 'k1', key_id: 'abcdefghijkl', secret_sha256: 'a'.repeat(64), status: 'active', connection: { id: 'c1', status: 'active', products: ['r1'], invite_mail_by: 'weird' } },
    ];
    let i = 0;
    const q: any = { eq: () => q, maybeSingle: async () => ({ data: rows[i++], error: null }) };
    const client = { from: () => ({ select: (cols: string) => { selected.push(cols); return q; } }) } as never;
    const store = createSupabasePartnerStore(client);
    expect((await store.findKey('abcdefghijkl'))!.connection.inviteMailBy).toBe('ashby');
    expect((await store.findKey('abcdefghijkl'))!.connection.inviteMailBy).toBe('hiku');
    expect(selected[0]).toContain('partner_connections(id,status,products,invite_mail_by)');
  });

  it('start answers: ashby ok has no outbox id; hiku ok needs one; replay carries the mode; a bad mode is unexpected', async () => {
    const A = '6a000000-0000-4000-8000-0000000000aa';
    const NOW = '2026-12-08T06:00:00.000Z';
    const args = {
      connectionId: CONN_H, assessmentTypeId: TYPE_H, applicationId: appId(1), candidateExternalId: 'c', jobId: 'j', jobName: null,
      requestDigest: 'a'.repeat(64), candidateName: 'N', candidateEmail: 'n@example.com', inviteEmail: 'n@example.com',
      suppressionHmacs: [], inviteId: A, r1Enabled: true, now: NOW,
    };
    const answer = async (row: Record<string, unknown>) => {
      const client = { rpc: async () => ({ data: row, error: null }) } as never;
      return createSupabasePartnerInvitationStore(client).startR1Invitation(args);
    };
    const ok = { status: 'ok', assessment_id: A, candidate_id: A, origin: 'home_link', invite_expires_at: NOW };
    expect(await answer({ ...ok, outbox_id: null, invite_mail_by: 'ashby' })).toEqual({
      status: 'ok', assessmentId: A, candidateId: A, origin: 'home_link', outboxId: null, inviteExpiresAt: NOW, inviteMailBy: 'ashby',
    });
    expect(await answer({ ...ok, outbox_id: A, invite_mail_by: 'ashby' })).toEqual({ status: 'unexpected' });
    expect(await answer({ ...ok, outbox_id: null, invite_mail_by: 'hiku' })).toEqual({ status: 'unexpected' });
    expect(await answer({ ...ok, outbox_id: A, invite_mail_by: 'gmail' })).toEqual({ status: 'unexpected' });
    expect(await answer({ status: 'replay', assessment_id: A, invite_mail_by: 'ashby' })).toEqual({ status: 'replay', assessmentId: A, inviteMailBy: 'ashby' });
    expect(await answer({ status: 'replay', assessment_id: A, invite_mail_by: null })).toEqual({ status: 'unexpected' });
    expect(await answer({ status: 'mail_unavailable' })).toEqual({ status: 'mail_unavailable' });
  });
});

// ── The CLI ────────────────────────────────────────────────────────────────────

const ACTOR = '6e000000-0000-4000-8000-0000000000a1';
const HOME = '6e000000-0000-4000-8000-000000000011';
const OTHER = '6e000000-0000-4000-8000-000000000012';
const ASSESS_H = '6e000000-0000-4000-8000-000000000021';
const ASSESS_A = '6e000000-0000-4000-8000-000000000022';
const ASSESS_UNDER_ASHBY = '6e000000-0000-4000-8000-000000000023';

function cli() {
  const conns = new Map<string, { isHome: boolean; inviteMailBy: 'hiku' | 'ashby' }>([
    [HOME, { isHome: true, inviteMailBy: 'hiku' }],
    [OTHER, { isHome: false, inviteMailBy: 'hiku' }],
  ]);
  const writes: Array<[string, unknown[]]> = [];
  const mailStore: AdminMailStore = {
    async resendInvite(a, actor, rotate, now) { writes.push(['resendInvite', [a, actor, rotate, now]]); return { status: 'ok', outboxId: ASSESS_H, inviteGeneration: 1 }; },
    async mailStatus() { return { found: false, rows: [] }; },
    async suppress() { return false; },
    async unsuppress() { return 0; },
    async setCompanyName() { return false; },
    async setInviteTtl() { return false; },
    async inviteMailFacts(c) { const x = conns.get(c); return x ? { ...x } : null; },
    async setInviteMailBy(c, by, now) {
      writes.push(['setInviteMailBy', [c, by, now]]);
      const x = conns.get(c);
      if (!x || (by === 'ashby' && !x.isHome)) return false;
      x.inviteMailBy = by;
      return true;
    },
    async assessmentInviteMail(a) {
      if (a === ASSESS_H) return { assessment: 'hiku', connection: 'hiku' };
      if (a === ASSESS_A) return { assessment: 'ashby', connection: 'hiku' };
      if (a === ASSESS_UNDER_ASHBY) return { assessment: 'hiku', connection: 'ashby' };
      return null;
    },
  };
  const audits: Array<{ command: string; metadata: Record<string, unknown> }> = [];
  const audit: AdminAudit = async (_actor, command, _event, metadata) => { audits.push({ command, metadata }); };
  const out: string[] = [];
  const err: string[] = [];
  const run = (argv: string[]) => runAshbyPartnerAdmin(argv, {
    store: {} as AdminStore,
    audit,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    now: () => new Date('2026-12-16T06:00:00Z'),
    mail: {
      store: mailStore,
      readStdin: async () => '',
      config: () => loadHikuMailConfig({ NODE_ENV: 'test' }),
      port: () => null,
      webOrigin: () => ORIGIN,
    },
  });
  return { conns, writes, audits, out, err, run };
}

describe('CLI: set-invite-mail', () => {
  it('sets ashby on the home connection, audited like its neighbours (with the previous value)', async () => {
    const c = cli();
    expect(await c.run(['set-invite-mail', '--connection', HOME, '--by', 'ashby', '--actor', ACTOR])).toBe(0);
    expect(c.conns.get(HOME)!.inviteMailBy).toBe('ashby');
    expect(c.audits).toEqual([{
      command: 'set-invite-mail',
      metadata: { resource: 'partner_connection', connection_id: HOME, invite_mail_by: 'ashby', previous_invite_mail_by: 'hiku' },
    }]);
    expect(c.out.join('\n')).toContain('sent by Ashby');
    expect(c.out.join('\n')).toContain('Later starts only');
    expect(await c.run(['set-invite-mail', '--connection', HOME, '--by', 'hiku', '--actor', ACTOR])).toBe(0);
    expect(c.conns.get(HOME)!.inviteMailBy).toBe('hiku');
    expect(c.audits[1]!.metadata).toMatchObject({ invite_mail_by: 'hiku', previous_invite_mail_by: 'ashby' });
  });

  it('refuses ashby on a connection that is not home, with a clear message, writing and auditing nothing', async () => {
    const c = cli();
    expect(await c.run(['set-invite-mail', '--connection', OTHER, '--by', 'ashby', '--actor', ACTOR])).toBe(2);
    expect(c.err[0]).toBe("--by ashby is for the home connection only: a candidate of another company needs the personal HIKU link, which only HIKU's own mail carries");
    expect(c.writes).toEqual([]);
    expect(c.audits).toEqual([]);
    expect(c.conns.get(OTHER)!.inviteMailBy).toBe('hiku');
  });

  it('hiku is allowed anywhere; a bad --by, an unknown connection and a missing actor are usage errors', async () => {
    const c = cli();
    expect(await c.run(['set-invite-mail', '--connection', OTHER, '--by', 'hiku', '--actor', ACTOR])).toBe(0);
    expect(await c.run(['set-invite-mail', '--connection', HOME, '--by', 'resend', '--actor', ACTOR])).toBe(2);
    expect(c.err.at(-2)).toBe('--by must be hiku or ashby');
    expect(await c.run(['set-invite-mail', '--connection', '6e000000-0000-4000-8000-0000000000ff', '--by', 'hiku', '--actor', ACTOR])).toBe(2);
    expect(c.err.at(-2)).toBe('no such connection');
    expect(await c.run(['set-invite-mail', '--connection', HOME, '--by', 'ashby'])).toBe(2);
    expect(c.audits).toHaveLength(1);
  });

  it('the usage text lists it', async () => {
    const c = cli();
    await c.run(['nope']);
    expect(c.err.join('\n')).toContain('set-invite-mail --connection <uuid> --by hiku|ashby --actor <uuid>');
  });
});

describe('CLI: resend-invite in ashby mode', () => {
  it('refuses for an assessment started in ashby mode, queueing nothing and auditing nothing', async () => {
    const c = cli();
    expect(await c.run(['resend-invite', '--assessment', ASSESS_A, '--actor', ACTOR])).toBe(1);
    expect(c.err[0]).toMatch(/^resend refused: invite_mail_by_ashby \(this invitation was started for Ashby's own email/);
    expect(c.writes).toEqual([]);
    expect(c.audits).toEqual([]);
  });

  it('refuses while the connection is in ashby mode, even for an assessment started in hiku mode', async () => {
    const c = cli();
    expect(await c.run(['resend-invite', '--assessment', ASSESS_UNDER_ASHBY, '--actor', ACTOR])).toBe(1);
    expect(c.err[0]).toMatch(/^resend refused: invite_mail_by_ashby \(the connection's invitations are sent by Ashby now/);
    expect(c.writes).toEqual([]);
  });

  it('hiku on both sides resends as before', async () => {
    const c = cli();
    expect(await c.run(['resend-invite', '--assessment', ASSESS_H, '--actor', ACTOR])).toBe(0);
    expect(c.writes.map((x) => x[0])).toEqual(['resendInvite']);
    expect(c.audits).toHaveLength(1);
  });
});

describe('CLI: the Supabase adapters', () => {
  const builder = () => {
    const calls: Array<[string, unknown[]]> = [];
    const q: any = {};
    for (const m of ['select', 'update', 'eq', 'order', 'limit']) q[m] = (...a: unknown[]) => { calls.push([m, a]); return q; };
    q.maybeSingle = async () => ({ data: { is_home: true, invite_mail_by: 'ashby', connection_id: HOME }, error: null });
    q.then = (resolve: (v: unknown) => void) => resolve({ data: [{ id: HOME }], error: null });
    return { calls, client: { from: (t: string) => { calls.push(['from', [t]]); return q; } } as never };
  };

  it('setInviteMailBy writes ashby only where is_home (and hiku anywhere)', async () => {
    const b = builder();
    expect(await createSupabaseAdminMailStore(b.client).setInviteMailBy(HOME, 'ashby', 'now')).toBe(true);
    expect(b.calls).toContainEqual(['update', [{ invite_mail_by: 'ashby', updated_at: 'now' }]]);
    expect(b.calls).toContainEqual(['eq', ['is_home', true]]);
    const h = builder();
    await createSupabaseAdminMailStore(h.client).setInviteMailBy(OTHER, 'hiku', 'now');
    expect(h.calls).not.toContainEqual(['eq', ['is_home', true]]);
  });

  it('inviteMailFacts and assessmentInviteMail read the modes, never an address', async () => {
    const b = builder();
    const store = createSupabaseAdminMailStore(b.client);
    expect(await store.inviteMailFacts(HOME)).toEqual({ isHome: true, inviteMailBy: 'ashby' });
    expect(await store.assessmentInviteMail(ASSESS_H)).toEqual({ assessment: 'ashby', connection: 'ashby' });
    const selects = b.calls.filter((x) => x[0] === 'select').map((x) => String(x[1][0]));
    expect(selects.join(',')).not.toMatch(/email|name/);
  });

  it('list shows each connection\'s invite_mail_by', async () => {
    const selected: string[] = [];
    const q: any = { eq: () => q, then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }) };
    const client = { from: () => ({ select: (cols: string) => { selected.push(cols); return q; } }) } as never;
    await createSupabaseAdminStore(client).list(null);
    expect(selected[0]).toContain('invite_mail_by');
  });
});
