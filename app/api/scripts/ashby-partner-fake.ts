/**
 * A fake Ashby: plays Ashby's side of the partner API against a LOCAL API, M042 part A.
 *
 *   ASHBY_PARTNER_FAKE_KEY=hlp_... npx tsx scripts/ashby-partner-fake.ts \
 *     [--base http://localhost:8787] [--type <assessment_type_id>] [--password-shape]
 *
 * Runs, with Basic auth exactly as Ashby documents it (the key as the username, an
 * empty password; `--password-shape` sends it as the password instead):
 *   1. assessment.list                    -> the types; picks --type or the first one
 *   2. assessment.start                   -> 200 with an id and the inline Invited update
 *   3. assessment.start, the same body    -> a replay: 200 with the SAME id
 *   4. assessment.start, a changed body   -> 409 (already being assessed)
 *   5. assessment.cancel                  -> 200 with cancelled_reason
 *   6. assessment.cancel again            -> 200, idempotent
 * and prints what it saw: statuses, ids and codes. It never prints the key or a body
 * field beyond those. The candidate is invented (example.com); each run uses a fresh
 * application id so a run never collides with the previous one.
 *
 * The key comes from the environment, not the command line (so it stays out of shell
 * history). Only http://localhost / 127.0.0.1 bases are accepted: this is a test tool.
 * It exits 1 when a step does not answer as expected.
 */

import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; text(): Promise<string> }>;

export interface FakeAshbyOptions {
  base: string;
  key: string;
  typeId?: string;
  passwordShape?: boolean;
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
    application: { ashby_id: `fake-app-${run}`, status: 'Active' },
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
  record('start', first.status, first.status === 200 && typeof id === 'string' && status === 'Invited',
    first.status === 200 ? `assessment ${id}, inline status ${status}` : String(code(first.json)));
  if (!id) return steps;

  const replay = await call('assessment.start', body);
  record('start again (same body)', replay.status, replay.status === 200 && replay.json?.results?.assessment_id === id,
    replay.status === 200 ? `assessment ${replay.json?.results?.assessment_id} (${replay.json?.results?.assessment_id === id ? 'replayed, same id' : 'a DIFFERENT id'})` : String(code(replay.json)));

  const changed = await call('assessment.start', { ...body, job: { ...body.job, name: 'Inside Sales Associate II' } });
  record('start again (changed body)', changed.status, changed.status === 409, changed.status === 409 ? 'already being assessed' : String(code(changed.json)));

  const cancelled = await call('assessment.cancel', { assessment_id: id });
  record('cancel', cancelled.status, cancelled.status === 200 && cancelled.json?.success === true,
    cancelled.json?.success ? `reason "${cancelled.json?.results?.update_request?.cancelled_reason?.value ?? 'none'}"` : String(code(cancelled.json)));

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
  const steps = await runFakeAshby({
    base: value('base') ?? 'http://localhost:8787',
    key,
    typeId: value('type'),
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
