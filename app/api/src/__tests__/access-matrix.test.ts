/**
 * access-matrix.test.ts: what every staff route does for each of the four kinds of signed-in person (M056).
 *
 * It calls every registered route as a viewer, as the shared viewer (signed in, no role), as an admin and as
 * an interviewer, on records owned by the interviewer (`mine`), by someone else (`other`) and by nobody
 * (`nobody`), or, for private records, by the caller (`own`) and someone else. For each it writes down the
 * status, whether the handler ran, the shape of the answer, and every database call the handler made with its
 * filters, arguments and written values. That record is compared with one golden file per person in
 * fixtures/access-matrix/. A changed role gate or a dropped owner filter changes a golden.
 *
 * The goldens record what IS, not what should be. When a task means to change what an interviewer may do,
 * the interviewer golden changes and the diff is read line by line; the other three must not change.
 *
 *   Run it:        npx vitest run src/__tests__/access-matrix.test.ts        (in app/api)
 *   Write goldens: UPDATE_ACCESS_MATRIX=interviewer npx vitest run src/__tests__/access-matrix.test.ts
 *                  The value is viewer, shared-viewer, admin, interviewer, a comma list of them, or `all`.
 *                  Name only the person whose access was meant to change. CI refuses to write.
 *
 * A new route fails the test until it is driven (usually by itself; a body or query goes in CASES in
 * support/access-matrix-routes.ts) or named in NOT_DRIVEN there. A new database function needs a stub in
 * support/access-matrix-world.ts. Select columns, ordering, page sizes, and the order and repetition of
 * calls are left out on purpose (support/access-matrix-db.ts), so ordinary refactors leave the goldens alone.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../app.js';
import type { AccessResolution, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { ScriptedDriver } from '../lib/hiku/scripted-driver.js';
import { resetCandidateListReadiness } from '../lib/candidate-list-read.js';
import { supabase } from '../lib/supabase.js';
import { setAuthoringModelForTests } from '../lib/r1/structured/authoring-runner.js';
import { matrixDb } from './support/access-matrix-db.js';
import { describeBody, describeCalls } from './support/access-matrix-record.js';
import { DEFAULTS, FILES, NAMES, NOW, RPC, USERS, buildTables, idOf, type Id, type Kind, type Owner } from './support/access-matrix-world.js';
import { ADMIN_REFUSED, CASES, NOT_DRIVEN, ownersOf, paramKind, type RouteCase } from './support/access-matrix-routes.js';

vi.mock('../lib/supabase.js', async () => {
  const { matrixDb: db } = await import('./support/access-matrix-db.js');
  return { supabase: db.client, RESUME_BUCKET: 'resumes_v2' };
});

// A developer's own .env must not reach the record.
vi.mock('dotenv/config', () => ({}));

// The model, the resume parser and the recording store answer without a network; `fetch` is replaced below.
vi.mock('../lib/claude.js', async (original) => {
  const answer = {
    message: 'Tell me more.', done: false, question: 'Why do you want this job?', jd: 'Sell courses to working people.', name: 'New person', email: 'new@candidate.example',
    phone: null, skills: ['sales'], experience_years: 3, summary: 'Sells courses.',
    default_instruction: 'Does the person listen?', rubric: { 1: 'Interrupts', 2: 'Waits', 3: 'Answers', 4: 'Asks back' },
  };
  return {
    ...(await original<object>()), runClaude: async () => JSON.stringify(answer), runClaudeJSON: async () => answer,
    runClaudeJSONWithProvenance: async () => ({ data: answer, requestedModel: 'model' }),
  };
});

vi.mock('../lib/resume-parser.js', async (original) => ({
  ...(await original<object>()), parseResume: async () => ({ text: 'New person. Sales advisor with three years of selling courses.', totalLength: 60, truncated: false }),
}));

vi.mock('../lib/r1/recording/store-factory.js', async () => {
  const { matrixDb: db } = await import('./support/access-matrix-db.js');
  const note = (what: string, key: string) => db.note(`object ${what}`, key);
  return {
    getR1RecordingStore: () => ({
      head: async (key: string) => { note('head', key); return { size: 1000, etag: 'etag', contentType: 'video/mp4' }; },
      read: async (key: string) => { note('read', key); return (async function* () { yield Buffer.from('stored bytes'); })(); },
      presignGet: async (key: string) => { note('sign', key); return 'https://objects.test/signed'; },
      remove: async (keys: string[]) => { note('remove', keys.join(',')); },
      listPrefix: async function* (prefix: string) { note('list', prefix); },
    }),
  };
});

vi.hoisted(() => {
  // Every feature that ships switched off is on here, so its handlers run. All of it is made up.
  const made = 'made-up-'.repeat(5);
  const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000001`;
  Object.assign(process.env, {
    RATE_LIMIT_DEFAULT: '100000', RATE_LIMIT_IP: '100000', RATE_LIMIT_STRICT: '100000', RATE_LIMIT_ROLE_DRAFT: '100000',
    WEB_ORIGIN: 'https://app.test', WORKER_CONTEXT_SECRET: made, AUTH_CACHE_TTL_MS: '0',
    CANDIDATE_LIST_MODE: 'server', CALIBRATION_PAGE: 'on', CANDIDATE_TA_DECISION: 'on', TA_PRIORITY_ENABLED: 'on', TA_PENDING_AGENT_ENABLED: 'on', DEEPSEEK_API_KEY: made, CANDIDATE_QUESTIONS_ENABLED: 'true', LEGACY_BROWSER_SCREENING_ENABLED: 'true',
    PHONE_SCREENING_ENABLED: 'true', PHONE_DIAL_MODE: 'live', PHONE_DIAL_SCOPE: 'all', PHONE_AGENT_NAME: 'phone-agent', PHONE_SIP_TRUNK_ID: 'ST_trunk',
    ASHBY_INTEGRATION_ENABLED: 'true', ASHBY_RUNTIME_ENABLED: 'true', ASHBY_API_KEY: made, ASHBY_WEBHOOK_SECRET: made, ASHBY_PHONE_PARSING_ENABLED: 'true',
    ASHBY_ROUTING_LANES: 'on', ASHBY_PROGRESS_ENABLED: 'true', ASHBY_RECOMMENDATION_TAGS_ENABLED: 'true', ASHBY_MAX_RPS: '1000', ASHBY_THIN_SCORECARDS_ENABLED: 'true', ASHBY_TAG_CLEAR_ON_NEW_APPLICATION: 'true',
    LIVEKIT_URL: 'wss://livekit.test', LIVEKIT_API_KEY: 'made-up', LIVEKIT_API_SECRET: made,
    R1_LIVEKIT_URL: 'wss://r1.livekit.test', R1_LIVEKIT_API_KEY: 'made-up', R1_LIVEKIT_API_SECRET: made,
    R1_ENABLED: 'true', R1_RECORDING_S3_ENDPOINT: `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`, R1_RECORDING_S3_REGION: 'auto', R1_RECORDING_S3_BUCKET: 'r1-recordings',
    R1_RECORDING_S3_ACCESS_KEY_ID: 'a'.repeat(32), R1_RECORDING_S3_SECRET_ACCESS_KEY: 'a'.repeat(64),
    R1_STRUCTURED_BUILDER: 'on', R1_STRUCTURED_INTERVIEWS: 'on',
    R1_MEET_ENABLED: 'true', R1_MEET_ARM_AT_CREATE: 'true', R1_MEET_INTEGRITY: 'on', R1_MEET_SERVICE_USER_ID: id(6), R1_MEET_ASHBY_DEX_USER_ID: id(7),
    RECALL_BASE_URL: 'https://us-west-2.recall.ai', RECALL_API_KEY: 'a'.repeat(40), RECALL_WEBHOOK_SECRET: `whsec_${Buffer.from(made).toString('base64')}`,
    WHATSAPP_ENABLED: 'true', WHATSAPP_CHAT_ENABLED: 'true', WHATSAPP_TAP_ENABLED: 'true', WHATSAPP_SOURCES_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: made, WHATSAPP_APP_SECRET: made, WHATSAPP_VERIFY_TOKEN: made,
    WHATSAPP_PHONE_NUMBER_ID: '1'.repeat(12), WHATSAPP_TEMPLATE_WARM: 'warm', WHATSAPP_TEMPLATE_COLD: 'cold', WHATSAPP_TEMPLATE_LANG: 'en', WHATSAPP_TEMPLATE_LEXY_INVITE: 'lexy',
    WHATSAPP_TEMPLATE_LEXY_REMINDER: 'lexy_reminder', WHATSAPP_TEMPLATE_WARM_TAP: 'warm_tap', WHATSAPP_HANDOFF_CONTACT: 'the team',
    HIKU_ENABLED: 'true', HIKU_CHAT_MODEL: 'some-model', DEEPSEEK_MODEL: 'some-model', HIKU_DIGEST_ENABLED: 'true', HIKU_PILOT_USER_IDS: '*', HIKU_WRITES_ENABLED: 'true', HIKU_LIVE_EDITS_ENABLED: 'true', HIKU_ASHBY_GO_LIVE_ENABLED: 'true', HIKU_LEXY_GO_LIVE_ENABLED: 'true',
    HIKU_TEST_CALLS_ENABLED: 'true', HIKU_DIALLER_CONTROL_ENABLED: 'true', HIKU_DIALLER_RESUME_ENABLED: 'true', HIKU_REPORTS_ENABLED: 'true', HIKU_DB_QUERY_ENABLED: 'true',
    HIKU_ASHBY_READ_ENABLED: 'true', HIKU_MEMORY_ENABLED: 'true', HIKU_USER_AGENTS_ENABLED: 'true', HIKU_ASHBY_WRITE_ENABLED: 'true', HIKU_REVIEWS_ENABLED: 'true', HIKU_BUCKETS_ENABLED: 'true',
    HIKU_DOCUMENTS_ENABLED: 'true', HIKU_PICTURES_ENABLED: 'true',
  });
});

type Principal = 'viewer' | 'shared' | 'admin' | 'interviewer';
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const EMAIL = (p: string) => `${p}.person@dexity.com`;
const TOKENS = Object.fromEntries((['viewer', 'shared', 'admin', 'interviewer'] as const).map((p) => [
  p, `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ sub: USERS[p], session_id: USERS[p].replace(/^0{8}/, '55555555'), aal: 'aal2' })}.signature`,
])) as Record<Principal, string>;

const getUser: TokenVerifier = async (token) => {
  const p = (Object.keys(TOKENS) as Principal[]).find((k) => TOKENS[k] === token);
  if (!p) return { data: { user: null }, error: { message: 'invalid' } };
  return { data: { user: { id: USERS[p], email: EMAIL(p), email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: {} } }, error: null };
};
const resolveAccess = async (userId: string): Promise<AccessResolution> => {
  if (userId === USERS.admin) return { ok: true, role: 'admin', active: true };
  if (userId === USERS.viewer) return { ok: true, role: 'viewer', active: true };
  if (userId === USERS.interviewer) return { ok: true, role: 'interviewer', active: true };
  return { ok: false, status: 403 };
};

/** Whether the route's own handler, the last in its chain, was entered by the request in hand. */
let ran = false;
interface Built { app: Express; stop: () => Promise<void>; routes: string[] }
function build(): Built {
  const rt = createHikuRuntime({
    env: process.env, supabase: supabase as never,
    makeDriver: () => new ScriptedDriver([]), port: 1, machineId: 'matrix', log: () => undefined,
  })!;
  const hiku = new Proxy(rt, { get: (t, p) => (p === 'startTurn' ? async () => { matrixDb.note('hiku', 'turn started'); } : Reflect.get(t, p, t)) }) as HikuRuntimeHandle;
  const app = createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173', hiku,
    authDeps: { getUser, resolveAccess, resolveShared: async () => ({ status: 'ok', hasRole: false }) },
    auditSinkOverride: (e: { event: string; userRole: string | null; statusCode?: number }) => { matrixDb.note('audit', `${e.event} ${e.statusCode ?? ''} as ${e.userRole}`); },
  }) as Express;
  return { app, stop: () => rt.stop(), routes: instrument(app) };
}

/** Every registered `METHOD /path`, sorted, with each route's own handler wrapped to report that it ran. */
function instrument(app: Express): string[] {
  const found = new Map<string, { handle: (...a: unknown[]) => unknown }>();
  const mount = (source: string): string => {
    const s = source.replace(/^\^/, '');
    const end = String.raw`\/?(?=\/|$)`;
    return (s.endsWith(end) ? s.slice(0, -end.length) : s).replace(/\\\//g, '/');
  };
  const walk = (stack: any[], base: string): void => {
    for (const layer of stack) {
      if (layer.route) {
        const path = `${base}${layer.route.path}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
        for (const m of Object.keys(layer.route.methods)) found.set(`${m.toUpperCase()} ${path}`, layer.route.stack[layer.route.stack.length - 1]);
      } else if (layer.name === 'router') walk(layer.handle.stack, base + mount(layer.regexp.source));
    }
  };
  walk((app as any)._router.stack, '');
  for (const last of found.values()) {
    const handle = last.handle;
    last.handle = (req, res, next) => { ran = true; return handle(req, res, next); };
  }
  return [...found.keys()].sort();
}

/** Waits for work a handler left behind after answering, so it is written down with its own request. */
const settle = async () => {
  for (let quiet = 0, seen = matrixDb.calls.length; quiet < 4;) {
    await new Promise((r) => setImmediate(r));
    if (matrixDb.calls.length === seen) quiet += 1; else { quiet = 0; seen = matrixDb.calls.length; }
  }
};

/** One request by one person on one owner's records, over a freshly seeded database. */
async function call(app: Express, key: string, spec: RouteCase, principal: Principal, owner: Owner) {
  const [method, template] = key.split(' ') as [string, string];
  const caller = USERS[principal];
  const id: Id = (kind, o = owner) => idOf(kind, o);
  const tables = buildTables(caller);
  spec.world?.(tables, id, owner);
  Object.assign(matrixDb, { files: FILES, defaults: DEFAULTS, whoIs: getUser });
  matrixDb.begin(tables, { ...RPC, ...spec.rpc });
  resetCandidateListReadiness();
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  vi.setSystemTime(new Date(NOW));
  ran = false;
  const path = template.replace(/:(\w+)/g, (_a, name: string) => {
    const kind = spec.params?.[name] ?? paramKind(template, name);
    return kind.startsWith('=') ? kind.slice(1) : id(kind as Kind);
  });
  let r = (request(app) as any)[method.toLowerCase()](path).set('Authorization', `Bearer ${TOKENS[principal]}`).timeout(8000);
  const query = typeof spec.query === 'function' ? spec.query(id) : spec.query;
  if (query) r = r.query(query);
  if (spec.headers) r = r.set(spec.headers);
  if (spec.file) {
    // The text parts of a form go before its file.
    for (const [name, value] of Object.entries((typeof spec.body === 'function' ? spec.body(id) : spec.body) ?? {})) r = r.field(name, String(value));
    r = r.attach(spec.file.field, Buffer.from(spec.file.content, spec.file.encoding ?? 'utf8'), { filename: spec.file.name, contentType: spec.file.type });
  } else if (method !== 'GET') r = r.send((typeof spec.body === 'function' ? spec.body(id) : spec.body) ?? {});
  const res = await r;
  await settle();
  return {
    status: res.status as number, ran, lines: describeBody(res.status, res.headers['content-type'] ?? '', res.body, res.text ?? '', NAMES),
    calls: describeCalls(matrixDb.calls, NAMES),
  };
}

/** What Ashby would say: one open job with one stage, one form, and a person with one application. */
function ashby(path: string, body: Record<string, unknown>): unknown {
  switch (path.slice(1)) {
    case 'job.list': return [{ id: 'job-mine', title: 'Advisor', status: 'Open', confidential: false }];
    case 'jobInterviewPlan.info': return { interviewPlanId: 'plan', stages: [{ id: 'stage-ai', title: 'AI screening', type: 'Active', orderInInterviewPlan: 1 }] };
    case 'feedbackFormDefinition.info': return { id: body.feedbackFormDefinitionId, title: 'Form', formDefinition: { sections: [] } };
    case 'candidate.info': return { id: body.id, name: 'Ashby person', applicationIds: [idOf('application', 'mine')] };
    case 'application.info': return { id: body.applicationId, status: 'Active', job: { id: 'job-mine' }, currentInterviewStage: { id: 'stage-ai' } };
    default: return [];
  }
}

/** The Priority assistant's model: it asks for this job's candidates, then puts everyone it is shown in High. */
const priorityModel = (sent: string): string => JSON.stringify(sent.includes('<transcript>')
  ? { band: 'high', reason: 'Sold courses before.' }
  : { in_scope: true, title: 'Sales first', criteria: 'Has sold before.', filters: { job: idOf('mapping', 'other') } });

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    const u = new URL(String(url instanceof Request ? url.url : url));
    // The list of jobs is kept in memory between requests, so who asks for it depends on the order of the routes.
    if (u.hostname === 'api.deepseek.com') return new Response(JSON.stringify({ choices: [{ message: { content: priorityModel(String(init?.body ?? '')) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.pathname !== '/job.list') matrixDb.note('outside', `${init?.method ?? 'GET'} ${u.origin}${u.pathname}`);
    return new Response(JSON.stringify({ success: true, results: ashby(u.pathname, JSON.parse(String(init?.body ?? '{}'))), moreDataAvailable: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  setAuthoringModelForTests({
    complete: async () => JSON.stringify({
      question: 'How did you sell your last course to someone who was unsure?', strong_no: 'Has never sold anything.', no: 'Has sold little and cannot say how.',
      mixed: 'Has sold, with help from others.', yes: 'Sells alone and explains how.', strong_yes: 'Sells alone and teaches others to.',
    }),
  });
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
});
afterAll(() => { setAuthoringModelForTests(null); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });


const PEOPLE = [['viewer', 'viewer'], ['shared', 'shared-viewer'], ['admin', 'admin'], ['interviewer', 'interviewer']] as const;
const GOLDENS = fileURLToPath(new URL('./fixtures/access-matrix/', import.meta.url));
const wanted = (process.env.UPDATE_ACCESS_MATRIX ?? '').split(',').map((v) => v.trim()).filter(Boolean);
const driven = (routes: string[]): string[] => routes.filter((key) => !NOT_DRIVEN.some((n) => n.routes.test(key)));

interface Recorded { golden: string; statuses: Map<string, Array<{ status: number; ran: boolean }>>; problems: string[] }

/** Every driven route as one person: a block per route, one entry per owner, equal owners written once. */
async function record(principal: Principal): Promise<Recorded> {
  const { app, stop, routes } = build();
  const blocks: string[] = [];
  const statuses: Recorded['statuses'] = new Map();
  const problems: string[] = [];
  try {
    for (const key of driven(routes)) {
      const block = [`## ${key}`];
      const seen: Array<{ owner: Owner; text: string }> = [];
      for (const owner of ownersOf(key)) {
        matrixDb.problems.clear();
        const r = await call(app, key, CASES[key] ?? {}, principal, owner);
        for (const p of matrixDb.problems) problems.push(`${key} as ${principal} (${owner}): ${p}`);
        statuses.set(key, [...(statuses.get(key) ?? []), { status: r.status, ran: r.ran }]);
        const text = [`${r.status}, ${r.ran ? 'handler ran' : 'stopped before the handler'}`, ...r.lines.map((l) => `  > ${l}`), ...r.calls.map((l) => `  ${l}`)]
          .join('\n').split(`:${owner}>`).join(':target>');
        const same = seen.find((s) => s.text === text);
        block.push(same ? `${owner}: same as ${same.owner}` : `${owner}: ${text}`);
        seen.push({ owner, text });
      }
      blocks.push(block.join('\n'));
    }
  } finally {
    await stop();
  }
  return { golden: `${blocks.join('\n\n')}\n`, statuses, problems };
}

const blocksOf = (golden: string): Map<string, string> =>
  new Map(golden.replace(/\r\n/g, '\n').trimEnd().split('\n\n').map((block) => [block.slice(3, block.indexOf('\n')), block]));

/** The routes whose record moved, each with the lines that left (-) and the lines that came (+). */
function differences(before: string, now: string): string[] {
  const [a, b] = [blocksOf(before), blocksOf(now)];
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((key) => {
    const [was, is] = [a.get(key)?.split('\n') ?? [], b.get(key)?.split('\n') ?? []];
    if (was.join('\n') === is.join('\n')) return [];
    return [[key, ...was.filter((l) => !is.includes(l)).map((l) => `- ${l}`), ...is.filter((l) => !was.includes(l)).map((l) => `+ ${l}`)].join('\n')];
  });
}

describe('access matrix', () => {
  it('writes goldens only for people it knows, and never in CI', () => {
    expect(wanted.filter((w) => w !== 'all' && !PEOPLE.some(([, file]) => file === w)), 'UPDATE_ACCESS_MATRIX names nobody the matrix knows').toEqual([]);
    expect(wanted.length > 0 && Boolean(process.env.CI), 'goldens are written by a person, never in CI').toBe(false);
  });

  it('names every route it does not drive, and names no route that is gone', async () => {
    const { stop, routes } = build();
    await stop();
    expect(driven(routes).length).toBeGreaterThan(200);
    expect(NOT_DRIVEN.filter((n) => !routes.some((key) => n.routes.test(key))).map((n) => String(n.routes))).toEqual([]);
    expect([...Object.keys(CASES), ...Object.keys(ADMIN_REFUSED)].filter((key) => !driven(routes).includes(key))).toEqual([]);
  });

  it.each(PEOPLE)('%s: every route answers and asks the database as recorded', async (principal, file) => {
    const { golden, statuses, problems } = await record(principal);
    expect(problems).toEqual([]);
    if (principal === 'admin') {
      // An admin reaches every handler and gets a success on at least one record: no case is stuck at validation.
      const stuck = [...statuses].filter(([key, all]) => (
        key in ADMIN_REFUSED ? all.some((r) => r.status !== ADMIN_REFUSED[key]!.status) : !all.some((r) => r.ran && r.status >= 200 && r.status < 300)));
      expect(stuck.map(([key, all]) => `${key}: ${all.map((r) => r.status).join(' ')}`)).toEqual([]);
    }
    const path = `${GOLDENS}${file}.txt`;
    if (!process.env.CI && (wanted.includes('all') || wanted.includes(file))) {
      mkdirSync(GOLDENS, { recursive: true });
      writeFileSync(path, golden);
    }
    expect(existsSync(path), `no golden for ${file}: see the top of this file`).toBe(true);
    const moved = differences(readFileSync(path, 'utf8'), golden);
    expect(moved, `what the ${file} gets changed on ${moved.length} route(s)`).toEqual([]);
  }, 120_000);
});
