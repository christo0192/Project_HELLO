/**
 * M037, the staged role-play on the R1 review page: the pure half. It reads the two things a staged
 * attempt adds to the review body, the call map (`call_maps[]`) and the second score
 * (`assessment.r1.staged_score`), and turns them into the words and positions the page draws.
 *
 * Fail soft, never loud. Each reader checks every field it uses. A legacy attempt (no entry for its
 * session) gets null, and the page renders exactly as it does today. A staged attempt whose map is
 * missing or unreadable says so ("unavailable"), and one event the page cannot read is skipped and
 * counted, so nothing malformed can crash the page or be shown as if it were evidence.
 *
 * Evidence. A quote is resolved on the server from this attempt's own transcript and keyed by the map
 * event's `seq`. It is shown only when that event names the same turn and that turn is one of this
 * attempt's candidate turns, so a quote from another attempt or another speaker is never printed. With
 * no quote the page links to the turn, and with no turn it says the turn is unknown: an excerpt is never
 * made up from a claim.
 *
 * The score is uncalibrated and decides nothing: it is drawn beside the current score until real
 * advisors calibrate it, and a score that claims otherwise is read as absent.
 */
import type { PlacedTurn } from './r1-review';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isIndex = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isClock = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const nullableIndex = (value: unknown): number | null | undefined => (value === null ? null : isIndex(value) ? value : undefined);

/* ── The second score ─────────────────────────────────────────────── */

export type StagedComponentKey = 'discovery' | 'objection_fit' | 'pricing_fit' | 'next_step';

export const STAGED_COMPONENTS: ReadonlyArray<{ key: StagedComponentKey; label: string; max: number }> = [
  { key: 'discovery', label: 'Discovery across the call', max: 25 },
  { key: 'objection_fit', label: 'Objection fit', max: 40 },
  { key: 'pricing_fit', label: 'Pricing fit', max: 20 },
  { key: 'next_step', label: 'Next step', max: 15 },
];

export interface StagedScoreComponent {
  key: StagedComponentKey;
  label: string;
  /** Null: no evidence either way. Never shown as a zero. */
  earned: number | null;
  max: number;
  turnIndices: number[];
}

export interface StagedScore {
  status: 'complete' | 'insufficient_evidence' | 'unavailable';
  /** Only a complete score has a total: an incomplete one is never rescaled into one. */
  overall: number | null;
  components: StagedScoreComponent[];
  /** Facts explored and objection answers classified, each out of four. Null when not sent. */
  facts: number | null;
  answers: number | null;
}

const STATUSES: ReadonlySet<string> = new Set(['complete', 'insufficient_evidence', 'unavailable']);
const quarter = (value: unknown): number | null => (isIndex(value) && value <= 4 ? value : null);

/** The staged score of an assessment, or null for a legacy one and for anything this build cannot read. */
export function stagedScoreOf(r1: { staged_score?: unknown } | null | undefined): StagedScore | null {
  const raw = r1?.staged_score;
  if (!isObject(raw)) return null;
  if (typeof raw.version !== 'string' || raw.version.trim() === '') return null;
  if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) return null;
  // Shown "uncalibrated, not a decision": a score that says anything else is not this one.
  if (raw.calibrated !== false || raw.affects_decision !== false) return null;
  const overall = raw.overall;
  if (overall !== null && !(typeof overall === 'number' && Number.isFinite(overall) && overall >= 0 && overall <= 100)) return null;
  if (raw.status === 'complete' && overall === null) return null;
  if (!isObject(raw.components)) return null;
  const parts = raw.components;
  const components: StagedScoreComponent[] = [];
  for (const { key, label, max } of STAGED_COMPONENTS) {
    const part = parts[key];
    if (!isObject(part) || part.max !== max) return null;
    const earned = part.earned;
    if (earned !== null && !(typeof earned === 'number' && Number.isFinite(earned) && earned >= 0 && earned <= max)) return null;
    const turns = part.evidence_turn_indices ?? [];
    if (!Array.isArray(turns) || !turns.every(isIndex)) return null;
    components.push({ key, label, earned, max, turnIndices: [...new Set(turns as number[])].sort((a, b) => a - b) });
  }
  const coverage = isObject(raw.coverage) ? raw.coverage : {};
  return {
    status: raw.status as StagedScore['status'],
    overall: raw.status === 'complete' ? (overall as number) : null,
    components,
    facts: quarter(coverage.facts),
    answers: quarter(coverage.answers),
  };
}

/* ── The call map ─────────────────────────────────────────────────── */

export const STAGED_STAGE_IDS = ['discovery', 'time', 'value', 'pricing', 'decision_close', 'finish'] as const;
export type StagedStageId = (typeof STAGED_STAGE_IDS)[number];

/** Each stage's name and its nominal plan on the role-play clock, the comparison for the actual times. */
export const STAGED_STAGES: Readonly<Record<StagedStageId, { label: string; plannedFromSec: number; plannedToSec: number }>> = {
  discovery: { label: 'Discovery', plannedFromSec: 0, plannedToSec: 360 },
  time: { label: 'Time worry', plannedFromSec: 360, plannedToSec: 600 },
  value: { label: 'Value worry', plannedFromSec: 600, plannedToSec: 840 },
  pricing: { label: 'Pricing', plannedFromSec: 840, plannedToSec: 1140 },
  decision_close: { label: 'Decision and close', plannedFromSec: 1140, plannedToSec: 1440 },
  finish: { label: 'Finish', plannedFromSec: 1440, plannedToSec: 1500 },
};

const FACT_IDS = ['time', 'value', 'funding', 'decision'] as const;
export type StagedFactId = (typeof FACT_IDS)[number];
const FACT_LABEL: Readonly<Record<StagedFactId, string>> = {
  time: 'Study time',
  value: 'Past learning',
  funding: 'Funding',
  decision: 'Decision and why now',
};

/** Each objection family, the stage it belongs to and the fact behind it, in the order they come. */
const FAMILIES: ReadonlyArray<{ id: 'F1' | 'F2' | 'F3' | 'F4'; stage: StagedStageId; label: string }> = [
  { id: 'F2', stage: 'time', label: 'Time worry' },
  { id: 'F3', stage: 'value', label: 'Value worry' },
  { id: 'F1', stage: 'pricing', label: 'Price worry' },
  { id: 'F4', stage: 'decision_close', label: 'Decision worry' },
];

const EXIT_WORDS: Readonly<Record<string, string>> = {
  evidence: 'Ended on what was said',
  budget: 'Ended when its time budget ran out',
  clock: 'Cut short by the clock',
  candidate_end: 'The candidate ended the role-play',
  system_end: 'Ended by the system',
};

const FIT_WORDS: Readonly<Record<string, string>> = {
  tailored: 'Tailored',
  generic: 'Generic',
  not_answered: 'Not answered',
  unknown: 'Not classified',
};

const BRANCH_WORDS: Readonly<Record<string, string>> = {
  emi: 'Monthly payments (EMI)',
  upfront_reassurance: 'Upfront payment, with reassurance',
  clarify: 'Clarify the funding first',
};

const RED_FLAG_WORDS: Readonly<Record<string, string>> = {
  off_deck_price: 'A price that is not on the deck',
  job_guarantee: 'A job or placement guarantee',
  refund_promise: 'A refund promise',
  free_perk: 'A free extra that is not on offer',
  invented_statistic: 'A statistic that is not on the deck',
  unsupported_offer: 'An offer that is not on the deck',
};

const CERTAINTY_WORDS: Readonly<Record<string, string>> = {
  deck_conflict: 'Conflicts with the deck',
  review_needed: 'Review this claim',
};

const OUTCOME_WORDS: Readonly<Record<string, string>> = {
  enrolled: 'Enrolment: yes',
  conditional_enrolment: 'Enrolment: conditional yes',
  callback_only: 'Enrolment: callback only',
  not_enrolled: 'Enrolment: no',
  not_reached: 'Enrolment: not reached',
};

const CONDITION_WORDS: Readonly<Record<string, string>> = {
  offer_confirmation: 'Confirm the offer in writing',
  payment_schedule: 'Confirm the payment schedule',
  study_plan: 'Share a study plan',
  decision_discussion: 'Talk it over with the person she decides with',
  details_confirmation: 'Confirm the details',
};

const NOT_REACHED_WORDS: Readonly<Record<string, string>> = {
  barely_engaged: 'The candidate barely engaged.',
  insufficient_opportunity: 'There was not enough time to reach a decision.',
  no_enrol_ask: 'The candidate did not ask her to enrol.',
  outcome_cut_off: 'The call ended before her answer was complete.',
};

const DISCOVERY_WORDS: Readonly<Record<string, string>> = {
  unprompted: 'Asked before any cue',
  after_reveal: 'Asked after a reveal',
  volunteered: 'Revealed without a question',
  not_reached: 'Not explored',
};

/** A place in the call that a reviewer can open. */
export interface StagedEvidence {
  turnIndex: number | null;
  /** This attempt's row for the turn, or null when the attempt has no such turn: it cannot seek. */
  row: number | null;
  startSec: number | null;
  /** The server's quote, only when it belongs to this attempt's candidate turn. */
  quote: string | null;
}

export interface StagedStageRow {
  id: StagedStageId;
  label: string;
  reached: boolean;
  /** Role-play clock, seconds. */
  fromSec: number | null;
  toSec: number | null;
  plannedFromSec: number;
  plannedToSec: number;
  exitWords: string | null;
  start: StagedEvidence | null;
  end: StagedEvidence | null;
}

export interface StagedFactRow {
  id: StagedFactId;
  label: string;
  words: string;
  evidence: StagedEvidence | null;
}

export interface StagedAnswer {
  words: string;
  evidence: StagedEvidence;
}

export interface StagedObjectionRow {
  familyId: string;
  stage: StagedStageId;
  label: string;
  reasonLabel: string | null;
  surface: StagedEvidence | null;
  test: StagedEvidence | null;
  /** Every classified answer in call order: the whole progression, even when the last one is better. */
  answers: StagedAnswer[];
  resolved: boolean;
}

export interface StagedRedFlag {
  key: string;
  words: string;
  certainty: string;
  evidence: StagedEvidence;
}

export interface StagedEarlyPrice {
  key: string;
  /** Parked aloud ("can we come back to the price?"), or only logged for HR. */
  parkedAloud: boolean;
  evidence: StagedEvidence;
}

export interface StagedEnrolment {
  outcome: string;
  words: string;
  conditions: string[];
  /** Why there was no decision, for `not_reached`. */
  reason: string | null;
  ask: StagedEvidence | null;
}

export type StagedMapState = 'complete' | 'incomplete' | 'truncated' | 'unavailable' | 'withheld';

export interface StagedCallMapView {
  sessionId: string;
  state: StagedMapState;
  stages: StagedStageRow[];
  facts: StagedFactRow[];
  objections: StagedObjectionRow[];
  pricingBranch: { words: string; evidence: StagedEvidence[] } | null;
  earlyPrices: StagedEarlyPrice[];
  redFlags: StagedRedFlag[];
  enrolment: StagedEnrolment | null;
  /** Repeated entries were counted rather than listed (`overflow_counts`). */
  aggregated: boolean;
  /** Entries this build could not read, left out. */
  skipped: number;
}

interface MapEvent {
  seq: number;
  kind: string;
  stage_id: StagedStageId;
  r_sec: number;
  turn_index: number | null;
  raw: Record<string, unknown>;
}

const KINDS: ReadonlySet<string> = new Set([
  'stage_entered', 'stage_exited', 'fact_probed', 'fact_revealed', 'hint_delivered', 'objection_surface', 'objection_test',
  'answer_classified', 'objection_resolved', 'pricing_branch_selected', 'price_parked', 'red_flag', 'enrol_asked', 'enrolment_outcome',
]);
/** Events at a candidate's turn: the only ones a quote may be shown for. */
const CANDIDATE_KINDS: ReadonlySet<string> = new Set(['fact_probed', 'answer_classified', 'red_flag', 'price_parked', 'enrol_asked']);

function eventOf(value: unknown): MapEvent | null {
  if (!isObject(value) || !isIndex(value.seq) || typeof value.kind !== 'string' || !KINDS.has(value.kind)) return null;
  if (typeof value.stage_id !== 'string' || !(STAGED_STAGE_IDS as readonly string[]).includes(value.stage_id)) return null;
  if (!isClock(value.r_sec)) return null;
  const turnIndex = nullableIndex(value.turn_index ?? null);
  if (turnIndex === undefined) return null;
  return { seq: value.seq, kind: value.kind, stage_id: value.stage_id as StagedStageId, r_sec: value.r_sec, turn_index: turnIndex, raw: value };
}

/** Source order: by transcript turn where both have one, else by arrival. Judge results arrive late. */
function before(a: MapEvent, b: MapEvent): boolean {
  if (a.turn_index !== null && b.turn_index !== null && a.turn_index !== b.turn_index) return a.turn_index < b.turn_index;
  return a.seq < b.seq;
}
const inOrder = (events: readonly MapEvent[]) => [...events].sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));

interface CallMapEntry {
  session_id: string;
  mode: string;
  map: unknown;
  quotes: unknown;
  withheld: boolean;
}

function entryFor(callMaps: unknown, sessionId: string): CallMapEntry | null {
  if (!Array.isArray(callMaps)) return null;
  const entries = callMaps.filter((entry): entry is Record<string, unknown> => isObject(entry) && entry.session_id === sessionId);
  // Two entries for one session cannot both be right: neither is shown as evidence.
  if (entries.length !== 1) return entries.length > 1 ? { session_id: sessionId, mode: 'staged_v1', map: null, quotes: [], withheld: false } : null;
  const entry = entries[0];
  return {
    session_id: sessionId,
    mode: typeof entry.mode === 'string' ? entry.mode : '',
    map: entry.map,
    quotes: entry.quotes,
    withheld: entry.withheld === true,
  };
}

/** True when the attempt ran the staged role-play: it has a call-map entry in the staged mode. */
export function isStagedAttempt(callMaps: unknown, sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && entryFor(callMaps, sessionId)?.mode === 'staged_v1';
}

const QUOTE_MAX = 300;

/**
 * The call map of one attempt, ready to draw. Null: the attempt is legacy (or this build does not know
 * its mode), so the page keeps today's rendering. `withheld` (an appeal blocks decision use) keeps only
 * the stage timings, whatever else was sent.
 */
export function stagedCallMapFor(
  callMaps: unknown,
  sessionId: string,
  turns: readonly PlacedTurn[],
  withheld: boolean,
): StagedCallMapView | null {
  const entry = entryFor(callMaps, sessionId);
  if (!entry || entry.mode !== 'staged_v1') return null;
  const empty: StagedCallMapView = {
    sessionId, state: 'unavailable', stages: [], facts: [], objections: [], pricingBranch: null, earlyPrices: [], redFlags: [],
    enrolment: null, aggregated: false, skipped: 0,
  };
  const map = entry.map;
  if (!isObject(map) || map.schema !== 1 || map.mode !== 'staged_v1' || !Array.isArray(map.events)) return empty;

  const events: MapEvent[] = [];
  let skipped = 0;
  for (const value of map.events) {
    const event = eventOf(value);
    if (event) events.push(event);
    else skipped += 1;
  }

  const byIndex = new Map<number, PlacedTurn[]>();
  for (const turn of turns) byIndex.set(turn.turn_index, [...(byIndex.get(turn.turn_index) ?? []), turn]);
  const hidden = withheld || entry.withheld;
  const quotes = new Map<number, { turnIndex: number; text: string }>();
  if (!hidden && Array.isArray(entry.quotes)) {
    // Two quotes for one event cannot both be its words: neither is shown.
    const seen = new Set<number>();
    const doubled = new Set<number>();
    for (const quote of entry.quotes) {
      if (!isObject(quote) || !isIndex(quote.seq)) continue;
      if (seen.has(quote.seq)) doubled.add(quote.seq);
      seen.add(quote.seq);
      if (!isIndex(quote.turn_index) || typeof quote.text !== 'string') continue;
      if (quote.session_id !== undefined && quote.session_id !== sessionId) continue;
      const text = quote.text.trim();
      if (!text || text.length > QUOTE_MAX) continue;
      quotes.set(quote.seq, { turnIndex: quote.turn_index, text });
    }
    for (const seq of doubled) quotes.delete(seq);
  }
  const evidenceAt = (turnIndex: number | null, event: MapEvent | null): StagedEvidence => {
    const matches = turnIndex === null ? [] : byIndex.get(turnIndex) ?? [];
    const turn = matches.length === 1 ? matches[0] : null;
    const quote = event ? quotes.get(event.seq) : undefined;
    // The candidate's own words in the role-play, as the server's evidence rule has it: never another phase.
    const quoted = quote && event && CANDIDATE_KINDS.has(event.kind) && quote.turnIndex === turnIndex
      && turn?.speaker === 'candidate' && turn.phase === 'roleplay';
    return { turnIndex, row: turn ? turn.row : null, startSec: turn ? turn.startSec : null, quote: quoted ? quote.text : null };
  };
  const evidenceOf = (event: MapEvent | undefined | null) => (event ? evidenceAt(event.turn_index, event) : null);

  const stages: StagedStageRow[] = STAGED_STAGE_IDS.map((id) => {
    const entered = events.find((event) => event.kind === 'stage_entered' && event.stage_id === id);
    const exited = events.find((event) => event.kind === 'stage_exited' && event.stage_id === id);
    // Why a stage ended says how the candidate did in it (on evidence, or out of time): withheld with the result.
    const reason = !hidden && exited && typeof exited.raw.exit_reason === 'string' ? EXIT_WORDS[exited.raw.exit_reason] ?? null : null;
    return {
      id,
      ...STAGED_STAGES[id],
      reached: entered !== undefined,
      fromSec: entered ? entered.r_sec : null,
      toSec: exited ? exited.r_sec : null,
      exitWords: reason,
      start: evidenceOf(entered),
      end: evidenceOf(exited),
    };
  });

  const complete = map.complete === true && map.truncated === false;
  const state: StagedMapState = hidden ? 'withheld' : map.truncated === true ? 'truncated' : complete ? 'complete' : 'incomplete';
  const aggregated = isObject(map.overflow_counts)
    && Object.values(map.overflow_counts).some((count) => typeof count === 'number' && count > 0);
  if (hidden) return { ...empty, state, stages, aggregated, skipped };

  const of = (kind: string) => inOrder(events.filter((event) => event.kind === kind));

  // Discovery across the call: the worker's summary when it sent a readable one, else the events.
  const summaries = new Map<string, Record<string, unknown>>();
  if (Array.isArray(map.fact_summary)) {
    for (const item of map.fact_summary) if (isObject(item) && typeof item.fact_id === 'string') summaries.set(item.fact_id, item);
  }
  const facts: StagedFactRow[] = FACT_IDS.map((id) => {
    const probes = of('fact_probed').filter((event) => event.raw.fact_id === id);
    const hints = of('hint_delivered').filter((event) => event.raw.fact_id === id);
    const reveals = of('fact_revealed').filter((event) => event.raw.fact_id === id);
    const firstProbe = probes[0] ?? null;
    const summary = summaries.get(id);
    const source = typeof summary?.discovery_source === 'string' ? summary.discovery_source : null;
    const strength = summary?.max_hint_strength;
    let words: string | null = null;
    if (source === 'after_hint' && (strength === 1 || strength === 2 || strength === 3)) words = `Hint ${strength} needed`;
    else if (source && source !== 'after_hint') words = DISCOVERY_WORDS[source] ?? null;
    if (words === null) {
      if (firstProbe) {
        const hintsBefore = hints.filter((hint) => before(hint, firstProbe));
        const strongest = Math.max(0, ...hintsBefore.map((hint) => (typeof hint.raw.strength === 'number' ? hint.raw.strength : 0)));
        if (reveals.some((reveal) => before(reveal, firstProbe))) words = DISCOVERY_WORDS.after_reveal;
        else if (strongest >= 1 && strongest <= 3) words = `Hint ${strongest} needed`;
        else words = DISCOVERY_WORDS.unprompted;
      } else if (reveals.length > 0) {
        words = DISCOVERY_WORDS.volunteered;
      } else {
        words = DISCOVERY_WORDS.not_reached;
      }
    }
    const probeTurn = summary ? nullableIndex(summary.first_probe_turn_index) : undefined;
    const evidence = firstProbe ? evidenceOf(firstProbe) : typeof probeTurn === 'number' ? evidenceAt(probeTurn, null) : null;
    return { id, label: FACT_LABEL[id], words, evidence };
  });

  const objections: StagedObjectionRow[] = FAMILIES.map(({ id, stage, label }) => {
    const mine = (kind: string) => of(kind).filter((event) => event.raw.family_id === id);
    const surface = mine('objection_surface')[0];
    const factId = surface?.raw.fact_id;
    return {
      familyId: id,
      stage,
      label,
      reasonLabel: typeof factId === 'string' && factId in FACT_LABEL ? FACT_LABEL[factId as StagedFactId] : null,
      surface: evidenceOf(surface),
      test: evidenceOf(mine('objection_test')[0]),
      answers: mine('answer_classified').map((event) => ({
        words: typeof event.raw.fit === 'string' ? FIT_WORDS[event.raw.fit] ?? FIT_WORDS.unknown : FIT_WORDS.unknown,
        evidence: evidenceAt(event.turn_index, event),
      })),
      resolved: mine('objection_resolved').length > 0,
    };
  });

  const branchEvent = of('pricing_branch_selected')[0];
  const branchWords = branchEvent && typeof branchEvent.raw.branch === 'string' ? BRANCH_WORDS[branchEvent.raw.branch] ?? null : null;
  const branchTurns = Array.isArray(branchEvent?.raw.evidence_turn_indices) ? (branchEvent.raw.evidence_turn_indices as unknown[]).filter(isIndex) : [];
  const pricingBranch = branchWords ? { words: branchWords, evidence: branchTurns.map((index) => evidenceAt(index, null)) } : null;

  const earlyPrices: StagedEarlyPrice[] = of('price_parked').map((event) => ({
    key: `p${event.seq}`,
    parkedAloud: event.raw.parking_spoken === true,
    evidence: evidenceAt(event.turn_index, event),
  }));

  const redFlags: StagedRedFlag[] = of('red_flag').flatMap((event) => {
    const words = typeof event.raw.code === 'string' ? RED_FLAG_WORDS[event.raw.code] : undefined;
    if (!words) return [];
    const certainty = typeof event.raw.certainty === 'string' ? CERTAINTY_WORDS[event.raw.certainty] : undefined;
    const evidence = evidenceAt(event.turn_index, event);
    // No quote is no proof: the reviewer is sent to the turn to check the claim themselves.
    return [{ key: `f${event.seq}`, words, certainty: evidence.quote ? certainty ?? CERTAINTY_WORDS.review_needed : CERTAINTY_WORDS.review_needed, evidence }];
  });

  const outcomeEvent = of('enrolment_outcome').at(-1);
  const summaryOutcome = isObject(map.enrolment) ? map.enrolment : null;
  const outcome = typeof outcomeEvent?.raw.outcome === 'string' ? outcomeEvent.raw.outcome
    : typeof summaryOutcome?.outcome === 'string' ? summaryOutcome.outcome : null;
  const conditionIds = Array.isArray(outcomeEvent?.raw.condition_ids) ? outcomeEvent.raw.condition_ids
    : Array.isArray(summaryOutcome?.condition_ids) ? summaryOutcome.condition_ids : [];
  const reasonId = outcomeEvent?.raw.reason;
  const askEvent = of('enrol_asked')[0];
  const askTurn = summaryOutcome ? nullableIndex(summaryOutcome.ask_turn_index) : undefined;
  const enrolment: StagedEnrolment | null = outcome && OUTCOME_WORDS[outcome]
    ? {
        outcome,
        words: OUTCOME_WORDS[outcome],
        conditions: (conditionIds as unknown[]).flatMap((id) => (typeof id === 'string' && CONDITION_WORDS[id] ? [CONDITION_WORDS[id]] : [])),
        reason: outcome === 'not_reached' && typeof reasonId === 'string' ? NOT_REACHED_WORDS[reasonId] ?? null : null,
        ask: askEvent ? evidenceOf(askEvent) : typeof askTurn === 'number' ? evidenceAt(askTurn, null) : null,
      }
    : null;

  return { sessionId, state, stages, facts, objections, pricingBranch, earlyPrices, redFlags, enrolment, aggregated, skipped };
}

/* ── On the recording ─────────────────────────────────────────────── */

export interface StageSegment {
  id: StagedStageId;
  label: string;
  /** The word printed on the strip, short enough for a stage's narrow span; `label` stays its tooltip. */
  short: string;
  startSec: number;
  endSec: number;
}

const STRIP_WORDS: Readonly<Record<StagedStageId, string>> = {
  discovery: 'Discovery',
  time: 'Time',
  value: 'Value',
  pricing: 'Pricing',
  decision_close: 'Decision',
  finish: 'Finish',
};

/**
 * The stages on the recording's own scale. Each starts at the turn its entry names and ends at the turn
 * its exit names, or where the next placed stage starts, or, for the last one with no exit, where the
 * role-play phase ends (`roleplayEndSec`), never over the interview that follows it. A stage whose turn
 * the recording cannot place is not drawn: its position is never guessed from the nominal plan.
 */
export function stageSegments(view: StagedCallMapView | null, durationSec: number, roleplayEndSec: number | null = null): StageSegment[] {
  if (!view) return [];
  const placed = view.stages.filter((stage) => stage.reached && stage.start?.startSec != null);
  return placed.flatMap((stage, index) => {
    const startSec = stage.start!.startSec as number;
    const next = placed[index + 1]?.start?.startSec ?? null;
    const exitSec = stage.end?.startSec ?? null;
    const last = roleplayEndSec !== null && roleplayEndSec > startSec ? roleplayEndSec : durationSec;
    const endSec = Math.min(exitSec !== null && exitSec >= startSec ? exitSec : next ?? last, durationSec);
    return endSec > startSec ? [{ id: stage.id, label: stage.label, short: STRIP_WORDS[stage.id], startSec, endSec }] : [];
  });
}
