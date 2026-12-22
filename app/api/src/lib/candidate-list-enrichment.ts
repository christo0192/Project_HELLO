/**
 * candidate-list-enrichment.ts — the derived facts of the Candidates list, in one
 * place (M045 S9).
 *
 * Moved out of `GET /api/candidates` (routes/candidates.ts) WITHOUT changing a
 * byte of that route's answer, so that the list read model's refresher
 * (lib/candidate-facts/) derives every stored fact with the SAME reads and the
 * SAME reductions the legacy list uses: the latest phone assessment (R1 rounds
 * excluded), the newest Ashby link's resume review, intake type and job mapping,
 * and the row builder that suppresses a decision-blocked candidate's
 * recommendation and adds the phone progress and review state. The route keeps
 * only its orchestration (which reads run in parallel, and how a failed read
 * degrades); the refresher has its own orchestration that FAILS instead of
 * degrading, because a stored fact must never be a degraded one.
 *
 * candidates-list-legacy-snapshot.test.ts pins the route's answer byte for byte
 * against snapshots recorded before the move; candidate-facts-parity.test.ts
 * pins the refresher's stored facts to this module's output field by field.
 *
 * Everything from `Recommendation` down to `jobMappingByCandidate` was moved
 * verbatim, with two changes only: declarations gained `export`, and
 * `withoutR1Assessments` takes an optional R1 session loader (the route keeps
 * the default, the whole R1 session set; the refresher passes one scoped to the
 * sessions in hand). The link and mapping reads and the row builder below it
 * are the route's code, lifted into functions without changing a query.
 */
import { supabase } from './supabase.js';
import { createLogger } from './logger.js';
import { chunkIds, mapChunks, POSTGREST_MAX_ROWS, readAllPages } from './id-batches.js';
import { redactCandidatePhone } from './candidate-phone.js';
import { phoneProgressFields, type PhoneProgress } from './candidate-phone-progress.js';
import { phoneReviewState, type ReviewMark } from './review-marks.js';
import { projectIntakeType } from '../integrations/ashby/candidate-workflow.js';
import type { AshbyScreeningIntakeType } from '../integrations/ashby/orchestration.js';
import { loadAssessmentRubrics, type CandidateRubric, type RubricRpcClient } from './candidate-rubric.js';
import { loadCandidateTaDecisions, taDecisionFields, type TaDecision, type TaDecisionRpcClient } from './candidate-ta-decision.js';
import { loadAshbyPositions, type AshbyPositionRpcClient } from './candidate-ashby-position.js';
import { loadLeadLanes, type LeadLane, type LeadLaneRpcClient } from './candidate-lead-lane.js';
import { loadListTaPriorities, type ListTaPriority, type TaPriorityRpcClient } from './ta-priority/rpc.js';
import { candidateGroupOf, type AshbyPosition, type CandidateGroup } from './candidate-facts/candidate-group.js';
import { candidateStatusKeyOf } from './candidate-facts/status-key.js';

/** The same logger name the route uses, so every log line it wrote is unchanged. */
const candidateLogger = createLogger('candidates');

export type Recommendation = 'advance' | 'hold' | 'reject';
export const RECOMMENDATIONS: readonly Recommendation[] = ['advance', 'hold', 'reject'];

export interface LatestAssessment {
  overall_score: number | null;
  recommendation: Recommendation | null;
  /** The phone screening this scorecard is about: the one the list's review state follows (0171). */
  session_id: string | null;
  /** The assessment row itself: the one the rubric filter (0183) reads the ratings of. */
  assessment_id: string | null; // rubric filter (0183)
  /** When the assessment was written: the row's `scorecard_at` (0207) when its recommendation is shown. */
  created_at: string | null;
}

/**
 * R1 (PR-5, migration 0122 M3): an R1 interview round's assessment is NOT a candidate's phone
 * "latest assessment", so the list and summary reductions drop assessments whose session
 * carries `interview_round_id`. The R1 session ids are read in bounded pages (R1 sessions are
 * few: a handful a day at most), which replaces a per-chunk join.
 *
 * FAIL CLOSED, on purpose, and never by throwing. A lookup that errors, THROWS (a rejected
 * promise, a client fault), or cannot be completed answers `null`, and both routes then
 * answer 503 `service_unavailable` rather than reduce an unfiltered set. Failing OPEN
 * (treating "unknown" as "no R1 sessions") would present an R1 sales role-play recommendation
 * as the candidate's latest PHONE assessment, on the very list and aggregate a recruiter acts
 * on (an R1 `reject` can feed a decision): a silent wrong answer. Failing closed costs
 * availability only while this one indexed read is failing, which is when the candidates
 * read beside it is failing too, so it adds no new outage class. The failure is logged with
 * a fixed category and an enumerated type only: never the driver message, a row or an id.
 * Express 4 does not catch a rejection from an async handler, so every failure mode of the
 * lookup is converted to `null` here instead of escaping as an unhandled rejection (which
 * would also leave the request hanging).
 */
const R1_SESSION_PAGE_SIZE = 1000;
const R1_SESSION_MAX_PAGES = 50;
export interface LatestAssessmentRow {
  id?: string; // rubric filter (0183)
  candidate_id: string;
  session_id?: string | null;
  overall_score: number | string | null;
  recommendation: string | null;
  created_at: string;
}

type R1LookupFailure = 'query_failed' | 'lookup_threw' | 'page_bound_exceeded';

function logR1LookupFailure(errorType: R1LookupFailure): void {
  candidateLogger.error('db_error', {
    error_category: 'r1_session_exclusion_lookup',
    error_type: errorType,
  });
}

export async function loadR1SessionIds(): Promise<Set<string> | null> {
  try {
    const ids = new Set<string>();
    for (let page = 0; page < R1_SESSION_MAX_PAGES; page += 1) {
      const from = page * R1_SESSION_PAGE_SIZE;
      const { data, error } = await supabase
        .from('call_sessions')
        .select('id')
        .not('interview_round_id', 'is', null)
        .order('id', { ascending: true })
        .range(from, from + R1_SESSION_PAGE_SIZE - 1);
      // PostgREST answers `data: null` only together with an error, so the error is the one
      // failure signal; an absent list is an empty page.
      if (error) {
        logR1LookupFailure('query_failed');
        return null;
      }
      const rows = (Array.isArray(data) ? data : []) as Array<{ id: string }>;
      for (const row of rows) ids.add(row.id);
      if (rows.length < R1_SESSION_PAGE_SIZE) return ids;
    }
    // More R1 sessions than the bound: the set is incomplete, so it cannot be trusted.
    logR1LookupFailure('page_bound_exceeded');
    return null;
  } catch {
    // Deliberately not logging the thrown value: it can carry a driver message or a URL.
    logR1LookupFailure('lookup_threw');
    return null;
  }
}

/** The phone assessments only, or `null` when the R1 session lookup could not be completed. */
export async function withoutR1Assessments(
  rows: LatestAssessmentRow[] | null,
  loadR1: (rows: readonly LatestAssessmentRow[]) => Promise<Set<string> | null> = () => loadR1SessionIds(),
): Promise<{ rows: LatestAssessmentRow[] | null } | null> {
  if (!rows || rows.length === 0) return { rows };
  const r1Sessions = await loadR1(rows);
  if (r1Sessions === null) return null;
  if (r1Sessions.size === 0) return { rows };
  return { rows: rows.filter((row) => !row.session_id || !r1Sessions.has(row.session_id)) };
}


/**
 * Hard ceiling on assessment pages per batch of ID_BATCH_SIZE candidates:
 * 10 pages of POSTGREST_MAX_ROWS is 10,000 assessment rows, a hundred per
 * candidate. Revisions, rescores and R1 practice rounds add rows, so a batch
 * may pass one page; it may not pass this.
 */
const ASSESSMENT_MAX_PAGES = 10;


/** `query_failed` covers an error answer and a thrown client fault alike: readAllPages turns a throw into an error. */
type AssessmentReadFailure = 'query_failed' | 'page_bound';


function logAssessmentReadFailure(errorType: AssessmentReadFailure): void {
  candidateLogger.error('db_error', {
    error_category: 'candidate_assessments_read',
    error_type: errorType,
  });
}

/**
 * Every assessment row for these candidates, newest first per candidate, read
 * in batches of ID_BATCH_SIZE ids (lib/id-batches.ts says why).
 *
 * Each batch is paged past PostgREST's row cap (`created_at` DESC, `id`
 * breaking ties), so a batch with many revisions or R1 rounds is read in
 * full rather than truncated or refused.
 *
 * FAIL CLOSED, like the R1 lookup above. `null` when any batch errors, throws
 * or passes ASSESSMENT_MAX_PAGES, and both routes then answer 503. Never "no
 * assessments": before M026 one oversized read failed above about 390
 * candidates, the error was dropped, and the list and the dashboard showed
 * every candidate as never assessed, with HTTP 200. The first failure stops
 * new batches, so the 503 does not wait for every other batch to fail too.
 *
 * Each candidate's rows all come back in ONE batch, newest first, so
 * concatenating the batches keeps `latestAssessmentByCandidate`'s "first seen
 * is latest" rule true.
 */
export async function loadAssessmentRows(candidateIds: readonly string[]): Promise<LatestAssessmentRow[] | null> {
  if (candidateIds.length === 0) return [];
  try {
    const batches = await mapChunks(
      chunkIds(candidateIds),
      async (chunk): Promise<LatestAssessmentRow[] | AssessmentReadFailure> => {
        // `readAllPages` reads an absent list as an empty page: PostgREST
        // answers `data: null` only together with an error, which is the one
        // failure signal (as in the R1 lookup above).
        const read = await readAllPages<LatestAssessmentRow>((from, to) => supabase
          .from('assessments')
          .select('id, candidate_id, session_id, overall_score, recommendation, created_at') // rubric filter (0183)
          .in('candidate_id', chunk)
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to), ASSESSMENT_MAX_PAGES);
        if (read.ok) return read.rows;
        return read.error instanceof Error && read.error.message === 'page_bound_exceeded' ? 'page_bound' : 'query_failed';
      },
      { stopWhen: (b) => typeof b === 'string' },
    );
    const failure = batches.find((b): b is AssessmentReadFailure => typeof b === 'string');
    if (failure) {
      logAssessmentReadFailure(failure);
      return null;
    }
    return (batches as LatestAssessmentRow[][]).flat();
  } catch {
    // Unreachable today (readAllPages never rejects); kept so a future change
    // cannot turn a throw into a hung request. The thrown value is never logged:
    // it can carry a driver message or a URL.
    logAssessmentReadFailure('query_failed');
    return null;
  }
}

/**
 * Reduce an assessments result set (ordered created_at DESC per candidate) to
 * the latest assessment per candidate. Single pass, no N+1 — the caller reads
 * the candidate set's assessments in id batches (`loadAssessmentRows`).
 */
export function latestAssessmentByCandidate(
  rows: Array<{
    id?: string; // rubric filter (0183)
    candidate_id: string;
    session_id?: string | null;
    overall_score: number | string | null;
    recommendation: string | null;
    created_at: string;
  }> | null,
): Map<string, LatestAssessment> {
  const map = new Map<string, LatestAssessment>();
  for (const row of rows ?? []) {
    if (map.has(row.candidate_id)) continue; // first seen = latest (DESC order)
    const score =
      row.overall_score == null || Number.isNaN(Number(row.overall_score))
        ? null
        : Number(row.overall_score);
    const rec = RECOMMENDATIONS.includes(row.recommendation as Recommendation)
      ? (row.recommendation as Recommendation)
      : null;
    map.set(row.candidate_id, {
      overall_score: score,
      recommendation: rec,
      session_id: typeof row.session_id === 'string' && row.session_id !== '' ? row.session_id : null,
      assessment_id: typeof row.id === 'string' && row.id !== '' ? row.id : null, // rubric filter (0183)
      created_at: typeof row.created_at === 'string' && row.created_at !== '' ? row.created_at : null, // 0207
    });
  }
  return map;
}

/**
 * Rubric filter (0183): the ratings of each candidate's LATEST phone assessment (the one the row's
 * recommendation comes from), keyed by candidate id; null when the read failed (lib/candidate-rubric).
 * Moved here from routes/candidates.ts with the rest of the list enrichment (M045 S9), unchanged.
 */
export async function loadListRubrics(
  latest: ReadonlyMap<string, LatestAssessment>,
  rows: ReadonlyArray<{ id: string; decision_use_blocked_at: string | null }>,
): Promise<Map<string, CandidateRubric> | null> {
  // A candidate under a decision-use block shows no rubric, so its ratings are not even read.
  const blocked = new Set(rows.filter((row) => row.decision_use_blocked_at != null).map((row) => row.id));
  const ids = [...latest.entries()]
    .filter(([candidateId]) => !blocked.has(candidateId))
    .map(([, la]) => la.assessment_id)
    .filter((id): id is string => id !== null);
  const byAssessment = await loadAssessmentRubrics(supabase as unknown as RubricRpcClient, ids);
  if (byAssessment === null) return null;
  const byCandidate = new Map<string, CandidateRubric>();
  for (const [candidateId, la] of latest) {
    const rubric = la.assessment_id ? byAssessment.get(la.assessment_id) : undefined;
    if (rubric) byCandidate.set(candidateId, rubric);
  }
  return byCandidate;
}

/**
 * TA decision (0198): the list's read of the TA decision under each shown recommendation, through the
 * one rule in SQL (lib/candidate-ta-decision.ts). Null when the read failed.
 */
export async function loadListTaDecisions(
  latest: ReadonlyMap<string, LatestAssessment>,
  rows: ReadonlyArray<{ id: string; decision_use_blocked_at: string | null }>,
): Promise<Map<string, TaDecision | null> | null> {
  return loadCandidateTaDecisions(supabase as unknown as TaDecisionRpcClient, latest, rows);
}

/**
 * Candidate groups (0207): where each candidate's application stands in Ashby, through the one rule in
 * SQL (lib/candidate-ashby-position.ts). Null when the read failed.
 */
export async function loadListAshbyPositions(ids: readonly string[]): Promise<Map<string, AshbyPosition> | null> {
  return loadAshbyPositions(supabase as unknown as AshbyPositionRpcClient, ids);
}

/** The lead lane of each candidate (0218), for the legacy list and the candidate page. Null on failure. */
export async function loadListLeadLanes(ids: readonly string[]): Promise<Map<string, LeadLane> | null> {
  return loadLeadLanes(supabase as unknown as LeadLaneRpcClient, ids);
}

/**
 * The review priority (0244, M058): each candidate's current stored band and the assessment it was banded on
 * (lib/ta-priority/rpc.ts, one RPC per 500 candidates). Null when the read failed. The caller reads it only
 * while TA_PRIORITY_ENABLED is on and CANDIDATE_TA_DECISION is not off.
 */
export async function loadListTaPriorityBands(ids: readonly string[]): Promise<Map<string, ListTaPriority> | null> {
  return loadListTaPriorities(supabase as unknown as TaPriorityRpcClient, ids);
}

/**
 * A list row's `ta_priority` (0244): on every row or on none. Present only when both the stored bands and the TA
 * decisions were read. The band is shown only for a TA-pending candidate with no decision-use block whose stored
 * band was computed on the assessment the row shows (a re-score not yet banded shows none, never the old band).
 */
export function taPriorityFields(
  e: Pick<ListEnrichment, 'taPriorities' | 'taDecisions'>,
  candidateId: string,
  blocked: boolean,
  latestAssessmentId: string | null | undefined,
): { ta_priority?: ListTaPriority['band'] | null } {
  if (!e.taPriorities || !e.taDecisions) return {};
  const stored = e.taPriorities.get(candidateId);
  const pending = e.taDecisions.get(candidateId) === 'pending';
  const current = Boolean(stored && latestAssessmentId && stored.assessment_id === latestAssessmentId);
  return { ta_priority: !blocked && pending && current && stored ? stored.band : null };
}

/** A list row's 0207 fields: the group, its Disconnected sub-status and the scorecard date. */
export interface GroupFields {
  group?: CandidateGroup;
  group_sub?: string | null;
  scorecard_at: string | null;
}

/**
 * A list row's `group` / `group_sub` (on every row, or on none when the Ashby positions could not be read)
 * and `scorecard_at` (on every row: when Christy scored the assessment of the shown recommendation, thin
 * calls included; null when none is shown). The group is computed from the row's own status key, so a
 * viewer's row (no phone reason) gets the viewer's group, exactly as the read model's viewer column.
 */
export function groupFields(
  positions: ReadonlyMap<string, AshbyPosition> | null | undefined,
  row: { id: string; status: unknown; phone_state: unknown; phone_state_reason: unknown; latest_recommendation: string | null },
  la: LatestAssessment | undefined,
): GroupFields {
  const scorecard_at = row.latest_recommendation !== null ? la?.created_at ?? null : null;
  if (positions == null) return { scorecard_at };
  const status = typeof row.status === 'string' ? row.status : '';
  const { group, sub } = candidateGroupOf({
    status,
    status_key: candidateStatusKeyOf({ status, phone_state: row.phone_state, phone_state_reason: row.phone_state_reason }),
    latest_recommendation: row.latest_recommendation,
    ashby_position: positions.get(row.id) ?? null,
  });
  return { group, group_sub: sub, scorecard_at };
}

/**
 * A list row's `rubric`: on every row (null when its latest phone assessment has no four-level role
 * scorecard, or a decision-use block hides its recommendation) or, when the read failed, on none,
 * so the page can tell "unrated" from "unknown" and hide the filter instead of showing zeros.
 */
export function rubricFields(
  rubrics: ReadonlyMap<string, CandidateRubric> | null,
  candidateId: string,
  blocked: boolean,
): { rubric?: CandidateRubric | null } {
  if (rubrics === null) return {};
  return { rubric: blocked ? null : rubrics.get(candidateId) ?? null };
}


/**
 * The ONE sanitized resume-review enum a candidate row may carry.
 *
 * `null` for every non-Ashby candidate, and for an Ashby candidate whose
 * ingestion row cannot be read. Nothing else about the integration crosses
 * this boundary: no application link id, no external Ashby id, no file handle,
 * no `failed_reason` text, no attempt counter.
 */
export type ResumeReview = 'ready' | 'processing' | 'needs_review' | 'cancelled';

/**
 * Project a durable 0029 ingestion state onto that enum.
 *
 * `failed_review` becomes `needs_review` deliberately: the list says a HUMAN
 * needs to look, and says nothing whatsoever about why. The nine parse causes,
 * the scan verdicts and the guard rejections are all operator information and
 * live in Mission Control, which is admin-gated; a recruiter list is not the
 * place to disclose that a particular document was rejected by a malware
 * scanner.
 *
 * An unknown state maps to null rather than being guessed at.
 */
export function projectResumeReview(state: unknown): ResumeReview | null {
  switch (state) {
    case 'ready': return 'ready';
    case 'cancelled': return 'cancelled';
    case 'failed_review': return 'needs_review';
    case 'queued':
    case 'fetching':
    case 'scanning':
    case 'extracting':
    case 'structuring':
      return 'processing';
    default: return null;
  }
}

/**
 * M017 (ADR-0018): how a candidate entered screening. The two screening
 * intakes of the Ashby link's `intake_type` CHECK (0130); `phone_parsing` is
 * an application with no resume, whose name and number came from Ashby
 * itself. An `r1_public_booking` link (0144) reads as null.
 */
export type IntakeType = AshbyScreeningIntakeType;

/**
 * M017 Addendum A: the ONE intake rule, shared by the list and the detail.
 *   - The candidate has an Ashby link: the NEWEST link's value decides (null
 *     when it holds anything outside the CHECK).
 *   - No Ashby link, but a resume on file (`resume_id`, a dashboard upload):
 *     `resume_parsing`.
 *   - Otherwise null: legacy rendering, no badge.
 *
 * `newestLink` null must mean "read in full, and there is none". A caller
 * whose links read failed or was truncated reports null instead, so an
 * unreadable link is never guessed into `resume_parsing` from `resume_id`.
 */
export function resolveIntakeType(
  newestLink: { intakeType: IntakeType | null } | null,
  resumeId: unknown,
): IntakeType | null {
  if (newestLink) return newestLink.intakeType;
  return typeof resumeId === 'string' && resumeId.length > 0 ? 'resume_parsing' : null;
}



export interface RawLinkRow {
  candidate_id?: unknown;
  updated_at?: unknown;
  job_mapping_id?: unknown;
  intake_type?: unknown;
  ashby_resume_ingestions?: Array<{ state?: unknown }> | { state?: unknown } | null;
}

/** What the list reads off a candidate's newest Ashby link. */
export interface LinkFacts {
  resumeReview: ResumeReview | null;
  intakeType: IntakeType | null;
}

/**
 * Reduce link rows (ordered `updated_at` DESC) to one resume-review value and
 * one intake type per candidate — first seen wins, the same idiom
 * `latestAssessmentByCandidate` uses. A candidate holding more than one Ashby
 * application reports its most recently updated one rather than a list the
 * list view cannot disambiguate.
 *
 * Phone parsing has no resume to review, so its `resume_review` is null. Its
 * link keeps a harmless `queued` ingestion row (M017 §1.2) that must not read
 * as "processing", and a resume that fell back to phone parsing (Addendum B3)
 * stops reading as "needs review".
 */
export function resumeReviewByCandidate(rows: RawLinkRow[] | null): Map<string, LinkFacts> {
  const map = new Map<string, LinkFacts>();
  for (const row of rows ?? []) {
    const id = row.candidate_id;
    if (typeof id !== 'string' || map.has(id)) continue;
    const intakeType = projectIntakeType(row.intake_type);
    const embedded = row.ashby_resume_ingestions;
    const ingestion = Array.isArray(embedded) ? embedded[0] : embedded ?? undefined;
    map.set(id, {
      resumeReview: intakeType === 'phone_parsing' ? null : projectResumeReview(ingestion?.state),
      intakeType,
    });
  }
  return map;
}

/** The Ashby job state the list reports per candidate (`ashby_job_mappings.status`). */
export type AshbyJobStatus = 'enabled' | 'paused' | 'drift';

/** Mapping ids per `ashby_job_mappings` read on the list route. */
const JOB_MAPPING_BATCH = 100;

/** PostgREST caps a response at 1,000 rows; the links read pages through it. */
const LINK_PAGE_SIZE = POSTGREST_MAX_ROWS;
/** Hard ceiling on link pages per batch of candidate ids (10,000 links). */
const LINK_MAX_PAGES = 10;

/**
 * The job-mapping id of each candidate's MOST RECENT application link (rows
 * arrive `updated_at` DESC, first seen wins — the same rule as resume_review).
 */
export function jobMappingByCandidate(rows: RawLinkRow[] | null): Map<string, string> {
  const map = new Map<string, string>();
  const seen = new Set<string>();
  for (const row of rows ?? []) {
    const id = row.candidate_id;
    if (typeof id !== 'string' || seen.has(id)) continue;
    // The NEWEST link decides, whatever its mapping: a null job_mapping_id
    // (mapping deleted, FK ON DELETE SET NULL) must not fall through to an
    // older link's mapping.
    seen.add(id);
    if (typeof row.job_mapping_id === 'string') map.set(id, row.job_mapping_id);
  }
  return map;
}

/** One link read over a set of candidates: the rows, and whether it failed or stopped short. */
export interface LinkRowsRead {
  rows: RawLinkRow[];
  /** A batch errored (or never started because an earlier one did). */
  failed: boolean;
  /** Every batch was read to a short page: nothing was truncated. */
  complete: boolean;
}

/**
 * The candidates' Ashby links, newest first per candidate, with the ingestion
 * state embedded. One read per batch of candidate ids, each paged so the
 * PostgREST row cap cannot silently truncate it. A candidate's links all land in
 * one batch, still `updated_at` DESC, so "first seen is newest" holds after the
 * batches are concatenated. Rejects only if the client throws; callers wrap it.
 *
 * `tieBreak` (the read model's refresher only) adds the link id as a last sort key, so two links of
 * one candidate with the same `updated_at` always resolve the same way and a stored fact cannot
 * differ from a later read on a tie. The legacy list does not pass it: its answer stays exactly as it
 * was (on such a tie the list picks either link, as it always has; the comparison can then report a
 * mismatch that is the list's own arbitrariness, not a stale fact).
 */
export async function readCandidateLinkRows(
  ids: readonly string[],
  opts: { tieBreak?: boolean } = {},
): Promise<LinkRowsRead> {
  const perBatch = await mapChunks(chunkIds(ids), async (chunk) => {
    const got: RawLinkRow[] = [];
    for (let page = 0; page < LINK_MAX_PAGES; page += 1) {
      const from = page * LINK_PAGE_SIZE;
      let query = supabase
        .from('ashby_application_links')
        .select('candidate_id, updated_at, job_mapping_id, intake_type, ashby_resume_ingestions ( state )')
        .eq('provider', 'ashby')
        .in('candidate_id', chunk)
        .order('updated_at', { ascending: false })
        .order('candidate_id', { ascending: true });
      if (opts.tieBreak) query = query.order('id', { ascending: true });
      const { data: batch, error: linkErr } = await query
        .limit(1, { foreignTable: 'ashby_resume_ingestions' })
        .range(from, from + LINK_PAGE_SIZE - 1);
      if (linkErr) return { rows: got, failed: true, complete: false };
      const rowsOnPage = (batch ?? []) as RawLinkRow[];
      got.push(...rowsOnPage);
      if (rowsOnPage.length < LINK_PAGE_SIZE) return { rows: got, failed: false, complete: true };
    }
    return { rows: got, failed: false, complete: false };
  }, { stopWhen: (b) => b.failed });
  // The first failed batch stopped new ones (stopWhen). Unstarted slots are
  // `undefined` and count as failed here.
  return {
    rows: perBatch.flatMap((b) => b?.rows ?? []),
    failed: perBatch.some((b) => !b || b.failed),
    complete: perBatch.every((b) => b?.complete === true),
  };
}

/**
 * The status of each NON-archived mapping named, read in batches of
 * JOB_MAPPING_BATCH. A status the code does not know is left out (no candidate
 * can be attributed to it). Null when any batch errored.
 */
export async function readJobMappingStatuses(mappingIds: readonly string[]): Promise<Map<string, AshbyJobStatus> | null> {
  const statusByMapping = new Map<string, AshbyJobStatus>();
  for (let start = 0; start < mappingIds.length; start += JOB_MAPPING_BATCH) {
    const { data: mappings, error: mappingErr } = await supabase
      .from('ashby_job_mappings')
      .select('id, status')
      .is('archived_at', null)
      .in('id', mappingIds.slice(start, start + JOB_MAPPING_BATCH));
    if (mappingErr) return null;
    for (const m of (mappings ?? []) as Array<{ id?: unknown; status?: unknown }>) {
      if (typeof m.id !== 'string') continue;
      if (m.status === 'enabled' || m.status === 'paused' || m.status === 'drift') {
        statusByMapping.set(m.id, m.status);
      }
    }
  }
  return statusByMapping;
}

/** What the legacy list knows from the links and mappings reads, with its degraded states. */
export interface ListLinkFacts {
  linkFacts: Map<string, LinkFacts>;
  /**
   * True only when the links read finished, untruncated and without error.
   * Only then does a candidate missing from it truly have no Ashby link, so
   * only then may `resume_id` stand in for one (the dashboard-upload rule).
   */
  linksComplete: boolean;
  /**
   * Per-candidate Ashby job status: the status of the NON-archived
   * `ashby_job_mappings` row the candidate's newest application link points at.
   */
  jobStatus: Map<string, AshbyJobStatus>;
  /** That same mapping's id, set for exactly the candidates `jobStatus` holds a status for. */
  jobId: Map<string, string>;
  /**
   * False when the per-candidate status could not be computed completely (a
   * failed or truncated links/mappings read). The two job fields are then
   * OMITTED from every row so the web falls back to the role-level rule.
   */
  jobStatusKnown: boolean;
}

/**
 * The legacy list's links and mappings reads. Never rejects: the resume-review
 * column, the intake type and the job state are additive, and the list must not
 * stop working because the Ashby tables are unavailable. A failure degrades
 * exactly as it did inside the route.
 */
export async function loadLinkFacts(ids: readonly string[]): Promise<ListLinkFacts> {
  const out: ListLinkFacts = {
    linkFacts: new Map(),
    linksComplete: false,
    jobStatus: new Map(),
    jobId: new Map(),
    jobStatusKnown: false,
  };
  if (ids.length === 0) return out;
  try {
    const read = await readCandidateLinkRows(ids);
    if (read.failed && read.rows.length === 0) return out;
    out.linkFacts = resumeReviewByCandidate(read.rows);
    if (read.failed || !read.complete) return out;
    out.linksComplete = true;
    const byCandidate = jobMappingByCandidate(read.rows);
    const statusByMapping = await readJobMappingStatuses([...new Set(byCandidate.values())]);
    if (statusByMapping === null) return out;
    for (const [candidateId, mappingId] of byCandidate) {
      const status = statusByMapping.get(mappingId);
      if (status) {
        out.jobStatus.set(candidateId, status);
        out.jobId.set(candidateId, mappingId);
      }
    }
    out.jobStatusKnown = true;
  } catch { /* additive only — never fails the list */ }
  return out;
}

/** Everything one list row is built from, besides the candidate row itself. */
export interface ListEnrichment extends ListLinkFacts {
  latest: Map<string, LatestAssessment>;
  phoneProgress: Map<string, PhoneProgress>;
  /** Null when the marks could not all be read: the three review fields are then left off every row. */
  reviewMarks: Map<string, ReviewMark> | null;
  /**
   * Rubric filter (0183): the latest phone assessment's ratings per candidate; null when the read
   * failed (the field is then left off every row). Undefined when the caller did not read them at all
   * (the read model's refresher: the facts do not hold ratings), which also leaves the field off.
   */
  rubrics?: Map<string, CandidateRubric> | null;
  /**
   * TA decision (0198): per candidate whose recommendation is shown, what the talent team did in Ashby
   * (null = not tracked). Null when the read failed, undefined when it was not read (the switch is off):
   * either way `ta_decision` is left off every row.
   */
  taDecisions?: Map<string, TaDecision | null> | null;
  /**
   * Candidate groups (0207): where each candidate's application stands in Ashby. Null when the read
   * failed, undefined when it was not read: either way `group` and `group_sub` are left off every row
   * (`scorecard_at` is on every row whatever this holds).
   */
  positions?: Map<string, AshbyPosition> | null;
  /**
   * Lead lanes (0218): warm | cold per candidate with one. Null when the read failed (a database before 0218),
   * undefined when not read (the refresher): either way `lead_lane` is left off every row.
   */
  leadLanes?: Map<string, LeadLane> | null;
  /**
   * Review priority (0244): the current stored band per candidate. Null when the read failed, undefined when not
   * read (the switch is off, or the refresher): either way `ta_priority` is left off every row.
   */
  taPriorities?: Map<string, ListTaPriority> | null;
}

/** A candidate row as the list reads it: at least its id and its decision block. */
export type ListCandidateRow = Record<string, unknown> & { id: string; decision_use_blocked_at: string | null };

/**
 * One list row, exactly as `GET /api/candidates` answers it (key order included).
 *
 * The role decides two redactions: `phone_e164` (admin and interviewer, redactCandidatePhone)
 * and `phone_state_reason` (interviewer and above, phoneProgressFields).
 */
export function buildCandidateListRow(row: ListCandidateRow, e: ListEnrichment, role: string | null | undefined) {
  // Strip the internal block field; it drives suppression only. `resume_id`
  // drives the intake rule only and is not part of the list row.
  const { decision_use_blocked_at, resume_id, ...pub } = redactCandidatePhone(row, role);
  const blocked = decision_use_blocked_at != null;
  const la = e.latest.get(row.id);
  const link = e.linkFacts.get(row.id);
  const recommendation = blocked ? null : la?.recommendation ?? null;
  const phone = phoneProgressFields(e.phoneProgress, row.id, role);
  return {
    ...pub,
    latest_recommendation: recommendation,
    latest_score: blocked ? null : la?.overall_score ?? null,
    // Nullable by design, and truthfully so: a PII-minimal shell created at
    // import has null `name`/`email` and this is the only field that says
    // anything about it at all. Null for phone parsing: no resume exists.
    resume_review: link?.resumeReview ?? null,
    // resume_parsing | phone_parsing (M017 Addendum A); null = no badge.
    // Null, never guessed, for a candidate the links read did not reach.
    intake_type: link || e.linksComplete ? resolveIntakeType(link ?? null, resume_id) : null,
    // enabled (Live) | paused | drift (Out of sync) of the Ashby job this
    // candidate applied through; null when there is none to report.
    // Omitted entirely (not null) when the status could not be computed.
    // ashby_job_id: that same mapping's id, under exactly the same contract
    // (present on every row or on none; null when ashby_job_status is null).
    ...(e.jobStatusKnown
      ? { ashby_job_status: e.jobStatus.get(row.id) ?? null, ashby_job_id: e.jobId.get(row.id) ?? null }
      : {}),
    // dial_count / phone_state / phone_state_reason / last_dialed_at.
    // null dial_count = unknown; 0 = never dialled. The reason is
    // interviewer+ only (same floor as /:id/phone-cycles).
    ...phone,
    // review_state: reviewed | not_reviewed | null (nothing to review yet, or an appeal blocks decision
    // use), with who and when. Present on every row or on none.
    ...(e.reviewMarks
      ? phoneReviewState({ blocked, latestSessionId: la?.session_id, marks: e.reviewMarks })
      : {}),
    ...rubricFields(e.rubrics ?? null, row.id, blocked), // rubric filter (0183)
    ...taDecisionFields(e.taDecisions, row.id, blocked), // TA decision (0198)
    // Candidate groups (0207): from the row's own status key (the role's redaction applied above).
    ...groupFields(e.positions, {
      id: row.id, status: pub.status, phone_state: phone.phone_state, phone_state_reason: phone.phone_state_reason,
      latest_recommendation: recommendation,
    }, la),
    ...(e.leadLanes ? { lead_lane: e.leadLanes.get(row.id) ?? null } : {}), // lead lanes (0218)
    ...taPriorityFields(e, row.id, blocked, la?.assessment_id), // review priority (0244)
  };
}

/** A list row as `buildCandidateListRow` returns it. */
export type CandidateListRow = ReturnType<typeof buildCandidateListRow>;

/**
 * The R1 sessions among the sessions these assessments name (the refresher's
 * loader for `withoutR1Assessments`). Same rule as `loadR1SessionIds`, scoped to
 * the sessions in hand instead of every R1 session there is, read in id batches.
 * Null when any batch failed (fail closed, as the whole-set loader does).
 */
export async function loadR1SessionIdsAmong(rows: readonly LatestAssessmentRow[]): Promise<Set<string> | null> {
  const sessionIds = [...new Set(rows.map((r) => r.session_id).filter((s): s is string => typeof s === 'string' && s !== ''))];
  const ids = new Set<string>();
  if (sessionIds.length === 0) return ids;
  try {
    const batches = await mapChunks(chunkIds(sessionIds), async (chunk): Promise<string[] | null> => {
      // One row per session id at most (the primary key), so a batch answers at most 100 rows.
      const { data, error } = await supabase
        .from('call_sessions')
        .select('id')
        .not('interview_round_id', 'is', null)
        .in('id', chunk);
      if (error || !Array.isArray(data)) return null;
      return (data as Array<{ id?: unknown }>).map((r) => r.id).filter((id): id is string => typeof id === 'string');
    }, { stopWhen: (b) => b === null });
    if (batches.some((b) => !b)) return null;
    for (const b of batches) for (const id of b ?? []) ids.add(id);
    return ids;
  } catch {
    return null;
  }
}
