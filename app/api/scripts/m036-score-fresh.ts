/**
 * M036 fresh-inference scorer adapter for the phone simulator. TEST-ONLY.
 *
 * The simulator (`tools/m036_phone_simulator.py --evaluate --scorer-command`)
 * exports every OFF/ON simulated transcript to
 * `<out>/evaluation/scoring-cases/`. The recorded-output replay
 * (`m036-score-replay.ts`) cannot score those: a simulated call has no stored
 * `assessment.metric_results`, so every case reads "unavailable". This adapter
 * runs FRESH inference instead, through the real production path:
 *
 *   - the production prompt builders and parsers (`scoreWithScorecard`,
 *     `analyzeResumeIntegrity`, `appendPhoneScoringPolicy`), driven by the
 *     S05 paired runner `replayScorePairs` with the flag
 *     `PHONE_SCORE_STT_AWARE` effectively OFF (`baseline`) and ON
 *     (`stt-aware`) for the SAME transcript;
 *   - the production DeepSeek runner (`createDeepseekRunner`) with the
 *     production scoring model, reasoning effort, endpoint, timeout and
 *     output limit read from `app/api/fly.toml` `[env]`, exactly as the
 *     production default `infer` calls it (`{ model: deepseekScoringModel }`).
 *
 * The role's scorecard is the immutable metric snapshot stored on the SOURCE
 * call export (`<source-dir>/<source_id>.json`, `assessment.metric_results`),
 * the same snapshot rule the recorded-output replay uses.
 *
 * Safety:
 *   - refuses to run unless the test switch `PHONE_M036_SIMULATION=on`;
 *   - imports no assessment service, route, database client or ATS module
 *     (pinned by an import-boundary test); the database settings the shared
 *     env module insists on are overwritten with synthetic, unroutable values;
 *   - the only network target is the DeepSeek endpoint from fly.toml, behind
 *     a hard request cap (`--max-requests`, default 60);
 *   - the API key is read from `--env-file` by path; it is never printed;
 *   - full results (they contain evidence excerpts) are written ONLY to
 *     `<out>/evaluation/scorer-fresh.json` next to the cases folder; stdout
 *     (stored by the simulator as `scorer-output.json`) carries ASCII-only
 *     aggregates: no transcript text and no call ids.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ReplayCase } from './m036-score-replay.js';
import type { RoleScorecardMetric } from '../src/lib/scorecards/contracts.js';
import type { DeepseekTransport } from '../src/lib/deepseek.js';

export const DEFAULT_MAX_REQUESTS = 60;
/** Hard ceiling for --max-requests: 4 requests per case, so at most 100 cases per run. */
export const MAX_REQUESTS_CEILING = 400;
export const RESULTS_FILE = 'scorer-fresh.json';
/** The generic title used only when the simulated call named no role. */
export const FALLBACK_ROLE_TITLE = 'Local role snapshot';
const USAGE = 'm036-score-fresh.ts --fresh-inference --env-file <path> --source-dir <dir> [--max-requests N] '
  + '[--concurrency 1|2] <scoring-cases-dir>';

/** The production scoring settings, from app/api/fly.toml [env]. */
export const PRODUCTION_SCORING_KEYS = [
  'DEEPSEEK_SCORING_MODEL', 'DEEPSEEK_REASONING_EFFORT', 'DEEPSEEK_BASE_URL',
  'DEEPSEEK_TIMEOUT_MS', 'DEEPSEEK_MAX_OUTPUT_BYTES',
] as const;

export function simulationSwitchOn(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return typeof env.PHONE_M036_SIMULATION === 'string' && env.PHONE_M036_SIMULATION.trim().toLowerCase() === 'on';
}

/** `KEY = "value"` lines of the `[env]` table only. Throws if a key is missing. */
export function productionScoringSettings(flyToml: string): Record<(typeof PRODUCTION_SCORING_KEYS)[number], string> {
  const values: Record<string, string> = {};
  let inEnv = false;
  for (const raw of flyToml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) { inEnv = line === '[env]'; continue; }
    if (!inEnv || line.startsWith('#')) continue;
    const match = line.match(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"/);
    if (match) values[match[1]] = match[2];
  }
  for (const key of PRODUCTION_SCORING_KEYS) {
    if (typeof values[key] !== 'string' || values[key] === '') throw new Error('production_setting_missing');
  }
  return Object.fromEntries(PRODUCTION_SCORING_KEYS.map((key) => [key, values[key]])) as
    Record<(typeof PRODUCTION_SCORING_KEYS)[number], string>;
}

/** One `NAME=value` from a dotenv-style file. Never logged. */
export function envFileValue(text: string, name: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0 || line.slice(0, eq).trim() !== name) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return value || null;
  }
  return null;
}

/** IST "YYYY-MM-DD HH:MM" (the export shape) to an ISO instant; else undefined. */
export function istStampToIso(stamp: unknown): string | undefined {
  return typeof stamp === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(stamp)
    ? `${stamp.replace(' ', 'T')}:00+05:30` : undefined;
}

export interface SimulatedCaseMeta {
  readonly file: string;
  readonly sourceId: string;
  readonly arm: string;
  readonly mandatoryKeys: readonly string[];
  /** The simulator's server ledger in production's progress-row shape (0086). */
  readonly progress: readonly { readonly questionKey: string; readonly questionIndex: number;
    readonly disposition: string | null; readonly sourceEventId?: string | null;
    readonly turnCount?: number | null }[] | null;
  readonly gateTurnsExcluded: number;
  readonly unclassifiedTurnsExcluded: number;
}

type ExportedProgress = { question_key?: unknown; question_index?: unknown; disposition?: unknown;
  source_event_id?: unknown; turn_count?: unknown };

/** The spoken role title from the export (worker context), else the generic fallback. */
function exportedRoleTitle(value: unknown): string {
  if (typeof value !== 'string') return FALLBACK_ROLE_TITLE;
  const title = value.trim();
  return title.length >= 2 && title.length <= 120 ? title : FALLBACK_ROLE_TITLE;
}

/**
 * Simulated cases plus the source call's immutable scorecard snapshot. A case
 * whose source has no snapshot is counted unavailable (never scored on a
 * guessed scorecard). Malformed snapshots fail closed.
 */
export async function loadSimulatedCases(casesDir: string, sourceDir: string) {
  const { screeningTurnsFromExport } = await import('./m036-score-replay.js');
  const names = (await readdir(casesDir)).filter((name) => name.endsWith('.json')).sort();
  const cases: ReplayCase[] = [];
  const meta: SimulatedCaseMeta[] = [];
  let unavailable = 0;
  for (const name of names) {
    const item = JSON.parse(await readFile(path.join(casesDir, name), 'utf8'));
    const sourceId = typeof item.source_id === 'string' && /^[0-9a-f-]{8,64}$/.test(item.source_id)
      ? item.source_id : null;
    if (!sourceId || !Array.isArray(item.turns)) { unavailable += 1; continue; }
    let source: { assessment?: { metric_results?: unknown } } | null = null;
    try {
      source = JSON.parse(await readFile(path.join(sourceDir, `${sourceId}.json`), 'utf8'));
    } catch {
      source = null;
    }
    const results = source?.assessment?.metric_results;
    if (!Array.isArray(results) || !results.length) { unavailable += 1; continue; }
    const metrics = results.map((row: { metric: RoleScorecardMetric }) => row?.metric);
    if (metrics.some((metric: RoleScorecardMetric) => !metric?.id)) throw new Error('missing_scorecard_snapshot');
    const callTimestampIso = istStampToIso(item.scoring_context?.call_timestamp_ist);
    const screening = screeningTurnsFromExport(item.turns);
    const progress = Array.isArray(item.progress)
      ? (item.progress as ExportedProgress[]).filter((row) => typeof row?.question_key === 'string' &&
          Number.isSafeInteger(row.question_index)).map((row) => ({
          questionKey: row.question_key as string, questionIndex: row.question_index as number,
          disposition: typeof row.disposition === 'string' ? row.disposition : null,
          sourceEventId: typeof row.source_event_id === 'string' ? row.source_event_id : null,
          turnCount: Number.isSafeInteger(row.turn_count) ? row.turn_count as number : null }))
      : null;
    cases.push({
      input: {
        scorecard: { id: 'local-snapshot', roleId: 'local-role', version: 1,
          configurationHash: 'local-replay-only', metrics },
        roleTitle: exportedRoleTitle(item.role_title), candidateName: null, callTimestampIso,
        transcript: screening.transcript,
      },
      // The simulator's ledger is the simulated call's own server, so its
      // boundary rows are passed exactly as production passes
      // phone_session_progress (question_key, question_index, disposition).
      context: { roleId: 'local-role', callTimestampIso,
        deliveryEvidence: progress ? progress.map((row) => ({ question_key: row.questionKey,
          question_index: row.questionIndex, disposition: row.disposition })) : undefined },
    });
    const plan = Array.isArray(item.plan?.questions) ? item.plan.questions : [];
    meta.push({
      file: name, sourceId, arm: typeof item.arm === 'string' ? item.arm : 'unknown',
      mandatoryKeys: plan.filter((q: { mandatory?: unknown; key?: unknown }) => q?.mandatory === true &&
        typeof q.key === 'string').map((q: { key: string }) => q.key),
      progress,
      gateTurnsExcluded: screening.gateTurnsExcluded,
      unclassifiedTurnsExcluded: screening.unclassifiedTurnsExcluded,
    });
  }
  return { files: names.length, cases, meta, unavailable };
}

/** Counts every HTTP request; refuses the request past the cap or off the endpoint. */
export function cappedTransport(limit: number, endpoint: string, inner: DeepseekTransport) {
  const state = { requests: 0, refused: 0 };
  const transport: DeepseekTransport = async (req) => {
    if (req.url !== endpoint) { state.refused += 1; throw new Error('endpoint_refused'); }
    if (state.requests >= limit) { state.refused += 1; throw new Error('request_cap_reached'); }
    state.requests += 1;
    return inner(req);
  };
  return { transport, state };
}

/**
 * Which mandatory questions the production evidence rule would count as
 * answered. `carriedCredit` (the owner keys `carriedAnswerOwners` returns,
 * i.e. PHONE_SCORE_CARRIED_ANSWERS on) counts those `asked_unanswered` rows as
 * answered, exactly as the coverage read does with that child on.
 */
export function mandatoryAnswered(meta: SimulatedCaseMeta, answered: readonly string[],
  carriedCredit: readonly string[] = []) {
  if (!meta.progress) return { measured: false, answered: [], notAnswered: [], unmeasured: [...meta.mandatoryKeys] };
  const byKey = new Map(meta.progress.map((row) => [row.questionKey, row.disposition]));
  const out = { measured: true, answered: [] as string[], notAnswered: [] as string[], unmeasured: [] as string[] };
  for (const key of meta.mandatoryKeys) {
    const disposition = byKey.get(key);
    if (disposition == null) out.unmeasured.push(key);
    else if (answered.includes(disposition) || carriedCredit.includes(key)) out.answered.push(key);
    else out.notAnswered.push(key);
  }
  out.measured = out.unmeasured.length === 0;
  return out;
}

/** The owning keys PHONE_SCORE_CARRIED_ANSWERS would credit, by the production rule. */
function carriedCreditKeys(meta: SimulatedCaseMeta,
  owners: (rows: readonly Record<string, unknown>[]) => readonly Record<string, unknown>[]): string[] {
  if (!meta.progress) return [];
  return owners(meta.progress.map((row) => ({ question_key: row.questionKey, question_index: row.questionIndex,
    source_event_id: row.sourceEventId ?? null, turn_count: row.turnCount ?? null, disposition: row.disposition })))
    .map((row) => row.question_key as string);
}

type Scored = { scorecard: { status: string; recommendation: string; weightedScore5: number | null;
  overallScore: number | null; metricResults: readonly { metric: { key: string }; score: number | null;
  evidenceStatus: string }[] }; integrity: { roleFit: unknown; resumeConflicts: readonly unknown[] };
  inferenceCalls: { scorecard: number; integrity: number } };

function compact(output: Scored) {
  return {
    status: output.scorecard.status,
    recommendation: output.scorecard.recommendation,
    weightedScore5: output.scorecard.weightedScore5,
    overallScore: output.scorecard.overallScore,
    metrics: Object.fromEntries(output.scorecard.metricResults.map((row) =>
      [row.metric.key, { score: row.score, evidenceStatus: row.evidenceStatus }])),
    resumeConflicts: output.integrity.resumeConflicts.length,
    inferenceCalls: output.inferenceCalls,
  };
}

/**
 * Score every case under both policies with an injected DeepSeek transport.
 * `concurrency` cases at a time (1 or 2), each case's own requests strictly in
 * order. A case is:
 *   - `scored`: every request it made was served;
 *   - `partial`: a request was refused (cap or endpoint) yet the replay
 *     returned, i.e. the fail-soft integrity call came back empty;
 *   - `failed`: the replay threw (including a refused scorecard request);
 * reported by fixed code only.
 */
export async function scoreSimulatedCases(casesDir: string, sourceDir: string, options: {
  readonly transport: DeepseekTransport; readonly maxRequests: number; readonly endpoint: string;
  readonly concurrency?: number;
}) {
  const [{ replayScorePairs }, { createDeepseekRunner }, { env }, { ANSWERED_DISPOSITIONS, carriedAnswerOwners }] =
    await Promise.all([import('./m036-score-replay.js'), import('../src/lib/deepseek.js'), import('../src/lib/env.js'),
      import('../src/lib/scorecards/evidence.js')]);
  const loaded = await loadSimulatedCases(casesDir, sourceDir);
  const capped = cappedTransport(options.maxRequests, options.endpoint, options.transport);
  const perCase: Array<Record<string, unknown> & { caseIndex: number; status: string }> = [];
  const scoreOne = async (index: number) => {
    const item = loaded.cases[index];
    const meta = loaded.meta[index];
    const credited = carriedCreditKeys(meta, carriedAnswerOwners);
    const base = { caseIndex: index, arm: meta.arm, gateTurnsExcluded: meta.gateTurnsExcluded,
      unclassifiedTurnsExcluded: meta.unclassifiedTurnsExcluded,
      mandatory: mandatoryAnswered(meta, ANSWERED_DISPOSITIONS),
      mandatoryCarriedCredit: mandatoryAnswered(meta, ANSWERED_DISPOSITIONS, credited),
      carriedCreditKeys: credited };
    // Per-case refusal count over the SHARED cap (attribution survives concurrency).
    let refused = 0;
    const caseTransport: DeepseekTransport = async (req) => {
      try {
        return await capped.transport(req);
      } catch (err) {
        if (err instanceof Error && (err.message === 'request_cap_reached' || err.message === 'endpoint_refused')) {
          refused += 1;
        }
        throw err;
      }
    };
    const runner = createDeepseekRunner({ transport: caseTransport, cacheSink: () => undefined });
    try {
      const replay = await replayScorePairs([item], {
        kind: 'production-model',
        // Exactly the production default infer: the scoring model, every other
        // runner option from the production env.
        infer: async ({ prompt }) => (await runner.runDeepseekJSONWithProvenance<unknown>(prompt, {
          model: env.deepseekScoringModel })).data,
      });
      const pair = replay.pairs[0];
      perCase.push({ ...base, status: refused ? 'partial' : 'scored', refusedRequests: refused,
        verdictChanged: pair.verdictChanged,
        baseline: compact(pair.baseline as unknown as Scored), sttAware: compact(pair.sttAware as unknown as Scored),
        full: { baseline: pair.baseline, sttAware: pair.sttAware } });
    } catch (err) {
      const code = err instanceof Error && /^[a-z_:]{3,80}$/.test(err.message) ? err.message : 'scoring_failed';
      perCase.push({ ...base, status: 'failed', refusedRequests: refused, error: code });
    }
  };
  let next = 0;
  const worker = async () => {
    while (next < loaded.cases.length) {
      const index = next;
      next += 1;
      await scoreOne(index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 1, Math.max(loaded.cases.length, 1)) },
    () => worker()));
  perCase.sort((a, b) => a.caseIndex - b.caseIndex);
  const count = (status: string) => perCase.filter((row) => row.status === status).length;
  return {
    mode: 'fresh-inference', adapterKind: 'production-model', modelQualityVerified: false,
    model: env.deepseekScoringModel, reasoningEffort: env.deepseekReasoningEffort || null,
    files: loaded.files, scored: count('scored'), partial: count('partial'), failed: count('failed'),
    unavailable: loaded.unavailable, concurrency: options.concurrency ?? 1,
    requests: capped.state.requests, refusedRequests: capped.state.refused, maxRequests: options.maxRequests,
    perCase, meta: loaded.meta,
  };
}

/** Exit 0 only when EVERY exported case scored with no refused request. */
export function freshExitCode(report: { files: number; scored: number; partial: number; failed: number;
  unavailable: number; refusedRequests: number }): 0 | 2 {
  return report.scored > 0 && report.scored === report.files && report.partial === 0 && report.failed === 0 &&
    report.unavailable === 0 && report.refusedRequests === 0 ? 0 : 2;
}

/** The ASCII-only stdout view: no transcript text, no call ids, no evidence excerpts. */
export function aggregateView(report: Awaited<ReturnType<typeof scoreSimulatedCases>>) {
  return {
    mode: report.mode, adapterKind: report.adapterKind, modelQualityVerified: false,
    model: report.model, reasoningEffort: report.reasoningEffort, files: report.files,
    scored: report.scored, partial: report.partial, failed: report.failed, unavailable: report.unavailable,
    concurrency: report.concurrency,
    requests: report.requests, refusedRequests: report.refusedRequests, maxRequests: report.maxRequests,
    resultsFile: `evaluation/${RESULTS_FILE}`,
    perCase: report.perCase.map((row) => ({
      caseIndex: row.caseIndex, arm: row.arm, status: row.status, refusedRequests: row.refusedRequests,
      ...('error' in row ? { error: row.error } : {}),
      mandatory: row.mandatory, mandatoryCarriedCredit: row.mandatoryCarriedCredit,
      ...('baseline' in row ? { verdictChanged: row.verdictChanged, baseline: row.baseline, sttAware: row.sttAware } : {}),
    })),
  };
}

function parseArgs(args: readonly string[]) {
  const options: { envFile?: string; sourceDir?: string; maxRequests: number; concurrency: number;
    casesDir?: string } = { maxRequests: DEFAULT_MAX_REQUESTS, concurrency: 1 };
  const rest = [...args];
  if (rest.shift() !== '--fresh-inference') return null;
  while (rest.length) {
    const flag = rest.shift()!;
    if (flag === '--env-file') options.envFile = rest.shift();
    else if (flag === '--source-dir') options.sourceDir = rest.shift();
    else if (flag === '--max-requests') {
      const value = Number(rest.shift());
      if (!Number.isInteger(value) || value < 1 || value > MAX_REQUESTS_CEILING) return null;
      options.maxRequests = value;
    } else if (flag === '--concurrency') {
      const value = rest.shift();
      if (value !== '1' && value !== '2') return null;
      options.concurrency = Number(value);
    } else if (!flag.startsWith('--') && !rest.length) options.casesDir = flag;
    else return null;
  }
  return options.envFile && options.sourceDir && options.casesDir ? options : null;
}

/**
 * CLI. The cases directory must be `<out>/evaluation/scoring-cases`: results
 * are written only beside it. Failures emit fixed codes only (no path,
 * exception text or provider text).
 */
export async function runFreshCli(
  args: readonly string[],
  emit: (report: unknown) => void = (report) => { process.stdout.write(`${JSON.stringify(report)}\n`); },
  deps: { readonly transport?: DeepseekTransport; readonly flyTomlPath?: string } = {},
): Promise<number> {
  if (!simulationSwitchOn()) { emit({ error: 'simulation_switch_off', switch: 'PHONE_M036_SIMULATION' }); return 1; }
  const options = parseArgs(args);
  if (!options) { emit({ error: 'fresh_usage', usage: USAGE }); return 1; }
  const casesDir = path.resolve(options.casesDir!);
  if (path.basename(casesDir) !== 'scoring-cases' || path.basename(path.dirname(casesDir)) !== 'evaluation') {
    emit({ error: 'fresh_cases_dir_refused' });
    return 1;
  }
  try {
    const flyToml = await readFile(deps.flyTomlPath ?? new URL('../fly.toml', import.meta.url), 'utf8');
    const settings = productionScoringSettings(flyToml);
    const key = envFileValue(await readFile(options.envFile!, 'utf8'), 'DEEPSEEK_API_KEY');
    if (!key) { emit({ error: 'fresh_api_key_missing' }); return 1; }
    for (const [name, value] of Object.entries(settings)) process.env[name] = value;
    process.env.DEEPSEEK_API_KEY = key;
    // The shared env module requires database settings at import; nothing
    // here creates a client. Synthetic, unroutable values only.
    process.env.SUPABASE_URL = 'https://simulation-only.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'simulation-only-not-a-key';
    const report = await scoreSimulatedCases(casesDir, path.resolve(options.sourceDir!), {
      transport: deps.transport ?? ((req) => fetch(req.url, req.init)),
      maxRequests: options.maxRequests, endpoint: settings.DEEPSEEK_BASE_URL, concurrency: options.concurrency,
    });
    await writeFile(path.join(path.dirname(casesDir), RESULTS_FILE), JSON.stringify(report, null, 2), 'utf8');
    emit(aggregateView(report));
    return freshExitCode(report);
  } catch {
    emit({ error: 'fresh_failed' });
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runFreshCli(process.argv.slice(2));
}
