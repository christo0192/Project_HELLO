/**
 * Structured Lexy bots: the evidence rule of the after-call scorer (design v3, section 6.4, m14).
 *
 * Every evidence reference is `T<turn index>: <verbatim excerpt>` (the role-play format, parsed and
 * compared with the role-play helpers `parseEvidenceRef` and `normalizeForQuote`). A reference is
 * valid when it names a CANDIDATE turn the scorer kept (a turn integrity held is not in the scored
 * turns, so it can never be quoted), and its excerpt occurs in that turn:
 *  - in the topic's span: valid;
 *  - outside the span but a candidate turn of the same block's phase: valid, with the note
 *    `outside_topic` (it never confirms a not-met reading);
 *  - anything else is a violation, and the run gets one repair resample with a fixed sentence.
 *
 * Pure.
 */

import { normalizeForQuote, parseEvidenceRef } from '../evidence.js';
import type { StructuredTurn } from './transcript.js';

export const STRUCTURED_EVIDENCE_CODES = [
  'structured_evidence_format',
  'structured_evidence_turn_unknown',
  'structured_evidence_not_candidate',
  'structured_evidence_phase',
  'structured_evidence_quote',
  'structured_evidence_missing',
] as const;
export type StructuredEvidenceCode = (typeof STRUCTURED_EVIDENCE_CODES)[number];

export interface StructuredEvidence {
  readonly turn_index: number;
  readonly quote: string;
  /** The quote is a candidate turn of the same block, outside the topic's own turns (m14). */
  readonly outside_topic: boolean;
  /**
   * Ruling R3: the quote can confirm a "not met": at least 3 words or 15 characters, and not only
   * yes/no/filler tokens (it already matches whole words).
   */
  readonly confirms: boolean;
}

/** Tokens that never confirm a fail on their own (ruling R3). */
export const STRUCTURED_FILLER_TOKENS: ReadonlySet<string> = new Set([
  'yes', 'no', 'yeah', 'yep', 'nope', 'okay', 'ok', 'right', 'sure', 'hmm', 'uh', 'um',
]);

/** Ruling R3: a normalised quote long and meaningful enough to confirm a fail. */
export function quoteCanConfirm(needle: string): boolean {
  const words = needle.split(' ').filter(Boolean);
  if (words.length === 0) return false;
  if (words.every((word) => STRUCTURED_FILLER_TOKENS.has(word))) return false;
  return words.length >= 3 || needle.length >= 15;
}

export interface StructuredEvidenceCheck {
  readonly valid: readonly StructuredEvidence[];
  readonly violations: readonly StructuredEvidenceCode[];
}

export interface StructuredEvidenceContext {
  /** The scored turns (integrity-held turns already left out), by index. */
  readonly turnsByIndex: ReadonlyMap<number, StructuredTurn>;
  /** The topic's own candidate turns. */
  readonly spanCandidate: ReadonlySet<number>;
  /** The phase of the topic's block (`qualify`, `core`). */
  readonly blockPhase: string;
}

/** Check one topic's references. */
export function checkStructuredEvidence(refs: readonly string[], context: StructuredEvidenceContext): StructuredEvidenceCheck {
  const valid: StructuredEvidence[] = [];
  const violations: StructuredEvidenceCode[] = [];
  const seen = new Set<string>();
  for (const raw of refs) {
    const ref = typeof raw === 'string' ? parseEvidenceRef(raw) : null;
    if (ref === null) {
      violations.push('structured_evidence_format');
      continue;
    }
    const turn = context.turnsByIndex.get(ref.turnIndex);
    if (!turn) {
      violations.push('structured_evidence_turn_unknown');
      continue;
    }
    if (turn.speaker !== 'candidate') {
      violations.push('structured_evidence_not_candidate');
      continue;
    }
    const inSpan = context.spanCandidate.has(turn.index);
    if (!inSpan && turn.phase !== context.blockPhase) {
      violations.push('structured_evidence_phase');
      continue;
    }
    const needle = normalizeForQuote(ref.quote);
    // Whole words only (ruling R3): "ave" never matches "have".
    if (needle.length < 3 || !` ${normalizeForQuote(turn.text)} `.includes(` ${needle} `)) {
      violations.push('structured_evidence_quote');
      continue;
    }
    const key = `${turn.index}:${needle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push({ turn_index: turn.index, quote: ref.quote, outside_topic: !inSpan, confirms: quoteCanConfirm(needle) });
  }
  return { valid, violations };
}

/** The one fixed sentence a repair resample carries for a violation: never model or candidate text. */
export const STRUCTURED_EVIDENCE_REPAIR_SENTENCE: Readonly<Record<StructuredEvidenceCode, string>> = Object.freeze({
  structured_evidence_format:
    'every "evidence" entry must start with "T<turn number>: " followed by words copied from that line.',
  structured_evidence_turn_unknown:
    'every "evidence" entry must name a turn number that appears in the transcript above.',
  structured_evidence_not_candidate:
    'an "evidence" entry may quote only a line labelled "Candidate", never a line spoken by Lexy.',
  structured_evidence_phase:
    'an "evidence" entry must quote the candidate\'s answer to that topic, from the turns listed for it.',
  structured_evidence_quote:
    'the words after "T<turn number>: " must be copied exactly from that candidate line.',
  structured_evidence_missing:
    'every "level" and every "not_met" reading must quote at least one candidate line from the topic\'s own turns that shows it, at least three words long.',
});
