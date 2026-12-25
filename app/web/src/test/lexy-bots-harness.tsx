/**
 * S8 (structured Lexy bots, web builder): the shared harness for the builder's page tests.
 *
 * Written by the independent test writer from design v3 (sections 1.1, 2.3, 2.4, 3.2, 6.2, 6.3, 7)
 * without the builder's code. Three parts:
 *
 *   1. FIXTURES: scripts, scorecards and bots in the shapes of design section 2.3 (the S2 contracts)
 *      and the r1_bots columns of migration 0233. Where the design does not name a response field,
 *      the fixture carries the obvious names side by side (for example `revision` and
 *      `draft_revision`), so a page that reads either one works; the report lists them.
 *   2. A FETCH ROUTER at the network boundary. Every request of the builder goes through the global
 *      `fetch` (lib/api-client.ts), whichever fetcher module the builder wrote, so the pages are
 *      tested against the API's routes (design section 3.2) and nothing else. Every request is
 *      recorded with its method, path, query and parsed body. A request that matches no route is
 *      answered 404 and recorded in `unmatched`, so a test can name it.
 *   3. FINDERS that select by role and accessible name, never by class or test id, and accept the
 *      reasonable variants of one control (a switch or a checkbox; a radio group, a select, a
 *      segmented control or a combobox), because the design fixes the words, not the widget.
 *
 * Every fixture is made up.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import type * as AuthModule from '../lib/auth';
import type { MeResponse } from '../types';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Who is asking
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `/api/me` with the builder flag (design 3.2: `lexy_bots: true` for interviewer and admin). */
export type MeWithFlag = MeResponse & { lexy_bots?: boolean };

export const ADMIN_ME: MeWithFlag = { userId: 'u-admin', email: 'admin@example.com', role: 'admin', active: true };
export const INTERVIEWER_ME: MeWithFlag = { userId: 'u-int', email: 'int@example.com', role: 'interviewer', active: true };
export const VIEWER_ME: MeWithFlag = { userId: 'u-viewer', email: 'viewer@example.com', role: 'viewer', active: true };

export const withFlag = (me: MeWithFlag, on = true): MeWithFlag => ({ ...me, lexy_bots: on });

/** The signed-in answer the mocked auth module serves. Set it in `beforeEach`. */
export const lexyAuth: { me: MeWithFlag | null } = { me: null };

/**
 * The auth module with every hook a page may read derived from `lexyAuth.me`, inside or outside an
 * AuthProvider: `useAuth()` (role, me, principal, user), `useAuthMe`, `useAuthRole`,
 * `useIsSharedViewer`, `useAuthUserId`. Use as:
 *
 *   vi.mock('../lib/auth', async (importOriginal) =>
 *     (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()));
 */
export function authModuleForLexy(actual: typeof AuthModule): typeof AuthModule {
  const me = () => lexyAuth.me;
  const shared = () => me()?.principal === 'shared_viewer';
  return {
    ...actual,
    useAuth: () =>
      ({
        user: me() ? { id: me()!.userId, email: me()!.email } : null,
        session: null,
        isLoading: false,
        isAuthenticated: me() !== null,
        needsMfa: false,
        factors: [],
        role: me() && !shared() ? me()!.role : null,
        principal: me() ? (shared() ? 'shared_viewer' : 'staff') : null,
        me: me(),
        isRoleLoading: false,
        roleCheckFailed: false,
        retryRoleCheck: async () => {},
        signIn: async () => ({ error: null }),
        signOut: async () => {},
        signInWithSSO: async () => {},
      }) as unknown as ReturnType<typeof actual.useAuth>,
    useAuthMe: () => me(),
    useAuthRole: () => (me() && !shared() ? me()!.role : null),
    useIsSharedViewer: () => shared(),
    useAuthUserId: () => me()?.userId ?? null,
  } as typeof AuthModule;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Fixtures (design 2.3)
// ─────────────────────────────────────────────────────────────────────────────────────────────

export type Kind = 'competency' | 'criteria' | 'open_ended';
export type Depth = 'minimal' | 'probing' | 'deep_dive';

export interface TopicFx {
  id: string;
  kind: Kind;
  title: string;
  requirements: string;
  pass_rule: string;
  question: { mode: 'typed' | 'generated'; text: string; from_sha: string | null };
  personalise: boolean;
  depth: Depth;
  levels: null | {
    strong_no: string;
    no: string;
    mixed: string;
    yes: string;
    strong_yes: string;
    from_sha: string;
  };
}

export interface SectionFx {
  id: string;
  title: string;
  goal: string;
  topics: TopicFx[];
}

export interface ScriptFx {
  schema: 1;
  intro: { intro_text: string; small_talk: boolean; topics: TopicFx[] };
  qualifications: { topics: TopicFx[] };
  core: { sections: SectionFx[] };
  wrapup: { topics: TopicFx[]; answer_candidate_questions: boolean; closing_note: string };
}

export interface ScorecardFx {
  schema: 1;
  weights_mode: 'equal' | 'custom';
  items: Array<{ topic_id: string; rated: boolean; weight_bps: number }>;
  criteria: Array<{ topic_id: string; when_not_met: 'reject' | 'at_most_borderline' | 'no_effect'; rated: boolean }>;
  select_min: number;
  borderline_min: number;
  select_needs_coverage_pct: number;
  strong_no_caps_at_borderline: boolean;
}

export const SHA_A = 'a'.repeat(64);
export const SHA_B = 'b'.repeat(64);
export const TOPIC_ID_RE = /^t_[a-z0-9]{10}$/;
export const SECTION_ID_RE = /^s_[a-z0-9]{10}$/;

export const LEVELS = {
  strong_no: 'Cannot describe any real work in this area.',
  no: 'Talks in general terms only.',
  mixed: 'Some real examples, thin on detail.',
  yes: 'Clear examples with their own choices explained.',
  strong_yes: 'Deep, specific examples and the trade-offs behind them.',
  from_sha: SHA_A,
};

export function topic(id: string, over: Partial<TopicFx> = {}): TopicFx {
  return {
    id,
    kind: 'competency',
    title: 'Topic',
    requirements: 'Has done this work and can explain the choices made.',
    pass_rule: '',
    question: { mode: 'typed', text: 'Can you tell me about your recent work?', from_sha: null },
    personalise: false,
    depth: 'minimal',
    levels: null,
    ...over,
  };
}

export function section(id: string, title: string, topics: TopicFx[], goal = ''): SectionFx {
  return { id, title, goal, topics };
}

/** The closing topic of the starter script (design 2.3.4). */
export const YOUR_QUESTIONS = topic('t_close00001', {
  kind: 'open_ended',
  title: 'Your questions',
  requirements: '',
  question: { mode: 'typed', text: 'What would you like to ask me about the role or the team?', from_sha: null },
});

/**
 * A two-section script: "Python" (one Competency) and "Delivery" (one Competency, one Yes/no
 * criteria), no must-have checks, the starter closing. Estimate (design 2.4), small talk on:
 * 60 + 60 + 2 x 10 + 30 + 240 + 90 + 30 + 90 = 620 s (11 min).
 */
export function baseScript(over: Partial<ScriptFx> = {}): ScriptFx {
  return {
    schema: 1,
    intro: {
      intro_text:
        "I'll be talking with you today about the Applied AI Engineer role. I'll ask about your background and experience.",
      small_talk: true,
      topics: [],
    },
    qualifications: { topics: [] },
    core: {
      sections: [
        section('s_python0001', 'Python', [
          topic('t_python0001', { title: 'Python depth', depth: 'probing', levels: { ...LEVELS } }),
        ]),
        section('s_deliver001', 'Delivery', [
          topic('t_deliver001', { title: 'Shipping work', depth: 'minimal' }),
          topic('t_deliver002', {
            kind: 'criteria',
            title: 'Can work from Bengaluru',
            requirements: 'Is able to work from the Bengaluru office three days a week.',
            question: { mode: 'typed', text: 'Are you able to work from our Bengaluru office?', from_sha: null },
          }),
        ]),
      ],
    },
    wrapup: { topics: [YOUR_QUESTIONS], answer_candidate_questions: true, closing_note: '' },
    ...over,
  };
}

/**
 * The defaults of design 6.2.3, the way S2 `defaultScorecard` / `syncScorecard` build them
 * (lib/r1/structured/scorecard.ts): one `items` entry per rateable main-interview topic in script
 * order (Competency, Open-ended with requirements, and Yes/no criteria, whose entry mirrors its
 * `criteria.rated`), one `criteria` entry per criteria topic, equal weights over the rated items
 * (the first `10000 mod n` get one more).
 */
export function defaultScorecardFor(script: ScriptFx, over: Partial<ScorecardFx> = {}): ScorecardFx {
  const items: ScorecardFx['items'] = [];
  const criteria: ScorecardFx['criteria'] = [];
  for (const s of script.core.sections) {
    for (const t of s.topics) {
      if (t.kind === 'criteria') {
        criteria.push({ topic_id: t.id, when_not_met: 'at_most_borderline', rated: false });
        items.push({ topic_id: t.id, rated: false, weight_bps: 0 });
      } else if (t.kind === 'competency' || t.requirements.trim()) {
        items.push({ topic_id: t.id, rated: true, weight_bps: 0 });
      }
    }
  }
  const rated = items.filter((i) => i.rated);
  const base = rated.length ? Math.floor(10000 / rated.length) : 0;
  const extra = 10000 - base * rated.length;
  rated.forEach((item, index) => {
    item.weight_bps = base + (index < extra ? 1 : 0);
  });
  return {
    schema: 1,
    weights_mode: 'equal',
    items,
    criteria,
    select_min: 65,
    borderline_min: 45,
    select_needs_coverage_pct: 60,
    strong_no_caps_at_borderline: true,
    ...over,
  };
}

const SECONDS_TABLE: Record<Kind, Record<Depth, number>> = {
  competency: { minimal: 90, probing: 240, deep_dive: 420 },
  criteria: { minimal: 30, probing: 60, deep_dive: 90 },
  open_ended: { minimal: 90, probing: 180, deep_dive: 300 },
};
const topicSeconds = (t: TopicFx) => SECONDS_TABLE[t.kind][t.depth];

/** The design 2.4 estimate, computed here independently of the builder's mirror. */
export function estimateSeconds(script: ScriptFx): number {
  const table = SECONDS_TABLE;
  const all = [
    ...script.intro.topics,
    ...script.qualifications.topics,
    ...script.core.sections.flatMap((s) => s.topics),
    ...script.wrapup.topics,
  ];
  return (
    60 +
    (script.intro.small_talk ? 60 : 0) +
    10 * script.core.sections.length +
    30 +
    all.reduce((sum, t) => sum + table[t.kind][t.depth], 0)
  );
}

export interface BotOptions {
  id?: string;
  name?: string;
  status?: 'draft' | 'live' | 'archived';
  roleName?: string;
  maxMinutes?: number;
  jobDescription?: string;
  facts?: string;
  revision?: number;
  script?: ScriptFx;
  scorecard?: ScorecardFx;
  errors?: Array<{ path: string; code: string }>;
  warnings?: Array<{ path: string; code: string }>;
  /** A live bot whose draft differs from the version candidates get. */
  changes?: boolean;
  latestVersion?: number | null;
  jobCount?: number;
  /** The API sends null ("not known here", S4 `routes/r1-bots.ts`); a test may say false or true. */
  smallTalkOn?: boolean | null;
  ownerId?: string;
  canEdit?: boolean;
}

export const BOT_ID = '22222222-2222-4222-8222-222222222222';
export const PUBLISHED_AT = '2026-12-20T05:12:00.000Z'; // 10:42 IST

/** The list row, exactly as S4 `presentListItem` (lib/r1/structured/store.ts) answers it. */
export function botRow(o: BotOptions & { estimate?: number } = {}) {
  const script = o.script ?? baseScript();
  const maxMinutes = o.maxMinutes ?? 30;
  const seconds = o.estimate ?? estimateSeconds(script);
  const latest =
    o.latestVersion === null || (o.latestVersion === undefined && (o.status ?? 'draft') === 'draft')
      ? null
      : {
          id: '33333333-3333-4333-8333-333333333333',
          version: o.latestVersion ?? 1,
          created_at: PUBLISHED_AT,
          created_by: o.ownerId ?? 'u-int',
          content_sha: SHA_A,
          scorecard_sha: SHA_B,
        };
  return {
    id: o.id ?? BOT_ID,
    name: o.name ?? 'Applied AI screen',
    bot_type: 'structured' as const,
    status: o.status ?? 'draft',
    owner_id: o.ownerId ?? 'u-int',
    can_edit: o.canEdit ?? true,
    role_name: o.roleName ?? 'Applied AI Engineer',
    max_minutes: maxMinutes,
    estimate_seconds: seconds,
    over_limit: seconds > maxMinutes * 60,
    jobs_count: o.jobCount ?? 0,
    latest_version: latest,
    has_unpublished_changes: Boolean(o.changes),
    created_at: '2026-12-18T04:00:00.000Z',
    updated_at: '2026-12-21T06:30:00.000Z',
    archived_at: o.status === 'archived' ? '2026-12-21T06:30:00.000Z' : null,
  };
}

/** `GET /api/r1-bots/:id`, exactly as S4 `presentBot` answers it. */
export function botBody(o: BotOptions = {}) {
  const script = o.script ?? baseScript();
  const scorecard = o.scorecard ?? defaultScorecardFor(script);
  const revision = o.revision ?? 3;
  const row = botRow(o);
  const settings = {
    name: row.name,
    role_name: row.role_name,
    max_minutes: row.max_minutes,
    job_description: o.jobDescription ?? '',
    candidate_facts: o.facts ?? '',
  };
  const errors = o.errors ?? [];
  const warnings = o.warnings ?? [];
  const valid = errors.length === 0;
  const topics = savedTopics(script).map((t) => ({ topic_id: t.id, seconds: topicSeconds(t) }));
  return {
    ...row,
    revision,
    valid,
    issues: { errors, warnings },
    small_talk_on: o.smallTalkOn === undefined ? null : o.smallTalkOn,
    settings,
    draft: { revision, script, scorecard, settings, valid, errors, warnings },
    estimate: {
      total_seconds: row.estimate_seconds,
      minutes: Math.ceil(row.estimate_seconds / 60),
      max_minutes: row.max_minutes,
      over_limit: row.over_limit,
      topics,
    },
  };
}

/** `GET /api/r1-bots` (S4): the rows, the built-in role-play, and small talk not known here (null). */
export function listBody(bots: ReturnType<typeof botRow>[], smallTalkOn: boolean | null = null) {
  return { bots, roleplay: { name: 'Mock call role-play', built_in: true }, small_talk_on: smallTalkOn };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The fetch router
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
}

export interface Reply {
  status: number;
  json?: unknown;
}

type Handler = (call: Call, params: Record<string, string>) => Reply | Promise<Reply>;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

export const ok = (json: unknown): Reply => ({ status: 200, json });
export const created = (json: unknown): Reply => ({ status: 201, json });
export const fail = (status: number, json: unknown): Reply => ({ status, json });
/** A network failure: `fetch` rejects (no answer at all). */
export const networkDown = (): Reply => ({ status: 0 });

/** A reply the test settles by hand (single-flight and "Saving…" tests). */
export function deferred<T = Reply>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function compile(path: string): { pattern: RegExp; keys: string[] } {
  const keys: string[] = [];
  const source = path.replace(/:[A-Za-z]+/g, (m) => {
    keys.push(m.slice(1));
    return '([^/]+)';
  });
  return { pattern: new RegExp(`^${source}$`), keys };
}

export interface LexyApi {
  calls: Call[];
  unmatched: Call[];
  /** Add or replace a route (newest wins). */
  on(method: string, path: string, handler: Handler | Reply): void;
  /** Calls of one method to paths matching `path` (a string is an exact path, a RegExp a pattern). */
  callsTo(method: string, path: string | RegExp): Call[];
  /** The draft saves, in order. */
  saves(): Call[];
}

/**
 * Replace the global fetch with the router. Call it in `beforeEach` (after the setup file's own
 * trap); the setup file restores the original after each test.
 */
export function installLexyApi(): LexyApi {
  const routes: Route[] = [];
  const calls: Call[] = [];
  const unmatched: Call[] = [];
  const api: LexyApi = {
    calls,
    unmatched,
    on(method, path, handler) {
      const { pattern, keys } = compile(path);
      routes.unshift({
        method: method.toUpperCase(),
        pattern,
        keys,
        handler: typeof handler === 'function' ? handler : () => handler,
      });
    },
    callsTo(method, path) {
      return calls.filter(
        (c) => c.method === method.toUpperCase() && (typeof path === 'string' ? c.path === path : path.test(c.path)),
      );
    },
    saves() {
      return calls.filter((c) => c.method === 'PUT' && /^\/api\/r1-bots\/[^/]+\/draft$/.test(c.path));
    },
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let body: any = null;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: Call = { method, path: url.pathname, query: url.searchParams, body };
    calls.push(call);
    for (const route of routes) {
      if (route.method !== method) continue;
      const hit = route.pattern.exec(url.pathname);
      if (!hit) continue;
      const params: Record<string, string> = {};
      route.keys.forEach((k, i) => {
        params[k] = decodeURIComponent(hit[i + 1]);
      });
      let reply: Reply;
      try {
        reply = await route.handler(call, params);
      } catch (err) {
        // A fixture that throws is a test bug: answer 500 and say so, never a network failure.
        reply = { status: 500, json: { error: 'fixture_threw', message: String(err) } };
      }
      // Status 0: the network failed (fetch rejects, as a browser's does).
      if (reply.status === 0) throw new TypeError('Failed to fetch');
      return new Response(reply.json === undefined ? null : JSON.stringify(reply.json), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    unmatched.push(call);
    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return api;
}

/**
 * The default answers for one bot: the list, the bot, saves that bump the revision, publish,
 * discard, jobs, history, calibration. A test overrides what it is about with `api.on(...)`.
 */
export function serveBot(api: LexyApi, o: BotOptions = {}): { revision: () => number } {
  let revision = o.revision ?? 3;
  const body = botBody(o);
  // Every answer below is the S4 route's own shape (app/api/src/routes/r1-bots.ts).
  api.on('GET', '/api/r1-bots', ok(listBody([botRow(o)], o.smallTalkOn === undefined ? null : o.smallTalkOn)));
  api.on('GET', '/api/r1-bots/:id', () => ok({ ...botBody({ ...o, revision }) }));
  api.on('PUT', '/api/r1-bots/:id/draft', (call) => {
    revision = Number(call.body?.revision ?? revision) + 1;
    const script = call.body?.script as ScriptFx | undefined;
    return ok({
      revision,
      valid: true,
      errors: [],
      warnings: [],
      estimate_seconds: script?.core?.sections ? estimateSeconds(script) : body.estimate_seconds,
      scorecard: call.body?.scorecard ?? body.draft.scorecard,
    });
  });
  api.on('POST', '/api/r1-bots/:id/publish', () =>
    ok({ version: 1, version_id: '44444444-4444-4444-8444-444444444444', created: true, status: 'live', warnings: [] }),
  );
  api.on('POST', '/api/r1-bots/:id/discard', () => ok({ ...botBody({ ...o, revision: revision + 1, changes: false }) }));
  api.on('GET', '/api/r1-bots/:id/jobs', ok({ jobs: [] }));
  api.on('GET', '/api/r1-bots/job-options', ok({ jobs: [] }));
  api.on('GET', '/api/r1-bots/:id/history', ok({ versions: [], events: [] }));
  api.on('GET', '/api/r1-bots/:id/calibration', ok({ ta_decision_available: false, rounds: [] }));
  return { revision: () => revision };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Finders: role and accessible name only
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Scope = ReturnType<typeof within> | typeof screen;
const scopeOf = (container?: HTMLElement): Scope => (container ? within(container) : screen);

/** Every element of any of `roles` with an accessible name matching `name`. */
export function allByRoles(roles: string[], name: string | RegExp, container?: HTMLElement): HTMLElement[] {
  const s = scopeOf(container);
  return roles.flatMap((role) => s.queryAllByRole(role as any, { name }));
}

/** A clickable control (button, link, tab, radio, menu item) named `name`. */
export function control(name: string | RegExp, container?: HTMLElement): HTMLElement {
  const hits = allByRoles(['button', 'link', 'tab', 'radio', 'menuitem', 'menuitemradio', 'option'], name, container);
  if (!hits.length) throw new Error(`no control named ${String(name)}`);
  return hits[0];
}

export function queryControl(name: string | RegExp, container?: HTMLElement): HTMLElement | null {
  return allByRoles(['button', 'link', 'tab', 'radio', 'menuitem', 'menuitemradio', 'option'], name, container)[0] ?? null;
}

export async function findControl(name: string | RegExp, container?: HTMLElement): Promise<HTMLElement> {
  let found: HTMLElement | null = null;
  await waitFor(() => {
    found = queryControl(name, container);
    if (!found) throw new Error(`no control named ${String(name)}`);
  });
  return found!;
}

/** An on/off control (design: "Switch", `role="switch"`, or a checkbox). */
export function toggle(name: string | RegExp, container?: HTMLElement): HTMLElement {
  const hits = allByRoles(['switch', 'checkbox'], name, container);
  if (!hits.length) throw new Error(`no switch or checkbox named ${String(name)}`);
  return hits[0];
}

export function isOn(el: HTMLElement): boolean {
  if (el instanceof HTMLInputElement) return el.checked;
  return el.getAttribute('aria-checked') === 'true';
}

/** A text field (single or multi line) named `name`. */
export function field(name: string | RegExp, container?: HTMLElement): HTMLInputElement | HTMLTextAreaElement {
  const hits = allByRoles(['textbox', 'spinbutton', 'searchbox'], name, container);
  if (!hits.length) throw new Error(`no text field named ${String(name)}`);
  return hits[0] as HTMLInputElement | HTMLTextAreaElement;
}

export function fields(name: string | RegExp, container?: HTMLElement): Array<HTMLInputElement | HTMLTextAreaElement> {
  return allByRoles(['textbox', 'spinbutton', 'searchbox'], name, container) as Array<HTMLInputElement | HTMLTextAreaElement>;
}

/**
 * The choices of a single-choice control labelled `label`: a radio group, a native select, a
 * segmented group of pressed buttons, or a combobox trigger. Returns the option names shown.
 */
export async function choicesOf(label: string | RegExp, container?: HTMLElement): Promise<string[]> {
  const s = scopeOf(container);
  const group = s.queryAllByRole('radiogroup', { name: label })[0];
  if (group) return within(group).getAllByRole('radio').map((r) => accessibleName(r));
  const select = s.queryAllByRole('combobox', { name: label })[0];
  if (select instanceof HTMLSelectElement) return Array.from(select.options).map((o) => o.text.trim());
  const pressed = s.queryAllByRole('group', { name: label })[0];
  if (pressed) return within(pressed).getAllByRole('button').map((b) => accessibleName(b));
  const trigger = s.queryAllByRole('button', { name: label })[0] ?? select;
  if (trigger) {
    await userEvent.click(trigger);
    const list = await screen.findByRole('listbox');
    const names = within(list).getAllByRole('option').map((o) => (o.textContent ?? '').trim());
    await userEvent.keyboard('{Escape}');
    return names;
  }
  throw new Error(`no single-choice control named ${String(label)}`);
}

/** Pick `option` in the single-choice control labelled `label` (any of the widgets above). */
export async function pick(label: string | RegExp, option: string | RegExp, container?: HTMLElement): Promise<void> {
  const s = scopeOf(container);
  const matches = (text: string) => (typeof option === 'string' ? text.trim().startsWith(option) : option.test(text));
  const group = s.queryAllByRole('radiogroup', { name: label })[0];
  if (group) {
    const radio = within(group).getAllByRole('radio').find((r) => matches(accessibleName(r)));
    if (!radio) throw new Error(`no option ${String(option)} in ${String(label)}`);
    await userEvent.click(radio);
    return;
  }
  const select = s.queryAllByRole('combobox', { name: label })[0];
  if (select instanceof HTMLSelectElement) {
    const opt = Array.from(select.options).find((o) => matches(o.text));
    if (!opt) throw new Error(`no option ${String(option)} in ${String(label)}`);
    await userEvent.selectOptions(select, opt);
    return;
  }
  const pressed = s.queryAllByRole('group', { name: label })[0];
  if (pressed) {
    const button = within(pressed).getAllByRole('button').find((b) => matches(accessibleName(b)));
    if (!button) throw new Error(`no option ${String(option)} in ${String(label)}`);
    await userEvent.click(button);
    return;
  }
  const trigger = s.queryAllByRole('button', { name: label })[0] ?? select;
  if (trigger) {
    await userEvent.click(trigger);
    const list = await screen.findByRole('listbox');
    const opt = within(list)
      .getAllByRole('option')
      .find((o) => matches(o.textContent ?? ''));
    if (!opt) throw new Error(`no option ${String(option)} in ${String(label)}`);
    await userEvent.click(opt);
    return;
  }
  throw new Error(`no single-choice control named ${String(label)}`);
}

/** The accessible name the way the tests compare it: aria-label, else labelled-by text, else text. */
export function accessibleName(el: Element): string {
  const label = el.getAttribute('aria-label');
  if (label) return label.trim();
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    return by
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
      .trim();
  }
  if (el instanceof HTMLInputElement && el.labels && el.labels.length) {
    return Array.from(el.labels)
      .map((l) => l.textContent ?? '')
      .join(' ')
      .trim();
  }
  return (el.textContent ?? '').trim();
}

/**
 * The panel a collapsible block heading controls (design 7.4: `aria-expanded`): its `aria-controls`
 * target, else the nearest ancestor of the toggle that holds more than the toggle.
 */
export function blockPanel(name: string | RegExp): HTMLElement {
  const toggleButton = screen
    .getAllByRole('button', { name })
    .find((b) => b.hasAttribute('aria-expanded'));
  if (!toggleButton) throw new Error(`no collapsible block named ${String(name)}`);
  const controlled = toggleButton.getAttribute('aria-controls');
  const target = controlled ? document.getElementById(controlled) : null;
  if (target) return target;
  let node: HTMLElement | null = toggleButton.parentElement;
  while (node && node !== document.body) {
    const others = within(node)
      .queryAllByRole('textbox')
      .concat(within(node).queryAllByRole('button').filter((b) => b !== toggleButton));
    if (others.length) return node;
    node = node.parentElement;
  }
  throw new Error(`no panel for ${String(name)}`);
}

/**
 * The card around `el` (a topic or a section): the nearest ancestor that holds a control matching
 * `marker` (for a topic, its "Follow-up depth" or delete control; for a section, "Delete section").
 */
export function cardAround(el: HTMLElement, marker: RegExp): HTMLElement {
  let node: HTMLElement | null = el.parentElement;
  while (node && node !== document.body) {
    const hit =
      within(node).queryAllByRole('button', { name: marker }).length > 0 ||
      within(node).queryAllByRole('radiogroup', { name: marker }).length > 0 ||
      within(node).queryAllByRole('group', { name: marker }).length > 0 ||
      within(node).queryAllByRole('combobox', { name: marker }).length > 0;
    if (hit) return node;
    node = node.parentElement;
  }
  throw new Error('no card around the element');
}

export const TOPIC_MARKER = /Follow-up depth|^(Delete|Remove) topic/;
export const SECTION_MARKER = /^Delete section/;

/** The topic card whose "Topic name" field holds `title`. */
export function topicCard(title: string): HTMLElement {
  const input = fields(/^Topic name/).find((f) => f.value === title);
  if (!input) throw new Error(`no topic named ${title}`);
  // The whole card (its header with Move, Delete and Fold, and its fields), not only the open body.
  const card = input.closest('[data-lexy-topic]');
  return card instanceof HTMLElement ? card : cardAround(input, TOPIC_MARKER);
}

/** The section card whose "Section name" field holds `title`. */
export function sectionCard(title: string): HTMLElement {
  const input = fields(/^Section name/).find((f) => f.value === title);
  if (!input) throw new Error(`no section named ${title}`);
  return cardAround(input, SECTION_MARKER);
}

/** The section names on screen, top to bottom. */
export function sectionOrder(): string[] {
  return fields(/^Section name/).map((f) => f.value);
}

/** The topic names inside `container`, top to bottom. */
export function topicOrder(container?: HTMLElement): string[] {
  return fields(/^Topic name/, container).map((f) => f.value);
}

/** Every polite live region's text (design 7.4: reorder is announced in a polite live region). */
export function liveText(): string {
  return Array.from(document.querySelectorAll('[aria-live="polite"], [role="status"], [aria-live="assertive"], [role="alert"]'))
    .map((n) => n.textContent ?? '')
    .join(' | ');
}

/**
 * The short confirmation before Go live / Publish changes (it opens only when nothing stops the
 * publish): press its confirm button.
 */
export async function confirmPublish(): Promise<void> {
  const dialog = await screen.findByRole('dialog', { name: /^(Go live with|Publish changes to) / }, { timeout: 4000 });
  await userEvent.click(within(dialog).getByRole('button', { name: /^(Go live|Publish changes)$/ }));
}

/** The Questions tab's "Open all": every topic card opened (an opened bot shows them folded). */
export async function openAllTopics(): Promise<void> {
  const open = screen.queryByRole('button', { name: 'Open all' });
  if (open) await userEvent.click(open);
}

/** Open a menu (or popover) from `trigger` and choose the item whose name starts with `item`. */
export async function chooseFromMenu(trigger: HTMLElement, item: string): Promise<void> {
  await userEvent.click(trigger);
  const starts = new RegExp(`^${item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  const choice = await waitFor(() => {
    // Inside the list the trigger controls when it names one (an open topic card also has buttons named
    // after the kinds: its Kind control).
    const controlled = trigger.getAttribute('aria-controls');
    const scope = controlled ? document.getElementById(controlled) ?? undefined : undefined;
    const hit = allByRoles(['menuitem', 'menuitemradio', 'option', 'button', 'radio'], starts, scope).find(
      (el) => el !== trigger,
    );
    if (!hit) throw new Error(`no menu item ${item}`);
    return hit;
  });
  await userEvent.click(choice);
}

/** Every element that should carry a name: buttons, links, fields, switches, choices. */
export function namelessControls(container: HTMLElement): HTMLElement[] {
  const roles = ['button', 'link', 'textbox', 'checkbox', 'switch', 'radio', 'combobox', 'spinbutton', 'tab', 'slider', 'menuitem'];
  return roles.flatMap((role) =>
    within(container)
      .queryAllByRole(role as any)
      .filter((el) => accessibleName(el) === '' && !el.getAttribute('title')),
  );
}

/** Let pending promises and React updates settle. */
export async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

/** The value at a dotted path of a saved body, for messages. */
export function lastSave(api: LexyApi): Call {
  const all = api.saves();
  if (!all.length) throw new Error('no draft save was sent');
  return all[all.length - 1];
}

/** Every topic of a saved script, in script order. */
export function savedTopics(script: ScriptFx): TopicFx[] {
  return [
    ...script.intro.topics,
    ...script.qualifications.topics,
    ...script.core.sections.flatMap((s) => s.topics),
    ...script.wrapup.topics,
  ];
}
