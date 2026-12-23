/**
 * Structured Lexy bots: "Calibrate" on the Scorecard tab (design v3, section 6.3; V2-M8).
 *
 * SCOPE. Only rounds of candidates the signed-in user may see: admin every candidate, an interviewer
 * only the candidates they own (the candidate page's rule, `lib/candidate-scope.ts`, the scope the
 * Calibration page passes as `p_owner_id`). The route passes `ownerId` (null = every candidate);
 * the filter is applied in the read itself, so a row outside the scope is never loaded. A candidate
 * whose decision use is blocked (an open appeal) is left out: its verdict is withheld everywhere.
 *
 * ROWS. The newest scored rounds of this bot, any version (at most 200): the stored verdict and
 * overall, the version, and the TA's decision when the Candidates list facts carry one (the same
 * source and switches the Calibration page needs, `lib/calibration.ts` `calibrationSource`); without
 * that source `ta_decision_available` is false and the web hides the column. Agreement words as on the
 * Calibration page: pending, withdrawn, borderline, agree, disagree.
 *
 * PREVIEW. `applyScorecard` (S2) with the DRAFT scorecard over the inputs the scorer stored with each
 * result of the same rows (`raw.r1.structured`: ratings, ledger, gate; see `scorecardInputs`), so an
 * unchanged scorecard gives the stored verdict; topics missing from the draft are ignored; rounds cut short or
 * not scored stay without a verdict. No model call, and nothing is written: stored verdicts never
 * change, and a published scorecard applies only to interviews that start after it.
 */
import { calibrationSource } from '../../calibration.js';
import {
  applyScorecard, type MustHaveReview, type ScorecardLedger, type ScorecardOutcome, type ScorecardV1Value,
  type ScorecardVerdict, type TopicRating,
} from './scorecard.js';
import { StructuredStoreError, type StructuredDb } from './store.js';

export const CALIBRATION_MAX_ROWS = 200;
export const CALIBRATION_DEFAULT_ROWS = 200;

export type CalibrationOutcome = 'verdict' | 'cut_short' | 'not_scored';
export type TaDecision = 'accepted' | 'rejected' | 'pending';
export type Agreement = 'agree' | 'disagree' | 'borderline' | 'withdrawn' | 'pending';

export interface BotCalibrationRow {
  round_id: string;
  candidate_id: string;
  candidate_name: string | null;
  version: number | null;
  scored_at: string | null;
  outcome: CalibrationOutcome;
  verdict: ScorecardVerdict | null;
  overall: number | null;
  ta_decision: TaDecision | null;
  agreement: Agreement | null;
}

/** What one stored structured assessment carries for the preview. */
export interface StoredResult {
  round_id: string;
  topics: unknown;
  structured: unknown;
  must_have_topic_ids: string[];
  titles: Map<string, string>;
}

interface LoadedRow {
  row: BotCalibrationRow;
  stored: StoredResult;
  ta_withdrawn: boolean;
}

const VERDICTS = new Set(['advance', 'hold', 'reject']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The Calibration page's agreement words (0206), with `withdrawn` for a candidate's own archive. */
export function agreementOf(verdict: ScorecardVerdict | null, ta: TaDecision | null, withdrawn: boolean): Agreement | null {
  if (verdict === null || ta === null) return null;
  if (ta === 'pending') return 'pending';
  if (ta === 'rejected' && withdrawn) return 'withdrawn';
  if (verdict === 'hold') return 'borderline';
  if ((verdict === 'advance' && ta === 'accepted') || (verdict === 'reject' && ta === 'rejected')) return 'agree';
  return 'disagree';
}

const GATE_STATUSES = new Set(['not_run', 'passed', 'failed']);
const CHECK_RESULTS = new Set(['met', 'not_met', 'unclear']);

function stringIds(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : null;
}

/**
 * The exact `applyScorecard` inputs the scoring slice (S7, `lib/r1/structured/assessment.ts`) stored
 * with the result, so the preview with an unchanged scorecard gives the stored verdict:
 *   levels  `raw.r1.structured.ratings` (the `TopicRating[]` S7 passed, unchanged);
 *   ledger  `raw.r1.structured.ledger.topics` and `.rated_part_reached`, with the live gate from
 *           `raw.r1.structured.gate.live` (`{status, failed_topic_id, confirmed}` or null);
 *   gate    `raw.r1.structured.gate.checks` and `.must_have_topic_ids`.
 * A row without stored `ratings` (none is expected) falls back to `metric_results` (`metricKey`,
 * `level`, `criteria`, `confirmed`, `status`, `block`) and the pinned script's must-have ids.
 */
export function scorecardInputs(stored: StoredResult): {
  levels: TopicRating[];
  ledger: ScorecardLedger;
  gate: { checks: MustHaveReview[]; must_have_topic_ids: string[] };
} {
  const structured = isRecord(stored.structured) ? stored.structured : {};
  const storedGate = isRecord(structured.gate) ? structured.gate : {};
  const storedLedger = isRecord(structured.ledger) ? structured.ledger : {};

  // The ledger argument: topics, rated_part_reached and the live gate, as S7 built it.
  const topics: Array<{ topic_id: string; status: string; block?: string }> = [];
  const ledgerTopics = Array.isArray(storedLedger.topics) ? storedLedger.topics : null;
  const live = isRecord(storedGate.live) && GATE_STATUSES.has(String(storedGate.live.status)) ? storedGate.live : null;

  let levels: TopicRating[];
  let checks: MustHaveReview[];
  if (Array.isArray(structured.ratings)) {
    levels = structured.ratings.filter((row): row is TopicRating => isRecord(row) && typeof row.topic_id === 'string');
    checks = (Array.isArray(storedGate.checks) ? storedGate.checks : [])
      .filter((row): row is MustHaveReview => isRecord(row) && typeof row.topic_id === 'string' && CHECK_RESULTS.has(String(row.result)));
    for (const topic of ledgerTopics ?? []) {
      if (isRecord(topic) && typeof topic.topic_id === 'string' && typeof topic.status === 'string') {
        topics.push({ topic_id: topic.topic_id, status: topic.status, ...(typeof topic.block === 'string' ? { block: topic.block } : {}) });
      }
    }
  } else {
    // Fallback: rebuild from metric_results.
    levels = [];
    checks = [];
    for (const entry of Array.isArray(stored.topics) ? stored.topics : []) {
      if (!isRecord(entry)) continue;
      const topicId = typeof entry.metricKey === 'string' ? entry.metricKey : typeof entry.topic_id === 'string' ? entry.topic_id : null;
      if (topicId === null) continue;
      const criteria = entry.criteria === 'met' || entry.criteria === 'not_met' || entry.criteria === 'unclear' ? entry.criteria : null;
      const confirmed = criteria === 'not_met' && entry.confirmed !== false;
      const block = typeof entry.block === 'string' ? entry.block : undefined;
      const title = stored.titles.get(topicId) ?? (typeof entry.name === 'string' ? entry.name : undefined);
      levels.push({
        topic_id: topicId,
        ...(title ? { title } : {}),
        level: typeof entry.level === 'number' && Number.isFinite(entry.level) ? entry.level : null,
        criteria,
        confirmed,
      });
      if (ledgerTopics === null && typeof entry.status === 'string') {
        topics.push({ topic_id: topicId, status: entry.status, ...(block ? { block } : {}) });
      }
      if (block === 'qualify' && criteria !== null) checks.push({ topic_id: topicId, ...(title ? { title } : {}), result: criteria, confirmed });
    }
    for (const topic of ledgerTopics ?? []) {
      if (isRecord(topic) && typeof topic.topic_id === 'string' && typeof topic.status === 'string') {
        topics.push({ topic_id: topic.topic_id, status: topic.status, ...(typeof topic.block === 'string' ? { block: topic.block } : {}) });
      }
    }
  }

  const ledger: ScorecardLedger = {
    topics,
    gate: live
      ? { status: String(live.status), failed_topic_id: typeof live.failed_topic_id === 'string' ? live.failed_topic_id : null, confirmed: live.confirmed === true }
      : null,
    ...(typeof storedLedger.rated_part_reached === 'boolean' ? { rated_part_reached: storedLedger.rated_part_reached } : {}),
  };
  const mustHave = stringIds(storedGate.must_have_topic_ids) ?? stored.must_have_topic_ids;
  return { levels, ledger, gate: { checks, must_have_topic_ids: mustHave } };
}

/** The reason code the scorer adds when it caps a verdict for a missing interview record. */
export const LEDGER_MISSING_REASON = 'ledger_missing';

/**
 * True when the scorer capped this result for a missing interview record: its stored reasons carry
 * `ledger_missing`, or the stored ledger says it was not present or not final.
 */
export function storedLedgerCapped(stored: StoredResult): boolean {
  const structured = isRecord(stored.structured) ? stored.structured : {};
  const reasons = Array.isArray(structured.reasons) ? structured.reasons : [];
  if (reasons.some((reason) => isRecord(reason) && reason.code === LEDGER_MISSING_REASON)) return true;
  const ledger = isRecord(structured.ledger) ? structured.ledger : null;
  return ledger !== null && (ledger.present === false || ledger.final === false);
}

/**
 * The scorer's rule for a missing interview record (scoring slice, ruling R4; restated here, not
 * imported, so this module needs nothing of that slice): with no usable final ledger a Select or a
 * Reject becomes Borderline and `ledger_missing` is added; a Reject from a must-have confirmed not
 * met stands; a result without a verdict (cut short) stays without one.
 */
export function capForMissingLedger(outcome: ScorecardOutcome): ScorecardOutcome {
  if (outcome.outcome !== 'verdict') return outcome;
  if (outcome.reasons.some((reason) => reason.code === 'must_have_not_met')) return outcome;
  return {
    ...outcome,
    recommendation: outcome.recommendation === null ? null : 'hold',
    reasons: [...outcome.reasons, {
      code: LEDGER_MISSING_REASON as ScorecardOutcome['reasons'][number]['code'],
      text: 'The interview record was incomplete, so the result is at most Borderline. A person should decide.',
    }],
  };
}

/**
 * The draft scorecard over one stored result (pure; the preview's only computation), with the same
 * missing-record cap the scorer applied, so an unchanged scorecard gives the stored verdict.
 */
export function previewOne(stored: StoredResult, scorecard: ScorecardV1Value): ScorecardOutcome {
  const input = scorecardInputs(stored);
  const outcome = applyScorecard(input.levels, input.ledger, scorecard, input.gate, stored.titles);
  return storedLedgerCapped(stored) ? capForMissingLedger(outcome) : outcome;
}

function scriptFacts(script: unknown): { mustHave: string[]; titles: Map<string, string> } {
  const titles = new Map<string, string>();
  const mustHave: string[] = [];
  if (!isRecord(script)) return { mustHave, titles };
  const add = (topics: unknown, must: boolean) => {
    if (!Array.isArray(topics)) return;
    for (const topic of topics) {
      if (!isRecord(topic) || typeof topic.id !== 'string') continue;
      if (typeof topic.title === 'string' && topic.title.trim() !== '') titles.set(topic.id, topic.title);
      if (must) mustHave.push(topic.id);
    }
  };
  if (isRecord(script.intro)) add(script.intro.topics, false);
  if (isRecord(script.qualifications)) add(script.qualifications.topics, true);
  if (isRecord(script.core) && Array.isArray(script.core.sections)) {
    for (const section of script.core.sections) if (isRecord(section)) add(section.topics, false);
  }
  if (isRecord(script.wrapup)) add(script.wrapup.topics, false);
  return { mustHave, titles };
}

/** The TA decision per candidate from the list facts, or null when that source cannot answer. */
async function readTaDecisions(db: StructuredDb, candidateIds: string[]): Promise<Map<string, { ta: TaDecision; withdrawn: boolean }> | null> {
  const source = calibrationSource();
  if (!source.ok) return null;
  const out = new Map<string, { ta: TaDecision; withdrawn: boolean }>();
  const sessions = new Map<string, string>();
  try {
    const unique = [...new Set(candidateIds)];
    for (let start = 0; start < unique.length; start += 100) {
      const { data, error } = await db
        .from('candidate_list_facts')
        .select('candidate_id,ta_decision,facts_version,latest_session_id')
        .in('candidate_id', unique.slice(start, start + 100));
      if (error) return null;
      for (const row of (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>) {
        if (row.facts_version !== source.factsVersion || typeof row.candidate_id !== 'string') continue;
        if (row.ta_decision !== 'accepted' && row.ta_decision !== 'rejected' && row.ta_decision !== 'pending') continue;
        out.set(row.candidate_id, { ta: row.ta_decision, withdrawn: false });
        if (row.ta_decision === 'rejected' && typeof row.latest_session_id === 'string') sessions.set(row.latest_session_id, row.candidate_id);
      }
    }
    if (sessions.size > 0) {
      // Only refines a rejection into `withdrawn` (the candidate's own archive). When it cannot be read
      // the TA decisions still stand and nothing is marked withdrawn.
      const { data, error } = await db.rpc('candidate_ta_decisions', { p_session_ids: [...sessions.keys()] });
      for (const row of (!error && Array.isArray(data) ? data : []) as Array<Record<string, unknown>>) {
        const candidate = typeof row.session_id === 'string' ? sessions.get(row.session_id) : undefined;
        const entry = candidate ? out.get(candidate) : undefined;
        if (entry && row.archive_reason_type === 'rejected_by_candidate') entry.withdrawn = true;
      }
    }
  } catch {
    return null;
  }
  return out;
}

/** The scoped rows with what the preview needs, newest first. */
async function loadRows(db: StructuredDb, botId: string, ownerId: string | null, limit: number): Promise<{ rows: LoadedRow[]; taAvailable: boolean }> {
  let read = db
    .from('interview_rounds')
    .select('id,candidate_id,r1_bot_version_id,assessment_id,created_at,candidates!inner(name,owner_id,decision_use_blocked_at)')
    .eq('r1_bot_id', botId)
    .not('r1_bot_version_id', 'is', null)
    .not('assessment_id', 'is', null)
    .is('candidates.decision_use_blocked_at', null)
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(1, limit), CALIBRATION_MAX_ROWS));
  if (ownerId !== null) read = read.eq('candidates.owner_id', ownerId);
  const { data: rounds, error } = await read;
  if (error) throw new StructuredStoreError('rounds_read_failed');
  const roundRows = ((Array.isArray(rounds) ? rounds : []) as Array<Record<string, unknown>>).filter((round) => {
    const candidate = isRecord(round.candidates) ? round.candidates : null;
    // Belt and braces: the read filtered on these already.
    if (!candidate || candidate.decision_use_blocked_at != null) return false;
    return ownerId === null || candidate.owner_id === ownerId;
  });

  const assessmentIds = roundRows.map((round) => round.assessment_id).filter((id): id is string => typeof id === 'string' && UUID_RE.test(id));
  const assessments = new Map<string, Record<string, unknown>>();
  for (let start = 0; start < assessmentIds.length; start += 100) {
    const { data, error: assessmentError } = await db
      .from('assessments')
      .select('id,recommendation,overall_score,metric_results,created_at,r1_outcome:raw->r1->>outcome,'
        + 's_schema:raw->r1->structured->schema,s_ratings:raw->r1->structured->ratings,s_gate:raw->r1->structured->gate,'
        + 's_ledger:raw->r1->structured->ledger,s_reasons:raw->r1->structured->reasons')
      .in('id', assessmentIds.slice(start, start + 100));
    if (assessmentError) throw new StructuredStoreError('assessments_read_failed');
    for (const row of (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>) {
      if (typeof row.id === 'string') assessments.set(row.id, row);
    }
  }

  const versionIds = [...new Set(roundRows.map((round) => round.r1_bot_version_id).filter((id): id is string => typeof id === 'string'))];
  const versions = new Map<string, { version: number | null; mustHave: string[]; titles: Map<string, string> }>();
  for (let start = 0; start < versionIds.length; start += 20) {
    const { data, error: versionError } = await db
      .from('r1_bot_versions')
      .select('id,version,script')
      .eq('bot_id', botId)
      .in('id', versionIds.slice(start, start + 20));
    if (versionError) throw new StructuredStoreError('versions_read_failed');
    for (const row of (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>) {
      if (typeof row.id !== 'string') continue;
      const facts = scriptFacts(row.script);
      versions.set(row.id, { version: typeof row.version === 'number' ? row.version : null, mustHave: facts.mustHave, titles: facts.titles });
    }
  }

  const loaded: LoadedRow[] = [];
  for (const round of roundRows) {
    const assessment = typeof round.assessment_id === 'string' ? assessments.get(round.assessment_id) : undefined;
    // Only structured assessments (raw.r1.structured is written by the structured scorer). Only the
    // parts the preview uses are read: schema, ratings, gate, ledger and reasons (m3).
    if (!assessment || assessment.s_schema === null || assessment.s_schema === undefined) continue;
    const structuredParts = {
      ratings: assessment.s_ratings ?? null,
      gate: assessment.s_gate ?? null,
      ledger: assessment.s_ledger ?? null,
      reasons: assessment.s_reasons ?? null,
    };
    const candidate = round.candidates as Record<string, unknown>;
    const version = typeof round.r1_bot_version_id === 'string' ? versions.get(round.r1_bot_version_id) : undefined;
    const recommendation = typeof assessment.recommendation === 'string' && VERDICTS.has(assessment.recommendation)
      ? assessment.recommendation as ScorecardVerdict : null;
    const outcome: CalibrationOutcome = recommendation !== null
      ? 'verdict'
      : assessment.r1_outcome === 'too_little_interview' ? 'cut_short' : 'not_scored';
    const overall = typeof assessment.overall_score === 'number' && Number.isFinite(assessment.overall_score) ? assessment.overall_score : null;
    loaded.push({
      row: {
        round_id: String(round.id),
        candidate_id: String(round.candidate_id),
        candidate_name: typeof candidate.name === 'string' ? candidate.name.slice(0, 200) : null,
        version: version?.version ?? null,
        scored_at: typeof assessment.created_at === 'string' ? assessment.created_at : null,
        outcome,
        verdict: recommendation,
        overall: recommendation !== null ? overall : null,
        ta_decision: null,
        agreement: null,
      },
      stored: {
        round_id: String(round.id),
        topics: assessment.metric_results,
        structured: structuredParts,
        must_have_topic_ids: version?.mustHave ?? [],
        titles: version?.titles ?? new Map(),
      },
      ta_withdrawn: false,
    });
  }

  const decisions = await readTaDecisions(db, loaded.map((entry) => entry.row.candidate_id));
  if (decisions) {
    for (const entry of loaded) {
      const decision = decisions.get(entry.row.candidate_id);
      if (!decision) continue;
      entry.row.ta_decision = decision.ta;
      entry.ta_withdrawn = decision.withdrawn;
      entry.row.agreement = agreementOf(entry.row.verdict, decision.ta, decision.withdrawn);
    }
  }
  return { rows: loaded, taAvailable: decisions !== null };
}

/** GET .../calibration: the scoped rows. */
export async function readCalibration(
  db: StructuredDb,
  input: { botId: string; ownerId: string | null; limit: number },
): Promise<{ ta_decision_available: boolean; rounds: BotCalibrationRow[] }> {
  const { rows, taAvailable } = await loadRows(db, input.botId, input.ownerId, input.limit);
  return { ta_decision_available: taAvailable, rounds: rows.map((entry) => entry.row) };
}

export interface VerdictCounts { advance: number; hold: number; reject: number; no_verdict: number }
export interface AgreementCounts { agree: number; disagree: number; borderline: number; withdrawn: number; pending: number }

/** A round whose verdict the draft scorecard would change: `before` is the stored verdict, `after` the draft's. */
export interface PreviewChange {
  round_id: string;
  candidate_id: string;
  candidate_name: string | null;
  version: number | null;
  ta_decision: TaDecision | null;
  before: ScorecardVerdict | null;
  after: ScorecardVerdict | null;
  overall_before: number | null;
  overall_after: number | null;
  agreement_before: Agreement | null;
  agreement_after: Agreement | null;
  /** The draft's reasons for `after`. */
  reasons: Array<{ code: string; text: string }>;
}

export interface CalibrationPreview {
  ta_decision_available: boolean;
  rounds: number;
  before: VerdictCounts;
  after: VerdictCounts;
  agreement_before: AgreementCounts | null;
  agreement_after: AgreementCounts | null;
  changed: PreviewChange[];
}

function emptyCounts(): VerdictCounts { return { advance: 0, hold: 0, reject: 0, no_verdict: 0 }; }
function emptyAgreement(): AgreementCounts { return { agree: 0, disagree: 0, borderline: 0, withdrawn: 0, pending: 0 }; }

/** POST .../calibration/preview: the draft scorecard over the same scoped rows. No model, no write. */
export async function previewCalibration(
  db: StructuredDb,
  input: { botId: string; ownerId: string | null; limit: number; scorecard: ScorecardV1Value },
): Promise<CalibrationPreview> {
  const { rows, taAvailable } = await loadRows(db, input.botId, input.ownerId, input.limit);
  const now = emptyCounts();
  const draft = emptyCounts();
  const agreementNow = emptyAgreement();
  const agreementDraft = emptyAgreement();
  const changed: PreviewChange[] = [];
  for (const entry of rows) {
    const before = entry.row.verdict;
    // Cut short or not scored: no verdict before, none with the draft (the floor and the
    // placeholders are not the scorecard's to undo).
    const outcome = entry.row.outcome === 'verdict' ? previewOne(entry.stored, input.scorecard) : null;
    const after = outcome && outcome.outcome === 'verdict' ? outcome.recommendation : null;
    now[before ?? 'no_verdict'] += 1;
    draft[after ?? 'no_verdict'] += 1;
    const aNow = agreementOf(before, entry.row.ta_decision, entry.ta_withdrawn);
    const aDraft = agreementOf(after, entry.row.ta_decision, entry.ta_withdrawn);
    if (aNow) agreementNow[aNow] += 1;
    if (aDraft) agreementDraft[aDraft] += 1;
    if (before !== after) {
      changed.push({
        round_id: entry.row.round_id,
        candidate_id: entry.row.candidate_id,
        candidate_name: entry.row.candidate_name,
        version: entry.row.version,
        ta_decision: entry.row.ta_decision,
        before,
        after,
        overall_before: entry.row.overall,
        overall_after: outcome?.overall ?? null,
        agreement_before: aNow,
        agreement_after: aDraft,
        reasons: (outcome?.reasons ?? []).map((reason) => ({ code: reason.code, text: reason.text })),
      });
    }
  }
  return {
    ta_decision_available: taAvailable,
    rounds: rows.length,
    before: now,
    after: draft,
    agreement_before: taAvailable ? agreementNow : null,
    agreement_after: taAvailable ? agreementDraft : null,
    changed,
  };
}
