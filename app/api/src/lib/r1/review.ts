/**
 * The read behind `GET /api/interview-rounds/:id/review`: one R1 round as a reviewer sees it.
 *
 * WHO MAY READ. The rule of the R1 video (`recording/access.ts`), which owner decision 2026-11-05
 * extends to R1 transcripts: admin and viewer any candidate, an interviewer only a candidate they
 * own. This is the one place a viewer can read an R1 transcript; the phone transcript route stays
 * admin-only.
 *
 * WHAT NEVER LEAVES. Every read names its columns and every field below is projected, so nothing
 * secret reaches the answer by accident: no key, URL, ETag, digest, room name or consent proof, no
 * contact detail (`parsed` also holds the phone number), no scorer instruction, and from an
 * assessment's `raw` only the gate, administration and agreement facts. `raw.runs` holds model
 * output and stays behind.
 *
 * WHAT IS WITHHELD. While an appeal blocks decision use, the result fields are nulled as the rounds
 * list does and the assessment is not read at all: the interview itself stays, a score does not.
 *
 * AFTER CONSENT IS WITHDRAWN. An attempt made at or before the latest withdrawal or decline, the
 * erase rule's own test (`recording/erase.ts`), has its transcript hidden and its recording shown as
 * deleted for that reason, even in the moments before the erase job has run. Its transcript is not
 * read, and evidence quotes and rationales are dropped from the assessment: a quote is the transcript
 * by another route, and a rationale cites what the candidate said (`r1-prompt.ts`), up to 900 characters
 * a metric. A consent merely superseded by a newer notice is not a withdrawal.
 *
 * A LATER ATTEMPT WINS THE ROUND (0122), and `assessment` is the one that decided it. An attempt it
 * replaced keeps a scorecard of its own, and this is the only page that carries it, so it comes back
 * in `replaced_assessments`, one per attempt, under the same rules of what is withheld and hidden.
 *
 * WHILE AN INTERVIEW RUNS. There is nothing to review yet, so a live attempt's transcript is not read:
 * `in_progress` says why it is empty.
 *
 * FAILURE. A read this page depends on fails the whole answer (503): a partial page could say "no
 * recording" or "not scored" about something that exists. Only the role title and the one line of
 * phone context are optional.
 *
 * SCALE. Everything here is one round or one candidate. Reads are keyed by the round or the session,
 * and the log by the session on purpose: its only index is (session_id, created_at), and it grows with
 * every interview in the workspace. The transcript and the log page past PostgREST's row cap.
 *
 * ATTEMPTS come back in the order they started. A restart keeps the number of the attempt it replaces
 * (0119), so `attempt_number` alone neither orders them nor tells them apart: `session_id` does that.
 */

import type { R1DbClient } from '../../services/r1-assessment.js';
import { readAllPages, type PageResult } from '../id-batches.js';
import { seesEveryCandidate, type R1StaffActor } from './recording/access.js';
import { withdrawalCutoffs } from './recording/erase.js';
import { RECORDINGS_TABLE, type R1RecordingRow } from './recording/service.js';
import { LIVE_SESSION_STATES, SUMMARY_COLUMNS, summarizeRecording, withdrawnSummary, withMeetVideo, type R1RecordingSummary } from './recording/summary.js';
import { parseEvidenceRef } from './evidence.js';
import { parseR1CallMap, projectR1CallMap, type R1RawEvidenceTurn, type R1ReviewCallMap } from './call-map.js';
import { r1LearnerName, r1PersonaLabel } from './personas.js';
import { R1_METRICS } from './rubric.js';
import { r1VerdictAlwaysActsEnabled } from './config.js';
import { r1ShownVerdictOfRow, type R1ShownVerdict } from './verdict.js';
import { createLogger } from '../logger.js';
import { R1_REVIEW_MARKS, logReviewMarksUnavailable, r1MarkOf, r1RoundFinished, type R1ReviewMark } from '../review-marks.js';
import {
  STRUCTURED_HIDDEN_RATIONALE_TEXT, projectStructuredReview, type StructuredReviewAudience, type StructuredReviewBlock,
} from './structured/review.js';

const reviewLog = createLogger('r1-review');

/** The notice a staff dry run was consented under (0120). */
export const STAFF_LOCALE = 'en-IN-x-staff';

/** The most pages of one transcript or one log: far past any real interview, and never truncated. */
const MAX_PAGES = 5;

const ROUND_COLUMNS =
  'id,candidate_id,status,expires_at,attempts_allowed,attempts_counted,recommendation,overall,assessment_id,'
  + 'status_write,pending_reject_until,consent_locale,created_at,created_by,channel,r1_bot_id,r1_bot_version_id';
/** Structured Lexy bots: the pinned version and the bot (design v3, 6.6). */
const BOT_VERSION_COLUMNS = 'id,bot_id,version,script,spoken,content_sha,scorecard_sha';
const BOT_COLUMNS = 'id,name,role_name';
const CANDIDATE_COLUMNS = 'id,owner_id,name,role_id,skills,experience_years,parsed,decision_use_blocked_at';
const ATTEMPT_COLUMNS = 'session_id,attempt_number,persona_id,counted,outcome,created_at';
const SESSION_COLUMNS = 'id,status,started_at,ended_at';
const TURN_COLUMNS = 'turn_index,speaker,text,turn_started_at_ms,turn_ended_at_ms,ai_voice,ai_played_ms,is_gate,phase,interrupted';
const ASSESSMENT_COLUMNS =
  'id,session_id,revision,recommendation,overall_score,scoring_status,score_scale_max,metric_results,raw,created_at';
const LOG_COLUMNS = 'id,session_id,event_type,turn_index,family_id,payload,created_at';

type Row = Record<string, unknown>;

export interface R1ReviewTurn {
  turn_index: number;
  speaker: string;
  text: string;
  turn_started_at_ms: number | null;
  /** 0136. Null on a phone or older turn, and whenever the end was not known. Not exact on a cut AI line. */
  turn_ended_at_ms: number | null;
  /** 0136. Which voice spoke an AI turn. Null when the worker could not tie it to one. */
  ai_voice: 'interviewer' | 'learner' | null;
  /** 0136. Audio played for an AI turn: never a way to work out its end. */
  ai_played_ms: number | null;
  is_gate: boolean;
  phase: string | null;
  interrupted: boolean;
}

export interface R1ReviewAttempt {
  session_id: string;
  attempt_number: number;
  counted: boolean;
  outcome: string | null;
  persona_id: string;
  persona_label: string | null;
  /** Null when no log row names the variant the worker used: the page says "AI learner". */
  learner_name: string | null;
  session_status: string | null;
  started_at: string | null;
  ended_at: string | null;
  consent_withdrawn: boolean;
  transcript_hidden: boolean;
  /** The interview has not ended: `turns` is empty until it has. */
  in_progress: boolean;
  recording: R1RecordingSummary;
  turns: R1ReviewTurn[];
}

/** The round's newest finished attempt: the counted one with the highest number (the latest on a tie). */
export function newestCountedAttempt(attempts: ReadonlyArray<Pick<R1ReviewAttempt, 'session_id' | 'attempt_number' | 'counted'>>): string | null {
  let newest: Pick<R1ReviewAttempt, 'session_id' | 'attempt_number' | 'counted'> | null = null;
  for (const attempt of attempts) {
    if (attempt.counted && (newest === null || attempt.attempt_number >= newest.attempt_number)) newest = attempt;
  }
  return newest?.session_id ?? null;
}

export interface R1ReviewMetric {
  metric_id: string;
  name: string | null;
  weight_bps: number | null;
  score: number | null;
  evidence_status: string | null;
  rationale: string | null;
  evidence: Array<{ turn_index: number; quote: string }>;
}

export interface R1ReviewAssessment {
  id: string;
  session_id: string;
  recommendation: string | null;
  /** `raw.recommendation`: `human_review` is stored as NULL in the column. */
  raw_recommendation: string | null;
  /**
   * What the page shows (lib/r1/verdict.ts `r1ShownVerdict`, owner 2026-11-26 / 2026-12-02): the verdict
   * and overall with a has-warnings flag, "not enough role-play" below the turn floor, or not scored. An
   * older row whose verdict a failed check withheld shows `raw.r1.scored_recommendation` by display only
   * (`source` `stored`): no stored row is rewritten and nothing acts on it.
   */
  shown: R1ShownVerdict;
  overall_score: number | null;
  scoring_status: string | null;
  score_scale_max: number | null;
  created_at: string | null;
  metric_results: R1ReviewMetric[];
  r1: {
    outcome: string | null;
    valid: boolean | null;
    code: string | null;
    gate: unknown;
    administration_quality: unknown;
    agreement: unknown;
    thresholds: unknown;
    /** M037 S06: staged attempts only (absent on legacy). Uncalibrated; never a decision input. */
    staged_score?: unknown;
  };
}

export interface R1ReviewEvent {
  session_id: string;
  event_type: string;
  turn_index: number | null;
  family_id: string | null;
  need: string | null;
  kind: string | null;
  created_at: string | null;
}

export interface R1ReviewBody {
  round: Record<string, unknown>;
  candidate: Record<string, unknown>;
  attempts: R1ReviewAttempt[];
  assessment: R1ReviewAssessment | null;
  /** The newest scorecard of each attempt `assessment` is not from. */
  replaced_assessments: R1ReviewAssessment[];
  events: R1ReviewEvent[];
  /**
   * M037 S06: one entry per STAGED attempt, keyed by `session_id`; omitted entirely when every
   * attempt is legacy (absence means legacy). Quotes come from that attempt's own candidate rows.
   */
  call_maps?: R1ReviewCallMap[];
  phone_screening: {
    recommendation: string | null;
    overall_score: number | null;
    created_at: string | null;
    /** `insufficient`: the score is held. A held row is no firm result. */
    evidence_grade: string | null;
    /** `incomplete_evidence`: the score is provisional. */
    scoring_status: string | null;
  } | null;
  rubric: Array<{ key: string; name: string; weight_bps: number; levels: Record<string, string> }>;
  /**
   * Structured Lexy bots (design v3, 6.6): present only for a round tied or pinned to a structured
   * bot (`lib/r1/structured/review.ts`). Absent for every role-play round, whose answer is unchanged.
   */
  structured?: StructuredReviewBlock;
}

export type R1ReviewResult =
  | { kind: 'ok'; body: R1ReviewBody; scoresWithheld: boolean; consentWithdrawn: boolean }
  | { kind: 'not_found' }
  | { kind: 'forbidden' }
  | { kind: 'unavailable' };

const UNAVAILABLE: R1ReviewResult = { kind: 'unavailable' };

const isRecord = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** A stored instant, or null. R1 code stays off the egress module (r1-room-isolation), so it checks its own. */
function epochMs(value: unknown): number | null {
  const n = num(value);
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
}

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : [];

function roleFacts(value: unknown): Row | null {
  if (!isRecord(value)) return null;
  const facts: Row = {};
  for (const key of ['title', 'employer', 'period']) {
    const held = text(value[key]);
    if (held) facts[key] = held;
  }
  const highlights = texts(value.highlights);
  if (highlights.length > 0) facts.highlights = highlights;
  return Object.keys(facts).length > 0 ? facts : null;
}

/**
 * The facts a reviewer reads from a parsed resume, by name: `parsed` is the raw structurer output and
 * also holds the phone number and email. Null when nothing usable is there ("No resume on file").
 */
function resumeFacts(parsed: unknown): Row | null {
  if (!isRecord(parsed)) return null;
  const facts: Row = {};
  const summary = text(parsed.summary);
  if (summary) facts.summary = summary;
  const current = text(parsed.current_role);
  if (current) facts.current_role = current;
  const recent = roleFacts(parsed.recent_role);
  if (recent) facts.recent_role = recent;
  const prior = Array.isArray(parsed.prior_roles) ? parsed.prior_roles.map(roleFacts).filter((role) => role !== null) : [];
  if (prior.length > 0) facts.prior_roles = prior;
  for (const key of ['career_highlights', 'education', 'certifications']) {
    const list = texts(parsed[key]);
    if (list.length > 0) facts[key] = list;
  }
  return Object.keys(facts).length > 0 ? facts : null;
}

function evidenceOf(result: Row): Array<{ turn_index: number; quote: string }> {
  if (Array.isArray(result.evidence)) {
    return result.evidence.flatMap((item) => {
      if (!isRecord(item)) return [];
      const turn = num(item.turn_index);
      const quote = text(item.quote);
      return turn !== null && quote ? [{ turn_index: turn, quote }] : [];
    });
  }
  // A row written before `evidence` existed still has its references as "T12: quote".
  return texts(result.evidenceRefs).flatMap((ref) => {
    const parsed = parseEvidenceRef(ref);
    return parsed ? [{ turn_index: parsed.turnIndex, quote: parsed.quote }] : [];
  });
}

function metricOf(value: unknown, hideWords: boolean): R1ReviewMetric | null {
  if (!isRecord(value)) return null;
  const metric = isRecord(value.metric) ? value.metric : {};
  return {
    metric_id: text(value.configMetricId) ?? '',
    name: text(metric.name),
    weight_bps: num(metric.weightBps),
    score: num(value.score),
    evidence_status: text(value.evidenceStatus),
    rationale: hideWords ? null : text(value.rationale),
    evidence: hideWords ? [] : evidenceOf(value),
  };
}

function assessmentOf(row: Row, hideWords: boolean, alwaysActs: boolean): R1ReviewAssessment {
  const raw = isRecord(row.raw) ? row.raw : {};
  const r1 = isRecord(raw.r1) ? raw.r1 : {};
  const results = Array.isArray(row.metric_results) ? row.metric_results : [];
  return {
    id: String(row.id),
    session_id: String(row.session_id),
    recommendation: text(row.recommendation),
    raw_recommendation: text(raw.recommendation),
    shown: r1ShownVerdictOfRow(row, alwaysActs),
    overall_score: num(row.overall_score),
    scoring_status: text(row.scoring_status),
    score_scale_max: num(row.score_scale_max),
    created_at: text(row.created_at),
    metric_results: results.map((result) => metricOf(result, hideWords)).filter((metric) => metric !== null),
    r1: {
      outcome: text(r1.outcome),
      valid: typeof r1.valid === 'boolean' ? r1.valid : null,
      code: text(r1.code),
      gate: r1.gate ?? null,
      administration_quality: r1.administration_quality ?? null,
      agreement: r1.agreement ?? null,
      thresholds: r1.thresholds ?? null,
      // Ids, counts and turn indexes only (no quote), so a hidden transcript keeps it.
      ...(isRecord(r1.staged_score) ? { staged_score: r1.staged_score } : {}),
    },
  };
}

function eventOf(row: Row): R1ReviewEvent {
  const payload = isRecord(row.payload) ? row.payload : {};
  return {
    session_id: String(row.session_id),
    event_type: String(row.event_type),
    turn_index: num(row.turn_index),
    family_id: text(row.family_id),
    need: text(payload.need),
    kind: text(payload.kind),
    created_at: text(row.created_at),
  };
}

function turnOf(row: Row): R1ReviewTurn {
  return {
    turn_index: Number(row.turn_index),
    speaker: String(row.speaker),
    text: typeof row.text === 'string' ? row.text : '',
    turn_started_at_ms: num(row.turn_started_at_ms),
    turn_ended_at_ms: epochMs(row.turn_ended_at_ms),
    ai_voice: row.ai_voice === 'interviewer' || row.ai_voice === 'learner' ? row.ai_voice : null,
    ai_played_ms: Number.isSafeInteger(row.ai_played_ms) && (row.ai_played_ms as number) >= 0 ? (row.ai_played_ms as number) : null,
    is_gate: row.is_gate === true,
    phase: text(row.phase),
    interrupted: row.interrupted === true,
  };
}

/** The variant the worker used for each session, from the pins on its log rows. */
function variantsBySession(rows: readonly Row[]): Map<string, string> {
  const variants = new Map<string, string>();
  for (const row of rows) {
    const pins = isRecord(row.payload) && isRecord(row.payload.pins) ? row.payload.pins : null;
    const variant = pins ? text(pins.persona_variant) : null;
    if (variant) variants.set(String(row.session_id), variant);
  }
  return variants;
}

const RUBRIC = R1_METRICS.map((metric) => ({
  key: metric.key,
  name: metric.name,
  weight_bps: metric.weightBps,
  levels: { 1: metric.rubric[1], 2: metric.rubric[2], 3: metric.rubric[3], 4: metric.rubric[4] },
}));

/** The candidate's newest phone assessment, for one line of context. Optional: null when it cannot be read. */
async function phoneScreening(db: R1DbClient, candidateId: string): Promise<R1ReviewBody['phone_screening']> {
  try {
    const sessions = await db
      .from('call_sessions')
      .select('id')
      .eq('candidate_id', candidateId)
      .is('interview_round_id', null);
    if (sessions.error || !Array.isArray(sessions.data)) return null;
    const phoneSessionIds = (sessions.data as Row[]).map((session) => String(session.id));
    if (phoneSessionIds.length === 0) return null;
    const { data, error } = await db
      .from('assessments')
      .select('recommendation,overall_score,created_at,evidence_grade,scoring_status')
      .in('session_id', phoneSessionIds)
      .order('created_at', { ascending: false })
      .limit(1);
    const row = !error && Array.isArray(data) ? (data[0] as Row | undefined) : undefined;
    if (!row) return null;
    return {
      recommendation: text(row.recommendation),
      overall_score: num(row.overall_score),
      created_at: text(row.created_at),
      evidence_grade: text(row.evidence_grade),
      scoring_status: text(row.scoring_status),
    };
  } catch {
    return null;
  }
}

/**
 * Is an attempt made at `createdAt` covered by the round's latest withdrawal or decline (`cutoff`, epoch
 * ms, from `withdrawalCutoffs`)? The erase rule's own test. A time that cannot be read is treated as
 * covered: hiding is the safe direction.
 */
export function r1AttemptWithdrawn(cutoff: number | undefined, createdAt: unknown): boolean {
  if (cutoff === undefined) return false;
  const at = Date.parse(String(createdAt));
  return !Number.isFinite(at) || at <= cutoff;
}

/**
 * The assessment that decided a round, as the review shows it: nothing while an appeal withholds scores
 * or the round has no assessment; the stored row through `assessmentOf` (the shown verdict with the
 * always-acts switch), its rationales and quotes dropped when `wordsHiddenFor` its session says the
 * candidate withdrew consent. `ok: false` when the read fails. Used by `readR1Review`.
 */
export async function readR1DecidingAssessment(
  db: R1DbClient,
  input: {
    assessmentId: unknown;
    scoresWithheld: boolean;
    alwaysActs: boolean;
    columns: string;
    wordsHiddenFor: (sessionId: string) => boolean;
  },
): Promise<{ ok: true; assessment: R1ReviewAssessment | null; row?: Row } | { ok: false }> {
  if (input.scoresWithheld || typeof input.assessmentId !== 'string') return { ok: true, assessment: null };
  const { data, error } = await db.from('assessments').select(input.columns).eq('id', input.assessmentId).maybeSingle();
  if (error) return { ok: false };
  if (!data) return { ok: true, assessment: null };
  let row = data as Row;
  // The narrow read carries `raw`'s two closed parts under their own names.
  if (!('raw' in row) && ('raw_r1' in row || 'raw_recommendation' in row)) {
    row = { ...row, raw: { r1: row.raw_r1, recommendation: row.raw_recommendation } };
  }
  return { ok: true, assessment: assessmentOf(row, input.wordsHiddenFor(String(row.session_id)), input.alwaysActs), row };
}

/**
 * Who reads the structured block (m11): a shared viewer (`shared: true`, lib/shared-viewer-routes.ts)
 * gets the shared projection. A viewer whose caller does not say `shared: false` gets it too, the safe
 * direction (requirements, pass rules, level texts and weights are left out); staff otherwise.
 */
export function structuredAudienceOf(actor: R1StaffActor & { readonly shared?: boolean }): StructuredReviewAudience {
  if (actor.shared === true) return 'shared';
  if (actor.appRole === 'viewer' && actor.shared !== false) return 'shared';
  return 'staff';
}

/** The one closed word logged when a secondary read of the structured review degrades. */
export const R1_STRUCTURED_REVIEW_DEGRADED = 'r1_structured_review_degraded';

/**
 * Structured Lexy bots: the round's bot, its pinned version (null before the pin) and the bot's name.
 * SECONDARY reads (owner rule: nothing blocks a verdict being shown): a read that fails, throws or
 * comes back empty leaves that part out and logs one closed word. The stored result, its reasons,
 * topics and evidence are always shown (the projection falls back to what the assessment stored).
 */
async function readStructuredBot(db: R1DbClient, round: Row): Promise<{ bot: Row | null; version: Row | null }> {
  let degraded = false;
  const read = async (table: string, columns: string, id: string): Promise<Row | null> => {
    try {
      const answer = await db.from(table).select(columns).eq('id', id).maybeSingle();
      if (answer.error || !isRecord(answer.data)) {
        degraded = true;
        return null;
      }
      return answer.data;
    } catch {
      degraded = true;
      return null;
    }
  };
  const versionId = text(round.r1_bot_version_id);
  const version = versionId ? await read('r1_bot_versions', BOT_VERSION_COLUMNS, versionId) : null;
  const botId = text(version?.bot_id) ?? text(round.r1_bot_id);
  const bot = botId ? (await read('r1_bots', BOT_COLUMNS, botId)) ?? { id: botId } : null;
  if (degraded) reviewLog.warn('unknown_event', { error_category: R1_STRUCTURED_REVIEW_DEGRADED });
  return { bot, version };
}

/** Structured rows: the topic ids whose stored reason repeats the TA's hidden texts (ruling N2). */
function restatingTopics(row: Row): ReadonlySet<string> {
  const out = new Set<string>();
  for (const result of Array.isArray(row.metric_results) ? row.metric_results : []) {
    if (isRecord(result) && result.rationale_restates_hidden === true && typeof result.configMetricId === 'string') out.add(result.configMetricId);
  }
  return out;
}

/** Never rejects: Express 4 does not catch a rejection from an async route handler. */
export async function readR1Review(
  db: R1DbClient,
  actor: R1StaffActor & { readonly shared?: boolean },
  roundId: string,
  nowMs: number = Date.now(),
): Promise<R1ReviewResult> {
  if (!actor.active) return { kind: 'forbidden' };
  try {
    const roundRead = await db.from('interview_rounds').select(ROUND_COLUMNS).eq('id', roundId).maybeSingle();
    if (roundRead.error) return UNAVAILABLE;
    const round = roundRead.data as Row | null;
    // As the playback mint: someone who cannot see every candidate learns nothing from a missing id.
    if (!round) return { kind: seesEveryCandidate(actor) ? 'not_found' : 'forbidden' };

    const candidateId = String(round.candidate_id);
    const candidateRead = await db.from('candidates').select(CANDIDATE_COLUMNS).eq('id', candidateId).maybeSingle();
    if (candidateRead.error) return UNAVAILABLE;
    const candidate = candidateRead.data as Row | null;
    if (!candidate) return { kind: seesEveryCandidate(actor) ? 'not_found' : 'forbidden' };
    if (!seesEveryCandidate(actor) && !(actor.appRole === 'interviewer' && candidate.owner_id === actor.id)) {
      return { kind: 'forbidden' };
    }

    // The stored spelling from here on: Postgres matches an id in any case, and `withdrawalCutoffs` is
    // keyed by what is stored, so the caller's spelling must never decide what counts as withdrawn.
    const storedRoundId = String(round.id);
    const [attemptsRead, recordingsRead, sessionsRead, cutoffs] = await Promise.all([
      db.from('interview_round_attempts').select(ATTEMPT_COLUMNS).eq('round_id', storedRoundId)
        .order('attempt_number', { ascending: true }).order('created_at', { ascending: true }),
      db.from(RECORDINGS_TABLE).select(SUMMARY_COLUMNS).eq('round_id', storedRoundId),
      db.from('call_sessions').select(SESSION_COLUMNS).eq('interview_round_id', storedRoundId),
      withdrawalCutoffs(db, [storedRoundId]),
    ]);
    if (attemptsRead.error || recordingsRead.error || sessionsRead.error) return UNAVAILABLE;
    // 0155, recording part only: the Meet video of each attempt (best effort: a failed read shows the
    // audio summary as before).
    const meetVideos = new Map<string, { status: string; recording_started_at: string | null; duration_ms: number | null;
      content: string | null; width: number | null; height: number | null }>();
    try {
      // 0174 (M044 A4): plus what the stored file shows and its size, for the Recording tab's labels.
      const meetRead = await db.from('interview_round_meet_videos').select('session_id,status,recording_started_at,duration_ms,content,width,height')
        .eq('round_id', storedRoundId);
      for (const meet of (meetRead.error ? [] : (meetRead.data ?? [])) as Array<Record<string, unknown>>) {
        meetVideos.set(String(meet.session_id), { status: String(meet.status), recording_started_at: text(meet.recording_started_at),
          duration_ms: typeof meet.duration_ms === 'number' ? meet.duration_ms : null,
          content: text(meet.content), width: typeof meet.width === 'number' ? meet.width : null,
          height: typeof meet.height === 'number' ? meet.height : null });
      }
    } catch { /* the audio summary as before */ }
    // 0171: the round's review mark, best effort, and only for a round that finished: an unfinished round
    // cannot be marked (the PUT answers 409), so it carries no `review_mark` and the page offers no
    // control. A failed read leaves `review_mark` off the round too.
    let markRow: Row | null | undefined;
    if (r1RoundFinished(round)) try {
      const markRead = await db.from(R1_REVIEW_MARKS).select('round_id,attempt_session_id,reviewed_at,reviewed_by')
        .eq('round_id', storedRoundId).maybeSingle();
      markRow = markRead.error ? undefined : (markRead.data as Row | null);
    } catch {
      markRow = undefined;
    }
    if (markRow === undefined && r1RoundFinished(round)) logReviewMarksUnavailable('r1_review');

    const cutoff = cutoffs.get(storedRoundId);
    const withdrawnFor = (createdAt: unknown): boolean => r1AttemptWithdrawn(cutoff, createdAt);

    const sessions = new Map<string, Row>();
    for (const row of (Array.isArray(sessionsRead.data) ? sessionsRead.data : []) as Row[]) sessions.set(String(row.id), row);
    const liveFor = (sessionId: unknown): boolean => LIVE_SESSION_STATES.has(sessions.get(String(sessionId))?.status);

    const attemptRows = (Array.isArray(attemptsRead.data) ? attemptsRead.data : []) as Row[];
    const sessionIds = attemptRows.map((attempt) => String(attempt.session_id));
    const [logRead, turnsRead] = await Promise.all([
      sessionIds.length === 0
        ? { ok: true as const, rows: [] as Row[] }
        : readAllPages<Row>(
            (from, to) => db.from('r1_admin_log').select(LOG_COLUMNS).in('session_id', sessionIds)
              .order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to) as unknown as PageResult,
            MAX_PAGES,
          ),
      Promise.all(attemptRows.map((attempt) =>
        withdrawnFor(attempt.created_at) || liveFor(attempt.session_id)
          ? null
          : readAllPages<Row>(
              (from, to) => db.from('transcript_turns').select(TURN_COLUMNS).eq('session_id', String(attempt.session_id))
                .order('turn_index', { ascending: true }).range(from, to) as unknown as PageResult,
              MAX_PAGES,
            ))),
    ]);
    if (!logRead.ok || turnsRead.some((read) => read !== null && !read.ok)) return UNAVAILABLE;

    const recordings = new Map<string, R1RecordingRow>();
    for (const row of (Array.isArray(recordingsRead.data) ? recordingsRead.data : []) as R1RecordingRow[]) {
      recordings.set(row.session_id, row);
    }
    const variants = variantsBySession(logRead.rows);

    const attempts = attemptRows.map((row, index): R1ReviewAttempt => {
      const sessionId = String(row.session_id);
      const personaId = String(row.persona_id);
      const session = sessions.get(sessionId);
      const withdrawn = withdrawnFor(row.created_at);
      const summary = withMeetVideo(summarizeRecording(recordings.get(sessionId) ?? null, nowMs), meetVideos.get(sessionId) ?? null);
      const read = turnsRead[index];
      return {
        session_id: sessionId,
        attempt_number: Number(row.attempt_number),
        counted: row.counted === true,
        outcome: text(row.outcome),
        persona_id: personaId,
        persona_label: r1PersonaLabel(personaId),
        learner_name: r1LearnerName(personaId, variants.get(sessionId) ?? null),
        session_status: text(session?.status),
        started_at: text(session?.started_at),
        ended_at: text(session?.ended_at),
        consent_withdrawn: withdrawn,
        transcript_hidden: withdrawn,
        in_progress: liveFor(sessionId),
        recording: withdrawn ? withdrawnSummary(summary) : summary,
        turns: read?.ok ? read.rows.map(turnOf) : [],
      };
    });

    const scoresWithheld = candidate.decision_use_blocked_at !== null && candidate.decision_use_blocked_at !== undefined;
    const alwaysActs = r1VerdictAlwaysActsEnabled();

    // M037 S06: the staged call map of each attempt, from its own authenticated rows. No extra read:
    // the log and the transcript above are reused, and a hidden or live transcript yields no quote.
    const callMaps: R1ReviewCallMap[] = [];
    attemptRows.forEach((row, index) => {
      const sessionId = String(row.session_id);
      const parsed = parseR1CallMap(
        logRead.rows.filter((log) => String(log.session_id) === sessionId).map((log) => ({
          session_id: String(log.session_id), event_type: String(log.event_type), payload: log.payload,
        })),
        sessionId,
      );
      if (parsed.mode !== 'staged_v1') return;
      const read = turnsRead[index];
      const raw: R1RawEvidenceTurn[] = read?.ok
        ? read.rows.filter((turn) => turn.is_gate !== true && typeof turn.text === 'string').map((turn) => ({
          session_id: sessionId, turn_index: Number(turn.turn_index), speaker: String(turn.speaker),
          phase: text(turn.phase), text: turn.text as string,
        }))
        : [];
      const projected = projectR1CallMap(parsed, raw, sessionId, {
        hideWords: withdrawnFor(row.created_at) || liveFor(sessionId), withheld: scoresWithheld,
      });
      if (projected) callMaps.push(projected);
    });
    const decided = await readR1DecidingAssessment(db, {
      assessmentId: round.assessment_id,
      scoresWithheld,
      alwaysActs,
      columns: ASSESSMENT_COLUMNS,
      wordsHiddenFor: (sessionId) => attempts.find((attempt) => attempt.session_id === sessionId)?.transcript_hidden === true,
    });
    if (!decided.ok) return UNAVAILABLE;
    let assessment: R1ReviewAssessment | null = decided.assessment;

    const replacedAssessments: R1ReviewAssessment[] = [];
    // Structured rows only: the topics whose reason repeats the TA's hidden texts (ruling N2).
    const flaggedRationales = new Map<string, ReadonlySet<string>>();
    const otherSessions = sessionIds.filter((sessionId) => sessionId !== assessment?.session_id);
    if (!scoresWithheld && attempts.length > 1 && otherSessions.length > 0) {
      const { data, error } = await db.from('assessments').select(ASSESSMENT_COLUMNS).in('session_id', otherSessions)
        .order('revision', { ascending: false }).order('created_at', { ascending: false });
      if (error) return UNAVAILABLE;
      const seen = new Set<string>();
      for (const row of (Array.isArray(data) ? data : []) as Row[]) {
        const sessionId = String(row.session_id);
        if (seen.has(sessionId)) continue;
        seen.add(sessionId);
        const scored = attempts.find((attempt) => attempt.session_id === sessionId);
        replacedAssessments.push(assessmentOf(row, scored?.transcript_hidden === true, alwaysActs));
        flaggedRationales.set(String(row.id), restatingTopics(row));
      }
    }

    const roleId = text(candidate.role_id);
    const [roleRead, phone] = await Promise.all([
      roleId ? db.from('roles').select('title').eq('id', roleId).maybeSingle() : Promise.resolve({ data: null, error: null }),
      scoresWithheld ? Promise.resolve(null) : phoneScreening(db, candidateId),
    ]);

    // Structured Lexy bots (design v3, 6.6, M16): a round tied or pinned to a structured bot gets the
    // structured block, and the role title Lexy said (the version's role name). A role-play round reads
    // nothing more and its answer is exactly as before.
    let structured: StructuredReviewBlock | undefined;
    let structuredRoleTitle: string | null = null;
    if (text(round.r1_bot_id) || text(round.r1_bot_version_id)) {
      const botRead = await readStructuredBot(db, round);
      const deciding = decided.row ?? null;
      structured = projectStructuredReview({
        audience: structuredAudienceOf(actor),
        bot: { id: text(botRead.bot?.id), name: text(botRead.bot?.name) },
        version: botRead.version,
        assessment: deciding,
        scoresWithheld,
        hideWords: deciding !== null
          && attempts.find((attempt) => attempt.session_id === String(deciding.session_id))?.transcript_hidden === true,
        fallbackRoleName: text(botRead.bot?.role_name),
      });
      structuredRoleTitle = structured.role_name;
      if (structuredAudienceOf(actor) === 'shared') {
        // m11: a shared viewer never sees a topic's weight, in the structured block or in the plain
        // scorecard rows of the same assessments.
        // N2: a reason that repeats the TA's hidden texts is replaced with a neutral line there too.
        if (deciding) flaggedRationales.set(String(deciding.id), restatingTopics(deciding));
        const noWeights = (item: R1ReviewAssessment): R1ReviewAssessment => {
          const flagged = flaggedRationales.get(item.id) ?? new Set<string>();
          return {
            ...item,
            metric_results: item.metric_results.map((metric) => ({
              ...metric,
              weight_bps: null,
              ...(flagged.has(metric.metric_id) && metric.rationale !== null ? { rationale: STRUCTURED_HIDDEN_RATIONALE_TEXT } : {}),
            })),
          };
        };
        if (assessment) assessment = noWeights(assessment);
        replacedAssessments.splice(0, replacedAssessments.length, ...replacedAssessments.map(noWeights));
      }
    }

    return {
      kind: 'ok',
      scoresWithheld,
      consentWithdrawn: attempts.some((attempt) => attempt.consent_withdrawn),
      body: {
        round: {
          id: round.id,
          candidate_id: round.candidate_id,
          status: round.status,
          expires_at: round.expires_at,
          attempts_allowed: round.attempts_allowed,
          attempts_counted: round.attempts_counted,
          recommendation: scoresWithheld ? null : round.recommendation,
          overall: scoresWithheld ? null : num(round.overall),
          status_write: scoresWithheld ? null : round.status_write,
          pending_reject_until: scoresWithheld ? null : round.pending_reject_until,
          scores_withheld: scoresWithheld,
          is_staff_dry_run: round.consent_locale === STAFF_LOCALE,
          created_at: round.created_at,
          created_by: round.created_by,
          // How the candidate joins (0142, M034). Not a verdict, so an appeal keeps it; only the two
          // closed words leave, and anything else, absent included, is our browser link.
          channel: round.channel === 'meet' ? 'meet' : 'browser',
          // 0171: who marked this round reviewed. `stale`: on an older attempt than the newest counted
          // one, so the page reads it as not reviewed. Absent when the mark could not be read.
          ...(markRow === undefined ? {} : { review_mark: r1MarkOf(markRow, newestCountedAttempt(attempts)) as R1ReviewMark | null }),
        },
        candidate: {
          id: candidate.id,
          name: text(candidate.name),
          role_title: structuredRoleTitle ?? (roleRead.error ? null : text((roleRead.data as Row | null)?.title)),
          skills: texts(candidate.skills),
          experience_years: num(candidate.experience_years),
          resume: resumeFacts(candidate.parsed),
        },
        attempts,
        assessment,
        replaced_assessments: replacedAssessments,
        events: logRead.rows.map(eventOf),
        ...(callMaps.length > 0 ? { call_maps: callMaps } : {}),
        phone_screening: phone,
        rubric: RUBRIC,
        ...(structured ? { structured } : {}),
      },
    };
  } catch {
    return UNAVAILABLE;
  }
}
