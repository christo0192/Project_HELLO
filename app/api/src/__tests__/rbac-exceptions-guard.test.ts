/**
 * The places where an interviewer still gets less than an admin on a record they do not own (M056).
 *
 * The owner's rule of 2026-12-22 gave interviewers every candidate, interview, agent and phone booking. The
 * routes below kept their old rule on purpose, because no page calls them. Two halves:
 *
 *  1. The source is read: every comparison of a role with only 'interviewer' or only 'admin' must be on a list
 *     here, with its reason. A new one is a decision, written down, not an accident. The rules everything else
 *     uses are `hasFullAccess`, `isOwnerLimited` and `ownerFilterOf` in lib/rbac.ts.
 *  2. Each kept route is called through the real app: a candidate somebody else owns, or nobody owns, is
 *     refused and nothing is written.
 *
 * Ask Hiku's code (lib/hiku, routes/hiku*) is read like the rest. Its tools' `roles` lists are not comparisons:
 * lib/hiku/tools/registry.ts gives an interviewer every tool an admin has.
 * A plain "is staff" check (`role === 'admin' || role === 'interviewer'`, or `!==` with `&&`) is not a limit, so
 * it is left out. Naming both roles is not enough: `role === 'admin' || (role === 'interviewer' && owns)` is one.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Express } from 'express';
import request from 'supertest';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AccessResolution, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { matrixDb } from './support/access-matrix-db.js';
import { CASES, paramKind } from './support/access-matrix-routes.js';
import { DEFAULTS, FILES, NOW, RPC, USERS, buildTables, idOf, type Id, type Kind, type Owner } from './support/access-matrix-world.js';

vi.mock('../lib/supabase.js', async () => {
  const { matrixDb: db } = await import('./support/access-matrix-db.js');
  return { supabase: db.client, RESUME_BUCKET: 'resumes_v2' };
});
vi.mock('dotenv/config', () => ({}));
vi.hoisted(() => {
  Object.assign(process.env, {
    WEB_ORIGIN: 'https://app.test', WORKER_CONTEXT_SECRET: 'made-up-'.repeat(5), AUTH_CACHE_TTL_MS: '0',
    PHONE_SCREENING_ENABLED: 'true', PHONE_DIAL_MODE: 'live', PHONE_DIAL_SCOPE: 'all', PHONE_AGENT_NAME: 'phone-agent', PHONE_SIP_TRUNK_ID: 'ST_trunk',
    R1_STRUCTURED_BUILDER: 'on', R1_STRUCTURED_INTERVIEWS: 'on',
  });
});

const UNCALLED = 'no page calls it, so it kept its rule (owner ruling 2026-12-22)';
/** #689's own access rules: the owner has been asked whether interviewers get every Lexy bot too, and has not answered. */
const BOTS_PENDING = 'a structured Lexy bot is its owner\'s, as #689 made it; kept until the owner says otherwise';

/** Comparisons with 'interviewer' alone: an interviewer is limited to what they own. */
const OWN_RECORDS_ONLY: Record<string, { sites: number; why: string }> = {
  'routes/dsar.ts': { sites: 1, why: `a candidate's data requests (every /api/dsar route on a candidate): ${UNCALLED}` },
  'routes/export.ts': { sites: 1, why: `GET /api/export/:candidateId/csv: ${UNCALLED}` },
  'routes/appeals.ts': { sites: 1, why: `POST /api/appeals/:appealId/review: ${UNCALLED}` },
  'routes/notes.ts': { sites: 1, why: `POST /api/notes/:candidateId/status: ${UNCALLED}` },
  'routes/livekit.ts': { sites: 1, why: `POST /api/livekit/:sessionId/recording, sent with a staff sign-in: ${UNCALLED}` },
  'lib/rbac.ts': { sites: 1, why: `requireOwnership, which no route uses: ${UNCALLED}` },
  'routes/r1-bots.ts': { sites: 2, why: `every /api/r1-bots route on a bot, its list and its past interviews: ${BOTS_PENDING}` },
};

/** The same comparison where it gives an interviewer more, not less: Ask Hiku's one-use ticket. */
const INTERVIEWER_TICKET: Record<string, { sites: number; why: string }> = {
  'lib/hiku-ticket.ts': { sites: 1, why: 'a ticket counts for an interviewer only: an admin needs none, and nobody else may use one' },
  'lib/hiku/route-client.ts': { sites: 1, why: 'a ticket is asked for on an interviewer\'s call only' },
};

/** Comparisons with 'admin' alone. */
const ADMIN_ONLY: Record<string, { sites: number; why: string }> = {
  'routes/dsar.ts': { sites: 3, why: 'the same data requests: an admin passes the ownership check, and only an admin gets the phone number in an answer' },
  'routes/livekit.ts': { sites: 1, why: 'the same recording upload: an admin and a viewer pass, as before' },
  'lib/rbac.ts': { sites: 1, why: 'requireOwnership again: an admin passes' },
  'routes/r1-bots.ts': { sites: 1, why: `an admin edits every bot: ${BOTS_PENDING}` },
  'lib/r1/structured/suggest.ts': { sites: 1, why: `GET /api/r1-bots/suggest, for a candidate who is somebody else's: ${BOTS_PENDING}` },
  'lib/maintenance.ts': { sites: 1, why: 'maintenance mode lets an admin through to end it; not a page an interviewer was given' },
  'routes/hiku-feedback.ts': { sites: 1, why: 'GET /api/hiku/feedback/ratings, everybody\'s ratings of the replies in their private chats, with the words of both: no tool calls it, so it is not one of the admin tools an interviewer was given' },
  'routes/hiku-actions.ts': { sites: 1, why: 'POST /api/hiku/admin/clear-halt, which switches Hiku itself back on after its safety stop: no page and no tool calls it' },
  'lib/hiku/mine/attention.ts': { sites: 1, why: 'only an admin gets links to Mission Control and Live Jobs, pages an interviewer cannot open; the items and counts are the same' },
  'lib/hiku/mine/runtime-part.ts': { sites: 1, why: 'not a limit: it names the caller admin or interviewer, and ownerFilterOf decides' },
  'lib/hiku/tools/mine-tools.ts': { sites: 1, why: 'not a limit: it names the caller admin or interviewer for attention.today' },
  'routes/hiku-mine.ts': { sites: 1, why: 'not a limit: the same naming for the attention route' },
  'routes/whatsapp-staff.ts': { sites: 3, why: 'what the WhatsApp page may offer its reader; the page is hidden from interviewers' },
  'routes/whatsapp-knowledge.ts': { sites: 3, why: 'the Bot knowledge page belongs to the WhatsApp work and keeps its authors\' own check: an admin always, an interviewer only while an admin has turned on the setting `ta_access`, and the settings themselves an admin alone' },
};

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function sources(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    const rel = path.relative(SRC, full).replace(/\\/g, '/');
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(full);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [rel] : [];
  });
}

/** Parsing every source file takes a few seconds, and far longer on a busy machine. */
const READS_ALL_SOURCE = 120_000;

const COMPARES = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);
const stripParens = (node: ts.Node): ts.Node => (ts.isParenthesizedExpression(node) ? stripParens(node.expression) : node);

/** Names this file gives a role's own text (`const LIMITED = 'interviewer'`), so a comparison with the name is read too. */
function namedTexts(file: ts.SourceFile): Map<string, string> {
  const names = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = stripParens(ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer);
      if (ts.isStringLiteralLike(value)) names.set(node.name.text, value.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names;
}

/** `x === 'role'` in any order: what is compared, with which role, and whether it asks "is" or "is not". */
function roleComparison(node: ts.Node, names: Map<string, string>): { subject: string; role: string; is: boolean } | null {
  if (!ts.isBinaryExpression(node) || !COMPARES.has(node.operatorToken.kind)) return null;
  const textOf = (side: ts.Node): string | undefined => {
    const s = stripParens(side);
    return ts.isStringLiteralLike(s) ? s.text : ts.isIdentifier(s) ? names.get(s.text) : undefined;
  };
  const isRole = (t: string | undefined): t is string => t === 'admin' || t === 'interviewer';
  const [left, right] = [textOf(node.left), textOf(node.right)];
  const role = isRole(right) ? right : left;
  if (!isRole(role)) return null;
  const subject = (isRole(right) ? node.left : node.right).getText().replace(/[\s!?()]/g, '');
  // `ai_voice` says who the bot was speaking as in a role-play; it is not a person's role.
  if (/\bai_voice$/.test(subject)) return null;
  const is = node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken;
  return { subject, role, is };
}

/**
 * How often `code` compares something with this role alone. Left out is only the staff check: the same thing compared
 * with the other role too, side by side in one `||` chain ("is") or one `&&` chain ("is not"), so both roles get the
 * same answer. The other role named anywhere else in the condition changes nothing.
 */
function comparisons(code: string, role: 'interviewer' | 'admin'): number {
  const file = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const names = namedTexts(file);
  let found = 0;
  const visit = (node: ts.Node): void => {
    const here = roleComparison(node, names);
    if (here?.role === role) {
      const joins = here.is ? ts.SyntaxKind.BarBarToken : ts.SyntaxKind.AmpersandAmpersandToken;
      let chain: ts.Node = node;
      while (ts.isParenthesizedExpression(chain.parent) || (ts.isBinaryExpression(chain.parent) && chain.parent.operatorToken.kind === joins)) chain = chain.parent;
      const operands = (n: ts.Node): ts.Node[] => {
        const e = stripParens(n);
        return ts.isBinaryExpression(e) && e.operatorToken.kind === joins ? [...operands(e.left), ...operands(e.right)] : [e];
      };
      const staffCheck = operands(chain).some((o) => {
        const match = roleComparison(o, names);
        return match !== null && match.role !== role && match.is === here.is && match.subject === here.subject;
      });
      if (!staffCheck) found += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}
const inSource = (role: 'interviewer' | 'admin'): Record<string, number> => Object.fromEntries(
  sources().map((rel) => [rel, comparisons(readFileSync(path.join(SRC, rel), 'utf8'), role)] as const).filter(([, n]) => n > 0).sort());
const listed = (list: Record<string, { sites: number }>): Record<string, number> =>
  Object.fromEntries(Object.entries(list).map(([file, { sites }]) => [file, sites] as const).sort());

describe('where a role is compared by hand', () => {
  it('the reader sees a limit however it is written, and not a staff check, a comment or a text', () => {
    expect(comparisons("if (user.appRole === 'interviewer' && c.owner_id !== user.id) refuse();", 'interviewer')).toBe(1);
    expect(comparisons("const mine =\n  'interviewer' ===\n  user.appRole;", 'interviewer')).toBe(1);
    expect(comparisons("if (role !== 'admin') q = q.eq('owner_id', id);", 'admin')).toBe(1);
    expect(comparisons("const staff = role === 'admin' || role === 'interviewer';", 'admin')).toBe(0);
    expect(comparisons("// role === 'interviewer'\nconst s = \"role === 'interviewer'\"; const v = row.ai_voice === 'interviewer';", 'interviewer')).toBe(0);
  });

  it.each([
    ['the shape this change removed', "return role === 'admin' || (role === 'interviewer' && row.owner_id === user.id);"],
    ['on user.appRole', "return user.appRole === 'admin' || (user.appRole === 'interviewer' && row.owner_id === user.id);"],
    ['without brackets', "const may = role === 'admin' || role === 'interviewer' && row.owner_id === user.id;"],
    ['halves swapped', "return (row.owner_id === user.id && role === 'interviewer') || role === 'admin';"],
    ['the role on the left', "return 'admin' === role || ('interviewer' === role && row.owner_id === user.id);"],
    ['refusing, with !==', "if (role !== 'admin' && (role !== 'interviewer' || row.owner_id !== user.id)) return forbid();"],
    ['refusing, halves swapped and the role on the left', "if ((row.owner_id !== user.id || 'interviewer' !== role) && 'admin' !== role) return forbid();"],
    ['with == and !=', "if (role != 'admin' && !(role == 'interviewer' && row.owner_id == user.id)) return forbid();"],
    ['the role in a local one line above', "const r = req.authUser?.appRole;\nreturn r === 'admin' || (r === 'interviewer' && row.owner_id === user.id);"],
    ['the answers in locals above', "const isAdmin = role === 'admin';\nconst isInterviewer = role === 'interviewer';\nreturn isAdmin || (isInterviewer && row.owner_id === user.id);"],
    ['the role names in locals above', "const FULL = 'admin' as const;\nconst LIMITED = 'interviewer';\nreturn role === FULL || (role === LIMITED && row.owner_id === user.id);"],
    ['two different people compared', "return owner.appRole === 'admin' || user.appRole === 'interviewer';"],
  ])('an own-records rule that also names the admin counts once for each role: %s', (_how, code) => {
    expect(comparisons(code, 'interviewer')).toBe(1);
    expect(comparisons(code, 'admin')).toBe(1);
  });

  it.each([
    ['is staff', "const staff = role === 'admin' || role === 'interviewer';"],
    ['is not staff', "if (role !== 'admin' && role !== 'interviewer') return forbid();"],
    ['is staff, among other conditions', "return !!user && user.shared !== true && (user.appRole === 'admin' || user.appRole === 'interviewer');"],
    ['is not staff, among other conditions', "if (!user || (user.appRole !== 'admin' && user.appRole !== 'interviewer')) return null;"],
    ['none of the three roles', "if (role !== 'admin' && role !== 'interviewer' && role !== 'viewer') return null;"],
    ['is staff, brackets and the role on the left', "const staff = ('interviewer' === user!.appRole) || (user.appRole === 'admin');"],
  ])('a plain staff check counts for neither role: %s', (_how, code) => {
    expect(comparisons(code, 'interviewer')).toBe(0);
    expect(comparisons(code, 'admin')).toBe(0);
  });

  it('an interviewer is limited to their own records only in the named places', () => {
    expect(inSource('interviewer'), 'use isOwnerLimited / ownerFilterOf (lib/rbac.ts), or name the place in OWN_RECORDS_ONLY with its reason').toEqual(listed({ ...OWN_RECORDS_ONLY, ...INTERVIEWER_TICKET }));
  }, READS_ALL_SOURCE);

  it('something is for an admin alone only in the named places', () => {
    expect(inSource('admin'), 'use hasFullAccess or requireRole (lib/rbac.ts), or name the place in ADMIN_ONLY with its reason').toEqual(listed(ADMIN_ONLY));
  }, READS_ALL_SOURCE);

  it('no query is limited to the caller by hand: the filter comes from ownerFilterOf', () => {
    const byHand = sources().filter((rel) => /\.eq\(\s*'(?:[\w.]+\.)?owner_id'\s*,\s*[\w.!?]*(?:user|authUser|actor)[!?]?\.id\s*\)/i.test(readFileSync(path.join(SRC, rel), 'utf8')));
    // The interview queue filters by the actor behind seesEveryCandidate, which is the same rule.
    expect(byHand).toEqual(['lib/r1/queue.ts']);
  }, READS_ALL_SOURCE);
});

// ── The kept routes themselves ───────────────────────────────────────────────

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const TOKEN = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ sub: USERS.interviewer, session_id: USERS.interviewer.replace(/^0{8}/, '55555555'), aal: 'aal2' })}.signature`;
const getUser: TokenVerifier = async (token) => (token === TOKEN
  ? { data: { user: { id: USERS.interviewer, email: 'interviewer.person@dexity.com', email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: {} } }, error: null }
  : { data: { user: null }, error: { message: 'invalid' } });
const resolveAccess = async (id: string): Promise<AccessResolution> => (id === USERS.interviewer ? { ok: true, role: 'interviewer', active: true } : { ok: false, status: 403 });

let app: Express;
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  vi.stubGlobal('fetch', async (url: unknown) => { throw new Error(`no network here: ${String(url)}`); });
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  app = createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser, resolveAccess, resolveShared: async () => ({ status: 'ok', hasRole: false }) },
    auditSinkOverride: () => undefined,
  }) as Express;
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** One of the matrix's own requests, as the interviewer, on one owner's candidate. */
async function asInterviewer(key: string, owner: Owner, body?: Record<string, unknown>) {
  const spec = CASES[key] ?? {};
  const [method, template] = key.split(' ') as [string, string];
  const id: Id = (kind, o = owner) => idOf(kind, o);
  const tables = buildTables(USERS.interviewer);
  spec.world?.(tables, id, owner);
  Object.assign(matrixDb, { files: FILES, defaults: DEFAULTS, whoIs: getUser });
  matrixDb.begin(tables, { ...RPC, ...spec.rpc });
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  const url = template.replace(/:(\w+)/g, (_a, name: string) => {
    const kind = spec.params?.[name] ?? paramKind(template, name);
    return kind.startsWith('=') ? kind.slice(1) : id(kind as Kind);
  });
  let r = (request(app) as any)[method.toLowerCase()](url).set('Authorization', `Bearer ${TOKEN}`);
  if (spec.query) r = r.query(typeof spec.query === 'function' ? spec.query(id) : spec.query);
  if (spec.file) r = r.attach(spec.file.field, Buffer.from(spec.file.content), { filename: spec.file.name, contentType: spec.file.type });
  else if (method !== 'GET') r = r.send(body ?? (typeof spec.body === 'function' ? spec.body(id) : spec.body) ?? {});
  const res = await r;
  // Everything but reads and the sign-in's own lookup changes something.
  const changed = matrixDb.calls.filter((c) => c.kind !== 'read' && c.target !== 'resolve_allowlist_access').map((c) => `${c.kind} ${c.target}`);
  return { status: res.status as number, body: res.body as Record<string, any>, changed };
}

/** Kept with the old rule: an interviewer's own candidate, and nobody else's. */
const OWNED_ROUTES = [
  'POST /api/dsar', 'GET /api/dsar/candidate/:candidateId', 'GET /api/dsar/:dsarId', 'POST /api/dsar/:dsarId/export', 'POST /api/dsar/:dsarId/correct',
  'POST /api/dsar/:dsarId/delete', 'POST /api/dsar/:dsarId/fulfill',
  'GET /api/export/:candidateId/csv', 'POST /api/appeals/:appealId/review', 'POST /api/notes/:candidateId/status', 'POST /api/livekit/:sessionId/recording',
];
/** Kept for an admin alone. */
const ADMIN_ROUTES = [
  'POST /api/phone/appointments', 'POST /api/candidates/:id/phone-test-gate', 'POST /api/dsar/legal-holds', 'POST /api/dsar/legal-holds/:holdId/release',
  // Which jobs a Lexy bot runs on: #689's rule, pending the owner's answer (BOTS_PENDING).
  'GET /api/r1-bots/job-options', 'GET /api/r1-bots/jobs/:externalJobId/booked', 'POST /api/r1-bots/:id/jobs', 'DELETE /api/r1-bots/:id/jobs/:externalJobId',
];
/** #689's rule on a Lexy bot, pending the owner's answer (BOTS_PENDING): somebody else's bot does not exist for an interviewer. */
const BOT_ROUTES = [
  'GET /api/r1-bots/:id', 'PUT /api/r1-bots/:id/draft', 'POST /api/r1-bots/:id/publish', 'POST /api/r1-bots/:id/discard', 'POST /api/r1-bots/:id/status',
  'POST /api/r1-bots/:id/archive', 'POST /api/r1-bots/:id/duplicate', 'GET /api/r1-bots/:id/jobs', 'GET /api/r1-bots/:id/history',
  'GET /api/r1-bots/:id/calibration', 'POST /api/r1-bots/:id/calibration/preview',
];

describe('the routes that kept their rule, as an interviewer', () => {
  it.each(OWNED_ROUTES)('%s: refused on a candidate somebody else owns and on one nobody owns, nothing written; allowed on their own', async (key) => {
    for (const owner of ['other', 'nobody'] as const) {
      const refused = await asInterviewer(key, owner);
      expect(refused.status, owner).toBe(403);
      expect(refused.changed, owner).toEqual([]);
    }
    expect((await asInterviewer(key, 'mine')).status).toBeLessThan(300);
  });

  it.each(ADMIN_ROUTES)('%s: refused on any candidate, their own included, nothing written', async (key) => {
    for (const owner of ['mine', 'other', 'nobody'] as const) {
      const refused = await asInterviewer(key, owner);
      expect(refused.status, owner).toBe(403);
      expect(refused.changed, owner).toEqual([]);
    }
  });

  it.each(BOT_ROUTES)('%s: not found for somebody else\'s bot, nothing written; allowed on their own', async (key) => {
    const refused = await asInterviewer(key, 'other');
    expect(refused).toEqual({ status: 404, body: { error: 'not_found' }, changed: [] });
    expect((await asInterviewer(key, 'mine')).status).toBeLessThan(300);
  });

  it('the bot suggested for a candidate: refused for somebody else\'s candidate, answered for their own and for nobody\'s', async () => {
    expect((await asInterviewer('GET /api/r1-bots/suggest', 'other')).status).toBe(403);
    for (const owner of ['mine', 'nobody'] as const) expect((await asInterviewer('GET /api/r1-bots/suggest', owner)).status, owner).toBe(200);
  });

  it('a data request on their own candidate still answers without the phone number', async () => {
    const exported = await asInterviewer('POST /api/dsar/:dsarId/export', 'mine');
    expect(exported.status).toBe(200);
    expect(exported.body.data.candidate.phone_e164).toBeNull();
    const corrected = await asInterviewer('POST /api/dsar/:dsarId/correct', 'mine', { corrections: [{ field: 'name', value: 'New Name' }, { field: 'phone_e164', value: '' }] });
    expect(JSON.stringify(corrected.body)).not.toContain('+91');
  });
});
