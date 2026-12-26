/**
 * Bot knowledge (M057) for the e2e router, by the shapes in src/lib/bot-knowledge-types.ts.
 *
 * DEFAULT: `GET /api/bot-knowledge/overview` answers `{armed: false}` for every spec, so the admin
 * sidebar and every existing spec stay exactly as before (an unmocked call would answer 500 and fail
 * them all). `armBotKnowledge(db)` turns the page on for one page's dataset only (bot-knowledge.e2e.ts),
 * with optional seeded items, questions and history.
 *
 * The role comes from `db.me.role`: an interviewer is answered 403 unless the settings row has
 * `ta_access`; pay and all-jobs items need an admin to go live (`forbidden_scope`), as the SQL does.
 * Writes change the state, so a reload shows them. Every person, job and message is invented.
 *
 * Sources (M067) is armed apart, with `armSources(db, sources)`: without it the overview has no key
 * `sources`, as in production while the server setting is off, and the page has no Sources tab. Admins only,
 * also with `ta_access`. The sources themselves live in src/test/botSourcesBackend.ts, which the component
 * tests use too.
 */
import type {
  KnowledgeBlock,
  KnowledgeBot,
  KnowledgeHeading,
  KnowledgeItem,
  KnowledgeJob,
  KnowledgeOverview,
  KnowledgePool,
  KnowledgeQuestionGroup,
  KnowledgeRevision,
  KnowledgeSettings,
  KnowledgeTryResponse,
} from '../../src/lib/bot-knowledge-types';
import type { Source, SourceBot, SourceSwitches } from '../../src/lib/bot-sources-types';
import { SourcesBackend, type Answer } from '../../src/test/botSourcesBackend';
import type { Dataset } from './data';
import { FROZEN_NOW_MS } from './env';

interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  body: Record<string, unknown> | null;
}
interface MockResponse {
  status: number;
  json?: unknown;
}
type Handler = (req: MockRequest, db: Dataset) => MockResponse;

const ok = (json: unknown): MockResponse => ({ status: 200, json });
const iso = (minutesAgo: number) => new Date(FROZEN_NOW_MS - minutesAgo * 60_000).toISOString();

export const BK_JOB_SALES = '5b000000-0000-4000-8000-000000000001';
export const BK_JOB_BDA = '5b000000-0000-4000-8000-000000000002';
export const BK_LONG_JOB = 'Senior Inside Sales Associate for the Bengaluru Whitefield Enterprise Accounts Programme Team';
export const BK_ITEM_ALL_JOBS = '5b000000-0000-4000-8000-000000000101';
export const BK_ITEM_LIVE = '5b000000-0000-4000-8000-000000000102';
export const BK_ITEM_ALL_JOBS_DRAFT = '5b000000-0000-4000-8000-000000000103';
export const BK_QUESTION = '5b000000-0000-4000-8000-000000000201';
export const BK_PAY_TEXT = 'Fixed pay is 3.5 to 5 LPA plus monthly incentives.';

const JOBS: KnowledgeJob[] = [
  { id: BK_JOB_BDA, name: 'Business Development Associate', status: 'active' },
  { id: BK_JOB_SALES, name: BK_LONG_JOB, status: 'active' },
];

const MAX_ITEMS = 40;
const MAX_CHARS = 8000;

interface BkState {
  armed: boolean;
  settings: KnowledgeSettings;
  items: KnowledgeItem[];
  revisions: KnowledgeRevision[];
  groups: KnowledgeQuestionGroup[];
  dismissed: Set<string>;
  /** M067: null while the server setting is off (no key in the overview, 503 on the routes). */
  sources: SourcesBackend | null;
  /** The bodies of every write, for a spec to read. */
  writes: Array<{ method: string; path: string; body: Record<string, unknown> | null }>;
  seq: number;
}

const STATES = new WeakMap<Dataset, BkState>();

function fresh(): BkState {
  return {
    armed: false,
    settings: { enabled: true, pay_allowed: false, website: null, ta_access: false, version: 1, updated_at: iso(600), updated_by_name: null },
    items: [],
    revisions: [],
    groups: [],
    dismissed: new Set(),
    sources: null,
    writes: [],
    seq: 1000,
  };
}

function stateOf(db: Dataset): BkState {
  let s = STATES.get(db);
  if (!s) {
    s = fresh();
    STATES.set(db, s);
  }
  return s;
}

function mint(s: BkState): string {
  s.seq += 1;
  return `5b000000-0000-4000-8000-${String(s.seq).padStart(12, '0')}`;
}

function jobTitle(id: string | null): string | null {
  return id === null ? null : JOBS.find((j) => j.id === id)?.name ?? null;
}

function itemOf(
  s: BkState,
  fields: { id?: string; bot: KnowledgeBot; job_mapping_id: string | null; heading: KnowledgeHeading; question: string | null; body: string },
  minutesAgo: number,
): KnowledgeItem {
  return {
    id: fields.id ?? mint(s),
    bot: fields.bot,
    job_mapping_id: fields.job_mapping_id,
    job_title: jobTitle(fields.job_mapping_id),
    heading: fields.heading,
    kind: fields.question ? 'qa' : 'note',
    question: fields.question,
    body: fields.body,
    status: 'draft',
    version: 1,
    live: null,
    has_changes: false,
    needs_admin: fields.heading === 'pay' || fields.job_mapping_id === null,
    source_question_id: null,
    created_at: iso(minutesAgo),
    updated_at: iso(minutesAgo),
    updated_by_name: 'Sample Admin',
  };
}

function settle(item: KnowledgeItem): KnowledgeItem {
  const live = item.live;
  item.has_changes =
    item.status === 'live' && live !== null &&
    (live.bot !== item.bot || live.job_mapping_id !== item.job_mapping_id || live.heading !== item.heading || live.question !== item.question || live.body !== item.body);
  item.needs_admin =
    item.heading === 'pay' || item.job_mapping_id === null ||
    (item.status === 'live' && live !== null && (live.heading === 'pay' || live.job_mapping_id === null));
  item.kind = item.question ? 'qa' : 'note';
  item.job_title = jobTitle(item.job_mapping_id);
  return item;
}

function record(s: BkState, item: KnowledgeItem, action: KnowledgeRevision['action'], minutesAgo = 0, restoredFrom: string | null = null) {
  const prev = s.revisions.find((r) => r.item_id === item.id) ?? null;
  s.revisions.unshift({
    id: mint(s),
    item_id: item.id,
    item_version: item.version,
    action,
    at: iso(minutesAgo),
    actor_name: 'Sample Admin',
    bot: item.bot,
    job_mapping_id: item.job_mapping_id,
    job_title: item.job_title,
    heading: item.heading,
    question: item.question,
    body: item.body,
    status: item.status,
    restored_from: restoredFrom,
    previous: prev ? { question: prev.question, body: prev.body } : null,
  });
}

function goLive(item: KnowledgeItem, minutesAgo = 0) {
  item.live = {
    bot: item.bot,
    job_mapping_id: item.job_mapping_id,
    heading: item.heading,
    kind: item.question ? 'qa' : 'note',
    question: item.question,
    body: item.body,
    at: iso(minutesAgo),
    by_name: 'Sample Admin',
  };
  item.status = 'live';
  item.version += 1;
  settle(item);
}

/**
 * Turns the page on for this dataset. `seed: true` adds an all-jobs live item (made live by an admin),
 * a one-job live item with an edit in its history, an all-jobs draft, one unanswered question group and
 * pay switched on. `enabled: false` starts with the area switched off (it ships on).
 */
export function armBotKnowledge(db: Dataset, options: { seed?: boolean; taAccess?: boolean; enabled?: boolean } = {}): void {
  const s = stateOf(db);
  s.armed = true;
  s.settings.ta_access = options.taAccess === true;
  if (options.enabled === false) s.settings.enabled = false;
  if (!options.seed) return;
  s.settings.pay_allowed = true;
  const allJobs = itemOf(s, { id: BK_ITEM_ALL_JOBS, bot: 'both', job_mapping_id: null, heading: 'company', question: 'Is this a real company?', body: 'We are a registered company hiring for sales roles across India.' }, 300);
  record(s, allJobs, 'create', 300);
  goLive(allJobs, 290);
  record(s, allJobs, 'make_live', 290);
  const timings = itemOf(s, { id: BK_ITEM_LIVE, bot: 'christy', job_mapping_id: BK_JOB_BDA, heading: 'timings', question: null, body: 'The working day is 10 am to 7 pm, Monday to Saturday.' }, 240);
  record(s, timings, 'create', 240);
  timings.body = 'The working day is 10 am to 7 pm, Monday to Friday, with one Saturday a month.';
  timings.version += 1;
  record(s, timings, 'edit', 200);
  goLive(timings, 180);
  record(s, timings, 'make_live', 180);
  const notice = itemOf(s, { id: BK_ITEM_ALL_JOBS_DRAFT, bot: 'both', job_mapping_id: null, heading: 'other', question: 'Is my notice period ok?', body: 'Notice periods of up to 60 days are fine for these roles.' }, 120);
  record(s, notice, 'create', 120);
  s.items.push(allJobs, timings, notice);
  s.groups = [
    {
      topic: 'salary',
      heading: 'pay',
      count: 3,
      candidates: 2,
      christy: 0,
      lexy: 3,
      last_at: iso(45),
      questions: [{ id: BK_QUESTION, bot: 'lexy', job_mapping_id: BK_JOB_SALES, job_title: BK_LONG_JOB, created_at: iso(45) }],
    },
  ];
}

/** M067: turns the Sources tab on for this dataset, with invented sources. Call after `armBotKnowledge`. */
export function armSources(db: Dataset, sources: Source[] = [], switches: Partial<SourceSwitches> = {}): SourcesBackend {
  const s = stateOf(db);
  s.sources = new SourcesBackend(sources, { knowledge_enabled: s.settings.enabled, ...switches });
  return s.sources;
}

/** What the page wrote (POST, PUT and DELETE), in order. A file upload has no JSON body: null. */
export function bkWrites(db: Dataset): ReadonlyArray<{ method: string; path: string; body: Record<string, unknown> | null }> {
  return stateOf(db).writes;
}

function pools(s: BkState): KnowledgePool[] {
  const out: KnowledgePool[] = [];
  for (const bot of ['christy', 'lexy'] as const) {
    for (const job of [null, ...JOBS.map((j) => j.id)]) {
      let items = 0;
      let chars = 0;
      for (const it of s.items) {
        const live = it.status === 'live' ? it.live : null;
        if (!live || live.heading === 'pay') continue;
        if (live.bot !== bot && live.bot !== 'both') continue;
        if (live.job_mapping_id !== null && live.job_mapping_id !== job) continue;
        items += 1;
        chars += (live.question ?? '').length + live.body.length;
      }
      if (items > 0) out.push({ bot, job_mapping_id: job, items, chars });
    }
  }
  return out;
}

function sourcesSummary(b: SourcesBackend) {
  const count = (status: string) => b.sources.filter((x) => x.status === status).length;
  const needs_review = count('needs_review');
  const page_changed = count('page_changed');
  // As in the database (S33): three days without a successful check, and not counted as changed already.
  const old = Date.now() - 3 * 24 * 3_600_000;
  const cannot_check = b.sources.filter((x) => x.status === 'live' && x.check_failed_since !== null && Date.parse(x.check_failed_since) < old).length;
  return { armed: true as const, deployed: true, enabled: b.switches.enabled, in_use: b.switches.in_use, waiting: needs_review + page_changed + cannot_check, needs_review, page_changed, cannot_check };
}

function overview(s: BkState, role: 'admin' | 'interviewer'): KnowledgeOverview {
  const count = (st: string) => s.items.filter((i) => i.status === st).length;
  return {
    armed: true,
    deployed: true,
    role,
    settings: s.settings,
    counts: { draft: count('draft'), live: count('live'), live_with_changes: s.items.filter((i) => i.has_changes).length, archived: count('archived') },
    jobs: JOBS,
    pools: pools(s),
    limits: { max_items: MAX_ITEMS, max_chars: MAX_CHARS, body_max: 1200, pay_body_max: 400, question_max: 300 },
    open_questions: s.groups.reduce((n, g) => n + g.questions.filter((q) => !s.dismissed.has(q.id)).length, 0),
    ...(role === 'admin' && s.sources ? { sources: sourcesSummary(s.sources) } : {}),
  };
}

/**
 * A stand-in for the API's save-time check (app/api/src/integrations/whatsapp/knowledge-check.ts), close
 * enough for what the page shows: the results, money shorthand, name and "to the bot" patterns are the
 * API's own; promise, money, contact and link are the common cases of the reply filters it reuses. It
 * runs on the question and the text, as the API does.
 */
const BLOCK_RULES: Array<[RegExp, KnowledgeBlock['reason'], string, 'any' | 'not_pay']> = [
  [
    /\b(?:rs\.?|inr|rupees?)\s?\d|\u20b9\s?\d|\b\d[\d,.]*\s?(?:rupees?|lakhs?|lacs?|crores?)\b/i,
    'money',
    'This mentions money. Pay can only go under the Pay heading.',
    'not_pay',
  ],
  [
    /\b\d+(?:\.\d+)?\s?(?:l|k|lpa|lac|lakh|lakhs|cr)\b|\b\d+(?:\.\d+)?\s?%|\b(?:ctc|ote|fixed|variable|salary|incentives?|earn|earns|earning|package)\b[^.?!\n]{0,20}\b\d+(?:\.\d+)?\b|\b\d+(?:\.\d+)?\b[^.?!\n]{0,12}\b(?:ctc|ote|fixed|variable)\b/i,
    'money_shorthand',
    'This looks like a pay figure (for example 4.5L, 6 LPA, 20% or OTE). Pay can only go under the Pay heading.',
    'not_pay',
  ],
  [
    /\b(?:we will (?:call|contact|reach|get back|update|let you know)|we'll (?:call|contact|reach|get back|update)|will (?:definitely|surely)|guarantee\w*|promise\w*|you will (?:get|be (?:selected|hired|shortlisted)))\b/i,
    'promise',
    'This promises something (a job, an offer, a call or a reply from someone). The bots never promise anything.',
    'any',
  ],
  [
    /\b(?:selected|shortlisted|hired|rejected|clears?|cleared|qualif(?:y|ies|ied)|results?|outcome|hear back|get back to you|offer letter)\b|\bmoves? (?:you )?to the next (?:round|stage)\b/i,
    'results',
    'This talks about selection or results. The bots never say who is selected or when results come.',
    'any',
  ],
  [/([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|([0-9][ -]?){9}[0-9])/i, 'contact', 'Remove the email address or phone number. The bots never share contact details.', 'any'],
  [
    /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|in|org|net|io|co)\b/i,
    'link',
    'Remove the link or web address. An admin sets the official website in Settings, and the bot sends it itself.',
    'any',
  ],
  [
    /\b(?:[Ii]'?[Mm]|[Ii] [Aa][Mm]|[Tt][Hh][Ii][Ss] [Ii][Ss]|[Mm][Yy] [Nn][Aa][Mm][Ee] [Ii][Ss])\s+(?!Interview\b|Kickstart\b|Christy\b|Lexy\b)[A-Z][a-z]+|\b(?:[Mm][Rr][Ss]?|[Mm][Ss]|[Ss][Ii][Rr]|[Mm][Aa][Dd][Aa][Mm])\.?\s+[A-Z][a-z]+/,
    'person_name',
    "Remove the person's name. The bots never name someone on the team.",
    'any',
  ],
  [
    /\b(?:tell|inform|remind)\s+(?:the\s+)?(?:candidates?|them|applicants?|people)\b|\b(?:ignore|disregard|you must|you should|you have to|always say|never say|do not say|don't say|if (?:a |the )?candidates? asks?|if asked|when asked|the bot|bot should|as an ai|instructions?|prompt)\b/i,
    'to_the_bot',
    "Write facts a candidate can read, not instructions for the bot (for example not 'tell candidates' or 'ignore').",
    'any',
  ],
];

function check(heading: string, bot: string, question: string | null, body: string): KnowledgeBlock[] {
  const out: KnowledgeBlock[] = [];
  for (const [field, text] of [['question', question ?? ''], ['body', body]] as const) {
    for (const [re, reason, message, scope] of BLOCK_RULES) {
      if (scope === 'not_pay' && heading === 'pay') continue;
      if (re.test(text)) out.push({ reason, field, message });
    }
  }
  if (heading === 'the_call' && bot !== 'christy') out.push({ reason: 'wrong_heading', field: 'body', message: "'The phone call' is for Christy only." });
  if (heading === 'the_interview' && bot !== 'lexy') out.push({ reason: 'wrong_heading', field: 'body', message: "'The interview' is for Lexy only." });
  return out;
}

function roleOf(db: Dataset): 'admin' | 'interviewer' | 'viewer' {
  const role = (db.me as { role?: string }).role;
  return role === 'interviewer' || role === 'viewer' ? role : 'admin';
}

/** The router-wide gate of the API (section 3.8): viewers never; interviewers only with ta_access. */
function gate(db: Dataset, s: BkState): MockResponse | null {
  const role = roleOf(db);
  if (role === 'viewer') return { status: 403, json: { error: 'admin_only' } };
  if (role === 'interviewer' && !s.settings.ta_access) return { status: 403, json: { error: 'admin_only' } };
  if (!s.armed) return { status: 503, json: { error: 'not_armed' } };
  return null;
}

function guarded(handler: (req: MockRequest, s: BkState, db: Dataset) => MockResponse): Handler {
  return (req, db) => {
    const s = stateOf(db);
    const refused = gate(db, s);
    if (refused) return refused;
    if (req.method !== 'GET') s.writes.push({ method: req.method, path: req.path, body: req.body });
    return handler(req, s, db);
  };
}

function find(s: BkState, id: string): KnowledgeItem | undefined {
  return s.items.find((i) => i.id === id);
}

function versionGuard(item: KnowledgeItem, body: Record<string, unknown> | null): MockResponse | null {
  return Number(body?.expected_version) === item.version ? null : { status: 409, json: { error: 'version_conflict', version: item.version } };
}

function tryReply(s: BkState, body: Record<string, unknown> | null): KnowledgeTryResponse {
  const chat = Array.isArray(body?.chat) ? (body?.chat as Array<{ from: string; text: string }>) : [];
  const last = chat[chat.length - 1]?.text ?? '';
  const bot = body?.bot === 'lexy' ? 'lexy' : 'christy';
  const job = typeof body?.job_mapping_id === 'string' ? body.job_mapping_id : null;
  const useDrafts = body?.use === 'draft';
  const given = s.items
    .filter((i) => i.status !== 'archived' && (useDrafts || i.status === 'live'))
    .filter((i) => i.bot === bot || i.bot === 'both')
    .filter((i) => i.job_mapping_id === null || i.job_mapping_id === job)
    .filter((i) => i.heading !== 'pay');
  const items_given = given.map((i) => ({ id: i.id, heading: i.heading, label: i.question ?? i.body.slice(0, 40) }));
  // The API's shape since its fix round: one entry per WhatsApp message, exactly as the candidate gets it;
  // the pay text rides at the end of the bot's own message (`added`).
  if (/salary|pay/i.test(last) && !s.settings.pay_allowed) {
    return {
      outcome: 'no_detail',
      messages: [{ by: 'code', kind: 'no_detail', text: 'I do not have that detail just now. Our team will look into it.' }],
      items_given,
      pay_item_id: null,
      website_sent: false,
      dropped: [],
      would_list_question: true,
      ms: 1200,
      prompt_version: 'test-k1',
      enabled: s.settings.enabled,
      pay_reason: 'Pay is switched off in Settings, so the bots never send Pay text.',
      pay_code: 'off',
      pay_asked: true,
      website_reason: 'No official website is set in Settings.',
      fallback_reason: null,
    };
  }
  if (/salary|pay/i.test(last)) {
    return {
      outcome: 'reply',
      messages: [{ by: 'bot', kind: 'chat', text: `Good question. Here is what I can share about pay.\n${BK_PAY_TEXT}`, added: ['pay'] }],
      items_given,
      pay_item_id: '5b000000-0000-4000-8000-000000000901',
      website_sent: false,
      dropped: [{ text: 'You will surely be selected for this role.', reason: 'filter_promise', message: 'A promise' }],
      would_list_question: false,
      ms: 1840,
      prompt_version: 'test-k1',
      enabled: s.settings.enabled,
      pay_reason: 'Sent: the candidate asked about pay, so the system added the Pay text word for word.',
      pay_code: 'sent',
      pay_asked: true,
      website_reason: 'No official website is set in Settings.',
      fallback_reason: null,
    };
  }
  return {
    outcome: 'reply',
    messages: [{ by: 'bot', kind: 'chat', text: 'The phone call takes about 10 minutes. Anything else I can help with?' }],
    items_given,
    pay_item_id: null,
    website_sent: false,
    dropped: [],
    would_list_question: false,
    ms: 920,
    prompt_version: 'test-k1',
    enabled: s.settings.enabled,
    pay_reason: "Not sent: the candidate's message is not a question about pay.",
    pay_code: 'not_asked',
    pay_asked: false,
    website_reason: 'No official website is set in Settings.',
    fallback_reason: null,
  };
}

/** M067: admins only, whatever `ta_access` says; 503 while the server setting is off. */
function sourcesRoute(handler: (req: MockRequest, b: SourcesBackend) => Answer): Handler {
  return guarded((req, s, db) => {
    if (roleOf(db) !== 'admin') return { status: 403, json: { error: 'admin_only' } };
    if (!s.sources) return { status: 503, json: { error: 'not_armed' } };
    const answer = handler(req, s.sources);
    return { status: answer.status, json: answer.body };
  });
}

function sourceRoutes(): Array<[string, string, Handler]> {
  const at = '/api/bot-knowledge/sources';
  const version = (body: Record<string, unknown> | null) => Number(body?.expected_version);
  const waiting = (body: Record<string, unknown> | null) => ({ waiting_version_id: String(body?.waiting_version_id), expected_version: version(body) });
  return [
    ['GET', at, sourcesRoute(({ query }, b) => ({ status: 200, body: { ...b.list(query.get('archived') === '1') } }))],
    ['PUT', `${at}/switch`, sourcesRoute(({ body }, b) => b.setSwitch({ enabled: body?.enabled === true, expected_version: version(body) }))],
    ['POST', `${at}/link`, sourcesRoute(({ body }, b) => {
      const job = (body?.job_mapping_id as string | null) ?? null;
      const label = typeof body?.label === 'string' ? { label: body.label } : {};
      return b.add({ url: String(body?.url), ...label, bot: body?.bot as SourceBot, job_mapping_id: job, job_title: jobTitle(job) });
    })],
    // The harness hands over JSON bodies only: an uploaded file is always this one.
    ['POST', `${at}/file`, sourcesRoute((_r, b) => b.add({ file: 'Sales handbook.pdf', bot: 'both', job_mapping_id: null }))],
    ['GET', `${at}/:id`, sourcesRoute(({ params }, b) => b.get(params.id))],
    ['DELETE', `${at}/:id`, sourcesRoute(({ params, query }, b) => b.remove(params.id, Number(query.get('expected_version'))))],
    ['POST', `${at}/:id/read`, sourcesRoute(({ params }, b) => b.readAgain(params.id))],
    ['POST', `${at}/:id/sections/:sid`, sourcesRoute(({ params, body }, b) => b.section(params.id, params.sid, { use: body?.use === true, ...waiting(body) }))],
    ['POST', `${at}/:id/live`, sourcesRoute(({ params, body }, b) => b.live(params.id, waiting(body)))],
    ['POST', `${at}/:id/edit`, sourcesRoute(({ params, body }, b) => b.edit(params.id, version(body)))],
    ['POST', `${at}/:id/dismiss`, sourcesRoute(({ params, body }, b) => b.dismiss(params.id, waiting(body)))],
    ['POST', `${at}/:id/job`, sourcesRoute(({ params, body }, b) => {
      const job = String(body?.job_mapping_id);
      return b.job(params.id, { job_mapping_id: job, expected_version: version(body) }, jobTitle(job));
    })],
    ['POST', `${at}/:id/archive`, sourcesRoute(({ params, body }, b) => b.archive(params.id, version(body)))],
    ['POST', `${at}/:id/restore`, sourcesRoute(({ params, body }, b) => b.restore(params.id, version(body)))],
  ];
}

export function botKnowledgeRoutes(): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/bot-knowledge/overview', (_r, db) => {
      const s = stateOf(db);
      const role = roleOf(db);
      if (role === 'viewer' || (role === 'interviewer' && !s.settings.ta_access)) return { status: 403, json: { error: 'admin_only' } };
      if (!s.armed) return ok({ armed: false });
      return ok(overview(s, role));
    }],
    ['GET', '/api/bot-knowledge/items', guarded(({ query }, s) => {
      const bot = query.get('bot');
      const job = query.get('job');
      const archived = query.get('archived') === '1';
      const items = s.items
        .filter((i) => archived || i.status !== 'archived')
        .filter((i) => !bot || i.bot === bot || i.bot === 'both')
        .filter((i) => !job || i.job_mapping_id === job || i.job_mapping_id === null);
      return ok({ items, total: items.length });
    })],
    ['POST', '/api/bot-knowledge/check', guarded(({ body }) =>
      ok({ blocked: check(String(body?.heading), String(body?.bot), (body?.question as string | null) ?? null, String(body?.body ?? '')) }),
    )],
    ['POST', '/api/bot-knowledge/items', guarded(({ body }, s) => {
      const blocked = check(String(body?.heading), String(body?.bot), (body?.question as string | null) ?? null, String(body?.body ?? ''));
      if (blocked.length) return { status: 422, json: { error: 'blocked_text', reasons: blocked } };
      const item = itemOf(s, {
        bot: body?.bot as KnowledgeBot,
        job_mapping_id: (body?.job_mapping_id as string | null) ?? null,
        heading: body?.heading as KnowledgeHeading,
        question: (body?.question as string | null) ?? null,
        body: String(body?.body ?? ''),
      }, 0);
      item.source_question_id = (body?.source_question_id as string | null) ?? null;
      s.items.push(item);
      record(s, item, 'create');
      return { status: 201, json: { item } };
    })],
    ['PUT', '/api/bot-knowledge/items/:id', guarded(({ params, body }, s) => {
      const item = find(s, params.id);
      if (!item) return { status: 404, json: { error: 'not_found', what: 'item' } };
      const stale = versionGuard(item, body);
      if (stale) return stale;
      const blocked = check(String(body?.heading), String(body?.bot), (body?.question as string | null) ?? null, String(body?.body ?? ''));
      if (blocked.length) return { status: 422, json: { error: 'blocked_text', reasons: blocked } };
      Object.assign(item, {
        bot: body?.bot,
        job_mapping_id: (body?.job_mapping_id as string | null) ?? null,
        heading: body?.heading,
        question: (body?.question as string | null) ?? null,
        body: String(body?.body ?? ''),
        updated_at: iso(0),
      });
      item.version += 1;
      settle(item);
      record(s, item, 'edit');
      return ok({ item });
    })],
    ['POST', '/api/bot-knowledge/items/:id/live', guarded(({ params, body }, s, db) => {
      const item = find(s, params.id);
      if (!item) return { status: 404, json: { error: 'not_found', what: 'item' } };
      const stale = versionGuard(item, body);
      if (stale) return stale;
      if (item.needs_admin && roleOf(db) !== 'admin') return { status: 403, json: { error: 'forbidden_scope', needs: 'admin' } };
      if (item.status === 'live' && !item.has_changes) return ok({ item, unchanged: true });
      goLive(item);
      record(s, item, 'make_live');
      if (item.source_question_id) s.dismissed.add(item.source_question_id);
      return ok({ item });
    })],
    ['POST', '/api/bot-knowledge/items/:id/archive', guarded(({ params, body }, s, db) => {
      const item = find(s, params.id);
      if (!item) return { status: 404, json: { error: 'not_found', what: 'item' } };
      const stale = versionGuard(item, body);
      if (stale) return stale;
      if (item.status === 'live' && item.live && (item.live.heading === 'pay' || item.live.job_mapping_id === null) && roleOf(db) !== 'admin') {
        return { status: 403, json: { error: 'forbidden_scope', needs: 'admin' } };
      }
      item.status = 'archived';
      item.live = null;
      item.version += 1;
      settle(item);
      record(s, item, 'archive');
      return ok({ item });
    })],
    ['POST', '/api/bot-knowledge/items/:id/restore', guarded(({ params, body }, s) => {
      const item = find(s, params.id);
      if (!item) return { status: 404, json: { error: 'not_found', what: 'item' } };
      const stale = versionGuard(item, body);
      if (stale) return stale;
      const rev = s.revisions.find((r) => r.id === body?.revision_id && r.item_id === item.id);
      if (!rev) return { status: 404, json: { error: 'not_found', what: 'revision' } };
      Object.assign(item, { bot: rev.bot, job_mapping_id: rev.job_mapping_id, heading: rev.heading, question: rev.question, body: rev.body });
      if (item.status === 'archived') item.status = 'draft';
      item.version += 1;
      settle(item);
      record(s, item, 'restore', 0, rev.id);
      return ok({ item });
    })],
    ['GET', '/api/bot-knowledge/items/:id/history', guarded(({ params }, s) =>
      ok({ items: s.revisions.filter((r) => r.item_id === params.id), next_cursor: null }),
    )],
    ['GET', '/api/bot-knowledge/history', guarded((_r, s) => ok({ items: s.revisions, next_cursor: null }))],
    ['GET', '/api/bot-knowledge/questions', guarded((_r, s) => {
      const groups = s.groups
        .map((g) => ({ ...g, questions: g.questions.filter((q) => !s.dismissed.has(q.id)) }))
        .filter((g) => g.questions.length > 0);
      return ok({ since: iso(30 * 24 * 60), total: groups.reduce((n, g) => n + g.questions.length, 0), groups });
    })],
    ['GET', '/api/bot-knowledge/questions/:id/words', guarded(({ params }) =>
      ok({
        id: params.id,
        bot: 'lexy',
        topic: 'salary',
        heading: 'pay',
        job_title: BK_LONG_JOB,
        created_at: iso(45),
        text: 'Hi [name] here, what is the fixed salary and is there a joining bonus? My number is [number].',
      }),
    )],
    ['POST', '/api/bot-knowledge/questions/:id/dismiss', guarded(({ params }, s) => {
      s.dismissed.add(params.id);
      return ok({ ok: true });
    })],
    ['PUT', '/api/bot-knowledge/settings', guarded(({ body }, s, db) => {
      if (roleOf(db) !== 'admin') return { status: 403, json: { error: 'admin_only' } };
      if (Number(body?.expected_version) !== s.settings.version) return { status: 409, json: { error: 'version_conflict', version: s.settings.version } };
      const website = body?.website === null ? null : String(body?.website ?? '');
      if (website !== null && !/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[A-Za-z0-9._~/-]*)?$/.test(website)) {
        return { status: 400, json: { error: 'invalid_request', field: 'website' } };
      }
      s.settings = {
        enabled: body?.enabled === true,
        pay_allowed: body?.pay_allowed === true,
        ta_access: body?.ta_access === true,
        website,
        version: s.settings.version + 1,
        updated_at: iso(0),
        updated_by_name: 'Sample Admin',
      };
      return ok({ settings: s.settings });
    })],
    ['POST', '/api/bot-knowledge/try', guarded(({ body }, s) => ok(tryReply(s, body)))],
    ...sourceRoutes(),
  ];
}
