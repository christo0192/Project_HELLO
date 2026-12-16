/**
 * A fake Ashby: plays Ashby's side of the partner API against a LOCAL API (M042 part A; part B
 * slice S3: the start is a /book invitation).
 *
 *   ASHBY_PARTNER_FAKE_KEY=hlp_... npx tsx scripts/ashby-partner-fake.ts \
 *     [--base http://localhost:8787] [--type <assessment_type_id>] [--password-shape] \
 *     [--application <Ashby application id>] [--phone --job <Ashby job id>]
 *
 * Runs, with Basic auth exactly as Ashby documents it (the key as the username, an
 * empty password; `--password-shape` sends it as the password instead):
 *   1. assessment.list                    -> the types; picks --type or the first one
 *   2. assessment.start                   -> 200 with an id and the inline Invited update (a home
 *                                            connection in 'ashby' mode: "Waiting for the candidate
 *                                            to book", migration 0211)
 *   3. (with a probe) the invitation      -> ONE outbox row and ONE mail job for it ('ashby' mode:
 *                                            none, Ashby's own email carries the /book link)
 *   4. assessment.start, the same body    -> a replay: 200 with the SAME id (and, with a probe,
 *                                            still one outbox row and one mail job)
 *   5. assessment.start, a changed body   -> 409 (already being assessed)
 *   6. assessment.cancel                  -> 200 with cancelled_reason (closes the invitation)
 *   7. assessment.cancel again            -> 200, idempotent
 * and prints what it saw: statuses, ids, counts and codes. It never prints the key or a body
 * field beyond those. The candidate is invented (example.com).
 *
 * A non-home connection (an outside customer or Ashby's sandbox): each run uses a fresh
 * UUID-shaped application id, so a run never collides with the previous one. The HOME
 * connection invites only applications the custom integration already imported: pass that
 * application's id with `--application` (otherwise the start answers "HIKU has not received
 * this application yet").
 *
 * The mail itself goes out only from the partner runtime (`ASHBY_PARTNER_MAIL_ENABLED`); with
 * the mail switch, provider or invitation key missing the start answers `mail_unavailable`. A home
 * connection set to `set-invite-mail --by ashby` needs none of them: the recruiter sends the link.
 * The outbox probe is a test hook: the command line has none and skips step 3.
 *
 * The key comes from the environment, not the command line (so it stays out of shell
 * history). Only http://localhost / 127.0.0.1 bases are accepted: this is a test tool.
 * It exits 1 when a step does not answer as expected.
 *
 * Slice S6 adds the OTHER direction: `createFakeAshby()` is a fake Ashby that RECEIVES
 * `assessment.update` (a transport for the partner's update client, NODE_ENV=test only), checks
 * the Basic-auth shape Ashby documents, answers success (or what a test scripts), and records each
 * update with the fingerprint of the key it came with (never the key). `runFakeAshbyTimeline`
 * drives a full timeline against an in-memory world through injected steps (start, mail sent,
 * booked, started, scored), delivering the update jobs after each, and checks that Ashby saw
 * Invited -> Invitation emailed -> Interview booked -> Started -> Completed with a score and the
 * report link, and nothing more on a final pass ('ashby' mode: "Waiting for the candidate to book"
 * inline, no mail step, then the same). It prints statuses and codes only.
 *
 * Christy's phone screening (0213), `--phone` (the HOME connection's key; `--job` is an Ashby job id
 * set up for Christy, `--application` an application id): list -> the phone type ("AI phone
 * screening (Christy)", or --type) -> start (200, inline status "Waiting for Christy" or what the
 * phone rows already say; nothing is dialled) -> the same body again (the same id) -> a changed body
 * (409) -> cancel ("Cancelled in Ashby"; Christy is stopped for that application) -> cancel again.
 * A start for a job that is not set up answers 422 (phone_job_not_set_up). Statuses and ids only.
 */

import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; text(): Promise<string> }>;

export interface FakeAshbyOptions {
  base: string;
  key: string;
  typeId?: string;
  passwordShape?: boolean;
  /** The Ashby application id to start (the home connection needs an imported one). */
  applicationId?: string;
  /** Reads the outbox rows and mail jobs of an assessment (tests); absent on the command line. */
  probe?: (assessmentId: string) => Promise<{ outbox: number; mailJobs: number }>;
  fetch: Fetch;
  out: (line: string) => void;
  runId?: string;
}

export interface FakeAshbyStep {
  step: string;
  status: number;
  ok: boolean;
  detail: string;
}

const LOCAL_BASE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
/** The inline status of a fresh start: HIKU mails the link, or (0211, home only) Ashby's email does. */
export const FAKE_START_STATUS = Object.freeze({ hiku: 'Invited', ashby: 'Waiting for the candidate to book' });

export async function runFakeAshby(o: FakeAshbyOptions): Promise<FakeAshbyStep[]> {
  if (!LOCAL_BASE.test(o.base)) throw new Error('--base must be http://localhost[:port] or http://127.0.0.1[:port]');
  const auth = `Basic ${Buffer.from(o.passwordShape ? `:${o.key}` : `${o.key}:`).toString('base64')}`;
  const steps: FakeAshbyStep[] = [];
  const call = async (route: string, body: unknown): Promise<{ status: number; json: any }> => {
    const res = await o.fetch(`${o.base}/api/integrations/ashby-partner/${route}`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json };
  };
  const record = (step: string, status: number, ok: boolean, detail: string) => {
    steps.push({ step, status, ok, detail });
    o.out(`${ok ? 'ok  ' : 'FAIL'} ${step}: HTTP ${status} ${detail}`);
  };
  const code = (json: any) => json?.errorInfo?.code ?? json?.message ?? 'no body';

  const listed = await call('assessment.list', {});
  const types: Array<{ assessment_type_id: string; name: string }> = Array.isArray(listed.json?.results) ? listed.json.results : [];
  record('list', listed.status, listed.status === 200 && listed.json?.success === true,
    listed.status === 200 ? `${types.length} type(s): ${types.map((t) => `${t.assessment_type_id} "${t.name}"`).join(', ')}` : String(code(listed.json)));
  const typeId = o.typeId ?? types[0]?.assessment_type_id;
  if (!typeId) {
    o.out('no assessment type to start; add one with ashby-partner-admin add-type and set-products r1');
    return steps;
  }

  const run = o.runId ?? randomUUID().slice(0, 8);
  const body = {
    assessment_type_id: typeId,
    candidate: {
      ashby_id: `fake-cand-${run}`,
      first_name: 'Asha',
      last_name: 'Example',
      email: `asha.example+${run}@example.com`,
      ashby_profile_url: `https://app.ashbyhq.com/candidates/fake-cand-${run}`,
    },
    application: { ashby_id: o.applicationId ?? randomUUID(), status: 'Active' },
    job: {
      ashby_id: 'fake-job-1',
      name: 'Inside Sales Associate',
      ashby_job_url: 'https://app.ashbyhq.com/jobs/fake-job-1',
      hiringTeam: [{ userId: randomUUID(), firstName: 'Riya', lastName: 'Example', email: 'riya.example@example.com', role: 'Recruiter' }],
    },
  };

  const first = await call('assessment.start', body);
  const id: string | undefined = first.json?.results?.assessment_id;
  const status = first.json?.results?.update_request?.assessment_status?.value;
  const byAshby = status === FAKE_START_STATUS.ashby;
  record('start', first.status, first.status === 200 && typeof id === 'string' && (status === FAKE_START_STATUS.hiku || byAshby),
    first.status === 200 ? `assessment ${id}, inline status ${status}` : String(code(first.json)));
  if (!id) return steps;
  // 'ashby' mode: no outbox row and no mail job, ever.
  const mails = byAshby ? 0 : 1;

  if (o.probe) {
    const q = await o.probe(id);
    record(byAshby ? 'no HIKU mail (Ashby sends the link)' : 'invitation queued', first.status,
      q.outbox === mails && q.mailJobs === mails, `${q.outbox} outbox row(s), ${q.mailJobs} mail job(s)`);
  }

  const replay = await call('assessment.start', body);
  const after = o.probe ? await o.probe(id) : null;
  const once = after === null || (after.outbox === mails && after.mailJobs === mails);
  const sameWords = replay.json?.results?.update_request?.assessment_status?.value === status;
  record('start again (same body)', replay.status, replay.status === 200 && replay.json?.results?.assessment_id === id && once && sameWords,
    replay.status === 200
      ? `assessment ${replay.json?.results?.assessment_id} (${replay.json?.results?.assessment_id === id ? 'replayed, same id' : 'a DIFFERENT id'})`
        + (after ? `, still ${after.outbox} outbox row(s) and ${after.mailJobs} mail job(s)` : '')
      : String(code(replay.json)));

  const changed = await call('assessment.start', { ...body, job: { ...body.job, name: 'Inside Sales Associate II' } });
  record('start again (changed body)', changed.status, changed.status === 409, changed.status === 409 ? 'already being assessed' : String(code(changed.json)));

  const cancelled = await call('assessment.cancel', { assessment_id: id });
  record('cancel', cancelled.status, cancelled.status === 200 && cancelled.json?.success === true,
    cancelled.json?.success ? `reason "${cancelled.json?.results?.update_request?.cancelled_reason?.value ?? 'none'}"` : String(code(cancelled.json)));

  const again = await call('assessment.cancel', { assessment_id: id });
  record('cancel again', again.status, again.status === 200 && again.json?.success === true, again.json?.success ? 'idempotent success' : String(code(again.json)));
  return steps;
}

/** The phone type's name as `ashby-partner-admin add-type --product phone` creates it. */
export const FAKE_PHONE_TYPE_NAME = 'AI phone screening (Christy)';
/** Every inline status a phone start may carry (the first computed view, view-phone.ts). */
export const FAKE_PHONE_START_STATUSES: readonly string[] = Object.freeze([
  'Waiting for Christy', 'Not received by HIKU yet', 'Christy is calling', 'Call booked', 'Christy will call again',
  'Not being called', 'Not called', 'Call finished, scoring', 'Result under review', 'Completed', 'Candidate is not interested',
  'Calls stopped from Ashby', 'Screening cancelled in HIKU', 'Not reached', 'Candidate declined the AI call', 'Wrong number',
  'Candidate left the call early', 'Screening could not be completed',
]);

export interface FakeAshbyPhoneOptions extends Omit<FakeAshbyOptions, 'probe'> {
  /** An Ashby job id set up for Christy (a routing lane with an agent). */
  jobId: string;
}

/** Christy's phone screening, Ashby's side: list, start, replay, 409, cancel, cancel again. */
export async function runFakeAshbyPhone(o: FakeAshbyPhoneOptions): Promise<FakeAshbyStep[]> {
  if (!LOCAL_BASE.test(o.base)) throw new Error('--base must be http://localhost[:port] or http://127.0.0.1[:port]');
  const auth = `Basic ${Buffer.from(o.passwordShape ? `:${o.key}` : `${o.key}:`).toString('base64')}`;
  const steps: FakeAshbyStep[] = [];
  const call = async (route: string, body: unknown): Promise<{ status: number; json: any }> => {
    const res = await o.fetch(`${o.base}/api/integrations/ashby-partner/${route}`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json };
  };
  const record = (step: string, status: number, ok: boolean, detail: string) => {
    steps.push({ step, status, ok, detail });
    o.out(`${ok ? 'ok  ' : 'FAIL'} ${step}: HTTP ${status} ${detail}`);
  };
  const code = (json: any) => json?.errorInfo?.code ?? json?.message ?? 'no body';

  const listed = await call('assessment.list', {});
  const types: Array<{ assessment_type_id: string; name: string }> = Array.isArray(listed.json?.results) ? listed.json.results : [];
  const phoneType = o.typeId ?? types.find((t) => t.name === FAKE_PHONE_TYPE_NAME)?.assessment_type_id;
  record('list', listed.status, listed.status === 200 && listed.json?.success === true && phoneType !== undefined,
    listed.status === 200 ? `${types.length} type(s), phone type ${phoneType ?? 'not listed'}` : String(code(listed.json)));
  if (!phoneType) {
    o.out('the phone type is not listed: it needs the home connection, ASHBY_PARTNER_PRODUCTS and the connection products naming phone, and ASHBY_PARTNER_UPDATES_ENABLED on');
    return steps;
  }

  const run = o.runId ?? randomUUID().slice(0, 8);
  const applicationId = o.applicationId ?? randomUUID();
  const body = (jobId: string, jobName = 'Inside Sales Associate') => ({
    assessment_type_id: phoneType,
    candidate: {
      ashby_id: `fake-cand-${run}`,
      first_name: 'Asha',
      last_name: 'Example',
      email: `asha.example+${run}@example.com`,
      ashby_profile_url: `https://app.ashbyhq.com/candidates/fake-cand-${run}`,
    },
    application: { ashby_id: applicationId, status: 'Active' },
    job: { ashby_id: jobId, name: jobName, ashby_job_url: `https://app.ashbyhq.com/jobs/${jobId}` },
  });

  const notSetUp = await call('assessment.start', body(`fake-job-not-set-up-${run}`));
  record('start for a job not set up', notSetUp.status, notSetUp.status === 422,
    notSetUp.status === 422 ? 'refused, as expected' : String(code(notSetUp.json)));

  const first = await call('assessment.start', body(o.jobId));
  const id: string | undefined = first.json?.results?.assessment_id;
  const status = first.json?.results?.update_request?.assessment_status?.value;
  record('start', first.status, first.status === 200 && typeof id === 'string' && FAKE_PHONE_START_STATUSES.includes(status),
    first.status === 200 ? `assessment ${id}, inline status ${status}` : String(code(first.json)));
  if (!id) return steps;

  const replay = await call('assessment.start', body(o.jobId));
  record('start again (same body)', replay.status, replay.status === 200 && replay.json?.results?.assessment_id === id,
    replay.status === 200
      ? `assessment ${replay.json?.results?.assessment_id} (${replay.json?.results?.assessment_id === id ? 'replayed, same id' : 'a DIFFERENT id'})`
      : String(code(replay.json)));

  const changed = await call('assessment.start', body(o.jobId, 'Inside Sales Associate II'));
  record('start again (changed body)', changed.status, changed.status === 409, changed.status === 409 ? 'already being assessed' : String(code(changed.json)));

  const cancelled = await call('assessment.cancel', { assessment_id: id });
  const reason = cancelled.json?.results?.update_request?.cancelled_reason?.value;
  record('cancel', cancelled.status, cancelled.status === 200 && cancelled.json?.success === true && reason === 'Cancelled in Ashby',
    cancelled.json?.success ? `reason "${reason ?? 'none'}"` : String(code(cancelled.json)));

  const again = await call('assessment.cancel', { assessment_id: id });
  record('cancel again', again.status, again.status === 200 && again.json?.success === true, again.json?.success ? 'idempotent success' : String(code(again.json)));
  return steps;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const key = process.env.ASHBY_PARTNER_FAKE_KEY;
  if (!key) {
    process.stderr.write('set ASHBY_PARTNER_FAKE_KEY to a key from ashby-partner-admin create-key\n');
    process.exit(2);
  }
  if (args.includes('--phone')) {
    const jobId = value('job');
    if (!jobId) {
      process.stderr.write('--phone needs --job <an Ashby job id set up for Christy>\n');
      process.exit(2);
    }
    const phoneSteps = await runFakeAshbyPhone({
      base: value('base') ?? 'http://localhost:8787',
      key,
      jobId,
      typeId: value('type'),
      applicationId: value('application'),
      passwordShape: args.includes('--password-shape'),
      fetch: (url, init) => fetch(url, init),
      out: (line) => process.stdout.write(`${line}\n`),
    });
    process.exit(phoneSteps.length > 0 && phoneSteps.every((s) => s.ok) ? 0 : 1);
  }
  const steps = await runFakeAshby({
    base: value('base') ?? 'http://localhost:8787',
    key,
    typeId: value('type'),
    applicationId: value('application'),
    passwordShape: args.includes('--password-shape'),
    fetch: (url, init) => fetch(url, init),
    out: (line) => process.stdout.write(`${line}\n`),
  });
  process.exit(steps.length > 0 && steps.every((s) => s.ok) ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write('the fake could not reach the API\n');
    process.exit(1);
  });
}

// ── The fake Ashby that receives assessment.update (slice S6) ────────────────────────────────

export interface FakeAshbyUpdate {
  assessmentId: string;
  /** `assessment_status.value`, or null. */
  status: string | null;
  /** `assessment_result.type`, or null. */
  resultType: string | null;
  /** `cancelled_reason.value`, or null. */
  cancelled: string | null;
  /** First 8 hex of sha256 of the Basic-auth user name (the key that sent it). Never the key. */
  keyFingerprint: string;
  /** The whole body (tests assert on it; never printed). */
  body: Record<string, unknown>;
}

export interface FakeAshbyScriptedAnswer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface FakeAshbyResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}

export interface FakeAshby {
  /** The transport the partner update client is given in tests. */
  transport: (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: string }) => Promise<FakeAshbyResponse>;
  /** Every update Ashby accepted, in order. */
  updates: FakeAshbyUpdate[];
  /** Every request seen (accepted or not): url, method, redirect mode, key fingerprint. */
  requests: Array<{ url: string; method: string; redirect: string; keyFingerprint: string | null }>;
  /** Answers to give instead of success, first in first out. */
  scripted: FakeAshbyScriptedAnswer[];
  latest(assessmentId: string): FakeAshbyUpdate | undefined;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
}

function answer(status: number, body: unknown, headers: Record<string, string> = {}): FakeAshbyResponse {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (n) => lower[n.toLowerCase()] ?? null }, body: streamOf(body === undefined ? '' : JSON.stringify(body)) };
}

/** A Basic-auth user name with a blank password, as Ashby documents; null for any other shape. */
function basicUserOf(header: string | undefined): string | null {
  if (!header || !header.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon <= 0 || colon !== decoded.length - 1) return null;
  return decoded.slice(0, colon);
}

export function createFakeAshby(): FakeAshby {
  const updates: FakeAshbyUpdate[] = [];
  const requests: FakeAshby['requests'] = [];
  const scripted: FakeAshbyScriptedAnswer[] = [];
  const field = (body: Record<string, unknown>, name: string, key: string): string | null => {
    const v = body[name];
    if (!v || typeof v !== 'object') return null;
    const x = (v as Record<string, unknown>)[key];
    return typeof x === 'string' ? x : null;
  };
  return {
    updates,
    requests,
    scripted,
    latest: (id) => [...updates].reverse().find((u) => u.assessmentId === id),
    async transport(url, init) {
      const user = basicUserOf(init.headers.Authorization);
      const keyFingerprint = user === null ? null : createHash('sha256').update(user, 'utf8').digest('hex').slice(0, 8);
      requests.push({ url, method: init.method, redirect: init.redirect, keyFingerprint });
      if (url !== 'https://api.ashbyhq.com/assessment.update' || init.method !== 'POST') return answer(404, { success: false, errors: [{ message: 'not found' }] });
      if (user === null) return answer(401, { success: false, errors: [{ message: 'unauthorized' }] });
      const next = scripted.shift();
      if (next) return answer(next.status, next.body, next.headers);
      let body: Record<string, unknown>;
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { return answer(200, { success: false, errors: [{ message: 'bad json' }] }); }
      const id = typeof body.assessment_id === 'string' ? body.assessment_id : null;
      if (id === null || typeof body.timestamp !== 'number') return answer(200, { success: false, errors: [{ message: 'missing field' }] });
      updates.push({
        assessmentId: id,
        status: field(body, 'assessment_status', 'value'),
        resultType: field(body, 'assessment_result', 'type'),
        cancelled: field(body, 'cancelled_reason', 'value'),
        keyFingerprint: keyFingerprint!,
        body,
      });
      return answer(200, { success: true, results: { assessmentId: id } });
    },
  };
}

/** The steps of a full timeline against an in-memory world (a test supplies them). */
export interface FakeTimelineWorld {
  /** assessment.start; the inline status Ashby got in the 200 answer. */
  start(): Promise<{ assessmentId: string; inlineStatus: string | null }>;
  mailSent(assessmentId: string): Promise<void>;
  booked(assessmentId: string): Promise<void>;
  started(assessmentId: string): Promise<void>;
  scored(assessmentId: string): Promise<void>;
  /** The reconcile pass, then every waiting update job through the real handler. */
  deliver(): Promise<void>;
}

export async function runFakeAshbyTimeline(o: {
  world: FakeTimelineWorld;
  ashby: FakeAshby;
  out: (line: string) => void;
  /** 'ashby' (0211, a home connection): the inline status differs and there is no mail step. */
  inviteMailBy?: 'hiku' | 'ashby';
}): Promise<FakeAshbyStep[]> {
  const steps: FakeAshbyStep[] = [];
  const record = (step: string, ok: boolean, detail: string) => {
    steps.push({ step, status: ok ? 200 : 0, ok, detail });
    o.out(`${ok ? 'ok  ' : 'FAIL'} ${step}: ${detail}`);
  };
  const byAshby = o.inviteMailBy === 'ashby';
  const started = await o.world.start();
  record('start', started.inlineStatus === FAKE_START_STATUS[byAshby ? 'ashby' : 'hiku'], `inline status ${started.inlineStatus ?? 'none'}`);
  const id = started.assessmentId;
  const expect = async (step: string, act: () => Promise<void>, status: string, extra?: (u: FakeAshbyUpdate) => boolean) => {
    const before = o.ashby.updates.length;
    await act();
    await o.world.deliver();
    const u = o.ashby.latest(id);
    const ok = o.ashby.updates.length > before && u !== undefined && u.status === status && (extra ? extra(u) : true);
    record(step, ok, `Ashby shows ${u?.status ?? 'nothing'}${u?.resultType ? ` (result ${u.resultType})` : ''}`);
  };
  if (!byAshby) await expect('mail sent', () => o.world.mailSent(id), 'Invitation emailed');
  await expect('booked', () => o.world.booked(id), 'Interview booked');
  await expect('started', () => o.world.started(id), 'Started');
  await expect('scored', () => o.world.scored(id), 'Completed', (u) => u.resultType === 'numeric_score'
    && typeof (u.body.assessment_profile_url as Record<string, unknown> | undefined)?.value === 'string');
  const before = o.ashby.updates.length;
  await o.world.deliver();
  record('nothing new', o.ashby.updates.length === before, `${o.ashby.updates.length - before} more update(s)`);
  return steps;
}
