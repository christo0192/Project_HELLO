/**
 * lib/ta-pending-agent/engine.ts — the TA-pending assistant's runs (M059): kept in memory on the one API machine.
 *
 * A run: interpret the request (one model call: in scope?, a title, the criteria, the page filters it names) →
 * read the TA-pending candidates the user may see with those filters (`ta=pending` forced) → judge each one from
 * its call transcript (6 calls at a time) → only when ALL judging is done, save up to three buckets (High / Medium /
 * Low) on the user's own account. A cancelled, failed or timed-out run saves nothing; a bucket refusal while saving
 * archives the buckets this run already made.
 *
 * Accent (M060): a request that asks about accent / MTI (requestAsksAccent, in code) is handled by the configured
 * TA_PENDING_AGENT_ACCENT_LENS mode, unless the interpret step says the request asks to IGNORE accent (it can switch
 * the lens off for the run, never on). In `audio` mode the stored listening results are read once, batched, for the
 * candidates whose call was read, and each judge prompt gets an <accent_listening> block built by our code. An
 * accent-only request leaves out the candidates with no listening result (`left_out.no_accent_result`).
 *
 * Everything the engine touches comes in as a dependency (list read, transcript read, listening results, model,
 * bucket create and archive, clock, logger), so it runs without the network in tests. Logs carry counts and fixed codes only:
 * never a name, the request, a transcript or a model answer.
 */
import { randomUUID } from 'node:crypto';
import type { CandidateListFilters, CandidateListPrincipal, CandidateListView } from '../candidate-list-query.js';
import { accentThird, type AccentScoreRow } from '../accent-audio/reader.js';
import {
  ACCENT_AUDIO_READ_FAILED_NOTE, ACCENT_NOTE, ACCENT_OFF_NOTE, accentAudioNote, accentLensMode, requestAsksAccent,
  requestIgnoresAccent, stripAccentFigures,
  type AccentLensMode,
} from './accent-lens.js';
import { TA_AGENT_LIMITS } from './config.js';
import { cleanAgentFilters, istDay, pendingListQuery, type AgentJobOption, type FilterApplied } from './filters.js';
import {
  BANDS, buildInterpretPrompt, buildJudgePrompt, INTERPRET_SYSTEM, judgeSystem, parseInterpretAnswer, parseJudgeAnswer,
  type AccentMode, type Band, type CandidateCall, type ListeningResult,
} from './prompts.js';

// ── Dependencies ────────────────────────────────────────────────────────────────────────────────────

/** One TA-pending candidate as the Candidates list answers it. */
export interface PendingRow {
  id: string;
  name: string | null;
  latest_recommendation: string | null;
  latest_score: number | null;
  scorecard_at: string | null;
}

export interface ListPageRead {
  rows: PendingRow[];
  total: number;
  has_more: boolean;
}

export type BucketCreateAnswer = { ok: true; bucketId: string } | { ok: false; code: string };

export interface AgentLogger {
  info(event: 'unknown_event', meta: { phase: string; error_type?: string }): void;
  error(event: 'unknown_event' | 'error_unhandled', meta: { phase: string; error_type?: string }): void;
}

export interface EngineDeps {
  /** One page of the Candidates list for this principal (its scope applied in SQL). */
  readListPage(principal: CandidateListPrincipal, filters: CandidateListFilters, view: CandidateListView): Promise<ListPageRead>;
  /** The jobs the principal may filter by (the page's job dropdown). */
  readJobs(principal: CandidateListPrincipal): Promise<AgentJobOption[]>;
  /** The candidate's latest scored screening call, or null when there is none to read. */
  readCall(candidateId: string): Promise<CandidateCall | null>;
  /** One model call answering JSON. Throws on any failure. */
  callModel(prompt: string, opts: { system: string; kind: 'interpret' | 'judge' }): Promise<unknown>;
  /** The accent lens mode (default: the TA_PENDING_AGENT_ACCENT_LENS switch, read at use). */
  accentLensMode?: () => AccentLensMode;
  /**
   * Audio mode: the stored accent listening results of these candidates (one batched read; a candidate with no row
   * is absent). Throws on a failed read. Missing = every read fails (the run goes on without listening results).
   */
  readAccentScores?(candidateIds: string[]): Promise<Map<string, AccentScoreRow>>;
  /** Whether the model can be called now (key present, provider circuit not open). */
  modelAvailable(): boolean;
  createBucket(args: { user: string; name: string; colour: string; ids: string[]; scopeOwner: string | null }): Promise<BucketCreateAnswer>;
  archiveBucket(args: { user: string; bucketId: string }): Promise<void>;
  now(): number;
  logger: AgentLogger;
}

// ── Run state ─────────────────────────────────────────────────────────────────────────────────────────

export type RunStatus = 'reading' | 'sorting' | 'saving' | 'done' | 'failed';
export type RunError = 'interrupted' | 'model_unavailable' | 'bucket_limit' | 'deadline' | 'internal';
export type AiRecommendation = 'select' | 'borderline' | 'reject';

export interface ResultRow {
  candidate_id: string;
  name: string;
  band: Band;
  reason: string;
  ai_recommendation: AiRecommendation | null;
  overrode_ai: boolean;
}

export interface RunResult {
  buckets: Array<{ band: Band; bucket_id: string | null; name: string | null; count: number }>;
  /** `no_accent_result`: an accent-only request in audio mode left these out (no listening result yet). */
  left_out: { no_transcript: number; model_failed: number; over_cap: number; no_accent_result: number };
  overrode_ai: number;
  rows: ResultRow[];
  note: string | null;
}

export interface Run {
  id: string;
  userId: string;
  scopeOwner: string | null;
  principal: CandidateListPrincipal;
  request: string;
  status: RunStatus;
  title: string | null;
  /** The request itself mentions accent / MTI / pronunciation (false once the interpret step says to ignore it). */
  accentLens: boolean;
  /** The lens actually runs: asked for AND switched on (TA_PENDING_AGENT_ACCENT_LENS `on` or `audio`). */
  lensActive: boolean;
  /** How accent is handled in this run (see prompts.ts AccentMode). */
  accentMode: AccentMode;
  /** The accent note shown with the run; in audio mode it is set when the run finishes (it carries the counts). */
  accentNote: string | null;
  filtersApplied: FilterApplied[];
  total: number;
  done: number;
  result: RunResult | null;
  error: RunError | null;
  startedAt: number;
  finishedAt: number | null;
  cancelled: boolean;
  /** Settles when the run has finished (tests await it). */
  finished: Promise<void>;
}

/** The run as GET /runs/:id answers it. */
export function runView(run: Run): Record<string, unknown> {
  return {
    run_id: run.id,
    status: run.status,
    request: run.request,
    title: run.title,
    accent_lens: run.accentLens,
    accent_note: run.accentLens ? run.accentNote : null,
    filters_applied: run.filtersApplied,
    total: run.total,
    done: run.done,
    result: run.status === 'done' ? run.result : null,
    ...(run.status === 'failed' ? { error: run.error ?? 'internal' } : {}),
  };
}

const RUNNING: ReadonlySet<RunStatus> = new Set(['reading', 'sorting', 'saving']);

export class RunStore {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly limits = TA_AGENT_LIMITS) {}

  /** Drops finished runs past their keep time, then the oldest finished ones past the memory cap. */
  sweep(now: number): void {
    for (const [id, run] of this.runs) {
      if (run.finishedAt !== null && now - run.finishedAt > this.limits.keepFinishedMs) this.runs.delete(id);
    }
    const finished = [...this.runs.values()].filter((r) => r.finishedAt !== null).sort((a, b) => a.finishedAt! - b.finishedAt!);
    while (this.runs.size > this.limits.maxRunsInMemory && finished.length > 0) this.runs.delete(finished.shift()!.id);
  }

  get(id: string): Run | undefined {
    return this.runs.get(id);
  }

  /** The run of this id, only for the user who started it. */
  getFor(id: string, userId: string): Run | undefined {
    const run = this.runs.get(id);
    return run && run.userId === userId ? run : undefined;
  }

  runningFor(userId: string): Run | undefined {
    return [...this.runs.values()].find((r) => r.userId === userId && RUNNING.has(r.status));
  }

  runningCount(): number {
    return [...this.runs.values()].filter((r) => RUNNING.has(r.status)).length;
  }

  /** Room for one more run: under the memory cap once finished runs are swept. */
  hasRoom(now: number): boolean {
    this.sweep(now);
    // At the cap, the oldest FINISHED runs make way (a finished run is only kept so its owner can read it again);
    // only running runs can fill the store, and those are capped separately.
    const finished = [...this.runs.values()].filter((r) => r.finishedAt !== null).sort((a, b) => a.finishedAt! - b.finishedAt!);
    while (this.runs.size >= this.limits.maxRunsInMemory && finished.length > 0) this.runs.delete(finished.shift()!.id);
    return this.runs.size < this.limits.maxRunsInMemory;
  }

  add(run: Run): void {
    this.runs.set(run.id, run);
  }

  clear(): void {
    this.runs.clear();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────────────────────────────

/** The list's recommendation (advance / hold / reject) in the words the page shows. */
export function aiRecommendationOf(value: unknown): AiRecommendation | null {
  switch (typeof value === 'string' ? value.trim().toLowerCase() : '') {
    case 'advance':
    case 'select':
      return 'select';
    case 'hold':
    case 'borderline':
      return 'borderline';
    case 'reject':
      return 'reject';
    default:
      return null;
  }
}

/** High while the AI says reject, or low while the AI says select. */
export function overrodeAi(band: Band, ai: AiRecommendation | null): boolean {
  return (band === 'high' && ai === 'reject') || (band === 'low' && ai === 'select');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `23 Dec 14:32` in India time. */
export function istStamp(nowMs: number): string {
  const d = new Date(nowMs + 330 * 60_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

const BAND_WORD: Record<Band, string> = { high: 'High', medium: 'Medium', low: 'Low' };
const BAND_COLOUR: Record<Band, string> = { high: 'green', medium: 'olive', low: 'grey' };

/** `High · <title> · 23 Dec 14:32` (+ ` (n)` for a retry), within the name limit: the title is shortened, never the band. */
export function bucketName(band: Band, title: string, stamp: string, counter = 1, max: number = TA_AGENT_LIMITS.bucketNameChars): string {
  const head = `${BAND_WORD[band]} · `;
  const tail = ` · ${stamp}${counter > 1 ? ` (${counter})` : ''}`;
  const room = Math.max(0, max - head.length - tail.length);
  const short = Array.from(title.trim()).slice(0, room).join('').trim();
  return short === '' ? `${BAND_WORD[band]}${tail}` : `${head}${short}${tail}`;
}

/** Runs `worker` over `items`, at most `parallel` at once; stops taking new items once `stop()` is true. */
async function pool<T>(items: readonly T[], parallel: number, stop: () => boolean, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (!stop() && next < items.length) {
      const item = items[next];
      next += 1;
      await worker(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, lane));
}

class Stop extends Error {
  constructor(public readonly code: RunError) {
    super(code);
  }
}

const NOT_IN_SCOPE_NOTE =
  'I only sort TA-pending candidates into High, Medium and Low buckets for a request, for example "put the ones with real B2C sales experience first" or "who handled the price objection well". Nothing was bucketed.';
const NONE_MATCH_NOTE = 'No TA-pending candidates you can see match those filters. Nothing was bucketed.';

// ── Start ─────────────────────────────────────────────────────────────────────────────────────────────

export type StartAnswer =
  | { ok: true; run: Run }
  | { ok: false; status: 409; error: 'run_in_progress'; runId: string }
  | { ok: false; status: 422; error: 'nothing_pending' }
  | { ok: false; status: 503; error: 'busy' | 'service_unavailable' };

export interface StartInput {
  userId: string;
  principal: CandidateListPrincipal;
  scopeOwner: string | null;
  request: string;
}

/** Counts the TA-pending candidates the principal may see (no other filter). */
export async function countPending(deps: EngineDeps, principal: CandidateListPrincipal): Promise<number> {
  const q = pendingListQuery({ raw: {}, applied: [] }, 1, 10);
  if (!q) return 0;
  return (await deps.readListPage(principal, q.filters, q.view)).total;
}

export async function startRun(store: RunStore, deps: EngineDeps, input: StartInput, limits = TA_AGENT_LIMITS): Promise<StartAnswer> {
  const mine = store.runningFor(input.userId);
  if (mine) return { ok: false, status: 409, error: 'run_in_progress', runId: mine.id };
  const now = deps.now();
  if (store.runningCount() >= limits.maxRunningInProcess || !store.hasRoom(now)) return { ok: false, status: 503, error: 'busy' };
  if (!deps.modelAvailable()) return { ok: false, status: 503, error: 'service_unavailable' };
  let pending: number;
  try {
    pending = await countPending(deps, input.principal);
  } catch {
    deps.logger.error('unknown_event', { phase: 'ta_agent_count_failed' });
    return { ok: false, status: 503, error: 'service_unavailable' };
  }
  if (pending <= 0) return { ok: false, status: 422, error: 'nothing_pending' };
  // Checked again after the await: a second POST of the same user may have started one meanwhile.
  const raced = store.runningFor(input.userId);
  if (raced) return { ok: false, status: 409, error: 'run_in_progress', runId: raced.id };
  if (store.runningCount() >= limits.maxRunningInProcess) return { ok: false, status: 503, error: 'busy' };

  let settle!: () => void;
  // Asked, and not told to leave it out (the fixed negation rule; the model's ignore_accent can switch it off too).
  const asksAccent = requestAsksAccent(input.request) && !requestIgnoresAccent(input.request);
  const lensMode = deps.accentLensMode ? deps.accentLensMode() : accentLensMode();
  const accentMode: AccentMode = !asksAccent ? 'none' : lensMode === 'audio' ? 'audio' : lensMode === 'on' ? 'lens' : 'not_judged';
  const run: Run = {
    id: randomUUID(),
    userId: input.userId,
    scopeOwner: input.scopeOwner,
    principal: input.principal,
    request: input.request,
    status: 'reading',
    title: null,
    accentLens: asksAccent,
    lensActive: accentMode === 'lens' || accentMode === 'audio',
    accentMode,
    accentNote: accentMode === 'lens' ? ACCENT_NOTE : accentMode === 'not_judged' ? ACCENT_OFF_NOTE : null,
    filtersApplied: [],
    total: 0,
    done: 0,
    result: null,
    error: null,
    startedAt: now,
    finishedAt: null,
    cancelled: false,
    finished: new Promise<void>((resolve) => { settle = resolve; }),
  };
  store.add(run);
  deps.logger.info('unknown_event', { phase: 'ta_agent_run_started', error_type: START_LOG[accentMode] });
  void execute(run, deps, limits).finally(() => settle());
  return { ok: true, run };
}

const START_LOG: Record<AccentMode, string> = { none: 'lens-off', lens: 'lens-on', not_judged: 'lens-asked-off', audio: 'lens-audio' };

/** The judge's view of one stored listening result (a failed one "could not be listened to", a missing one "not yet"). */
export function listeningOf(row: AccentScoreRow | undefined): ListeningResult {
  if (row?.status === 'ok' && typeof row.score === 'number' && Number.isFinite(row.score)) {
    return { kind: 'heard', third: accentThird(row.score), speechSeconds: row.speech_seconds };
  }
  if (row?.status === 'too_short') return { kind: 'not_available', why: 'too_short' };
  if (row?.status === 'unusable') return { kind: 'not_available', why: 'no_usable_recording' };
  if (row?.status === 'failed') return { kind: 'not_available', why: 'could_not_listen' };
  return { kind: 'not_available', why: 'not_listened' };
}

/** Stops further model calls; the run ends `failed` / `interrupted` and saves nothing. */
export function cancelRun(run: Run, now: number): void {
  // While saving, every candidate is already sorted: the save finishes (a half-saved run is worse than a whole one).
  if (!RUNNING.has(run.status) || run.status === 'saving') return;
  run.cancelled = true;
  run.status = 'failed';
  run.error = 'interrupted';
  run.finishedAt = now;
}

// ── Execute ───────────────────────────────────────────────────────────────────────────────────────────

async function execute(run: Run, deps: EngineDeps, limits: typeof TA_AGENT_LIMITS): Promise<void> {
  const check = () => {
    if (run.cancelled) throw new Stop('interrupted');
    if (deps.now() - run.startedAt > limits.runDeadlineMs) throw new Stop('deadline');
  };
  const created: string[] = [];
  try {
    // 1. Interpret.
    const jobs = await deps.readJobs(run.principal);
    check();
    let interpreted;
    try {
      interpreted = parseInterpretAnswer(await deps.callModel(
        buildInterpretPrompt(run.request, jobs, istDay(deps.now())),
        { system: INTERPRET_SYSTEM, kind: 'interpret' },
      ));
    } catch {
      check();
      throw new Stop('model_unavailable');
    }
    check();
    if (!interpreted) throw new Stop('model_unavailable');
    run.title = interpreted.title;
    if (run.accentLens && interpreted.ignoreAccent) {
      // The request asks to IGNORE accent: the run behaves as if accent was not asked (the model can only switch
      // the lens off, never on: requestAsksAccent alone decides that it was asked).
      run.accentLens = false;
      run.lensActive = false;
      run.accentMode = 'none';
      run.accentNote = null;
    }
    if (!interpreted.inScope) {
      finish(run, deps, emptyResult(NOT_IN_SCOPE_NOTE));
      return;
    }
    const clean = cleanAgentFilters(interpreted.filters, jobs, deps.now());
    run.filtersApplied = clean.applied;

    // 2. Read the TA-pending list with those filters (ta=pending forced), newest scored first, capped.
    const rows: PendingRow[] = [];
    let total = 0;
    const maxPages = Math.floor(2000 / limits.listPageSize);
    for (let page = 1; page <= maxPages; page += 1) {
      const q = pendingListQuery(clean, page, limits.listPageSize);
      if (!q) throw new Stop('internal');
      const got = await deps.readListPage(run.principal, q.filters, q.view);
      check();
      if (page === 1) total = got.total;
      rows.push(...got.rows);
      if (!got.has_more || got.rows.length === 0) break;
    }
    const seen = new Set<string>();
    const unique = rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
    unique.sort((a, b) => (b.scorecard_at ?? '').localeCompare(a.scorecard_at ?? ''));
    const picked = unique.slice(0, limits.maxCandidates);
    const overCap = Math.max(0, Math.max(total, unique.length) - picked.length);
    if (picked.length === 0) {
      finish(run, deps, { ...emptyResult(NONE_MATCH_NOTE), left_out: { ...emptyResult('').left_out, over_cap: overCap } });
      return;
    }
    run.total = picked.length;

    // 3. Read every call, then (audio mode) the listening results in one read, then judge every candidate.
    run.status = 'sorting';
    const audio = run.accentMode === 'audio';
    const system = judgeSystem(run.accentMode);
    const judged: ResultRow[] = [];
    let noTranscript = 0;
    let modelFailed = 0;
    let noAccentResult = 0;
    let stopCode: RunError | null = null;
    const stopNow = () => {
      if (stopCode) return true;
      if (run.cancelled) stopCode = 'interrupted';
      else if (deps.now() - run.startedAt > limits.runDeadlineMs) stopCode = 'deadline';
      return stopCode !== null;
    };
    const calls = new Map<string, CandidateCall>();
    await pool(picked, limits.parallel, stopNow, async (row) => {
      let read = false;
      try {
        const call = await deps.readCall(row.id);
        if (stopNow()) return;
        if (call && call.turns.some((t) => t.speaker === 'candidate' && t.text.trim() !== '')) {
          calls.set(row.id, call);
          read = true;
        } else {
          noTranscript += 1;
        }
      } catch {
        // A failed transcript read: the candidate cannot be judged.
        noTranscript += 1;
      } finally {
        if (!read && !stopCode) run.done += 1;
      }
    });
    if (stopNow()) throw new Stop(stopCode ?? 'internal');
    const toJudge = picked.filter((r) => calls.has(r.id));

    let listening: Map<string, AccentScoreRow> | null = null;
    if (audio && toJudge.length > 0) {
      try {
        if (!deps.readAccentScores) throw new Error('no_reader');
        listening = await deps.readAccentScores(toJudge.map((r) => r.id));
      } catch {
        listening = null;
        deps.logger.error('unknown_event', { phase: 'ta_agent_accent_read_failed' });
      }
      check();
    }
    const accentReadFailed = audio && toJudge.length > 0 && listening === null;
    const heard = (cid: string) => listeningOf(listening?.get(cid)).kind === 'heard';
    const accentLooked = audio ? toJudge.length : 0;
    const accentMissing = audio ? toJudge.filter((r) => !heard(r.id)).length : 0;
    // An accent-only request: nobody is judged without a listening result (they would only sink into Low). When the
    // read failed, everyone is judged on the rest, as the note says.
    const leaveOutUnheard = audio && interpreted.accentOnly && !accentReadFailed;

    await pool(toJudge, limits.parallel, stopNow, async (row) => {
      try {
        const call = calls.get(row.id)!;
        if (leaveOutUnheard && !heard(row.id)) {
          noAccentResult += 1;
          return;
        }
        const ai = aiRecommendationOf(row.latest_recommendation);
        let answer = null;
        try {
          answer = parseJudgeAnswer(await deps.callModel(buildJudgePrompt({
            request: run.request,
            criteria: interpreted.criteria,
            call,
            aiRecommendation: ai,
            aiScore: typeof row.latest_score === 'number' ? row.latest_score : null,
            ...(audio ? { listening: listeningOf(listening?.get(row.id)) } : {}),
          }), { system, kind: 'judge' }));
        } catch {
          answer = null;
        }
        if (stopNow()) return;
        if (!answer) {
          modelFailed += 1;
          return;
        }
        judged.push({
          candidate_id: row.id,
          name: typeof row.name === 'string' ? row.name : '',
          band: answer.band,
          reason: audio ? stripAccentFigures(answer.reason) : answer.reason,
          ai_recommendation: ai,
          overrode_ai: overrodeAi(answer.band, ai),
        });
      } catch {
        modelFailed += 1;
      } finally {
        calls.delete(row.id);
        if (!stopCode) run.done += 1;
      }
    });
    if (stopNow()) throw new Stop(stopCode ?? 'internal');
    if (modelFailed > 0 && judged.length === 0 && !deps.modelAvailable()) throw new Stop('model_unavailable');

    // 4. Save, only now that every candidate is sorted.
    run.status = 'saving';
    const order: Record<Band, number> = { high: 0, medium: 1, low: 2 };
    judged.sort((a, b) => order[a.band] - order[b.band]);
    const stamp = istStamp(deps.now());
    const buckets: RunResult['buckets'] = [];
    let bucketTitle = run.title ?? 'Request';
    for (const band of BANDS) {
      const ids = judged.filter((r) => r.band === band).map((r) => r.candidate_id);
      if (ids.length === 0) {
        buckets.push({ band, bucket_id: null, name: null, count: 0 });
        continue;
      }
      let saved: { id: string; name: string } | null = null;
      for (let counter = 1; counter <= 5 && !saved; counter += 1) {
        const name = bucketName(band, bucketTitle, stamp, counter);
        const answer = await deps.createBucket({ user: run.userId, name, colour: BAND_COLOUR[band], ids, scopeOwner: run.scopeOwner });
        if (answer.ok) saved = { id: answer.bucketId, name };
        else if (answer.code === 'bucket_limit') throw new Stop('bucket_limit');
        else if (answer.code === 'invalid_name' && bucketTitle !== 'Request') {
          // The model's title holds something the bucket name check refuses: fall back to a plain one, never lose the run.
          bucketTitle = 'Request';
          counter -= 1;
        } else if (answer.code !== 'name_taken') throw new Stop('internal');
      }
      if (!saved) throw new Stop('internal');
      created.push(saved.id);
      buckets.push({ band, bucket_id: saved.id, name: saved.name, count: ids.length });
    }
    if (audio) run.accentNote = accentReadFailed ? ACCENT_AUDIO_READ_FAILED_NOTE : accentAudioNote(accentMissing, accentLooked);
    if (audio) {
      deps.logger.info('unknown_event', {
        phase: 'ta_agent_accent_counts',
        error_type: `looked-${accentLooked}:missing-${accentMissing}:left-${noAccentResult}:rf-${accentReadFailed ? 1 : 0}`,
      });
    }
    finish(run, deps, {
      buckets,
      left_out: { no_transcript: noTranscript, model_failed: modelFailed, over_cap: overCap, no_accent_result: noAccentResult },
      overrode_ai: judged.filter((r) => r.overrode_ai).length,
      rows: judged,
      note: null,
    });
  } catch (err) {
    const code: RunError = err instanceof Stop ? err.code : 'internal';
    for (const bucketId of created) {
      try {
        await deps.archiveBucket({ user: run.userId, bucketId });
      } catch {
        deps.logger.error('unknown_event', { phase: 'ta_agent_archive_failed' });
      }
    }
    fail(run, deps, run.cancelled ? 'interrupted' : code, err instanceof Stop ? null : err);
  }
}

function emptyResult(note: string): RunResult {
  return {
    buckets: BANDS.map((band) => ({ band, bucket_id: null, name: null, count: 0 })),
    left_out: { no_transcript: 0, model_failed: 0, over_cap: 0, no_accent_result: 0 },
    overrode_ai: 0,
    rows: [],
    note,
  };
}

function finish(run: Run, deps: EngineDeps, result: RunResult): void {
  if (run.cancelled && result.buckets.every((b) => b.bucket_id === null)) {
    fail(run, deps, 'interrupted', null);
    return;
  }
  run.result = result;
  run.status = 'done';
  run.finishedAt = deps.now();
  const counts = result.buckets.map((b) => b.count).join('-');
  deps.logger.info('unknown_event', {
    phase: 'ta_agent_run_done',
    error_type: `bands-${counts}:nt-${result.left_out.no_transcript}:mf-${result.left_out.model_failed}:oc-${result.left_out.over_cap}:na-${result.left_out.no_accent_result}`,
  });
}

function fail(run: Run, deps: EngineDeps, code: RunError, err: unknown): void {
  run.status = 'failed';
  run.error = code;
  run.result = null;
  run.finishedAt = run.finishedAt ?? deps.now();
  deps.logger.error('unknown_event', {
    phase: `ta_agent_run_failed_${code}`,
    ...(err instanceof Error ? { error_type: err.name.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'Error' } : {}),
  });
}
