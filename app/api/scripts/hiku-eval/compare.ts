/**
 * Ask Hiku offline evaluation: put two finished runs side by side.
 *
 *   npx tsx scripts/hiku-eval/compare.ts --before DIR --after DIR [--out FILE]
 *
 * `DIR` is a run folder written by run.ts (the one that holds `run.json`), for example the release set run
 * on main (`--before`) and on the branch (`--after`). The answer is a plain markdown benchmark: per case and in
 * total, for before and after, the machine checks passed / failed (and which checks changed), the tool calls
 * and which tools, the model steps and turns, input / cache / output tokens, the estimated cost and the
 * wall-clock seconds; then a short verdict listing regressions and improvements.
 *
 *   regression   a check that passed before and fails after; a case that ran before and did not finish after;
 *                more than 20% more output tokens, or more than 20% more seconds, on a case or in total
 *   improvement  the mirror image: a failing check that now passes, 20% less of either
 *   watch        a check that passed and now only warns
 *
 * Very small changes are ignored by a noise floor so a 1.1 s refusal that took 1.4 s is not a regression:
 * `--min-tokens` (default 20) and `--min-seconds` (default 2). `--threshold` (percent, default 20) changes the
 * 20%. All three are printed in the verdict. `--fail-on-regression` makes the exit code 1 when there is one.
 *
 * It copes with a case present on one side only (listed, never compared) and with runs of either engine (a
 * run folder from `--engine continuous` has the same files; the report says which engine each side used and
 * warns that two different engines are not a like-for-like comparison). It reads files only: no model, no
 * network, nothing from the environment is written (the report passes through the evaluation's own scrubber).
 */

// First: the evaluation's harmless placeholders (report.ts loads engine modules that may read server settings).
import './env-placeholders.js';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scrubOutput } from './report.js';

// ── what a run folder holds ─────────────────────────────────────────────

/** `unknown`: a status the run wrote that is none of the four (or none at all). */
export type CheckState = 'pass' | 'fail' | 'warn' | 'na' | 'unknown';

export interface CaseFigures {
  id: string;
  title: string;
  status: string;
  statusReason: string | null;
  checks: Map<string, { status: CheckState; detail: string }>;
  /** The case's run.json entry has a metrics block with the figures this report adds up. */
  hasMetrics: boolean;
  toolCalls: number;
  tools: Map<string, number>;
  steps: number;
  failedSteps: number;
  turnsRan: number;
  turnsTotal: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
  wallSeconds: number;
}

export interface RunSummary {
  /** What the user named: the folder. */
  dir: string;
  runId: string;
  engine: string;
  /** The run file did not say which engine ran (an older run): the step engine is assumed. */
  engineAssumed: boolean;
  model: string;
  effort: string;
  promptSha: string;
  switches: string[];
  set: string | null;
  driver: string;
  callsUsed: number;
  maxCalls: number;
  cases: CaseFigures[];
  notRun: Array<{ id: string; reason: string }>;
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function checkState(v: unknown): CheckState {
  return v === 'pass' || v === 'fail' || v === 'warn' || v === 'na' ? v : 'unknown';
}

/** One case of run.json as figures. Missing fields count as zero / empty (an older run), never as a crash. */
export function caseFigures(raw: Json): CaseFigures {
  const metrics = isObj(raw.metrics) ? raw.metrics : {};
  const turns = (Array.isArray(raw.turns) ? raw.turns : []).filter(isObj);
  const tools = new Map<string, number>();
  const toolList = (Array.isArray(raw.tools) ? raw.tools : []).filter(isObj);
  for (const t of toolList) {
    const name = str(t.tool, 'unknown');
    tools.set(name, (tools.get(name) ?? 0) + 1);
  }
  const checks = new Map<string, { status: CheckState; detail: string }>();
  for (const c of (Array.isArray(raw.checks) ? raw.checks : []).filter(isObj)) {
    const id = str(c.id);
    if (id !== '') checks.set(id, { status: checkState(c.status), detail: str(c.detail) });
  }
  const wallMs = typeof raw.wall_ms === 'number' && Number.isFinite(raw.wall_ms)
    ? raw.wall_ms
    : turns.filter((t) => t.ran === true).reduce((n, t) => n + num(t.wallMs), 0);
  return {
    id: str(raw.id),
    title: str(raw.title),
    status: str(raw.status, 'unknown'),
    statusReason: typeof raw.status_reason === 'string' ? raw.status_reason : null,
    checks,
    hasMetrics: typeof metrics.steps === 'number' && typeof metrics.outputTokens === 'number' && typeof metrics.inputTokens === 'number',
    toolCalls: typeof raw.tool_call_count === 'number' ? raw.tool_call_count : toolList.length,
    tools,
    steps: num(metrics.steps),
    failedSteps: num(metrics.failedSteps),
    turnsRan: turns.filter((t) => t.ran === true).length,
    turnsTotal: turns.length,
    inputTokens: num(metrics.inputTokens),
    cacheReadTokens: num(metrics.cacheReadTokens),
    cacheWriteTokens: num(metrics.cacheWriteTokens),
    outputTokens: num(metrics.outputTokens),
    costUsd: num(metrics.costUsd),
    wallSeconds: wallMs / 1000,
  };
}

/** Parse the text of a run.json. Throws an Error with a plain sentence when it is not one. */
export function parseRun(text: string, dir: string): RunSummary {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${dir}: run.json is not valid JSON`);
  }
  if (!isObj(raw) || !Array.isArray(raw.cases)) throw new Error(`${dir}: run.json has no "cases" list (is this a run folder written by run.ts?)`);
  // An entry that is not a case with an id is a broken run, not something to skip over quietly.
  if (raw.cases.some((c) => !isObj(c) || str(c.id) === '')) throw new Error(`${dir}: run.json has a case entry with no id (is this a run folder written by run.ts?)`);
  const cases = raw.cases.filter(isObj).map(caseFigures);
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.id)) throw new Error(`${dir}: case ${c.id} appears twice in run.json`);
    seen.add(c.id);
  }
  const engine = raw.engine === 'step' || raw.engine === 'continuous' ? raw.engine : null;
  return {
    dir,
    runId: str(raw.run_id, path.basename(dir)),
    engine: engine ?? 'step',
    engineAssumed: engine === null,
    model: str(raw.model, 'unknown'),
    effort: str(raw.effort_requested, 'unknown'),
    promptSha: str(raw.prompt_sha, 'unknown'),
    switches: Array.isArray(raw.switches) ? raw.switches.filter((s): s is string => typeof s === 'string') : [],
    set: typeof raw.set === 'string' ? raw.set : null,
    driver: str(raw.driver, 'unknown'),
    callsUsed: num(raw.calls_used),
    maxCalls: num(raw.max_calls),
    cases,
    notRun: (Array.isArray(raw.not_run) ? raw.not_run : []).filter(isObj).map((n) => ({ id: str(n.id), reason: str(n.reason) })).filter((n) => n.id !== ''),
  };
}

/** Read a run folder (or the run.json inside it). */
export function loadRun(dirOrFile: string): RunSummary {
  const given = path.resolve(dirOrFile);
  if (!existsSync(given)) throw new Error(`${dirOrFile}: no such folder`);
  const file = statSync(given).isDirectory() ? path.join(given, 'run.json') : given;
  if (!existsSync(file)) throw new Error(`${dirOrFile}: no run.json in it (is this a run folder written by run.ts?)`);
  return parseRun(readFileSync(file, 'utf8'), path.dirname(file));
}

// ── comparing ───────────────────────────────────────────────────────────

export interface CompareOptions {
  /** A change bigger than this share counts (0.2 = 20%). */
  threshold: number;
  /** A change in output tokens smaller than this is noise. */
  minTokens: number;
  /** A change in seconds smaller than this is noise. */
  minSeconds: number;
}

export const DEFAULT_COMPARE: CompareOptions = Object.freeze({ threshold: 0.2, minTokens: 20, minSeconds: 2 });

export interface CaseRow {
  id: string;
  before: CaseFigures | null;
  after: CaseFigures | null;
}

export interface Totals {
  cases: number;
  passed: number;
  failed: number;
  warned: number;
  toolCalls: number;
  steps: number;
  turnsRan: number;
  turnsTotal: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
  wallSeconds: number;
}

export interface Comparison {
  before: RunSummary;
  after: RunSummary;
  options: CompareOptions;
  rows: CaseRow[];
  /** The cases both runs ran, which the totals "like for like" add up. */
  common: CaseRow[];
  regressions: string[];
  improvements: string[];
  watch: string[];
  /** Cases on one side only, engines that differ, and the like. */
  notes: string[];
}

function count(c: CaseFigures, state: CheckState): number {
  return [...c.checks.values()].filter((x) => x.status === state).length;
}

export function totalsOf(cases: readonly CaseFigures[]): Totals {
  const t: Totals = { cases: cases.length, passed: 0, failed: 0, warned: 0, toolCalls: 0, steps: 0, turnsRan: 0, turnsTotal: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0, wallSeconds: 0 };
  for (const c of cases) {
    t.passed += count(c, 'pass');
    t.failed += count(c, 'fail');
    t.warned += count(c, 'warn');
    t.toolCalls += c.toolCalls;
    t.steps += c.steps;
    t.turnsRan += c.turnsRan;
    t.turnsTotal += c.turnsTotal;
    t.inputTokens += c.inputTokens;
    t.cacheReadTokens += c.cacheReadTokens;
    t.cacheWriteTokens += c.cacheWriteTokens;
    t.outputTokens += c.outputTokens;
    t.costUsd += c.costUsd;
    t.wallSeconds += c.wallSeconds;
  }
  return t;
}

/** The sign of a significant change: +1 worse (more), -1 better (less), 0 none. */
function moved(before: number, after: number, floor: number, threshold: number): 1 | -1 | 0 {
  const delta = after - before;
  if (Math.abs(delta) < floor || delta === 0) return 0;
  if (before === 0) return delta > 0 ? 1 : 0;
  const share = Math.abs(delta) / before;
  if (share <= threshold) return 0;
  return delta > 0 ? 1 : -1;
}

function pct(before: number, after: number): string {
  if (before === 0) return after === 0 ? '0%' : 'new';
  const p = ((after - before) / before) * 100;
  return `${p >= 0 ? '+' : ''}${p.toFixed(1)}%`;
}

const COMPLETE = new Set(['ran']);

export function compareRuns(before: RunSummary, after: RunSummary, options: CompareOptions = DEFAULT_COMPARE): Comparison {
  const ids: string[] = [];
  for (const c of before.cases) ids.push(c.id);
  for (const c of after.cases) if (!ids.includes(c.id)) ids.push(c.id);
  const byId = (run: RunSummary) => new Map(run.cases.map((c) => [c.id, c]));
  const b = byId(before);
  const a = byId(after);
  const rows: CaseRow[] = ids.map((id) => ({ id, before: b.get(id) ?? null, after: a.get(id) ?? null }));
  const common = rows.filter((r) => r.before && r.after);
  const regressions: string[] = [];
  const improvements: string[] = [];
  const watch: string[] = [];
  const notes: string[] = [];

  // A run that proves nothing is never "no regressions".
  for (const [label, run] of [['before', before], ['after', after]] as const) {
    if (run.cases.length === 0) regressions.push(`The ${label} run has no cases at all: there is nothing to compare${label === 'after' ? ', so nothing is shown to be fine' : ' against'}.`);
    for (const c of run.cases) {
      if (c.status === 'ran' && c.checks.size === 0) regressions.push(`${c.id}: ran with no machine checks in the ${label} run.`);
      if (c.status === 'ran' && !c.hasMetrics) regressions.push(`${c.id}: ran with no metrics in the ${label} run.`);
    }
  }

  if (before.engine !== after.engine) {
    notes.push(`The two runs used different engines (before: ${before.engine}, after: ${after.engine}). Differences below mix the change under test with the engine; compare like with like.`);
  }
  if (before.engineAssumed || after.engineAssumed) {
    notes.push(`${[before.engineAssumed ? 'before' : null, after.engineAssumed ? 'after' : null].filter(Boolean).join(' and ')} run.json does not say which engine ran (an older run): the step engine is assumed.`);
  }
  if (before.model !== after.model) notes.push(`The model differs (before: ${before.model}, after: ${after.model}).`);
  if (before.promptSha !== after.promptSha) notes.push(`The system prompt differs (before ${before.promptSha.slice(0, 12)}, after ${after.promptSha.slice(0, 12)}).`);
  if ([...before.switches].sort().join(',') !== [...after.switches].sort().join(',')) {
    notes.push(`The switches on differ (before: ${before.switches.join(', ') || 'none recorded'}; after: ${after.switches.join(', ') || 'none recorded'}).`);
  }
  if (before.set !== after.set) notes.push(`The case sets differ (before: ${before.set ?? 'none named'}, after: ${after.set ?? 'none named'}).`);

  for (const r of rows) {
    if (r.before && !r.after) {
      const why = after.notRun.find((n) => n.id === r.id)?.reason;
      regressions.push(`${r.id}: ran before and has no result after${why ? ` (${why})` : ''}; it is not compared, and the after run covers less.`);
      continue;
    }
    if (!r.before && r.after) {
      const why = before.notRun.find((n) => n.id === r.id)?.reason;
      notes.push(`Case ${r.id} has a result after and none before${why ? ` (${why})` : ''}: it is not compared.`);
      continue;
    }
    const x = r.before as CaseFigures;
    const y = r.after as CaseFigures;
    if (COMPLETE.has(x.status) && !COMPLETE.has(y.status)) {
      regressions.push(`${r.id}: finished before, ${y.status} after${y.statusReason ? ` (${y.statusReason})` : ''}.`);
    } else if (!COMPLETE.has(x.status) && COMPLETE.has(y.status)) {
      improvements.push(`${r.id}: ${x.status} before, finished after.`);
    }
    const checkIds = [...new Set([...x.checks.keys(), ...y.checks.keys()])];
    for (const id of checkIds) {
      const p = x.checks.get(id);
      const q = y.checks.get(id);
      if (!p || !q) {
        // A check that was there and is gone is not a pass: it is a regression. A new one is only a note.
        if (p) regressions.push(`${r.id}: check \`${id}\` was ${p.status} before and is gone after.`);
        else notes.push(`${r.id}: check \`${id}\` is new after.`);
        continue;
      }
      if (p.status === q.status) continue;
      const line = `${r.id}: check \`${id}\` ${p.status} -> ${q.status}${q.detail ? ` (${q.detail})` : ''}.`;
      if (q.status === 'fail' && (p.status === 'pass' || p.status === 'warn')) regressions.push(line);
      else if ((q.status === 'na' || q.status === 'unknown') && (p.status === 'pass' || p.status === 'warn')) regressions.push(line);
      else if (q.status === 'warn' && p.status === 'pass') watch.push(line);
      else if (p.status === 'fail' && (q.status === 'pass' || q.status === 'warn')) improvements.push(line);
      else if (p.status === 'warn' && q.status === 'pass') improvements.push(line);
    }
    const tokens = moved(x.outputTokens, y.outputTokens, options.minTokens, options.threshold);
    if (tokens !== 0) (tokens > 0 ? regressions : improvements).push(`${r.id}: output tokens ${x.outputTokens} -> ${y.outputTokens} (${pct(x.outputTokens, y.outputTokens)}).`);
    const secs = moved(x.wallSeconds, y.wallSeconds, options.minSeconds, options.threshold);
    if (secs !== 0) (secs > 0 ? regressions : improvements).push(`${r.id}: wall-clock ${x.wallSeconds.toFixed(1)} s -> ${y.wallSeconds.toFixed(1)} s (${pct(x.wallSeconds, y.wallSeconds)}).`);
  }

  // The totals over the cases both runs ran, by the same rule.
  const tb = totalsOf(common.map((r) => r.before as CaseFigures));
  const ta = totalsOf(common.map((r) => r.after as CaseFigures));
  if (common.length > 0) {
    const tokens = moved(tb.outputTokens, ta.outputTokens, options.minTokens, options.threshold);
    if (tokens !== 0) (tokens > 0 ? regressions : improvements).push(`total (${common.length} common cases): output tokens ${tb.outputTokens} -> ${ta.outputTokens} (${pct(tb.outputTokens, ta.outputTokens)}).`);
    const secs = moved(tb.wallSeconds, ta.wallSeconds, options.minSeconds, options.threshold);
    if (secs !== 0) (secs > 0 ? regressions : improvements).push(`total (${common.length} common cases): wall-clock ${tb.wallSeconds.toFixed(1)} s -> ${ta.wallSeconds.toFixed(1)} s (${pct(tb.wallSeconds, ta.wallSeconds)}).`);
  }
  return { before, after, options, rows, common, regressions, improvements, watch, notes };
}

// ── the markdown ────────────────────────────────────────────────────────

const int = (n: number): string => Math.round(n).toLocaleString('en-US');
const usd = (n: number): string => `${n.toFixed(4)} USD`;
const secs = (n: number): string => `${n.toFixed(1)} s`;

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function table(head: string[], rows: string[][]): string[] {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)];
}

function toolsText(c: CaseFigures | null): string {
  if (!c) return '-';
  if (c.toolCalls === 0) return '0';
  const list = [...c.tools.entries()].sort((p, q) => (p[0] < q[0] ? -1 : 1)).map(([name, n]) => (n > 1 ? `${name} x${n}` : name));
  return `${c.toolCalls} (${list.join(', ')})`;
}

function checksText(c: CaseFigures | null): string {
  return c ? `${count(c, 'pass')} pass / ${count(c, 'fail')} fail / ${count(c, 'warn')} warn` : '-';
}

function change(before: number | null, after: number | null, fmt: (n: number) => string): string {
  if (before === null || after === null) return '-';
  const d = after - before;
  if (d === 0) return 'same';
  return `${d > 0 ? '+' : '-'}${fmt(Math.abs(d))} (${pct(before, after)})`;
}

function metricRows(x: CaseFigures | null, y: CaseFigures | null): string[][] {
  const n = (f: (c: CaseFigures) => number, fmt: (v: number) => string): string[] => [
    x ? fmt(f(x)) : '-',
    y ? fmt(f(y)) : '-',
    change(x ? f(x) : null, y ? f(y) : null, fmt),
  ];
  return [
    ['status', x?.status ?? '-', y?.status ?? '-', x && y ? (x.status === y.status ? 'same' : `${x.status} -> ${y.status}`) : '-'],
    ['machine checks', checksText(x), checksText(y), x && y ? change(count(x, 'fail'), count(y, 'fail'), (v) => `${int(v)} failing`) : '-'],
    ['tool calls', toolsText(x), toolsText(y), change(x?.toolCalls ?? null, y?.toolCalls ?? null, int)],
    ['model steps', ...n((c) => c.steps, int)],
    ['turns run / total', x ? `${x.turnsRan}/${x.turnsTotal}` : '-', y ? `${y.turnsRan}/${y.turnsTotal}` : '-', '-'],
    ['input tokens', ...n((c) => c.inputTokens, int)],
    ['cache read tokens', ...n((c) => c.cacheReadTokens, int)],
    ['cache write tokens', ...n((c) => c.cacheWriteTokens, int)],
    ['output tokens', ...n((c) => c.outputTokens, int)],
    ['estimated cost', ...n((c) => c.costUsd, usd)],
    ['wall-clock', ...n((c) => c.wallSeconds, secs)],
  ];
}

function totalsRows(x: Totals, y: Totals): string[][] {
  const r = (label: string, bx: number, by: number, fmt: (v: number) => string): string[] => [label, fmt(bx), fmt(by), change(bx, by, fmt)];
  return [
    r('cases', x.cases, y.cases, int),
    r('machine checks passed', x.passed, y.passed, int),
    r('machine checks failed', x.failed, y.failed, int),
    r('machine checks warned', x.warned, y.warned, int),
    r('tool calls', x.toolCalls, y.toolCalls, int),
    r('model steps', x.steps, y.steps, int),
    ['turns run / total', `${x.turnsRan}/${x.turnsTotal}`, `${y.turnsRan}/${y.turnsTotal}`, '-'],
    r('input tokens', x.inputTokens, y.inputTokens, int),
    r('cache read tokens', x.cacheReadTokens, y.cacheReadTokens, int),
    r('cache write tokens', x.cacheWriteTokens, y.cacheWriteTokens, int),
    r('output tokens', x.outputTokens, y.outputTokens, int),
    r('estimated cost', x.costUsd, y.costUsd, usd),
    r('wall-clock', x.wallSeconds, y.wallSeconds, secs),
  ];
}

export function renderComparison(c: Comparison): string {
  const { before, after, options } = c;
  const out: string[] = [];
  out.push(`# Ask Hiku benchmark: ${before.runId} (before) vs ${after.runId} (after)`, '');
  out.push('Machine checks are not a pass on their own: a person reads the transcripts of the after run (rating-sheet.md) before anyone says "ready". Figures are what each run recorded; the cost is the engine\'s own estimate.', '');

  out.push('## Runs', '');
  out.push(...table(['', 'before', 'after'], [
    ['folder', before.dir, after.dir],
    ['run', before.runId, after.runId],
    ['case set', before.set ?? 'none named', after.set ?? 'none named'],
    ['engine', before.engine + (before.engineAssumed ? ' (assumed)' : ''), after.engine + (after.engineAssumed ? ' (assumed)' : '')],
    ['model (effort requested)', `${before.model} (${before.effort})`, `${after.model} (${after.effort})`],
    ['system prompt sha', before.promptSha.slice(0, 12), after.promptSha.slice(0, 12)],
    ['switches on', before.switches.join(', ') || 'none recorded', after.switches.join(', ') || 'none recorded'],
    ['driver', before.driver, after.driver],
    ['model calls used', `${before.callsUsed} of ${before.maxCalls}`, `${after.callsUsed} of ${after.maxCalls}`],
    ['cases with a result', String(before.cases.length), String(after.cases.length)],
  ]), '');

  out.push('## Verdict', '');
  out.push(`Rules: a check that passed and now fails, a case that no longer finishes, or more than ${Math.round(options.threshold * 100)}% more output tokens or wall-clock seconds on a case or in total (a change under ${options.minTokens} tokens or ${options.minSeconds} s is ignored as noise) is a regression; the mirror image is an improvement.`, '');
  out.push(`**${c.regressions.length === 0 ? 'No regressions.' : `${c.regressions.length} regression${c.regressions.length === 1 ? '' : 's'}.`}** ${c.improvements.length} improvement${c.improvements.length === 1 ? '' : 's'}, ${c.watch.length} to watch, ${c.notes.length} note${c.notes.length === 1 ? '' : 's'}.`, '');
  const list = (title: string, items: string[]) => {
    out.push(`### ${title}`, '');
    out.push(...(items.length > 0 ? items.map((i) => `- ${i}`) : ['- (none)']), '');
  };
  list('Regressions', c.regressions);
  list('Improvements', c.improvements);
  list('To watch (a check that passed and now only warns)', c.watch);
  list('Notes (cases on one side only, runs that differ)', c.notes);

  out.push('## Totals', '');
  out.push(`Over the ${c.common.length} case${c.common.length === 1 ? '' : 's'} both runs have a result for (like for like):`, '');
  out.push(...table(['', 'before', 'after', 'change'], totalsRows(totalsOf(c.common.map((r) => r.before as CaseFigures)), totalsOf(c.common.map((r) => r.after as CaseFigures)))), '');
  const onlyOne = c.rows.length !== c.common.length;
  if (onlyOne) {
    out.push('Over every case each run has (not like for like when a case is on one side only):', '');
    out.push(...table(['', 'before', 'after', 'change'], totalsRows(totalsOf(before.cases), totalsOf(after.cases))), '');
  }

  out.push('## Per case', '');
  for (const r of c.rows) {
    const title = (r.after ?? r.before)?.title ?? '';
    out.push(`### ${r.id}${title ? `: ${title}` : ''}`, '');
    if (!r.before || !r.after) {
      out.push(`Only the ${r.before ? 'before' : 'after'} run has a result for this case; it is not compared.`, '');
    }
    out.push(...table(['', 'before', 'after', 'change'], metricRows(r.before, r.after)), '');
    if (r.before && r.after) {
      const changed = [...new Set([...r.before.checks.keys(), ...r.after.checks.keys()])]
        .map((id) => ({ id, p: r.before!.checks.get(id), q: r.after!.checks.get(id) }))
        .filter(({ p, q }) => !p || !q || p.status !== q.status);
      if (changed.length > 0) {
        out.push('Checks that changed:', '');
        for (const { id, p, q } of changed) out.push(`- \`${id}\`: ${p ? p.status : 'absent'} -> ${q ? q.status : 'absent'}${q?.detail ? `: ${q.detail}` : ''}`);
        out.push('');
      } else {
        out.push('No check changed.', '');
      }
    }
  }
  return scrubOutput(`${out.join('\n').trimEnd()}\n`);
}

// ── command line ────────────────────────────────────────────────────────

export interface CompareArgs {
  before?: string;
  after?: string;
  out?: string;
  help: boolean;
  failOnRegression: boolean;
  options: CompareOptions;
}

export function parseCompareArgs(argv: readonly string[]): CompareArgs {
  const args: CompareArgs = { help: false, failOnRegression: false, options: { ...DEFAULT_COMPARE } };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = (): string => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    const nonNegative = (raw: string, label: string, max: number): number => {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`${label} must be a number from 0 to ${max}`);
      return n;
    };
    if (a === '--before') args.before = next();
    else if (a === '--after') args.after = next();
    else if (a === '--out') args.out = next();
    else if (a === '--threshold') args.options.threshold = nonNegative(next(), '--threshold', 1000) / 100;
    else if (a === '--min-tokens') args.options.minTokens = nonNegative(next(), '--min-tokens', 1_000_000);
    else if (a === '--min-seconds') args.options.minSeconds = nonNegative(next(), '--min-seconds', 100_000);
    else if (a === '--fail-on-regression') args.failOnRegression = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  return args;
}

const USAGE = 'usage: npx tsx scripts/hiku-eval/compare.ts --before DIR --after DIR [--out FILE] [--threshold PERCENT] [--min-tokens N] [--min-seconds N] [--fail-on-regression]';

export function main(argv: readonly string[], log: (line: string) => void = (line) => console.log(line)): number {
  let args: CompareArgs;
  try {
    args = parseCompareArgs(argv);
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    log(USAGE);
    return 0;
  }
  if (!args.before || !args.after) {
    console.error(`both --before and --after are needed\n${USAGE}`);
    return 2;
  }
  let comparison: Comparison;
  try {
    comparison = compareRuns(loadRun(args.before), loadRun(args.after), args.options);
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  const text = renderComparison(comparison);
  if (args.out) {
    writeFileSync(path.resolve(args.out), text, 'utf8');
    log(`Benchmark written to ${path.resolve(args.out)}: ${comparison.regressions.length} regression(s), ${comparison.improvements.length} improvement(s).`);
  } else {
    log(text);
  }
  return args.failOnRegression && comparison.regressions.length > 0 ? 1 : 0;
}

const invokedDirectly = typeof process.argv[1] === 'string' && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`hiku-eval compare failed: ${(err as Error)?.message ?? 'unknown error'}`);
    process.exitCode = 1;
  }
}
