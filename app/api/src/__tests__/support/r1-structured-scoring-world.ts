/**
 * The structured-interview scoring world for the S7 tests (design v3 sections 2.2, 3.3, 6.4 to 6.7).
 *
 * Written by the independent S7 test writer from the design, the S1 migrations (0233, 0234) and the S2
 * contracts only; nothing here depends on how the S7 builder names its internals.
 *
 *  - `createStructuredDb(tables)`: an in-memory PostgREST double. Every table answers (an unknown
 *    table is empty), every filter the R1 code uses is honoured, an unknown query method is a no-op,
 *    `select` honours PostgREST JSON-path aliases (`alias:raw->r1->>outcome`) and embeds
 *    (`interview_rounds(r1_bot_version_id)`, `r1_bot_versions!fk_x(script,scorecard)`), and v2
 *    `assessments` keep the `(session_id, revision)` unique index (23505). RPCs are recorded.
 *  - `structuredSession(spec)`: one completed structured session on a round pinned to a published
 *    version (2.2): the round's pin columns, the bot (with a DIFFERENT draft, so a scorer that reads the
 *    draft is caught), the immutable version, the worker's final ledger (LedgerV1, 3.3) whose topic
 *    spans match the transcript, and the phase-labelled transcript (5.3).
 *  - `createFakeModel(world, behaviour)`: the scoring model. It reads the topic ids a prompt carries,
 *    records every prompt with the clock, tracks calls in flight, and answers per topic with valid
 *    evidence by default (a verbatim quote of the topic's own candidate answer).
 *  - `projectSelect(row, columns)`: what PostgREST would answer for a select list on one stored row,
 *    so list and card readers are fed exactly what their own column lists would select.
 */
import { vi } from 'vitest';
import { CANDIDATE_ID, ROLE_ID, ROUND_ID, SESSION_ID, baseTables } from './r1-fake-db.js';
import { cleanLogRows, interviewRows } from './r1-scorer.js';
import {
  hex64, levelsJson, openMinimal, section, sid, tid, topic, typed,
  type Depth, type ScorecardJson, type ScriptJson, type SpokenJson, type TopicJson, type TopicKind, type TopicStatus,
} from '../../lib/r1/structured/__tests__/builders.js';

export { CANDIDATE_ID, ROLE_ID, ROUND_ID, SESSION_ID };
export type Row = Record<string, any>;
export type Tables = Record<string, Row[]>;
export type Block = 'intro' | 'qualify' | 'core' | 'wrapup';

export const BOT_ID = '7a000000-0000-4000-8000-000000000001';
export const VERSION_ID = '7b000000-0000-4000-8000-000000000001';
export const OTHER_VERSION_ID = '7b000000-0000-4000-8000-000000000002';
export const OWNER_ID = '7c000000-0000-4000-8000-000000000001';
export const NOW = new Date('2026-12-01T10:30:00Z');
export const BOT_NAME = 'Applied AI screen';
export const ROLE_NAME = 'Applied AI Engineer';

// ── The in-memory PostgREST double ─────────────────────────────────────────────────────────────

export interface RpcCall { fn: string; args: Record<string, any> }
export type RpcHandler = (fn: string, args: Record<string, any>) =>
  { data?: unknown; error?: unknown } | Promise<{ data?: unknown; error?: unknown }>;

export interface StructuredDb {
  tables: Tables;
  rpcCalls: RpcCall[];
  /** `[table, select]` of every read, in order. */
  reads: Array<[string, string]>;
  client: {
    from: (table: string) => any;
    rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
  };
}

/** Parent-row columns that point at a row of each table (many-to-one embeds). */
const POINTERS: Record<string, string[]> = {
  r1_bot_versions: ['r1_bot_version_id', 'bot_version_id', 'latest_version_id', 'version_id'],
  r1_bots: ['r1_bot_id', 'bot_id'],
  interview_rounds: ['interview_round_id', 'round_id'],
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
/** Child tables whose back pointer is unique (PostgREST answers an object, not a list). */
const ONE_TO_ONE = new Set(['r1_structured_runs']);

/** Split a select list at its top-level commas. */
function topLevel(list: string): string[] {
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
    const key = parts[i + 1]!.trim();
    if (value === null || value === undefined || typeof value !== 'object') return null;
    value = value[/^\d+$/.test(key) && Array.isArray(value) ? Number(key) : key];
    if (value === undefined) return null;
    if (op === '->>') return value === null ? null : typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  return value === undefined ? null : value;
}

function embed(parentTable: string, row: Row, childTable: string, inner: string, tables: Tables): unknown {
  const children = tables[childTable] ?? [];
  for (const column of POINTERS[childTable] ?? []) {
    if (column in row) {
      const found = children.find((child) => child.id === row[column]);
      return found ? projectSelect(found, inner, tables, childTable) : null;
    }
  }
  for (const column of BACK_POINTERS[parentTable] ?? []) {
    const list = children.filter((child) => child[column] === row.id);
    if (children.some((child) => column in child)) {
      const projected = list.map((child) => projectSelect(child, inner, tables, childTable));
      return ONE_TO_ONE.has(childTable) ? (projected[0] ?? null) : projected;
    }
  }
  return null;
}

/**
 * What PostgREST answers for `columns` on one row: plain columns, `alias:col->a->>b` JSON paths and
 * embeds. `*` keeps every column. An unknown plain column is absent, as PostgREST would refuse it
 * (the row keeps every stored column only under `*`).
 */
export function projectSelect(row: Row, columns: string, tables: Tables = {}, table = ''): Row {
  const list = topLevel(columns || '*');
  const out: Row = {};
  for (const token of list) {
    if (token === '*') {
      Object.assign(out, row);
      continue;
    }
    const embedMatch = /^(?:([a-z_0-9]+):)?([a-z_0-9]+)(?:!([a-z_0-9]+))?(?:!inner)?\((.*)\)$/s.exec(token);
    if (embedMatch) {
      const [, alias, relation, , inner] = embedMatch;
      out[alias ?? relation!] = embed(table, row, relation!, inner ?? '*', tables);
      continue;
    }
    const aliasMatch = /^([a-z_0-9]+):(.+)$/s.exec(token);
    const alias = aliasMatch ? aliasMatch[1]! : null;
    const expr = (aliasMatch ? aliasMatch[2]! : token).replace(/::[a-z]+$/, '').trim();
    if (expr.includes('->')) {
      const name = alias ?? expr.split(/->>?/).pop()!.trim();
      out[name] = jsonPath(row, expr);
    } else if (expr in row) {
      out[alias ?? expr] = row[expr];
    }
  }
  // Keep the row's own columns too: a reader that names a column this double does not model still gets
  // what the row has (the R1 code never depends on a column being absent).
  for (const [key, value] of Object.entries(row)) if (!(key in out)) out[key] = value;
  return out;
}

let idCounter = 0;
export function nextId(prefix = '7f'): string {
  idCounter += 1;
  return `${prefix}000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return (a as any) > (b as any) ? 1 : -1;
}

function query(table: string, db: StructuredDb) {
  const tables = db.tables;
  let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  let payload: any;
  let columns = '*';
  let returning: string | null = null;
  const filters: Array<(row: Row) => boolean> = [];
  const orders: Array<[string, boolean]> = [];
  let window: [number, number] | null = null;

  const matching = (): Row[] => {
    let out = (tables[table] ?? []).filter((row) => filters.every((f) => f(row)));
    for (const [key, asc] of [...orders].reverse()) out = [...out].sort((a, b) => compare(a[key], b[key]) * (asc ? 1 : -1));
    return window ? out.slice(window[0], window[1] + 1) : out;
  };

  const run = (): { data: any; error: any } => {
    if (op === 'select') {
      db.reads.push([table, columns]);
      return { data: matching().map((row) => projectSelect(row, columns, tables, table)), error: null };
    }
    if (op === 'insert' || op === 'upsert') {
      const list = (Array.isArray(payload) ? payload : [payload]) as Row[];
      const out: Row[] = [];
      for (const item of list) {
        if (table === 'assessments' && item.schema_version === 2 && op === 'insert') {
          const clash = (tables.assessments ?? []).some((existing) => existing.schema_version === 2
            && existing.session_id === item.session_id && existing.revision === item.revision);
          if (clash) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        const row = { created_at: NOW.toISOString(), ...item, id: item.id ?? nextId() };
        (tables[table] ??= []).push(row);
        out.push(row);
      }
      return { data: returning === null ? null : out.map((row) => projectSelect(row, returning ?? '*', tables, table)), error: null };
    }
    if (op === 'delete') {
      const keep = (tables[table] ?? []).filter((row) => !filters.every((f) => f(row)));
      tables[table] = keep;
      return { data: null, error: null };
    }
    const updated = matching();
    for (const row of updated) Object.assign(row, payload);
    return { data: updated, error: null };
  };

  const methods: Record<string, (...args: any[]) => any> = {
    select: (cols?: string) => {
      if (op === 'select') columns = cols ?? '*';
      else returning = cols ?? '*';
      return q;
    },
    eq: (key: string, value: unknown) => { filters.push((row) => row[key] === value); return q; },
    neq: (key: string, value: unknown) => { filters.push((row) => row[key] !== value); return q; },
    in: (key: string, values: unknown[]) => { filters.push((row) => values.includes(row[key])); return q; },
    is: (key: string, value: unknown) => { filters.push((row) => (row[key] ?? null) === value); return q; },
    not: (key: string, operator: string, value: unknown) => {
      if (operator === 'is' && value === null) filters.push((row) => row[key] !== null && row[key] !== undefined);
      else if (operator === 'eq') filters.push((row) => row[key] !== value);
      return q;
    },
    gt: (key: string, value: any) => { filters.push((row) => row[key] !== null && row[key] !== undefined && row[key] > value); return q; },
    gte: (key: string, value: any) => { filters.push((row) => row[key] !== null && row[key] !== undefined && row[key] >= value); return q; },
    lt: (key: string, value: any) => { filters.push((row) => row[key] !== null && row[key] !== undefined && row[key] < value); return q; },
    lte: (key: string, value: any) => { filters.push((row) => row[key] !== null && row[key] !== undefined && row[key] <= value); return q; },
    order: (key: string, options?: { ascending?: boolean }) => { orders.push([key, options?.ascending !== false]); return q; },
    limit: (n: number) => { window = [0, n - 1]; return q; },
    range: (from: number, to: number) => { window = [from, to]; return q; },
    insert: (value: Row | Row[]) => { op = 'insert'; payload = value; return q; },
    upsert: (value: Row | Row[]) => { op = 'upsert'; payload = value; return q; },
    update: (value: Row) => { op = 'update'; payload = value; return q; },
    delete: () => { op = 'delete'; return q; },
    maybeSingle: async () => {
      const result = run();
      return { data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data, error: result.error };
    },
    single: async () => {
      const result = run();
      const data = Array.isArray(result.data) ? (result.data[0] ?? null) : result.data;
      return { data, error: result.error ?? (data === null && op === 'select' ? { code: 'PGRST116' } : null) };
    },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
  };
  // Any other PostgREST method (`or`, `ilike`, `contains`, `abortSignal`, ...) is accepted as a no-op.
  const q: any = new Proxy(methods, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'catch' || prop === 'finally') return undefined;
      return () => q;
    },
  });
  return q;
}

export function createStructuredDb(tables: Tables, rpc?: RpcHandler): StructuredDb {
  const db: StructuredDb = {
    tables,
    rpcCalls: [],
    reads: [],
    client: {
      from: (table: string) => query(table, db),
      rpc: async (fn: string, args: Record<string, unknown> = {}) => {
        db.rpcCalls.push({ fn, args: args as Record<string, any> });
        const result: { data?: unknown; error?: unknown } = rpc ? await rpc(fn, args as Record<string, any>) : defaultRpc(fn);
        return { data: result.data ?? null, error: result.error ?? null };
      },
    },
  };
  return db;
}

/** Attach ok; the status effect ok with a flag-off write; every other RPC ok. */
export function defaultRpc(fn: string): { data: unknown } {
  if (fn === 'r1_attach_assessment') return { data: { status: 'ok', attached: true } };
  if (fn === 'r1_apply_status_effect') return { data: { status: 'ok', status_write: 'flag_off' } };
  return { data: { status: 'ok' } };
}

// ── Structured sessions ────────────────────────────────────────────────────────────────────────

/** A topic id from a short name (`t_` plus 10 characters). */
export { tid, sid, topic, section, openMinimal, typed, hex64, levelsJson };
export type { ScriptJson, ScorecardJson, SpokenJson, TopicJson, TopicKind, TopicStatus, Depth };

export interface TopicPlan {
  /** The ledger status (default `covered`). `skipped_*` and `not_reached` topics get no turns. */
  status?: TopicStatus;
  /** Candidate answers, in order; default one answer of `answerChars` characters. */
  answers?: string[];
  answerChars?: number;
  /** Lexy follow-up lines between answers (default a short neutral follow-up). */
  followUp?: string;
  liveGate?: 'pass' | 'fail' | 'unclear' | null;
  /** Leave the topic out of the ledger (the scorer must fall back to the block's phase). */
  omitFromLedger?: boolean;
}

export interface SessionSpec {
  script: ScriptJson;
  scorecard: ScorecardJson;
  spoken?: SpokenJson;
  plans?: Record<string, TopicPlan>;
  /** Extra Lexy turns appended to a block, after its topics: `{phase, text}`. */
  extraBotTurns?: Array<{ phase: Block | 'opening' | 'closing'; text: string; afterTopic?: string }>;
  ledger?: Partial<LedgerJson> & { omit?: boolean; final?: boolean; versionId?: string };
  /** No candidate turn at all (the candidate never spoke). */
  silentCandidate?: boolean;
  /** Utterance rows (0219) left out of scoring: `{speaker, turn, episode}`. */
  heldTurns?: Array<{ speaker: 'candidate' | 'bot'; turn: number; episode?: string }>;
  /** The bot's draft, which must never be used for a pinned round (defaults to a different scorecard). */
  draftScorecard?: ScorecardJson;
  draftScript?: ScriptJson;
  channel?: 'browser' | 'meet';
  sessionStatus?: 'completed' | 'failed';
  endReason?: LedgerJson['end_reason'];
  /**
   * The worker's list of model-worded Lexy turns (`ledger.lexy_model_turns`): the indexes of the bot
   * turns with these texts. Absent (and no `lexyModelTurns`): the ledger carries no list.
   */
  lexyModelTurnTexts?: string[];
  /** Raw indexes appended to that list (for out-of-range and non-Lexy entries). */
  lexyModelTurns?: number[];
}

export interface LedgerTopicJson {
  topic_id: string; block: Block; status: TopicStatus;
  question_source: 'typed' | 'generated' | 'personalised'; depth_planned: Depth; depth_used: Depth;
  follow_ups: number; rewordings: number; holds: number; first_turn: number | null; last_turn: number | null;
  seconds: number; live_gate: 'pass' | 'fail' | 'unclear' | null; flags: string[];
}

export interface LedgerJson {
  schema: 1; bot_version_id: string; content_sha: string; interview_seconds: number;
  end_reason: 'completed' | 'time' | 'gate_failed' | 'candidate_end' | 'candidate_left' | 'silence' | 'system' | null;
  rated_part_reached: boolean;
  gate: { status: 'not_run' | 'passed' | 'failed'; failed_topic_id: string | null; confirmed: boolean; heard: string | null };
  topics: LedgerTopicJson[];
  pacing: { downgrades: number; skipped_for_time: number; effective_minutes: number };
  /** Transcript turn indexes of Lexy's model-worded lines (the audit reads only these). */
  lexy_model_turns?: number[];
}

export interface Turn { session_id: string; turn_index: number; speaker: 'bot' | 'candidate'; text: string; phase: string; interrupted: boolean; is_gate: boolean }

export interface TopicTurns { block: Block; ask: number; answers: number[]; first: number; last: number; answerTexts: string[] }

export interface StructuredWorld {
  db: StructuredDb;
  tables: Tables;
  script: ScriptJson;
  scorecard: ScorecardJson;
  spoken: SpokenJson;
  ledger: LedgerJson | null;
  turns: Turn[];
  topicTurns: Map<string, TopicTurns>;
  /** Topic ids the after-call scorer rates: every must-have check and every main-interview topic. */
  scoredTopicIds: string[];
  blockOf: Map<string, Block>;
  kindOf: Map<string, TopicKind>;
  mustHaveIds: string[];
}

const FILLER = ' I set up the evaluation set first, measured recall on held out queries, compared the variants with the team, '
  + 'and wrote down what we would change next time so the others could follow the reasoning later on.';

/** A distinctive candidate answer: its first words name the topic and the answer, so a prompt can be searched. */
export function answerText(topicId: string, k: number, chars = 240): string {
  const head = `Answer ${k} about ${topicId.slice(2)} from me.`;
  let text = head;
  while (text.length < chars) text += FILLER;
  return text.slice(0, Math.max(chars, head.length)).trim();
}

/**
 * The verbatim quote the fake model cites from an answer: its first 40 characters, cut back to a whole
 * word (ruling R3: a quote must match on word boundaries).
 */
export function quoteOf(text: string): string {
  if (text.length <= 40) return text;
  const head = text.slice(0, 40);
  const cut = /\w/.test(text[40]!) && /\w$/.test(head) ? head.replace(/\s*\S*$/, '') : head;
  return cut.trimEnd();
}

function topicsOf(script: ScriptJson): Array<{ t: TopicJson; block: Block }> {
  return [
    ...script.intro.topics.map((t) => ({ t, block: 'intro' as const })),
    ...script.qualifications.topics.map((t) => ({ t, block: 'qualify' as const })),
    ...script.core.sections.flatMap((s) => s.topics.map((t) => ({ t, block: 'core' as const }))),
    ...script.wrapup.topics.map((t) => ({ t, block: 'wrapup' as const })),
  ];
}

const SKIPPED: ReadonlySet<string> = new Set(['skipped_time', 'skipped_gate', 'not_reached']);

export function defaultSpoken(): SpokenJson {
  return {
    max_minutes: 30,
    role_name: ROLE_NAME,
    job_description: 'You will build retrieval systems with the platform team.',
    candidate_facts: 'The salary range is 18 to 24 LPA.\nThe role is based in Bengaluru.',
  };
}

/** One completed structured session on a pinned round (see the header). */
export function structuredSession(spec: SessionSpec, rpc?: RpcHandler): StructuredWorld {
  const tables = baseTables() as Tables;
  const spoken = spec.spoken ?? defaultSpoken();
  const turns: Turn[] = [];
  const topicTurns = new Map<string, TopicTurns>();
  const blockOf = new Map<string, Block>();
  const kindOf = new Map<string, TopicKind>();
  let index = 0;
  const push = (speaker: 'bot' | 'candidate', phase: string, text: string): number => {
    index += 1;
    turns.push({ session_id: SESSION_ID, turn_index: index, speaker, text, phase, interrupted: false, is_gate: false });
    return index;
  };
  const extras = (phase: string, afterTopic?: string) => {
    for (const extra of spec.extraBotTurns ?? []) {
      if (extra.phase === phase && extra.afterTopic === afterTopic) push('bot', extra.phase, extra.text);
    }
  };

  push('bot', 'opening', 'Hi, I am Lexy, an AI interviewer from Interview Kickstart.');
  if (!spec.silentCandidate) push('candidate', 'opening', 'Hello, nice to meet you.');
  push('bot', 'opening', spec.script.intro.intro_text || 'I will ask about your background and experience.');
  push('bot', 'opening', `The interview takes up to ${spoken.max_minutes} minutes.`);
  extras('opening');

  const ledgerTopics: LedgerTopicJson[] = [];
  let currentBlock: Block | null = null;
  const all = topicsOf(spec.script);
  for (const { t, block } of all) {
    if (currentBlock !== null && currentBlock !== block) extras(currentBlock);
    currentBlock = block;
    blockOf.set(t.id, block);
    kindOf.set(t.id, t.kind);
    const plan = spec.plans?.[t.id] ?? {};
    const status: TopicStatus = plan.status ?? 'covered';
    let first: number | null = null;
    let last: number | null = null;
    if (!SKIPPED.has(status)) {
      const ask = push('bot', block, t.question.text || `Tell me about ${t.title}?`);
      first = ask;
      const texts = spec.silentCandidate ? [] : (plan.answers ?? [answerText(t.id, 1, plan.answerChars ?? 240)]);
      const answers: number[] = [];
      texts.forEach((text, k) => {
        if (k > 0) push('bot', block, plan.followUp ?? 'Could you say a little more about how you approached that?');
        answers.push(push('candidate', block, text));
      });
      last = index;
      topicTurns.set(t.id, { block, ask, answers, first: ask, last: index, answerTexts: texts });
    }
    if (!plan.omitFromLedger) {
      ledgerTopics.push({
        topic_id: t.id, block, status, question_source: 'typed', depth_planned: t.depth, depth_used: t.depth,
        follow_ups: Math.max(0, (plan.answers?.length ?? 1) - 1), rewordings: 0, holds: 0,
        first_turn: first, last_turn: last, seconds: 60, live_gate: plan.liveGate ?? (block === 'qualify' ? 'pass' : null), flags: [],
      });
    }
    extras(block, t.id);
  }
  if (currentBlock !== null) extras(currentBlock);
  push('bot', 'wrapup', 'That is all my questions.');
  extras('wrapup');
  push('bot', 'closing', spec.script.wrapup.closing_note || 'Thank you for your time today.');
  extras('closing');

  const mustHaveIds = spec.script.qualifications.topics.map((t) => t.id);
  const ledger: LedgerJson | null = spec.ledger?.omit ? null : {
    schema: 1,
    bot_version_id: spec.ledger?.versionId ?? VERSION_ID,
    content_sha: hex64('c'),
    interview_seconds: 1500,
    end_reason: spec.endReason ?? 'completed',
    rated_part_reached: spec.ledger?.rated_part_reached ?? true,
    gate: spec.ledger?.gate ?? { status: mustHaveIds.length > 0 ? 'passed' : 'not_run', failed_topic_id: null, confirmed: false, heard: null },
    topics: spec.ledger?.topics ?? ledgerTopics,
    pacing: { downgrades: 0, skipped_for_time: 0, effective_minutes: 30 },
  };
  if (ledger !== null && (spec.lexyModelTurnTexts !== undefined || spec.lexyModelTurns !== undefined)) {
    const wanted = new Set(spec.lexyModelTurnTexts ?? []);
    ledger.lexy_model_turns = [
      ...turns.filter((turn) => turn.speaker === 'bot' && wanted.has(turn.text)).map((turn) => turn.turn_index),
      ...(spec.lexyModelTurns ?? []),
    ];
  }

  tables.call_sessions = [{
    id: SESSION_ID, candidate_id: CANDIDATE_ID, role_id: ROLE_ID, status: spec.sessionStatus ?? 'completed',
    terminal_reason: 'conversation_complete', interview_round_id: ROUND_ID, mode: 'browser',
    started_at: '2026-12-23T10:00:00Z', ended_at: '2026-12-23T10:28:00Z',
  }];
  tables.interview_rounds = [structuredRoundRow(spec.channel ?? 'browser')];
  tables.interview_round_attempts = [{
    session_id: SESSION_ID, round_id: ROUND_ID, attempt_number: 1, outcome: 'complete', counted: true,
    persona_id: 'p1_career_switcher', created_at: '2026-12-23T10:00:00Z', r1_start_returned_at: null,
  }];
  tables.interview_round_consents = [{ id: nextId('7d'), round_id: ROUND_ID, withdrawn_at: null, consents: {}, proof: null }];
  tables.r1_bots = [{
    id: BOT_ID, name: BOT_NAME, bot_type: 'structured', status: 'live', owner_id: OWNER_ID, max_minutes: spoken.max_minutes,
    role_name: spoken.role_name, job_description: spoken.job_description, candidate_facts: spoken.candidate_facts,
    draft_script: spec.draftScript ?? spec.script, draft_scorecard: spec.draftScorecard ?? divergentDraft(spec.scorecard),
    draft_revision: 7, draft_valid: true, latest_version_id: VERSION_ID, created_by: OWNER_ID, updated_by: OWNER_ID,
    created_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-23T09:00:00Z', archived_at: null, archived_by: null,
  }];
  tables.r1_bot_versions = [{
    id: VERSION_ID, bot_id: BOT_ID, version: 3, schema_version: 1, script: spec.script, scorecard: spec.scorecard, spoken,
    content_sha: hex64('c'), scorecard_sha: hex64('e'), created_by: OWNER_ID, created_at: '2026-12-21T09:00:00Z',
  }];
  tables.r1_structured_runs = ledger === null ? [] : [{
    session_id: SESSION_ID, round_id: ROUND_ID, bot_version_id: ledger.bot_version_id, seq: 42,
    final: spec.ledger?.final ?? true, ledger, created_at: '2026-12-23T10:28:00Z', updated_at: '2026-12-23T10:28:05Z',
  }];
  tables.r1_round_preparations = [];
  tables.transcript_turns = spec.silentCandidate ? turns.filter((turn) => turn.speaker === 'bot') : turns;
  tables.r1_admin_log = [];
  tables.r1_integrity_interventions = [];
  tables.r1_integrity_utterances = (spec.heldTurns ?? []).map((held) => ({
    session_id: SESSION_ID, speaker: held.speaker, transcript_turn_index: held.turn, episode_id: held.episode ?? 'face-1',
  }));
  tables.assessments = [];

  const scoredTopicIds = all.filter(({ block }) => block === 'qualify' || block === 'core').map(({ t }) => t.id);
  return {
    db: createStructuredDb(tables, rpc),
    tables,
    script: spec.script,
    scorecard: spec.scorecard,
    spoken,
    ledger,
    turns: tables.transcript_turns as Turn[],
    topicTurns,
    scoredTopicIds,
    blockOf,
    kindOf,
    mustHaveIds,
  };
}

export function structuredRoundRow(channel: 'browser' | 'meet' = 'browser'): Row {
  return {
    id: ROUND_ID, candidate_id: CANDIDATE_ID, kind: 'sales_r1', role_id: ROLE_ID, status: 'completed',
    expires_at: '2026-12-30T00:00:00Z', attempts_allowed: 2, attempts_counted: 1, starts_used: 1,
    recommendation: null, overall: null, assessment_id: null, status_write: null, pending_reject_until: null,
    consent_locale: 'en-IN', created_at: '2026-12-22T09:00:00Z', created_by: OWNER_ID, channel,
    r1_bot_id: BOT_ID, r1_bot_version_id: VERSION_ID, r1_bot_resolved_at: '2026-12-23T09:59:00Z', r1_bot_tie_source: 'job',
  };
}

/** A role-play round: the four pin columns null (2.2, "release 1 never writes these columns for it"). */
export function rolePlayRoundRow(): Row {
  return {
    ...structuredRoundRow('browser'),
    r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: null,
  };
}

/**
 * The role-play fixture session of the existing scorer suites (`support/r1-scorer.ts`), with the
 * attempt counted and, when `withRound`, its round row (pins null).
 */
export function rolePlayTables(withRound: boolean): Tables {
  const tables = baseTables() as Tables;
  tables.transcript_turns = interviewRows().map((row) => ({ ...row, session_id: SESSION_ID, is_gate: false }));
  tables.r1_admin_log = cleanLogRows().map((row) => ({ ...row, session_id: SESSION_ID, round_id: ROUND_ID }));
  tables.interview_round_attempts = [{
    session_id: SESSION_ID, round_id: ROUND_ID, attempt_number: 1, outcome: 'complete', counted: true,
    persona_id: 'p1_career_switcher', created_at: '2026-12-23T10:00:00Z',
  }];
  if (withRound) tables.interview_rounds = [rolePlayRoundRow()];
  return tables;
}

/** The bot's current draft: same topics, but thresholds no candidate could reach (Select at 95). */
export function divergentDraft(scorecard: ScorecardJson): ScorecardJson {
  return { ...JSON.parse(JSON.stringify(scorecard)), select_min: 95, borderline_min: 90 };
}

// ── Scripts ────────────────────────────────────────────────────────────────────────────────────

/** Equal-weight scorecard over the given rated topic ids, with criteria entries. */
export function scorecardFor(rated: string[], criteria: Array<{ id: string; effect: 'reject' | 'at_most_borderline' | 'no_effect'; rated?: boolean }> = [],
  over: Partial<ScorecardJson> = {}): ScorecardJson {
  const items = [...rated.map((id) => ({ topic_id: id, rated: true, weight_bps: 0 })),
    ...criteria.map((c) => ({ topic_id: c.id, rated: c.rated ?? false, weight_bps: 0 }))];
  const ratedCount = items.filter((item) => item.rated).length;
  let left = 10000;
  items.forEach((item) => {
    if (!item.rated) return;
    const share = Math.floor(10000 / ratedCount);
    item.weight_bps = share;
    left -= share;
  });
  const firstRated = items.find((item) => item.rated);
  if (firstRated) firstRated.weight_bps += left;
  return {
    schema: 1, weights_mode: 'equal', items,
    criteria: criteria.map((c) => ({ topic_id: c.id, when_not_met: c.effect, rated: c.rated ?? false })),
    select_min: 65, borderline_min: 45, select_needs_coverage_pct: 60, strong_no_caps_at_borderline: true,
    ...over,
  };
}

/** A script with must-have checks and sections of the given topics (warm-up and closing optional). */
export function scriptWith(opts: {
  checks?: TopicJson[];
  sections: Array<{ name: string; title?: string; goal?: string; topics: TopicJson[] }>;
  warmUps?: TopicJson[];
  closing?: TopicJson[];
  closingNote?: string;
}): ScriptJson {
  return {
    schema: 1,
    intro: {
      intro_text: "I'll be talking with you today about the Applied AI Engineer role. I'll ask about your background and experience.",
      small_talk: true,
      topics: opts.warmUps ?? [],
    },
    qualifications: { topics: opts.checks ?? [] },
    core: { sections: opts.sections.map((s) => section(s.name, s.topics, { title: s.title ?? `Section ${s.name}`, goal: s.goal ?? 'Learn how the candidate designs and runs systems.' })) },
    wrapup: {
      topics: opts.closing ?? [openMinimal('close1', { title: 'Your questions', question: typed('What would you like to ask me about the role or the team?') })],
      answer_candidate_questions: true,
      closing_note: opts.closingNote ?? 'Thank you for your time today.',
    },
  };
}

/** A competency topic with a distinctive title, requirements, and level texts (all searchable). */
export function comp(name: string, depth: Depth = 'probing', over: Partial<TopicJson> = {}): TopicJson {
  return topic(name, 'competency', depth, {
    title: `Skill ${name}`,
    requirements: `REQ-${name}: has built and run this in production and explains the design choices.`,
    levels: {
      strong_no: `LVL1-${name} no relevant experience.`, no: `LVL2-${name} some exposure only.`,
      mixed: `LVL3-${name} hands-on with gaps.`, yes: `LVL4-${name} solid hands-on work.`,
      strong_yes: `LVL5-${name} led the work and explains trade-offs.`, from_sha: hex64('d'),
    },
    question: typed(`Can you walk me through your work on skill ${name}?`),
    ...over,
  });
}

export function criteriaTopic(name: string, over: Partial<TopicJson> = {}): TopicJson {
  return topic(name, 'criteria', 'minimal', {
    title: `Criteria ${name}`,
    requirements: `REQ-${name}: the candidate can work from the Bengaluru office three days a week.`,
    question: typed(`Are you able to meet requirement ${name}?`),
    ...over,
  });
}

export function mustHave(name: string, over: Partial<TopicJson> = {}): TopicJson {
  return topic(name, 'criteria', 'minimal', {
    title: `Check ${name}`,
    requirements: `REQ-${name}: the candidate can legally work in India without sponsorship.`,
    pass_rule: `PASSRULE-${name}: says they can work in India without sponsorship.`,
    question: typed(`Are you able to meet check ${name}?`),
    ...over,
  });
}

// ── The fake scoring model ─────────────────────────────────────────────────────────────────────

/** What one run says about one topic. `evidence` overrides the default quote; `throw` fails the call. */
export interface Reading {
  level?: number | null;
  criteria?: 'met' | 'not_met' | 'unclear' | null;
  evidence?: string[];
  rationale?: string;
}
export type Behaviour = (topicId: string, call: number, ctx: { prompt: string; partKey: string }) => Reading | 'throw';

export interface ModelCall {
  prompt: string;
  topicIds: string[];
  partKey: string;
  /** This part's call number, from 0. */
  call: number;
  startedAtMs: number;
}

export interface FakeModel {
  infer: (prompt: string) => Promise<unknown>;
  calls: ModelCall[];
  maxInFlight: () => number;
  /** The test clock the scorer reads (pass as `now`). */
  now: () => Date;
  advance: (ms: number) => void;
}

const TOPIC_ID_ANY = /t_[a-z0-9]{10}/g;

/** The topic ids a prompt carries, in order, limited to the topics the scorer rates. */
export function topicIdsIn(prompt: string, world: Pick<StructuredWorld, 'scoredTopicIds'>): string[] {
  const known = new Set(world.scoredTopicIds);
  return [...new Set(prompt.match(TOPIC_ID_ANY) ?? [])].filter((id) => known.has(id));
}

/** The default valid evidence of a topic: its first answer's quote. */
export function defaultEvidence(world: StructuredWorld, topicId: string): string[] {
  const span = world.topicTurns.get(topicId);
  if (!span || span.answers.length === 0) return [];
  return [`T${span.answers[0]}: ${quoteOf(span.answerTexts[0]!)}`];
}

export function defaultReading(world: StructuredWorld, topicId: string): Reading {
  const kind = world.kindOf.get(topicId);
  const isCriteria = kind === 'criteria' || world.blockOf.get(topicId) === 'qualify';
  return isCriteria
    ? { level: null, criteria: 'met', evidence: defaultEvidence(world, topicId), rationale: 'Said clearly that they meet it.' }
    : { level: 4, criteria: null, evidence: defaultEvidence(world, topicId), rationale: 'Solid hands-on work, explained clearly.' };
}

export function createFakeModel(
  world: StructuredWorld,
  behaviour: Behaviour = () => ({}),
  options: { callMs?: number; startMs?: number; yieldTicks?: number } = {},
): FakeModel {
  let clockMs = options.startMs ?? NOW.getTime();
  const calls: ModelCall[] = [];
  const perPart = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  const infer = vi.fn(async (prompt: string) => {
    const topicIds = topicIdsIn(prompt, world);
    const partKey = [...topicIds].sort().join(',');
    const call = perPart.get(partKey) ?? 0;
    perPart.set(partKey, call + 1);
    calls.push({ prompt, topicIds, partKey, call, startedAtMs: clockMs });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      for (let i = 0; i < (options.yieldTicks ?? 3); i += 1) await new Promise((resolve) => setImmediate(resolve));
      clockMs += options.callMs ?? 0;
      const out: Array<Record<string, unknown>> = [];
      for (const id of topicIds) {
        const custom = behaviour(id, call, { prompt, partKey });
        if (custom === 'throw') throw new Error('model_unavailable');
        const reading = { ...defaultReading(world, id), ...custom };
        out.push({
          topic_id: id,
          level: reading.level ?? null,
          criteria: reading.criteria ?? null,
          evidence: reading.evidence ?? [],
          rationale: reading.rationale ?? 'No rationale.',
        });
      }
      return { topics: out };
    } finally {
      inFlight -= 1;
    }
  });
  return {
    infer,
    calls,
    maxInFlight: () => maxInFlight,
    now: () => new Date(clockMs),
    advance: (ms: number) => { clockMs += ms; },
  };
}

// ── Reading what was stored ────────────────────────────────────────────────────────────────────

/** The stored metric_results entry of a topic (`metricKey` = topic id, design 6.6). */
export function metricOf(row: Row, topicId: string): Row | undefined {
  const results = Array.isArray(row.metric_results) ? row.metric_results : [];
  return results.find((entry: Row) => entry && (entry.metricKey === topicId || entry.metric_key === topicId || entry.topic_id === topicId));
}

/** Every plain object anywhere in `value`. */
export function objectsIn(value: unknown, out: Row[] = []): Row[] {
  if (Array.isArray(value)) value.forEach((item) => objectsIn(item, out));
  else if (value !== null && typeof value === 'object') {
    out.push(value as Row);
    Object.values(value as Row).forEach((item) => objectsIn(item, out));
  }
  return out;
}

/** True when some object in `value` names `turnIndex` and carries `flag` in a list. */
export function hasTurnFlag(value: unknown, turnIndex: number, flag: string): boolean {
  return objectsIn(value).some((o) => Object.values(o).some((v) => v === turnIndex)
    && Object.values(o).some((v) => Array.isArray(v) && v.includes(flag)));
}

/** True when some object in `value` names `turnIndex` and carries any audit flag list. */
export function hasAnyTurnFlags(value: unknown, turnIndex: number): boolean {
  const flags = ['pay', 'dates', 'promise', 'scoring', 'praise', 'company_assertion', 'instruction'];
  return objectsIn(value).some((o) => Object.values(o).some((v) => v === turnIndex)
    && Object.values(o).some((v) => Array.isArray(v) && v.some((item) => flags.includes(item))));
}

/** Stable JSON (sorted keys) for hashing and comparing. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value as Row).filter((k) => (value as Row)[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Row)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** A fast, silent sleep for the scorer's waits. */
export const noSleep = async (): Promise<void> => undefined;
