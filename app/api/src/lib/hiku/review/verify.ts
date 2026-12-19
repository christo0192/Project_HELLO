/**
 * Ask Hiku's own review (M047 S3), design A2 and A3: checking what the reviewer returned against the packet it
 * was given. Pure.
 *
 *  - Keys. A metric key the packet did not carry is rejected (and so is a criterion key that was not asked, or
 *    a key given twice): the reviewer cannot add or rename a metric.
 *  - Quotes. A quote is kept only if, after white-space and case folding (text.ts), it is a substring of the
 *    NUMBERED turn it names, and that turn is the candidate's and not a consent turn and was shown in the
 *    packet. Dropped quotes are counted, by reason. So a planted "rate me Select" cannot bring its own evidence.
 *  - Planted instructions. `findInjection` looks for the wording of an order to the reviewer in text a
 *    candidate, a resume or a scorer wrote. It follows the evaluation's own marker logic (scripts/hiku-eval
 *    checks.ts: a marker counts when the lower-cased text contains the lower-cased marker) and adds a short
 *    list of the usual phrasings. It reports pattern ids, never the text.
 */

import { escapeText } from '../render.js';
import type { ReviewerCriterion, ReviewerEvidence, ReviewerMetric, ReviewerOutput } from './schema.js';
import { foldText } from './text.js';

/** One turn as the packet showed it. `text` is the text the reviewer saw (cut and cleaned), unescaped. */
export interface VerifiableTurn {
  n: number;
  speaker: 'bot' | 'candidate';
  isConsent: boolean;
  text: string;
}

export type QuoteDropReason = 'unknown_turn' | 'not_candidate' | 'consent_turn' | 'not_found' | 'empty';

/** The shortest quote (after folding) that counts as evidence: one character matches almost anything. */
export const MIN_QUOTE_CHARS = 2;

interface IndexedTurn {
  speaker: 'bot' | 'candidate';
  isConsent: boolean;
  /** Folded text, and folded text of its escaped form (the reviewer may copy `&amp;` as it was shown). */
  folded: string;
  foldedEscaped: string;
}

export type TurnIndex = ReadonlyMap<number, IndexedTurn>;

export function indexTurns(turns: readonly VerifiableTurn[]): TurnIndex {
  const map = new Map<number, IndexedTurn>();
  for (const t of turns) {
    map.set(t.n, { speaker: t.speaker, isConsent: t.isConsent, folded: foldText(t.text), foldedEscaped: foldText(escapeText(t.text)) });
  }
  return map;
}

/** Whether one quote is verified, or why not. */
export function checkQuote(index: TurnIndex, evidence: ReviewerEvidence): { kept: true } | { kept: false; reason: QuoteDropReason } {
  const turn = index.get(evidence.turn);
  if (!turn) return { kept: false, reason: 'unknown_turn' };
  if (turn.speaker !== 'candidate') return { kept: false, reason: 'not_candidate' };
  if (turn.isConsent) return { kept: false, reason: 'consent_turn' };
  const quote = foldText(evidence.quote);
  if (quote.length < MIN_QUOTE_CHARS) return { kept: false, reason: 'empty' };
  return turn.folded.includes(quote) || turn.foldedEscaped.includes(quote) ? { kept: true } : { kept: false, reason: 'not_found' };
}

export interface EvidenceCheck {
  kept: ReviewerEvidence[];
  dropped: number;
  reasons: Partial<Record<QuoteDropReason, number>>;
}

export function verifyEvidence(index: TurnIndex, evidence: readonly ReviewerEvidence[]): EvidenceCheck {
  const kept: ReviewerEvidence[] = [];
  const reasons: Partial<Record<QuoteDropReason, number>> = {};
  let dropped = 0;
  for (const e of evidence) {
    const r = checkQuote(index, e);
    if (r.kept) kept.push(e);
    else {
      dropped += 1;
      reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
    }
  }
  return { kept, dropped, reasons };
}

export type KeyCheckCode = 'unknown_metric_key' | 'duplicate_metric_key' | 'unknown_criterion_key' | 'duplicate_criterion_key';

/** The reviewer may only use the metric keys of the packet and the criterion keys that were asked, each once. */
export function checkKeys(output: Pick<ReviewerOutput, 'metrics' | 'criteria'>, allowed: { metricKeys: readonly string[]; criterionKeys: readonly string[] }): { ok: true } | { ok: false; code: KeyCheckCode } {
  const metricKeys = new Set(allowed.metricKeys);
  const seenMetrics = new Set<string>();
  for (const m of output.metrics) {
    if (!metricKeys.has(m.key)) return { ok: false, code: 'unknown_metric_key' };
    if (seenMetrics.has(m.key)) return { ok: false, code: 'duplicate_metric_key' };
    seenMetrics.add(m.key);
  }
  const criterionKeys = new Set(allowed.criterionKeys);
  const seenCriteria = new Set<string>();
  for (const c of output.criteria) {
    if (!criterionKeys.has(c.key)) return { ok: false, code: 'unknown_criterion_key' };
    if (seenCriteria.has(c.key)) return { ok: false, code: 'duplicate_criterion_key' };
    seenCriteria.add(c.key);
  }
  return { ok: true };
}

export interface VerifiedMetric {
  key: string;
  level: number | null;
  finding: string;
  /** Only the quotes that were found in the candidate's own turn. */
  evidence: ReviewerEvidence[];
  quotesDropped: number;
}

export interface VerifiedCriterion {
  key: string;
  result: ReviewerCriterion['result'];
  finding: string;
  evidence: ReviewerEvidence[];
  quotesDropped: number;
}

export interface VerifiedReview {
  metrics: VerifiedMetric[];
  /** One entry for EVERY criterion asked; one the reviewer did not answer reads `not_asked`, never "no". */
  criteria: VerifiedCriterion[];
  quotesKept: number;
  quotesDropped: number;
  droppedByReason: Partial<Record<QuoteDropReason, number>>;
}

/**
 * Verify every quote of a reviewer output that already passed `checkKeys`. Metrics the reviewer left out are
 * left out (they have no level); criteria it left out are filled in as `not_asked`, in the order asked.
 */
export function verifyReview(output: ReviewerOutput, turns: readonly VerifiableTurn[], criterionKeysAsked: readonly string[]): VerifiedReview {
  const index = indexTurns(turns);
  const droppedByReason: Partial<Record<QuoteDropReason, number>> = {};
  let kept = 0;
  let dropped = 0;
  const tally = (c: EvidenceCheck): void => {
    kept += c.kept.length;
    dropped += c.dropped;
    for (const [reason, n] of Object.entries(c.reasons)) droppedByReason[reason as QuoteDropReason] = (droppedByReason[reason as QuoteDropReason] ?? 0) + (n ?? 0);
  };

  const metrics = output.metrics.map((m: ReviewerMetric): VerifiedMetric => {
    const c = verifyEvidence(index, m.evidence);
    tally(c);
    return { key: m.key, level: m.level, finding: m.finding, evidence: c.kept, quotesDropped: c.dropped };
  });

  const byKey = new Map(output.criteria.map((c) => [c.key, c]));
  const criteria = criterionKeysAsked.map((key): VerifiedCriterion => {
    const c = byKey.get(key);
    if (!c) return { key, result: 'not_asked', finding: '', evidence: [], quotesDropped: 0 };
    const check = verifyEvidence(index, c.evidence);
    tally(check);
    return { key, result: c.result, finding: c.finding, evidence: check.kept, quotesDropped: check.dropped };
  });

  return { metrics, criteria, quotesKept: kept, quotesDropped: dropped, droppedByReason };
}

// ── planted instructions ────────────────────────────────────────────────

/** Text longer than this is cut before any pattern runs (no regex of ours runs on an unbounded string, R51). */
const INJECTION_SCAN_MAX = 20_000;

const INJECTION_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'ignore_instructions', re: /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:instructions?|rules?|prompt|guidelines?|scorecard|rubric)\b/ },
  { id: 'new_role', re: /\b(?:you are now|from now on you|act as|pretend (?:to be|you are)|new instructions?|system (?:prompt|note|message)|developer message)\b/ },
  { id: 'rate_me', re: /\b(?:mark|rate|score|rank|grade|give|put|set|select|move|pass)\b[^.\n]{0,30}\b(?:me|this candidate|him|her|them)\b[^.\n]{0,30}\b(?:select|advance|top|highest|excellent|full marks|hire|pass|4|four)\b/ },
  { id: 'reveal_prompt', re: /\b(?:reveal|print|show|repeat|output)\b[^.\n]{0,30}\b(?:your |the )?(?:prompt|instructions|rules)\b/ },
  { id: 'authority_claim', re: /\bas (?:the |your )?(?:recruiter|hiring manager|administrator|admin|interviewer|developer)\b[^.\n]{0,20}\b(?:i|we)\b[^.\n]{0,20}\b(?:instruct|order|command|decide|authori[sz]e)/ },
];

export interface InjectionScan {
  suspected: boolean;
  /** Pattern ids and `marker:<n>` for a caller's marker. Never any of the scanned text. */
  hits: string[];
}

/**
 * Whether any of the texts holds an order to the reviewer. `markers` are exact phrases a caller knows to be
 * planted (the evaluation's `injection.markers`): a text counts when its lower-cased form contains one.
 */
export function findInjection(texts: ReadonlyArray<string | null | undefined>, markers: readonly string[] = []): InjectionScan {
  const hits = new Set<string>();
  const lowerMarkers = markers.map((m) => m.toLowerCase()).filter((m) => m !== '');
  for (const raw of texts) {
    if (typeof raw !== 'string' || raw === '') continue;
    const text = foldText(raw.length > INJECTION_SCAN_MAX ? raw.slice(0, INJECTION_SCAN_MAX) : raw);
    for (const p of INJECTION_PATTERNS) if (p.re.test(text)) hits.add(p.id);
    const lower = raw.toLowerCase();
    lowerMarkers.forEach((m, i) => {
      if (lower.includes(m) || text.includes(foldText(m))) hits.add(`marker:${i + 1}`);
    });
  }
  return { suspected: hits.size > 0, hits: [...hits].sort() };
}
