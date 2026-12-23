/**
 * The runtime world for the slice S6 tests of structured Lexy bots (design v3 sections 2.5, 2.6, 3.4
 * to 3.7, 4, 8 and 9.1 S6). Written by the independent S6 test writer from the design, the S1
 * migration 0233 and the OpenAPI file only; nothing here depends on how the S6 builder names its
 * internals.
 *
 *  - `createRuntimeDb(tables, rpc)`: an in-memory PostgREST double that RECORDS every call in order
 *    (`calls`): each `from()` query with its whole method chain (select list, filters, modifiers,
 *    write payload) and each `rpc()` with its arguments. `select` projects strictly, as PostgREST
 *    does (only the named columns, plus embeds such as `interview_rounds(r1_bot_version_id)` or
 *    `r1_bot_versions!fk_x(version)`); `count: 'exact'` answers a count; an unknown builder method is
 *    recorded and is a no-op.
 *  - `runtimeRpc(tables)`: the RPC doubles. The structured functions follow 0233 line by line
 *    (`r1_structured_bot_for_round`, `r1_structured_pin_round`, `r1_structured_return_start`,
 *    `r1_send_round_with_bot`, `r1_structured_sweep_rounds`, `r1_structured_tie_rounds`); the R1
 *    candidate doubles come from the shared harness (`r1_admit_attempt`, the Meet claim and bind);
 *    `r1_send_round` follows the recruiter-route test's double.
 *  - fixtures: a published structured bot (the S2 baseline script with rating levels, a scorecard,
 *    spoken settings with a job description and a facts box), ties, pins, job attachments and the
 *    Ashby application link a booking resolves its job through.
 *  - `comparableCalls` / `selectsCovered` / `normalize`: what the role-play "unchanged" snapshot
 *    compares (the calls with their select lists set aside, and the select lists checked to only
 *    grow).
 */
import { createHash } from 'node:crypto';
import { B, baselineScorecard, baselineScript, levelsJson, type ScriptJson, type ScorecardJson, type SpokenJson } from '../../lib/r1/structured/__tests__/builders.js';
import { contentSha, scorecardSha } from '../../lib/r1/structured/canonical.js';
import { CANDIDATE, NOW, ROUND, SESSION, nextUuid, rpcDoubles, seedTables } from './r1-candidate-harness.js';

export type Row = Record<string, any>;
export type Tables = Record<string, Row[]>;

// ── Fixture ids (version-4 UUIDs) ───────────────────────────────────────────────────────────────

export const BOT = 'b1000000-0000-4000-8000-000000000001';
export const OTHER_BOT = 'b1000000-0000-4000-8000-000000000002';
export const V1 = 'b2000000-0000-4000-8000-000000000001';
export const V2 = 'b2000000-0000-4000-8000-000000000002';
export const OTHER_V1 = 'b2000000-0000-4000-8000-000000000003';
export const OWNER = 'b3000000-0000-4000-8000-000000000001';
export const STRANGER = 'b3000000-0000-4000-8000-000000000002';
export const JOB = 'ashby-job-structured-1';
export const OTHER_JOB = 'ashby-job-roleplay-1';
/** The Ashby application of the harness's Meet booking (`addMeetBooking`). */
export const MEET_APPLICATION = '73000000-0000-4000-8000-0000000000f5';
export const WORKER_ROOM = `screening-${SESSION}`;
export const BOT_NAME = 'Applied AI screen';
export const ROLE_NAME = 'Applied AI Engineer';
export const V2_ROLE_NAME = 'Senior Applied AI Engineer';

/** A job-description sentence about pay, one about a date and one promise: none may reach the worker. */
export const JD_PAY = 'The salary for this role is 18 LPA plus a joining bonus.';
export const JD_DATE = 'Interviews for this role close in March.';
export const JD_PROMISE = 'We promise every hire a fast promotion.';
export const JD_SAFE = 'You will work with several product teams on retrieval features.';
export const JD_SAFE_2 = 'The team ships small changes every week and reviews each other\'s work.';
export const JOB_DESCRIPTION = [JD_SAFE, JD_PAY, JD_DATE, JD_PROMISE, JD_SAFE_2].join('\n');
/** Facts lines keep their figures, as written (amendment A2: a pay range is not a phone number). */
export const FACT_PAY = 'The range is 10000-15000 per month.';
export const FACT_PLACE = 'The team sits in Bengaluru and works in office three days a week.';
export const CANDIDATE_FACTS = [FACT_PAY, FACT_PLACE].join('\n');

/** Private candidate data planted on the candidate row: none of it may reach the worker. */
export const PRIVATE = {
  email: 'ava.private@example.com',
  phone: '+919876543210',
  resumeText: 'PRIVATE-RESUME-TEXT ten years at Initech',
  highlight: 'PRIVATE-HIGHLIGHT shipped a vector search service',
} as const;

// ── The recording PostgREST double ───────────────────────────────────────────────────────────────

export type ChainStep = [string, ...unknown[]];
export type CallRecord =
  | { t: 'from'; table: string; chain: ChainStep[] }
  | { t: 'rpc'; fn: string; args: Record<string, unknown> };

export type RpcAnswer = { data?: unknown; error?: unknown };
export type RpcHandler = (args: Record<string, any>) => unknown;

export interface RuntimeDb {
  tables: Tables;
  calls: CallRecord[];
  client: {
    from: (table: string) => any;
    rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
  };
  /** Replace or add one RPC's behaviour; the handler's return is the `data`, or `{__error}` for an error. */
  rpc: Record<string, RpcHandler>;
  rpcCalls(fn?: string): Array<Record<string, unknown>>;
  reads(table?: string): Array<{ table: string; columns: string }>;
  writes(): Array<{ table: string; op: string; payload: unknown }>;
}

/** Parent-row columns that point at a row of each table (many-to-one embeds). */
const POINTERS: Record<string, string[]> = {
  r1_bot_versions: ['r1_bot_version_id', 'bot_version_id', 'latest_version_id', 'version_id'],
  r1_bots: ['r1_bot_id', 'bot_id'],
  interview_rounds: ['round_id', 'interview_round_id'],
  call_sessions: ['session_id'],
  candidates: ['candidate_id'],
  roles: ['role_id'],
  assessments: ['assessment_id'],
};
/** Child-row columns that point back at a parent of each table (one-to-many embeds). */
const BACK_POINTERS: Record<string, string[]> = {
  interview_rounds: ['round_id', 'interview_round_id'],
  call_sessions: ['session_id'],
  r1_bots: ['bot_id', 'r1_bot_id'],
  r1_bot_versions: ['bot_version_id', 'r1_bot_version_id'],
  candidates: ['candidate_id'],
};
/** An explicit foreign key name picks the pointer column (`r1_bot_versions!fk_interview_rounds_r1_bot_version`). */
const FK_COLUMNS: Record<string, string> = {
  fk_interview_rounds_r1_bot_version: 'r1_bot_version_id',
  fk_interview_rounds_r1_bot: 'r1_bot_id',
  fk_r1_bots_latest_version: 'latest_version_id',
  fk_r1_round_preparations_version: 'bot_version_id',
  fk_r1_bot_versions_bot: 'bot_id',
};

export function topLevel(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of list) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim() !== '') out.push(current.trim());
  return out;
}

function jsonPath(row: Row, expr: string): unknown {
  const parts = expr.split(/(->>|->)/);
  let value: any = row[parts[0]!.trim()];
  for (let i = 1; i < parts.length; i += 2) {
    const op = parts[i];
    const key = parts[i + 1]!.trim().replace(/^'|'$/g, '');
    if (value === null || value === undefined || typeof value !== 'object') return null;
    value = value[/^\d+$/.test(key) && Array.isArray(value) ? Number(key) : key];
    if (value === undefined) return null;
    if (op === '->>') return value === null ? null : typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  return value === undefined ? null : value;
}

function embed(parentTable: string, row: Row, childTable: string, fk: string | undefined, inner: string, tables: Tables): unknown {
  const children = tables[childTable] ?? [];
  const pointers = fk && FK_COLUMNS[fk] ? [FK_COLUMNS[fk]!] : POINTERS[childTable] ?? [];
  for (const column of pointers) {
    if (column in row || (fk && FK_COLUMNS[fk] === column)) {
      const found = children.find((child) => child.id === row[column]);
      return found ? projectStrict(found, inner, tables, childTable) : null;
    }
  }
  for (const column of BACK_POINTERS[parentTable] ?? []) {
    if (children.some((child) => column in child)) {
      return children.filter((child) => child[column] === row.id).map((child) => projectStrict(child, inner, tables, childTable));
    }
  }
  return null;
}

/** What PostgREST answers for `columns` on one row: named columns only, JSON paths, embeds; `*` keeps all. */
export function projectStrict(row: Row, columns: string, tables: Tables = {}, table = ''): Row {
  const out: Row = {};
  for (const token of topLevel(columns || '*')) {
    if (token === '*') {
      Object.assign(out, row);
      continue;
    }
    const embedMatch = /^(?:([a-z_0-9]+):)?([a-z_0-9]+)(?:!([a-z_0-9]+))?(?:!inner|!left)?\((.*)\)$/s.exec(token);
    if (embedMatch) {
      const [, alias, relation, fk, inner] = embedMatch;
      out[alias ?? relation!] = embed(table, row, relation!, fk, inner ?? '*', tables);
      continue;
    }
    const aliasMatch = /^([a-z_0-9]+):(.+)$/s.exec(token);
    const alias = aliasMatch ? aliasMatch[1]! : null;
    const expr = (aliasMatch ? aliasMatch[2]! : token).replace(/::[a-z]+$/, '').trim();
    if (expr.includes('->')) {
      out[alias ?? expr.split(/->>?/).pop()!.trim().replace(/^'|'$/g, '')] = jsonPath(row, expr);
    } else if (expr in row) {
      out[alias ?? expr] = row[expr];
    }
  }
  return out;
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return (a as any) > (b as any) ? 1 : -1;
}

/** A JSON-safe copy of one call argument (functions and symbols dropped). */
function plain(value: unknown): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function query(table: string, db: RuntimeDb) {
  const tables = db.tables;
  const record: CallRecord = { t: 'from', table, chain: [] };
  db.calls.push(record);
  let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  let payload: any;
  let columns = '*';
  let returning: string | null = null;
  let countMode = false;
  let head = false;
  const filters: Array<(row: Row) => boolean> = [];
  const orders: Array<[string, boolean]> = [];
  let window: [number, number] | null = null;

  const matching = (): Row[] => {
    let out = (tables[table] ?? []).filter((row) => filters.every((f) => f(row)));
    for (const [key, asc] of [...orders].reverse()) out = [...out].sort((a, b) => compare(a[key], b[key]) * (asc ? 1 : -1));
    return out;
  };
  const windowed = (rows: Row[]): Row[] => (window ? rows.slice(window[0], window[1] + 1) : rows);

  const run = (): { data: any; error: any; count?: number | null } => {
    if (op === 'select') {
      const all = matching();
      const data = head ? null : windowed(all).map((row) => projectStrict(row, columns, tables, table));
      return countMode ? { data, error: null, count: all.length } : { data, error: null };
    }
    if (op === 'insert' || op === 'upsert') {
      const list = (Array.isArray(payload) ? payload : [payload]) as Row[];
      const out: Row[] = [];
      for (const item of list) {
        const row = { ...item, id: item.id ?? nextUuid() };
        (tables[table] ??= []).push(row);
        out.push(row);
      }
      return { data: returning === null ? null : out.map((row) => projectStrict(row, returning ?? '*', tables, table)), error: null };
    }
    if (op === 'delete') {
      tables[table] = (tables[table] ?? []).filter((row) => !filters.every((f) => f(row)));
      return { data: null, error: null };
    }
    const updated = matching();
    for (const row of updated) Object.assign(row, payload);
    return { data: returning === null ? null : updated.map((row) => projectStrict(row, returning ?? '*', tables, table)), error: null };
  };

  const step = (name: string, args: unknown[]) => { record.chain.push([name, ...args.map(plain)]); };
  const methods: Record<string, (...args: any[]) => any> = {
    select: (cols?: string, options?: { count?: string; head?: boolean }) => {
      step('select', [cols ?? '*', ...(options ? [options] : [])]);
      if (op === 'select') {
        columns = cols ?? '*';
        countMode = options?.count === 'exact';
        head = options?.head === true;
      } else {
        returning = cols ?? '*';
      }
      return q;
    },
    eq: (key: string, value: unknown) => { step('eq', [key, value]); filters.push((row) => row[key] === value); return q; },
    neq: (key: string, value: unknown) => { step('neq', [key, value]); filters.push((row) => row[key] !== value); return q; },
    in: (key: string, values: unknown[]) => { step('in', [key, values]); filters.push((row) => values.includes(row[key])); return q; },
    is: (key: string, value: unknown) => { step('is', [key, value]); filters.push((row) => (row[key] ?? null) === value); return q; },
    not: (key: string, operator: string, value: unknown) => {
      step('not', [key, operator, value]);
      if (operator === 'is' && value === null) filters.push((row) => row[key] !== null && row[key] !== undefined);
      else if (operator === 'eq') filters.push((row) => row[key] !== value);
      return q;
    },
    gt: (key: string, value: any) => { step('gt', [key, value]); filters.push((row) => row[key] != null && row[key] > value); return q; },
    gte: (key: string, value: any) => { step('gte', [key, value]); filters.push((row) => row[key] != null && row[key] >= value); return q; },
    lt: (key: string, value: any) => { step('lt', [key, value]); filters.push((row) => row[key] != null && row[key] < value); return q; },
    lte: (key: string, value: any) => { step('lte', [key, value]); filters.push((row) => row[key] != null && row[key] <= value); return q; },
    order: (key: string, options?: { ascending?: boolean }) => { step('order', [key, options ?? null]); orders.push([key, options?.ascending !== false]); return q; },
    limit: (n: number) => { step('limit', [n]); window = [0, n - 1]; return q; },
    range: (from: number, to: number) => { step('range', [from, to]); window = [from, to]; return q; },
    insert: (value: Row | Row[]) => { step('insert', [value]); op = 'insert'; payload = value; return q; },
    upsert: (value: Row | Row[], options?: unknown) => { step('upsert', [value, options ?? null]); op = 'upsert'; payload = value; return q; },
    update: (value: Row) => { step('update', [value]); op = 'update'; payload = value; return q; },
    delete: () => { step('delete', []); op = 'delete'; return q; },
    maybeSingle: async () => {
      step('maybeSingle', []);
      const result = run();
      return { data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data, error: result.error };
    },
    single: async () => {
      step('single', []);
      const result = run();
      const data = Array.isArray(result.data) ? (result.data[0] ?? null) : result.data;
      return { data, error: result.error ?? (data === null && op === 'select' ? { code: 'PGRST116', message: 'no rows' } : null) };
    },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
  };
  // Any other PostgREST method (`or`, `ilike`, `contains`, `abortSignal`, ...) is recorded and a no-op.
  const q: any = new Proxy(methods, {
    get(target, prop: string | symbol) {
      if (typeof prop === 'symbol') return undefined;
      if (prop in target) return target[prop];
      if (prop === 'catch' || prop === 'finally') return undefined;
      return (...args: unknown[]) => { step(prop, args); return q; };
    },
  });
  return q;
}

export function createRuntimeDb(tables: Tables, rpc: Record<string, RpcHandler> = runtimeRpc(tables)): RuntimeDb {
  const db: RuntimeDb = {
    tables,
    calls: [],
    rpc,
    client: {
      from: (table: string) => query(table, db),
      rpc: async (fn: string, args: Record<string, unknown> = {}) => {
        db.calls.push({ t: 'rpc', fn, args: plain(args) as Record<string, unknown> });
        const handler = db.rpc[fn];
        if (!handler) return { data: null, error: { message: `unmocked rpc ${fn}` } };
        const answer = await handler(args as Record<string, any>);
        if (answer && typeof answer === 'object' && '__error' in (answer as Row)) {
          return { data: null, error: (answer as Row).__error };
        }
        return { data: answer ?? null, error: null };
      },
    },
    rpcCalls: (fn) => db.calls.filter((c): c is Extract<CallRecord, { t: 'rpc' }> => c.t === 'rpc' && (fn === undefined || c.fn === fn)).map((c) => c.args),
    reads: (table) => db.calls
      .filter((c): c is Extract<CallRecord, { t: 'from' }> => c.t === 'from' && (table === undefined || c.table === table))
      .filter((c) => !c.chain.some(([m]) => ['insert', 'update', 'upsert', 'delete'].includes(m)))
      .map((c) => ({ table: c.table, columns: String(c.chain.find(([m]) => m === 'select')?.[1] ?? '*') })),
    writes: () => db.calls
      .filter((c): c is Extract<CallRecord, { t: 'from' }> => c.t === 'from')
      .flatMap((c) => c.chain.filter(([m]) => ['insert', 'update', 'upsert', 'delete'].includes(m))
        .map(([m, value]) => ({ table: c.table, op: m, payload: value }))),
  };
  return db;
}

// ── RPC doubles ─────────────────────────────────────────────────────────────────────────────────

const LIVE_ROUND = ['invited', 'in_progress'];

/** The job of a round (0233 `r1_structured_round_job`): newest booking, its application's OWN link job. */
export function roundJob(tables: Tables, roundId: string): string | null {
  const bookings = (tables.r1_meet_bookings ?? []).filter((b) => b.round_id === roundId)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)));
  const newest = bookings[0];
  if (!newest) return null;
  const link = (tables.ashby_application_links ?? []).find((l) => l.provider === 'ashby' && l.external_application_id === newest.ashby_application_id);
  return link ? String(link.external_job_id) : null;
}

function liveAttachment(tables: Tables, job: string | null): Row | undefined {
  if (job === null) return undefined;
  return (tables.r1_bot_job_attachments ?? []).find((a) => a.provider === 'ashby' && a.detached_at == null && a.external_job_id === job);
}

/** `r1_send_round`, as the recruiter-route test double models it (0147). */
function sendRound(tables: Tables, args: Row): Row {
  const settings = tables.r1_settings![0]!;
  if (!settings.enabled || settings.paused) return { status: settings.paused ? 'paused' : 'disabled' };
  const id = nextUuid();
  tables.interview_rounds!.push({
    id, status: 'invited', candidate_id: args.p_candidate_id, role_id: args.p_role_id, created_by: args.p_created_by,
    link_token_digest: args.p_link_token_digest, expires_at: args.p_expires_at, attempts_allowed: 2, attempts_counted: 0,
    starts_used: 0, consent_locale: 'en-IN', channel: 'browser', created_at: new Date(NOW).toISOString(), version: 1,
    r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: null,
  });
  return { status: 'ok', id, round_status: 'invited', expires_at: args.p_expires_at };
}

/** Every RPC the runtime may call, over `tables`. The structured ones follow 0233. */
export function runtimeRpc(tables: Tables): Record<string, RpcHandler> {
  const harness = rpcDoubles(tables, nextUuid) as unknown as Record<string, RpcHandler>;
  return {
    ...harness,
    r1_send_round: (args) => sendRound(tables, args),
    r1_send_round_with_bot: (args) => {
      if (!args.p_bot_id) return { status: 'bot_not_found' };
      const bot = (tables.r1_bots ?? []).find((b) => b.id === args.p_bot_id);
      if (!bot) return { status: 'bot_not_found' };
      if (bot.status === 'archived') return { status: 'bot_archived' };
      if (bot.status !== 'live') return { status: 'bot_not_live' };
      const sent = sendRound(tables, args);
      if (sent.status !== 'ok') return sent;
      Object.assign(tables.interview_rounds!.find((r) => r.id === sent.id)!, { r1_bot_id: bot.id, r1_bot_tie_source: 'send' });
      return { ...sent, bot_id: bot.id };
    },
    r1_structured_bot_for_round: (args) => {
      const round = tables.interview_rounds!.find((r) => r.id === args.p_round_id);
      if (!round) return null;
      const botId = round.r1_bot_id ?? liveAttachment(tables, roundJob(tables, round.id))?.bot_id ?? null;
      const bot = (tables.r1_bots ?? []).find((b) => b.id === botId);
      if (!bot) return null;
      return { bot_id: bot.id, version_id: round.r1_bot_version_id ?? bot.latest_version_id ?? null };
    },
    r1_structured_pin_round: (args) => {
      if (!args.p_round_id || !args.p_bot_id || !args.p_now) return { status: 'invalid_request' };
      const round = tables.interview_rounds!.find((r) => r.id === args.p_round_id);
      if (!round) return { status: 'round_not_found' };
      if (round.r1_bot_resolved_at) {
        if (round.r1_bot_id === args.p_bot_id) {
          return { status: 'ok', already: true, bot_id: round.r1_bot_id, version_id: round.r1_bot_version_id, resolved_at: round.r1_bot_resolved_at };
        }
        return { status: 'already_pinned', bot_id: round.r1_bot_id, version_id: round.r1_bot_version_id };
      }
      if (round.starts_used > 0) return { status: 'round_started' };
      if (!LIVE_ROUND.includes(round.status)) return { status: 'round_not_live' };
      if (Date.parse(round.expires_at) <= Date.parse(String(args.p_now))) return { status: 'round_expired' };
      if (round.r1_bot_id && round.r1_bot_id !== args.p_bot_id) return { status: 'bot_mismatch', bot_id: round.r1_bot_id };
      if (!round.r1_bot_id) {
        const attached = liveAttachment(tables, roundJob(tables, round.id))?.bot_id ?? null;
        if (attached !== args.p_bot_id) return { status: 'bot_mismatch', bot_id: attached };
      }
      const bot = (tables.r1_bots ?? []).find((b) => b.id === args.p_bot_id);
      if (!bot) return { status: 'bot_not_found' };
      const version = (tables.r1_bot_versions ?? []).find((v) => v.id === bot.latest_version_id && v.bot_id === bot.id);
      if (!version) return { status: 'bot_has_no_version' };
      Object.assign(round, { r1_bot_id: bot.id, r1_bot_version_id: version.id, r1_bot_resolved_at: args.p_now });
      return { status: 'ok', already: false, bot_id: bot.id, version_id: version.id, resolved_at: args.p_now };
    },
    r1_structured_return_start: (args) => {
      const attempt = tables.interview_round_attempts!.find((a) => a.session_id === args.p_session_id);
      if (!attempt) return { status: 'attempt_not_found', returned: false };
      const round = tables.interview_rounds!.find((r) => r.id === attempt.round_id)!;
      if (attempt.r1_start_returned_at) return { status: 'ok', returned: false, reason: 'already_returned' };
      if (!round.r1_bot_version_id) return { status: 'ok', returned: false, reason: 'not_structured' };
      if (attempt.counted) return { status: 'ok', returned: false, reason: 'attempt_counted' };
      if ((tables.transcript_turns ?? []).some((t) => t.session_id === args.p_session_id && t.speaker === 'candidate')) {
        return { status: 'ok', returned: false, reason: 'candidate_spoke' };
      }
      if (round.starts_used < 1) return { status: 'ok', returned: false, reason: 'no_start_used' };
      attempt.r1_start_returned_at = new Date(NOW).toISOString();
      round.starts_used -= 1;
      return { status: 'ok', returned: true };
    },
    r1_structured_sweep_rounds: (args) => {
      const limit = Math.min(Math.max(Number(args.p_limit ?? 200) || 200, 1), 1000);
      const live = (r: Row) => !r.r1_bot_resolved_at && r.starts_used === 0 && LIVE_ROUND.includes(r.status) && Date.parse(r.expires_at) > NOW;
      const tie = tables.interview_rounds!
        .filter((r) => !r.r1_bot_id && live(r) && Date.parse(r.created_at ?? new Date(NOW).toISOString()) > NOW - 14 * 86_400_000)
        .flatMap((r) => {
          const attachment = liveAttachment(tables, roundJob(tables, r.id));
          const bot = attachment && (tables.r1_bots ?? []).find((b) => b.id === attachment.bot_id);
          return bot ? [{ part: 'tie', round_id: r.id, bot_id: bot.id, bot_version_id: bot.latest_version_id ?? null }] : [];
        })
        .slice(0, limit);
      const prepare = tables.interview_rounds!
        .filter((r) => r.r1_bot_id && live(r))
        .flatMap((r) => {
          const bot = (tables.r1_bots ?? []).find((b) => b.id === r.r1_bot_id);
          const version = bot && (tables.r1_bot_versions ?? []).find((v) => v.id === bot.latest_version_id);
          if (!version || !personalises(version.script)) return [];
          if ((tables.r1_round_preparations ?? []).some((p) => p.round_id === r.id && p.bot_version_id === version.id)) return [];
          return [{ part: 'prepare', round_id: r.id, bot_id: bot.id, bot_version_id: version.id }];
        })
        .slice(0, limit);
      return [...tie, ...prepare];
    },
    r1_structured_tie_rounds: (args) => {
      const ids = [...new Set(((args.p_round_ids ?? []) as string[]).filter(Boolean))].sort().slice(0, 1000);
      const rounds: Row[] = [];
      for (const id of ids) {
        const r = tables.interview_rounds!.find((x) => x.id === id);
        if (!r || r.r1_bot_id || r.r1_bot_resolved_at || r.starts_used !== 0 || !LIVE_ROUND.includes(r.status) || Date.parse(r.expires_at) <= NOW) continue;
        const attachment = liveAttachment(tables, roundJob(tables, r.id));
        if (!attachment) continue;
        Object.assign(r, { r1_bot_id: attachment.bot_id, r1_bot_tie_source: 'job' });
        rounds.push({ round_id: r.id, bot_id: attachment.bot_id });
      }
      return { status: 'ok', tied: rounds.length, rounds };
    },
  };
}

/** 0233 `r1_structured_version_personalises`. */
export function personalises(script: ScriptJson): boolean {
  const topics = [
    ...script.intro.topics, ...script.qualifications.topics,
    ...script.core.sections.flatMap((s) => s.topics), ...script.wrapup.topics,
  ];
  return topics.some((t) => t.personalise === true);
}

// ── Tables and bot fixtures ─────────────────────────────────────────────────────────────────────

/** The harness's tables plus what the staff routes read: a role-play round, untied, unstarted. */
export function runtimeTables(): Tables {
  const tables = seedTables();
  const round = tables.interview_rounds![0]!;
  Object.assign(round, {
    channel: 'browser', created_by: OWNER, created_at: new Date(NOW - 3_600_000).toISOString(), version: 1,
    recommendation: null, overall: null, status_write: null, pending_reject_until: null, assessment_id: null,
    r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: null,
  });
  Object.assign(tables.candidates![0]!, {
    owner_id: OWNER, status: 'new', decision_use_blocked_at: null,
    email: PRIVATE.email, phone: PRIVATE.phone, resume_text: PRIVATE.resumeText,
    parsed: { current_role: 'ML engineer', skills: ['python'], highlights: [PRIVATE.highlight] },
  });
  Object.assign(tables.r1_settings![0]!, {
    advance_threshold: 65, hold_threshold: 45, monthly_cap_minutes: 99999, pause_line_minutes: 99999,
  });
  tables.r1_bots = [];
  tables.r1_bot_versions = [];
  tables.r1_bot_job_attachments = [];
  tables.r1_round_preparations = [];
  tables.ashby_application_links = [];
  tables.transcript_turns = [];
  return tables;
}

/** The topic marked "Fit it to each candidate's resume" in `structuredScript()`. */
export const PERSONAL_TOPIC = B.comp;

/**
 * The structured script every test bot publishes: the S2 baseline with rating levels on every topic,
 * and its main competency topic personalised.
 */
export function structuredScript(): ScriptJson {
  const script = baselineScript();
  const withLevels = (t: ScriptJson['intro']['topics'][number]) => ({ ...t, levels: levelsJson(), personalise: t.id === PERSONAL_TOPIC });
  script.intro.topics = script.intro.topics.map(withLevels);
  script.qualifications.topics = script.qualifications.topics.map(withLevels);
  script.core.sections = script.core.sections.map((s) => ({ ...s, topics: s.topics.map(withLevels) }));
  script.wrapup.topics = script.wrapup.topics.map(withLevels);
  return script;
}

export function spokenOf(over: Partial<SpokenJson> = {}): SpokenJson {
  return { max_minutes: 20, role_name: ROLE_NAME, job_description: JOB_DESCRIPTION, candidate_facts: CANDIDATE_FACTS, ...over };
}

/** A version row as `r1_bot_publish` stores it (0233 §2). */
export function versionRow(id: string, botId: string, version: number, script: ScriptJson = structuredScript(),
  scorecard: ScorecardJson = baselineScorecard(), spoken: SpokenJson = spokenOf()): Row {
  return {
    id, bot_id: botId, version, schema_version: 1, script, scorecard, spoken,
    content_sha: contentSha({ script, scorecard, spoken }), scorecard_sha: scorecardSha(scorecard),
    created_by: OWNER, created_at: new Date(NOW - 86_400_000 + version * 60_000).toISOString(),
  };
}

/** A bot (default live) whose latest version is `versions[last]`. */
export function addBot(tables: Tables, opts: {
  id?: string; name?: string; status?: 'draft' | 'live' | 'archived'; versions?: Row[]; roleName?: string; maxMinutes?: number;
} = {}): Row {
  const id = opts.id ?? BOT;
  const versions = opts.versions ?? [versionRow(id === BOT ? V1 : OTHER_V1, id, 1)];
  tables.r1_bot_versions!.push(...versions);
  const latest = versions[versions.length - 1] ?? null;
  const status = opts.status ?? 'live';
  const bot: Row = {
    id, name: opts.name ?? BOT_NAME, bot_type: 'structured', status, owner_id: OWNER,
    max_minutes: opts.maxMinutes ?? (latest?.spoken.max_minutes ?? 20), role_name: opts.roleName ?? (latest?.spoken.role_name ?? ROLE_NAME),
    job_description: latest?.spoken.job_description ?? '', candidate_facts: latest?.spoken.candidate_facts ?? '',
    draft_script: { draft: 'DRAFT-NEVER-SENT' }, draft_scorecard: { draft: true }, draft_revision: 3, draft_valid: true,
    latest_version_id: latest?.id ?? null, archived_at: status === 'archived' ? new Date(NOW).toISOString() : null,
    created_at: new Date(NOW - 2 * 86_400_000).toISOString(), updated_at: new Date(NOW).toISOString(),
  };
  tables.r1_bots!.push(bot);
  return bot;
}

/** Publish a further version of `botId` (it becomes the bot's latest). */
export function publishAgain(tables: Tables, botId: string, version: Row): void {
  tables.r1_bot_versions!.push(version);
  tables.r1_bots!.find((b) => b.id === botId)!.latest_version_id = version.id;
}

export function round(tables: Tables, id: string = ROUND): Row {
  return tables.interview_rounds!.find((r) => r.id === id)!;
}

export function tie(tables: Tables, botId: string = BOT, source: 'send' | 'job' = 'send', roundId: string = ROUND): void {
  Object.assign(round(tables, roundId), { r1_bot_id: botId, r1_bot_tie_source: source });
}

export function pin(tables: Tables, botId: string = BOT, versionId: string = V1, roundId: string = ROUND): void {
  Object.assign(round(tables, roundId), {
    r1_bot_id: botId, r1_bot_version_id: versionId, r1_bot_resolved_at: new Date(NOW - 60_000).toISOString(),
    r1_bot_tie_source: round(tables, roundId).r1_bot_tie_source ?? 'send',
  });
}

/** Attach `botId` to `job` and point the harness Meet booking's application at that job. */
export function attachJob(tables: Tables, botId: string = BOT, job: string = JOB): void {
  tables.r1_bot_job_attachments!.push({
    id: nextUuid(), bot_id: botId, provider: 'ashby', external_job_id: job, job_label: 'Job', attached_by: OWNER,
    attached_at: new Date(NOW - 86_400_000).toISOString(), detached_at: null, detached_by: null,
  });
}

/** The Ashby application link of the Meet booking's application (its OWN job). */
export function linkApplication(tables: Tables, job: string, application: string = MEET_APPLICATION): void {
  tables.ashby_application_links!.push({ provider: 'ashby', external_application_id: application, external_job_id: job, candidate_id: CANDIDATE });
}

/** A started session of the seeded round with its attempt row (as admission wrote it). */
export function addStartedSession(tables: Tables, over: { attempt?: Row; session?: Row } = {}): void {
  tables.call_sessions!.push({
    id: SESSION, candidate_id: CANDIDATE, interview_round_id: ROUND, status: 'waiting', mode: 'browser',
    external_call_id: WORKER_ROOM, ...over.session,
  });
  tables.interview_round_attempts!.push({
    session_id: SESSION, round_id: ROUND, attempt_number: 1, persona_id: 'p1', persona_version: 1, persona_variant: 'a',
    content_sha: 'c'.repeat(64), counted: false, r1_start_returned_at: null, ...over.attempt,
  });
  round(tables).starts_used = Math.max(1, round(tables).starts_used);
  round(tables).status = 'in_progress';
}

// ── Switches ────────────────────────────────────────────────────────────────────────────────────

export const SWITCH_KEYS = ['R1_STRUCTURED_BUILDER', 'R1_STRUCTURED_INTERVIEWS'] as const;
export type SwitchState = { builder: 'off' | 'on' | 'unset'; interviews: 'off' | 'on' | 'unset' };
export const SWITCH_STATES: SwitchState[] = [
  { builder: 'unset', interviews: 'unset' },
  { builder: 'off', interviews: 'off' },
  { builder: 'on', interviews: 'off' },
  { builder: 'off', interviews: 'on' },
  { builder: 'on', interviews: 'on' },
];
export function setSwitches(state: SwitchState): void {
  const write = (key: string, value: 'off' | 'on' | 'unset') => {
    if (value === 'unset') delete process.env[key];
    else process.env[key] = value;
  };
  write('R1_STRUCTURED_BUILDER', state.builder);
  write('R1_STRUCTURED_INTERVIEWS', state.interviews);
}
export const switchLabel = (s: SwitchState) => `builder ${s.builder}, interviews ${s.interviews}`;

// ── Snapshot helpers ────────────────────────────────────────────────────────────────────────────

const SECRET_KEYS = new Set(['attempt_token', 'livekit_token', 'resume_token', 'nonce', 'join_url', 'p_nonce_digest', 'p_link_token_digest', 'link_token_digest', 'nonce_digest', 'ticket_digest']);
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const GENERATED_UUID = /50000000-0000-4000-8000-\d{12}/g;
const HEX64 = /\b[a-f0-9]{64}\b/g;

/** Fixed placeholders for what is random or clock-made in an answer or a call. */
export function normalize(value: unknown, key = ''): unknown {
  if (SECRET_KEYS.has(key) && value !== null && value !== undefined) return '<secret>';
  if (typeof value === 'string') return value.replace(ISO, '<iso>').replace(GENERATED_UUID, '<uuid>').replace(HEX64, '<hex64>');
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Row).map(([k, v]) => [k, normalize(v, k)]));
  }
  return value;
}

/** The calls with every select list set aside (the design lets a read gain columns, never lose one). */
export function comparableCalls(calls: CallRecord[]): unknown[] {
  return normalize(calls.map((call) => (call.t === 'rpc'
    ? call
    : { ...call, chain: call.chain.map(([m, ...rest]) => (m === 'select' ? ['select', '<cols>', ...rest.slice(1)] : [m, ...rest])) }))) as unknown[];
}

/** The column names of a select list (embeds by relation name), ignoring spaces. */
export function selectTokens(columns: string): string[] {
  return topLevel(columns).map((token) => token.replace(/\s+/g, ''));
}

/**
 * Each read of `before` reads at least the same columns at the same position in `after` (the pairs
 * are matched by position; call `comparableCalls` first to prove the lists line up).
 */
export function selectsCovered(before: CallRecord[], after: CallRecord[]): string[] {
  const problems: string[] = [];
  before.forEach((call, i) => {
    const other = after[i];
    if (call.t !== 'from' || other?.t !== 'from') return;
    const a = call.chain.find(([m]) => m === 'select');
    const b = other.chain.find(([m]) => m === 'select');
    if (!a || !b) return;
    const missing = selectTokens(String(a[1])).filter((token) => token !== '*' && !selectTokens(String(b[1])).includes(token) && !selectTokens(String(b[1])).includes('*'));
    if (missing.length > 0) problems.push(`${call.table} #${i}: lost ${missing.join(', ')}`);
  });
  return problems;
}

export const sha256 = (value: string): string => createHash('sha256').update(value, 'utf-8').digest('hex');
