/**
 * The read behind `GET /api/interview-rounds`: the R1 queue, one server page at a time.
 *
 * WHO SEES WHAT. The rule of the R1 video and the review page (`recording/access.ts`): every
 * staff role, every candidate (M056). A role limited to its own candidates (none today) is held by a
 * filter on the join, not by a check on the rows that came back, so a page and its total only ever count
 * what this person may see.
 *
 * THE VIEWS, since 0171: a person's review mark (`r1_review_marks`, routes/review-marks.ts) decides
 * To review and Reviewed. The web calls them "Not reviewed" and "Reviewed".
 *
 *   in-progress  status is invited or in_progress and the link has not lapsed.
 *   reviewed     a finished round somebody marked reviewed.
 *   to-review    a finished round nobody has marked.
 *   all          every round.
 *
 * The mark is read through PostgREST's embedding of the round key (`r1_review_marks!inner` for
 * Reviewed, a left embed filtered `is null` for To review). If that read fails for any reason, the page
 * is read again the way it was before 0171 (below), without `counts` or any row's `review_mark`, so the
 * web keeps its older words: a mark can never take the queue down. That fallback is logged once per
 * request (`r1_queue_marks_unavailable`). A mark made before a retake is cleared when HR grants the
 * retake or reissues the link (routes/r1.ts); the list relies on that clear.
 *
 * `counts` holds each view's size for this person: the page's own count for the view shown, and three HEAD
 * counts for the others. A search answers `counts: null` and reads no count, so typing costs no extra read.
 * Reads per list request: the page, three counts, then the rows' attempts, recordings, sessions, consent
 * cutoffs and results (before 0171: the same without the three counts).
 *
 * BEFORE 0171 (the fallback), from `status`, `status_write` and the link's expiry, when R1 had no
 * human-feedback record, "Reviewed" meant a status outcome had settled:
 *
 *   in-progress  status is invited or in_progress and the link has not lapsed. A retake re-opens a round,
 *                so one can carry an older result here.
 *   reviewed     a finished round whose R1 status (status_write, 0156) is advanced (R1 Selected),
 *                rejected (R1 Rejected) or pending_reject_cancelled (HR overrode the rejection). The R1
 *                status lives on the round; it is never the candidate's screening status.
 *   to-review    every other finished round, with any other status_write or none yet (scoring has not
 *                finished).
 *   all          every round, including one that ended with nothing counted.
 *
 * FINISHED means completed, or expired or cancelled with a counted attempt. A retake re-opens a round and
 * keeps its result, so that is one whose retake lapsed or was cancelled: the interview stands. Expired or
 * cancelled with nothing counted never produced a result: nobody got through an interview, and there is
 * nothing to review.
 *
 * EXPIRED is what the candidate routes read (`effectiveRoundStatus`): the status, or an invited or
 * in_progress round past `expires_at`. The stored status cannot be left to say it. Only
 * `r1_sweep_expired_rounds` writes `expired`, no job calls it yet, and it leaves a lapsed in_progress
 * round as it is. An interview that outlasts its link reads the same way until its attempt settles
 * (the worker's residency cap is 36 minutes): out of In progress, and in All, where its row still says
 * it is running.
 *
 * So while auto-status is off (`flag_off`, `hold_flag`, `human_review`) a finished round stays in To
 * review until the feedback record exists. Lingering there is the safe direction: a round wrongly
 * called Reviewed is an interview nobody opens.
 *
 * WHAT IS WITHHELD. While an appeal blocks decision use the row carries no result, as the rounds list
 * and the review page do. To review and Reviewed are decision queues, and which one a round sat in would
 * give the verdict away (`status_write` is withheld for the same reason), so such a round is left out of
 * both and stays in All and In progress.
 *
 * WHAT NEVER LEAVES. Every read names its columns and every field below is projected: no digest, key,
 * URL, room name or contact detail. A recording is the summary staff already read in the rounds list.
 *
 * STAFF DRY RUNS (`consent_locale`, 0120) promise no decision use, so they are hidden unless asked for.
 * The candidate's R1 tab still lists them.
 *
 * THE SEARCH is a candidate's name, and a name does not go in a URL: not this route's, which a browser and
 * anything logging requests can keep, and not PostgREST's, where a filter is part of the query string and
 * the response echoes it (`id-batches.ts`). So the text comes in the body of a POST
 * (`POST /api/interview-rounds/search`), the GET refuses a `q`, and no filter carries it: the view is read
 * through the same SQL filters, in page order, and the name is matched here. Who sees what and what each
 * view holds stay in SQL, so a search can only ever find what the same person could page to.
 *
 * ORDER. By the date the link was sent, then by id, so a page boundary is stable. `interview_rounds`
 * stores no finish time. The link lasts 72 hours, so sent order is close to finished order, and it does
 * not move when a round is touched, which `updated_at` would.
 *
 * SCALE. One counted `.range()` page of rounds, filtered in SQL through the `candidates!inner` join (the
 * idiom of `phone-runtime/read.ts`). Everything else is read for that page only: at most five id-batched
 * reads (the fifth: each round's deciding assessment, for the result it shows), however long the list grows, with no read per round. A failed read fails the page, because a
 * row with no attempts would say "no recording" about something that exists. A search is the exception:
 * it reads every round of its view, one read per 1000, because its match cannot be a filter. It fails
 * rather than miss a name past `SEARCH_MAX_PAGES`.
 *
 * THE SEARCH IN SQL (M045 S13, migration 0185, `R1_QUEUE_SEARCH_MODE=sql`, default off). One call of
 * `r1_queue_search` applies the same view, who-sees-what and dry-run rules in SQL and returns, in page
 * order, the rounds whose candidate name contains the search under a case fold that matches at least
 * everything `toLowerCase().includes` matches: a superset for characters whose case mapping exists in
 * Unicode 15.1 (Postgres 17's case tables); newer case pairs (Unicode 16.0, e.g. U+A7CB) are matched
 * by the scan only (see the migration's FOLD). The exact match below is then applied to that list
 * here, so the SQL search never finds more than the scan; the list is paged
 * here and only the page's rows are read, by id, through the same filters as a page. The name goes in
 * the body of the call, never a URL. A failed call is logged (`db_error`, `r1_queue_search_rpc`) and
 * the search is read the old way. More than `SEARCH_MAX_ROUNDS` candidates fails the search, as the
 * scan fails past its bound. Reads per search: the call and the page's rows (then the same id-batched
 * reads as a page), instead of one read per 1,000 rounds of the view.
 */

import { chunkIds, mapChunks, readAllPages, type PageResult } from '../id-batches.js';
import type { R1DbClient } from '../../services/r1-assessment.js';
import { type R1StaffActor, seesEveryCandidate } from './recording/access.js';
import { withdrawalCutoffs } from './recording/erase.js';
import { RECORDINGS_TABLE, type R1RecordingRow } from './recording/service.js';
import { ATTEMPT_SESSION_COLUMNS, SUMMARY_COLUMNS, listedAttempt, type R1ListedAttempt } from './recording/summary.js';
import { STAFF_LOCALE } from './review.js';
import { r1VerdictAlwaysActsEnabled } from './config.js';
import { R1_SHOWN_VERDICT_COLUMNS, r1ShownVerdictOfSelect, type R1ShownVerdict } from './verdict.js';
import { R1_REVIEW_MARKS, logReviewMarksUnavailable, markOf, type ReviewMark } from '../review-marks.js';
import { r1QueueSearchMode } from '../read-paths-config.js';
import { createLogger } from '../logger.js';
import { readRoundBots, type RoundBot } from './structured/resolve.js';

const queueLogger = createLogger('r1-queue');

export const R1_QUEUE_VIEWS = ['to-review', 'in-progress', 'reviewed', 'all'] as const;
export type R1QueueView = (typeof R1_QUEUE_VIEWS)[number];

export const R1_QUEUE_SORTS = ['oldest', 'newest'] as const;
export type R1QueueSort = (typeof R1_QUEUE_SORTS)[number];

export const R1_QUEUE_PAGE_SIZE = 25;
export const R1_QUEUE_MAX_PAGE_SIZE = 50;
export const R1_QUEUE_MAX_SEARCH = 100;

/** A runaway bound on one id batch. A round has at most three starts, so one page always ends it. */
const MAX_PAGES = 2;

/** A search reads its whole view, up to here: 50,000 rounds. */
const SEARCH_MAX_PAGES = 50;

/** The SQL search (0185) answers at most this many candidates, the scan's bound, or fails. */
export const SEARCH_MAX_ROUNDS = SEARCH_MAX_PAGES * 1000;

/** The R1 statuses that settle a round: R1 Selected, R1 Rejected, or HR overrode the rejection (0122, 0156). */
const SETTLED_WRITES = ['advanced', 'rejected', 'pending_reject_cancelled'] as const;
const SETTLED_LIST = SETTLED_WRITES.join(',');

/** The statuses a round has while its link can still be used. */
const OPEN_STATUSES = ['invited', 'in_progress'] as const;
const OPEN_LIST = OPEN_STATUSES.join(',');

/** `not.in` on a NULL is NULL, so the unwritten round needs its own branch. */
const UNSETTLED = `or(status_write.is.null,status_write.not.in.(${SETTLED_LIST}))`;

/** A round that is over because its time ran out, stored as such or not: `effectiveRoundStatus` in SQL. */
const expiredBranches = (nowIso: string): string =>
  `status.eq.expired,and(status.in.(${OPEN_LIST}),expires_at.lte.${nowIso})`;

/** A round that ended short of completing, which is finished only with a counted attempt behind it. */
const endedShort = (nowIso: string): string => `or(status.eq.cancelled,${expiredBranches(nowIso)})`;

const toReviewFilter = (nowIso: string): string =>
  `and(status.eq.completed,${UNSETTLED}),and(attempts_counted.gt.0,${UNSETTLED},${endedShort(nowIso)})`;

const reviewedFilter = (nowIso: string): string =>
  `status.eq.completed,and(attempts_counted.gt.0,${endedShort(nowIso)})`;

/** A finished round, whoever settled it: the same branches as the old Reviewed, without the status. */
const finishedFilter = reviewedFilter;

const MARK_COLUMNS = 'reviewed_at,reviewed_by,attempt_session_id';

// `r1_bot_id` (0233, structured Lexy bots): a row of a round tied to or run on a bot carries its name
// (`bot_name`), read for the page's rows only when one has a bot (`readRoundBots`). It never leaves.
const ROUND_COLUMNS =
  'id,candidate_id,status,expires_at,attempts_allowed,attempts_counted,recommendation,overall,status_write,'
  + 'pending_reject_until,consent_locale,created_at,channel,assessment_id,r1_bot_id';
const CANDIDATE_EMBED = 'candidates!inner(name,decision_use_blocked_at)';
const ATTEMPT_COLUMNS = 'session_id,round_id,attempt_number,counted,outcome,created_at';

type Row = Record<string, unknown>;

export interface R1QueueQuery {
  view: R1QueueView;
  sort: R1QueueSort;
  page: number;
  pageSize: number;
  /** The search as typed, trimmed. Empty is no search. */
  search: string;
  includeDryRuns: boolean;
}

export interface R1QueueRound {
  id: string;
  candidate_id: string;
  candidate_name: string | null;
  status: string;
  expires_at: string | null;
  attempts_allowed: number;
  attempts_counted: number;
  recommendation: string | null;
  overall: number | null;
  status_write: string | null;
  pending_reject_until: string | null;
  scores_withheld: boolean;
  is_staff_dry_run: boolean;
  created_at: string;
  attempts: R1ListedAttempt[];
  /** How the candidate joins (0142, M034): our browser link or Google Meet. Not a verdict, so never withheld. */
  channel: 'browser' | 'meet';
  /**
   * What the round's result reads as (`readR1RoundResults`): its deciding assessment's shown verdict,
   * null with no assessment or while withheld.
   */
  result: R1ShownVerdict | null;
  /** 0171: who marked the round reviewed and when, or null. Absent on the fallback read. */
  review_mark?: ReviewMark | null;
  /** Structured Lexy bots (slice S6): the name of the bot the round is tied to or run on. Absent on a role-play round. */
  bot_name?: string;
}

/**
 * The shown verdict (lib/r1/verdict.ts `r1ShownVerdict`) of each round's deciding assessment, keyed by
 * round id: one id-batched read of `assessments` by `interview_rounds.assessment_id`, selecting only the
 * columns and the closed `raw.r1` fields by JSON path (never `raw`, a quote or a rationale). A round
 * written before the owner's rule (its recommendation NULL because a check failed) reads its stored
 * verdict BY DISPLAY ONLY. Null when the read failed.
 */
export async function readR1RoundResults(
  db: R1DbClient,
  rounds: ReadonlyArray<{ readonly id?: unknown; readonly assessment_id?: unknown }>,
): Promise<Map<string, R1ShownVerdict> | null> {
  const byAssessment = new Map<string, string[]>();
  for (const round of rounds) {
    if (typeof round.assessment_id !== 'string' || round.assessment_id === '') continue;
    const list = byAssessment.get(round.assessment_id) ?? [];
    list.push(String(round.id));
    byAssessment.set(round.assessment_id, list);
  }
  const results = new Map<string, R1ShownVerdict>();
  if (byAssessment.size === 0) return results;
  const reads = await mapChunks(
    chunkIds([...byAssessment.keys()]),
    (chunk) => readAllPages<Row>((from, to) => db.from('assessments').select(R1_SHOWN_VERDICT_COLUMNS).in('id', chunk)
      .order('id', { ascending: true }).range(from, to) as unknown as PageResult, MAX_PAGES),
    { stopWhen: (result) => !result.ok },
  );
  const alwaysActs = r1VerdictAlwaysActsEnabled();
  for (const read of reads) {
    if (!read?.ok) return null;
    for (const row of read.rows) {
      const shown = r1ShownVerdictOfSelect(row, alwaysActs);
      for (const roundId of byAssessment.get(String(row.id)) ?? []) results.set(roundId, shown);
    }
  }
  return results;
}

export interface R1QueueBody {
  view: R1QueueView;
  sort: R1QueueSort;
  page: number;
  page_size: number;
  total: number;
  rounds: R1QueueRound[];
  /**
   * 0171: each view's size for this person. Null on a search (no count per keystroke); absent on the
   * fallback read, the read before 0171.
   */
  counts?: Record<R1QueueView, number> | null;
}

export type R1QueueResult =
  | { kind: 'ok'; body: R1QueueBody }
  | { kind: 'forbidden' }
  | { kind: 'unavailable' };

const UNAVAILABLE: R1QueueResult = { kind: 'unavailable' };

const isRecord = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** `{bot_name}` for a row whose round has a bot with a name; nothing for a role-play row. */
function botNameOf(bot: RoundBot | undefined): { bot_name?: string } {
  return bot !== undefined && typeof bot.name === 'string' ? { bot_name: bot.name } : {};
}

function positiveInt(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === 'string' && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : null;
}

/**
 * The query string, and the search text from a POST's body, or null when any part of it is not one this
 * route takes. A `q` in the query string is refused, not ignored: a name would already be in the URL, and
 * the unfiltered page answered would read as what was found.
 */
export function parseR1QueueQuery(query: Record<string, unknown>, searchText: unknown = ''): R1QueueQuery | null {
  const view = query.view === undefined ? 'to-review' : query.view;
  if (!R1_QUEUE_VIEWS.includes(view as R1QueueView)) return null;
  // "To review, oldest first": whoever has waited longest. Every other view reads newest first.
  const sort = query.sort === undefined ? (view === 'to-review' ? 'oldest' : 'newest') : query.sort;
  if (!R1_QUEUE_SORTS.includes(sort as R1QueueSort)) return null;
  const page = positiveInt(query.page, 1);
  const pageSize = positiveInt(query.page_size, R1_QUEUE_PAGE_SIZE);
  if (page === null || pageSize === null || pageSize > R1_QUEUE_MAX_PAGE_SIZE) return null;
  if (query.q !== undefined) return null;
  if (typeof searchText !== 'string' || searchText.length > R1_QUEUE_MAX_SEARCH) return null;
  if (query.dry_runs !== undefined && query.dry_runs !== 'include') return null;
  return {
    view: view as R1QueueView,
    sort: sort as R1QueueSort,
    page,
    pageSize,
    search: searchText.trim(),
    includeDryRuns: query.dry_runs === 'include',
  };
}

/**
 * The embed that carries a round's mark into a read: inner for Reviewed (a round with no mark is gone),
 * a left embed elsewhere (null when unmarked). Empty on the fallback read.
 */
function markEmbed(view: R1QueueView, marks: boolean): string {
  if (!marks) return '';
  return view === 'reviewed' ? `,${R1_REVIEW_MARKS}!inner(${MARK_COLUMNS})` : `,${R1_REVIEW_MARKS}(${MARK_COLUMNS})`;
}

/**
 * The rounds this person may see in a view: a page of them, all of them, or only how many there are.
 * `marks`: the views follow review marks (0171); false is the read before 0171.
 */
function roundsRead(db: R1DbClient, actor: R1StaffActor, query: R1QueueQuery, nowMs: number, marks: boolean, view: R1QueueView = query.view) {
  const nowIso = new Date(nowMs).toISOString();
  const filtered = (columns: string, options?: { count: 'exact'; head?: boolean }) => {
    let read = db.from('interview_rounds').select(`${columns}${markEmbed(view, marks)}`, options);
    if (!seesEveryCandidate(actor)) read = read.eq('candidates.owner_id', actor.id);
    if (!query.includeDryRuns) read = read.neq('consent_locale', STAFF_LOCALE);
    if (view === 'in-progress') read = read.in('status', [...OPEN_STATUSES]).gt('expires_at', nowIso);
    if (marks) {
      if (view === 'to-review') read = read.or(finishedFilter(nowIso)).is(R1_REVIEW_MARKS, null);
      if (view === 'reviewed') read = read.or(finishedFilter(nowIso));
    } else {
      if (view === 'to-review') read = read.or(toReviewFilter(nowIso));
      if (view === 'reviewed') read = read.or(reviewedFilter(nowIso)).in('status_write', [...SETTLED_WRITES]);
    }
    if (view === 'to-review' || view === 'reviewed') read = read.is('candidates.decision_use_blocked_at', null);
    return read;
  };
  const inPageOrder = (options?: { count: 'exact' }) => filtered(`${ROUND_COLUMNS},${CANDIDATE_EMBED}`, options)
    .order('created_at', { ascending: query.sort === 'oldest' })
    .order('id', { ascending: true });
  return {
    count: () => filtered(`id,${CANDIDATE_EMBED}`, { count: 'exact', head: true }),
    page: (from: number, to: number) => inPageOrder({ count: 'exact' }).range(from, to),
    // Uncounted: a view of exactly 1000 rounds ends on a read past the end, which is refused when counted.
    scan: (from: number, to: number) => inPageOrder().range(from, to),
    // 0185: the rows of one page of a SQL search, by id, through the same filters and in page order.
    byIds: (ids: readonly string[]) => inPageOrder().in('id', [...ids]),
  };
}

interface RoundsWindow {
  rows: Row[];
  total: number;
  page: number;
}

function candidateNameOf(round: Row): string | null {
  return isRecord(round.candidates) ? text(round.candidates.name) : null;
}

/**
 * The page asked for out of what a search found, or its last page. Each round counts once: one sent while
 * a newest-first read is between pages moves the rows along, and brings the last of a page round again.
 */
async function searchRoundsWindow(reads: ReturnType<typeof roundsRead>, query: R1QueueQuery): Promise<RoundsWindow | null> {
  const scanned = await readAllPages<Row>(reads.scan, SEARCH_MAX_PAGES);
  if (!scanned.ok) return null;
  const found = [...new Map(scanned.rows.map((round) => [String(round.id), round])).values()]
    .filter((round) => nameMatches(candidateNameOf(round), query.search));
  const page = Math.min(query.page, Math.max(1, Math.ceil(found.length / query.pageSize)));
  const from = (page - 1) * query.pageSize;
  return { rows: found.slice(from, from + query.pageSize), total: found.length, page };
}

/**
 * What a search finds: the candidate's name contains the search, in any case (JavaScript's
 * `toLowerCase`, no accent folding). The ONE rule for both the scan and the SQL search (0185), whose
 * SQL only narrows the list to a superset of it (for Unicode 15.1 case pairs; see the header).
 */
export function nameMatches(name: string | null | undefined, search: string): boolean {
  return typeof name === 'string' && name.toLowerCase().includes(search.toLowerCase());
}

/** The SQL search's answer could not be had: the caller reads the search the old way. */
const SQL_SEARCH_FAILED = Symbol('sql_search_failed');

/**
 * 0185: the SQL search. One call returns the view's candidates for the search, in page order, each
 * with its name; the exact match is applied here and the page's rows read by id. Null when the search
 * cannot be answered without missing a name (more than `SEARCH_MAX_ROUNDS` candidates, or the page's
 * read failed), as the scan answers; `SQL_SEARCH_FAILED` when the call itself failed.
 */
async function sqlSearchRoundsWindow(
  db: R1DbClient,
  reads: ReturnType<typeof roundsRead>,
  actor: R1StaffActor,
  query: R1QueueQuery,
  nowMs: number,
  marks: boolean,
): Promise<RoundsWindow | null | typeof SQL_SEARCH_FAILED> {
  const everyone = seesEveryCandidate(actor);
  let answer: { data: unknown; error: unknown };
  try {
    answer = await db.rpc('r1_queue_search', {
      p_search: query.search,
      p_view: query.view,
      p_sort: query.sort,
      p_sees_all: everyone,
      p_owner_id: everyone ? null : actor.id,
      p_include_dry_runs: query.includeDryRuns,
      p_marks: marks,
      p_now: new Date(nowMs).toISOString(),
      p_limit: SEARCH_MAX_ROUNDS,
    });
  } catch {
    return SQL_SEARCH_FAILED;
  }
  const data = answer.data;
  if (answer.error || !isRecord(data) || !Array.isArray(data.rows) || typeof data.more !== 'boolean') return SQL_SEARCH_FAILED;
  if (data.more) return null;
  const found: string[] = [];
  const seen = new Set<string>();
  for (const entry of data.rows as unknown[]) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') return SQL_SEARCH_FAILED;
    const name = typeof entry[1] === 'string' ? entry[1] : null;
    if (seen.has(entry[0]) || !nameMatches(name, query.search)) continue;
    seen.add(entry[0]);
    found.push(entry[0]);
  }
  const page = Math.min(query.page, Math.max(1, Math.ceil(found.length / query.pageSize)));
  const from = (page - 1) * query.pageSize;
  const ids = found.slice(from, from + query.pageSize);
  if (ids.length === 0) return { rows: [], total: found.length, page };
  const read = await reads.byIds(ids);
  if (read.error || !Array.isArray(read.data)) return null;
  return { rows: read.data as Row[], total: found.length, page };
}

/** The search, in SQL when switched on (0185) and the call answers, otherwise the scan. */
async function searchWindow(
  db: R1DbClient,
  reads: ReturnType<typeof roundsRead>,
  actor: R1StaffActor,
  query: R1QueueQuery,
  nowMs: number,
  marks: boolean,
): Promise<RoundsWindow | null> {
  if (r1QueueSearchMode() === 'sql') {
    const answered = await sqlSearchRoundsWindow(db, reads, actor, query, nowMs, marks);
    if (answered !== SQL_SEARCH_FAILED) return answered;
    queueLogger.warn('db_error', { error_category: 'r1_queue_search_rpc', error_type: 'fallback_scan' });
  }
  return searchRoundsWindow(reads, query);
}

/**
 * The page asked for, or the last page when it runs past the end: a link kept while rounds left the
 * view is not an error. PostgREST refuses a counted read past the end outright (PGRST103, 416), so the
 * total then needs a read of its own. Null when a read failed.
 */
async function readRoundsWindow(db: R1DbClient, actor: R1StaffActor, query: R1QueueQuery, nowMs: number, marks: boolean): Promise<RoundsWindow | null> {
  const reads = roundsRead(db, actor, query, nowMs, marks);
  if (query.search !== '') return searchWindow(db, reads, actor, query, nowMs, marks);
  const readPage = (page: number) => {
    const from = (page - 1) * query.pageSize;
    return reads.page(from, from + query.pageSize - 1);
  };

  const answer = await readPage(query.page);
  const pastTheEnd = (answer.error as { code?: unknown } | null)?.code === 'PGRST103';
  if (answer.error && !pastTheEnd) return null;
  const rows = (Array.isArray(answer.data) ? answer.data : []) as Row[];
  if (!pastTheEnd && (rows.length > 0 || query.page === 1)) {
    return typeof answer.count === 'number' ? { rows, total: answer.count, page: query.page } : null;
  }

  let total: unknown = answer.count;
  if (typeof total !== 'number') {
    const counted = await reads.count();
    total = counted.error ? null : counted.count;
  }
  if (typeof total !== 'number') return null;
  if (total === 0) return { rows: [], total: 0, page: 1 };
  const last = Math.ceil(total / query.pageSize);
  const lastAnswer = await readPage(last);
  if (lastAnswer.error || typeof lastAnswer.count !== 'number') return null;
  return { rows: (Array.isArray(lastAnswer.data) ? lastAnswer.data : []) as Row[], total: lastAnswer.count, page: last };
}

/** Rows for these rounds, in id batches, each paged. Null when any read failed. */
async function readForRounds(
  roundIds: readonly string[],
  read: (chunk: string[]) => { range(from: number, to: number): PageResult },
): Promise<Row[] | null> {
  const results = await mapChunks(
    chunkIds(roundIds),
    (chunk) => readAllPages<Row>((from, to) => read(chunk).range(from, to), MAX_PAGES),
    { stopWhen: (result) => !result.ok },
  );
  const rows: Row[] = [];
  for (const result of results) {
    if (!result?.ok) return null;
    rows.push(...result.rows);
  }
  return rows;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** A round's embedded mark: one-to-one (an object or null), or, from an older PostgREST, a list of at most one. */
function embeddedMark(value: unknown): ReviewMark | null {
  const row = Array.isArray(value) ? value[0] : value;
  return isRecord(row) ? markOf(row) : null;
}

/** Each view's size for this person, the search left aside. Null when any count failed. */
/**
 * Each OTHER view's size for this person, three HEAD counts: the view on the page is counted by the page
 * read itself. Null when any count failed. Never read for a search (see `readQueue`).
 */
async function readOtherViewCounts(db: R1DbClient, actor: R1StaffActor, query: R1QueueQuery, nowMs: number): Promise<Partial<Record<R1QueueView, number>> | null> {
  const others = R1_QUEUE_VIEWS.filter((view) => view !== query.view);
  const answers = await Promise.all(others.map((view) => roundsRead(db, actor, query, nowMs, true, view).count()));
  const counts: Partial<Record<R1QueueView, number>> = {};
  for (const [index, view] of others.entries()) {
    const answer = answers[index] as { error?: unknown; count?: unknown };
    if (answer.error || typeof answer.count !== 'number') return null;
    counts[view] = answer.count;
  }
  return counts;
}

/**
 * Never rejects: Express 4 does not catch a rejection from an async route handler. The views follow
 * review marks; if that read fails, the page is read the way it was before 0171 (see the file header).
 */
export async function readR1Queue(
  db: R1DbClient,
  actor: R1StaffActor,
  query: R1QueueQuery,
  nowMs: number = Date.now(),
): Promise<R1QueueResult> {
  if (!actor.active) return { kind: 'forbidden' };
  const withMarks = await readQueue(db, actor, query, nowMs, true);
  if (withMarks.kind !== 'marks_failed') return withMarks;
  // Only a failed read that carries the marks (the page of rounds, or a count) falls back.
  logReviewMarksUnavailable('r1_queue_marks_unavailable');
  const fallback = await readQueue(db, actor, query, nowMs, false);
  return fallback.kind === 'marks_failed' ? UNAVAILABLE : fallback;
}

/**
 * One read of the queue. With marks: the page of rounds (the marks embedded) and, for a list but never a
 * search, three HEAD counts of the other views; a search answers `counts: null` (no count per keystroke).
 * `marks_failed` is a failure of one of those reads only: any other read that fails answers unavailable,
 * and is not read again the old way.
 */
async function readQueue(
  db: R1DbClient,
  actor: R1StaffActor,
  query: R1QueueQuery,
  nowMs: number,
  marks: boolean,
): Promise<R1QueueResult | { kind: 'marks_failed' }> {
  try {
    const searching = query.search !== '';
    const [window, otherCounts] = await Promise.all([
      readRoundsWindow(db, actor, query, nowMs, marks).catch(() => null),
      marks && !searching ? readOtherViewCounts(db, actor, query, nowMs).catch(() => null) : Promise.resolve(null),
    ]);
    if (window === null || (marks && !searching && otherCounts === null)) return marks ? { kind: 'marks_failed' } : UNAVAILABLE;
    const counts: Record<R1QueueView, number> | null = marks && !searching
      ? ({ ...otherCounts, [query.view]: window.total } as Record<R1QueueView, number>)
      : null;
    const roundIds = window.rows.map((round) => String(round.id));

    // The result each row shows needs only the page's rows, so it is read with the rest (M045 S13: one
    // round trip less per page). Withheld rounds are not asked for.
    const shownResultsPromise = readR1RoundResults(db, window.rows.filter((round) => {
      const candidate = isRecord(round.candidates) ? round.candidates : null;
      return candidate !== null && (candidate.decision_use_blocked_at === null || candidate.decision_use_blocked_at === undefined);
    }));
    shownResultsPromise.catch(() => {});
    const [attemptRows, recordingRows, sessionRows, cutoffs] = roundIds.length === 0
      ? [[], [], [], new Map<string, number>()]
      : await Promise.all([
          readForRounds(roundIds, (chunk) => db.from('interview_round_attempts').select(ATTEMPT_COLUMNS).in('round_id', chunk)
            .order('attempt_number', { ascending: true }).order('created_at', { ascending: true }).order('session_id', { ascending: true })),
          readForRounds(roundIds, (chunk) => db.from(RECORDINGS_TABLE).select(SUMMARY_COLUMNS).in('round_id', chunk)
            .order('session_id', { ascending: true })),
          readForRounds(roundIds, (chunk) => db.from('call_sessions').select(ATTEMPT_SESSION_COLUMNS).in('interview_round_id', chunk)
            .order('id', { ascending: true })),
          withdrawalCutoffs(db, roundIds),
        ]);
    if (attemptRows === null || recordingRows === null || sessionRows === null) return UNAVAILABLE;
    const shownResults = await shownResultsPromise;
    if (shownResults === null) return UNAVAILABLE;
    // No read at all unless a row of the page has a bot. A failed read never fails the page: the rows
    // come back without `bot_name` and one closed line is logged.
    const botsRead = await readRoundBots(db as never, window.rows);
    if (!botsRead.ok) queueLogger.warn('db_error', { error_category: 'r1_queue_bot_names_unreadable' });
    const bots = botsRead.ok ? botsRead : { byRound: new Map<string, RoundBot>() };

    const sessions = new Map(sessionRows.map((row) => [String(row.id), row]));
    const recordings = new Map((recordingRows as unknown as R1RecordingRow[]).map((row) => [row.session_id, row]));
    const attemptsByRound = new Map<string, R1ListedAttempt[]>();
    for (const row of attemptRows) {
      const sessionId = String(row.session_id);
      const roundId = String(row.round_id);
      push(attemptsByRound, roundId, listedAttempt(row, sessions.get(sessionId), recordings.get(sessionId) ?? null, cutoffs.get(roundId), nowMs));
    }

    const rounds = window.rows.map((round): R1QueueRound => {
      const candidate = isRecord(round.candidates) ? round.candidates : null;
      // A join that came back without its candidate cannot prove the result may be shown.
      const withheld = candidate === null || (candidate.decision_use_blocked_at !== null && candidate.decision_use_blocked_at !== undefined);
      return {
        id: String(round.id),
        candidate_id: String(round.candidate_id),
        candidate_name: text(candidate?.name),
        status: String(round.status),
        expires_at: text(round.expires_at),
        attempts_allowed: Number(round.attempts_allowed),
        attempts_counted: Number(round.attempts_counted),
        recommendation: withheld ? null : text(round.recommendation),
        overall: withheld ? null : num(round.overall),
        status_write: withheld ? null : text(round.status_write),
        pending_reject_until: withheld ? null : text(round.pending_reject_until),
        scores_withheld: withheld,
        is_staff_dry_run: round.consent_locale === STAFF_LOCALE,
        created_at: String(round.created_at),
        attempts: attemptsByRound.get(String(round.id)) ?? [],
        // Only the two closed words leave: anything else, absent included, is our browser link.
        channel: round.channel === 'meet' ? 'meet' : 'browser',
        result: withheld ? null : shownResults.get(String(round.id)) ?? null,
        ...(marks ? { review_mark: embeddedMark(round[R1_REVIEW_MARKS]) } : {}),
        ...botNameOf(bots.byRound.get(String(round.id))),
      };
    });

    return {
      kind: 'ok',
      body: {
        view: query.view, sort: query.sort, page: window.page, page_size: query.pageSize, total: window.total, rounds,
        // Marks: the counts on a list, null on a search. The fallback leaves the field out.
        ...(marks ? { counts } : {}),
      },
    };
  } catch {
    return UNAVAILABLE;
  }
}
