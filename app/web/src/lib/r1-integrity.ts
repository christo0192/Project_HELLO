/**
 * The R1 Meet integrity observations, the pure half (M044): the strict readers for the staff routes
 * (contracts 9.1 to 9.3) and every sentence the review page says about an observation. No React, no
 * network, no clock of its own, so each rule is pinned by a plain unit test. The requests themselves are
 * `api.getR1Integrity`, `api.getR1IntegrityFrame` and `api.saveR1IntegrityReview`.
 *
 * Staff-only. A shared viewer never reaches these routes (they are not on the shared-viewer allow-list),
 * and the page never asks for them on a shared viewer's behalf.
 *
 * Invariants:
 *   - The web can ship before the API. A route that is not there yet (404), or an answer with no
 *     `attempts` list, reads as `absent`: the tab is not drawn. An answer whose rows are not in the
 *     contract shape reads as `malformed`, which the tab says plainly: it is never a crash, and never a
 *     silently shorter list.
 *   - A rule, origin, outcome or phase this file does not know keeps its row, in neutral words that
 *     never print the code.
 *   - `measured` and `thresholds` keep only flat numbers, booleans and short closed words, as the
 *     watcher sends them. Anything else (a nested object, free text, a URL) is dropped here.
 *   - Every sentence describes behaviour, never intent: what the camera or the microphone measured,
 *     never what a person did or who someone is. A same-person rule says what measured as different,
 *     never that someone else is answering. Nothing here says that a flag changes a status or a score:
 *     it does not.
 *   - A signed still URL is held by the caller in memory, for the minutes it lives, and is never
 *     logged, stored or put in an address.
 */
import { ApiError } from './api-client';
import { clockText } from './r1-recording';

/* ── Names (contracts §1) ─────────────────────────────────────────── */

export const R1_INTEGRITY_RULE_IDS = [
  'face_absent',
  'faces_multiple',
  'still_face_in_view',
  'head_turned_while_speaking',
  'eyes_away_while_speaking',
  'speech_without_lip_movement',
  'voice_mismatch',
  'face_mismatch',
  'identity_after_rejoin',
  'candidate_unclear',
  'participant_joined',
  'other_participant_speech',
] as const;

export type R1IntegrityRuleId = (typeof R1_INTEGRITY_RULE_IDS)[number];

export function isIntegrityRuleId(value: unknown): value is R1IntegrityRuleId {
  return typeof value === 'string' && (R1_INTEGRITY_RULE_IDS as readonly string[]).includes(value);
}

/** The plain name of each rule: the heading of a flag and the name of its setting. */
export const INTEGRITY_RULE_NAMES: Readonly<Record<R1IntegrityRuleId, string>> = {
  face_absent: 'Face not in view',
  faces_multiple: 'More than one face',
  still_face_in_view: 'Still face in the background',
  head_turned_while_speaking: 'Head turned while answering',
  eyes_away_while_speaking: 'Eyes away while answering',
  speech_without_lip_movement: 'Speech without lip movement',
  voice_mismatch: 'Voice differs from the start',
  face_mismatch: 'Face differs from the start',
  identity_after_rejoin: 'Differs after rejoining',
  candidate_unclear: 'Candidate not clear',
  participant_joined: 'Another person joined',
  other_participant_speech: 'Another person spoke',
};

const OTHER_RULE_NAME = 'Other observation';

export function integrityRuleName(ruleId: string): string {
  return isIntegrityRuleId(ruleId) ? INTEGRITY_RULE_NAMES[ruleId] : OTHER_RULE_NAME;
}

/** The rules that compare the person with the start of the call: they share one routine check (A6, A7). */
export const SAME_PERSON_RULES: ReadonlySet<string> = new Set<R1IntegrityRuleId>([
  'voice_mismatch',
  'face_mismatch',
  'identity_after_rejoin',
  'speech_without_lip_movement',
]);

/**
 * Lexy's lines, frozen (contracts §5): what she said, shown to a reviewer beside the flag. Staff-facing
 * display only; the worker owns the words the candidate hears. `candidate_unclear` has none.
 */
const ROUTINE_CHECK_LINE =
  'Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.';

export const INTEGRITY_LINES: Readonly<Partial<Record<R1IntegrityRuleId, string>>> = {
  face_absent: 'I notice I can no longer see you on camera. Please make sure your face is in view, and let us carry on.',
  faces_multiple:
    'I notice there is someone else in view of your camera. Please make sure you take this interview on your own, and let us carry on.',
  still_face_in_view:
    'I can see a face in the background of your camera. If someone is there with you, please make sure you take this interview on your own, and let us carry on.',
  head_turned_while_speaking:
    'Just a small request: please try to face your camera while you answer, so I can follow you clearly. Let us carry on.',
  eyes_away_while_speaking:
    'Just a small request: please keep your attention on this call while you answer, so I can follow you clearly. Let us carry on.',
  participant_joined:
    'I notice someone else has joined this call. Please make sure you take this interview on your own, and let us carry on.',
  other_participant_speech:
    'I can hear another voice on the call. Please make sure you take this interview on your own, and let us carry on.',
  voice_mismatch: ROUTINE_CHECK_LINE,
  face_mismatch: ROUTINE_CHECK_LINE,
  identity_after_rejoin: ROUTINE_CHECK_LINE,
  speech_without_lip_movement: ROUTINE_CHECK_LINE,
};

/* ── Wire shapes (contracts §9.1 to §9.3) ─────────────────────────── */

export type IntegrityFlat = Readonly<Record<string, number | boolean | string>>;

export interface IntegrityHealth {
  status: string | null;
  call_s: number | null;
  live_watched_s: number | null;
  post_call: string | null;
  post_call_video_s: number | null;
  post_call_audio_s: number | null;
  face_enrol: string | null;
  voice_enrol: string | null;
  cam_src_height_p50: number | null;
  share_src_height_p50: number | null;
  stored_height: number | null;
  prewake: string | null;
}

export interface IntegrityIntervention {
  outcome: string;
  spoken_at: string | null;
  neutral_answer_used: boolean;
  after_check: string | null;
  liveness_response: string | null;
}

export const INTEGRITY_DECISIONS = ['no_concern', 'concern', 'unclear'] as const;
export type IntegrityDecision = (typeof INTEGRITY_DECISIONS)[number];

export interface IntegrityReview {
  decision: IntegrityDecision;
  note: string;
  reviewer_label: string;
  at: string;
}

export interface IntegrityFlag {
  flag_id: string;
  rule_id: string;
  engine: string | null;
  origin: string;
  post_call_status: string;
  participant_role: string | null;
  started_at: string;
  ended_at: string | null;
  /** Position in the recording the Recording tab plays, in ms; null when there is no recording. */
  offset_ms: number | null;
  offset_estimated: boolean;
  phase: string | null;
  excluded: boolean;
  calibrating: boolean;
  measured: IntegrityFlat;
  thresholds: IntegrityFlat;
  evidence_frames: number;
  /**
   * R31: the still numbers that exist (1 to 3, ascending), as the API lists them; `evidence_frames` is
   * their count. Null when an older API does not send the list, or sends one that is not well formed:
   * then stills 1 to 3 are asked for and the ones that are not there are dropped quietly, as before.
   */
  evidence_frame_numbers: number[] | null;
  interventions: IntegrityIntervention[];
  review: IntegrityReview | null;
}

export interface IntegrityAttempt {
  session_id: string;
  health: IntegrityHealth | null;
  flags: IntegrityFlag[];
  /**
   * PROPOSAL, not in contract v1.1: the transcript turns of this attempt that are an integrity line or a
   * held reply (`integrity_turn_indexes`, a list of `turn_index`). Empty while the API does not send it,
   * and then no transcript row is labelled: the web never guesses them from the words.
   */
  integrity_turn_indexes: number[];
}

export type IntegrityRead =
  /** The route is not there (yet), or answered without an attempts list: no tab. */
  | { state: 'absent' }
  /** The answer is not in the contract shape: the tab says it could not be read. */
  | { state: 'malformed' }
  | { state: 'ready'; can_review: boolean; attempts: IntegrityAttempt[] };

/* ── The strict readers ───────────────────────────────────────────── */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** With its zone: `Date.parse` alone would read a zoneless time in the viewer's own zone. */
const ZONED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** The watcher's closed word (contracts.py `CLOSED_WORD_RE`). */
const CLOSED_WORD = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_ABS_NUMBER = 1e12;
const MAX_FLAGS_PER_ATTEMPT = 2000;
const MAX_INTERVENTIONS = 20;
const NOTE_MAX = 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const isInstant = (value: unknown): value is string =>
  typeof value === 'string' && ZONED_INSTANT.test(value) && !Number.isNaN(Date.parse(value));
const isWord = (value: unknown): value is string => typeof value === 'string' && CLOSED_WORD.test(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_ABS_NUMBER;

class Malformed extends Error {}

function malformed(): never {
  throw new Malformed('r1_integrity_malformed');
}

/** A non-negative number, or null for anything else (absent, negative, text). */
function amount(value: unknown): number | null {
  return isFiniteNumber(value) && value >= 0 ? value : null;
}

const wordOrNull = (value: unknown): string | null => (isWord(value) ? value : null);

/** A flat object of numbers, booleans and closed words. Anything else is dropped, never shown. */
export function readFlat(value: unknown): IntegrityFlat {
  if (!isRecord(value)) return {};
  const out: Record<string, number | boolean | string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!CLOSED_WORD.test(key)) continue;
    if (typeof item === 'boolean' || isFiniteNumber(item) || isWord(item)) out[key] = item;
  }
  return out;
}

function readHealth(value: unknown): IntegrityHealth | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) malformed();
  return {
    status: wordOrNull(value.status),
    call_s: amount(value.call_s),
    live_watched_s: amount(value.live_watched_s),
    post_call: wordOrNull(value.post_call),
    post_call_video_s: amount(value.post_call_video_s),
    post_call_audio_s: amount(value.post_call_audio_s),
    face_enrol: wordOrNull(value.face_enrol),
    voice_enrol: wordOrNull(value.voice_enrol),
    cam_src_height_p50: amount(value.cam_src_height_p50),
    share_src_height_p50: amount(value.share_src_height_p50),
    stored_height: amount(value.stored_height),
    prewake: wordOrNull(value.prewake),
  };
}

function readIntervention(value: unknown): IntegrityIntervention {
  if (!isRecord(value) || !isWord(value.outcome)) malformed();
  if (value.spoken_at !== null && value.spoken_at !== undefined && !isInstant(value.spoken_at)) malformed();
  return {
    outcome: value.outcome,
    spoken_at: isInstant(value.spoken_at) ? value.spoken_at : null,
    neutral_answer_used: value.neutral_answer_used === true,
    after_check: wordOrNull(value.after_check),
    liveness_response: wordOrNull(value.liveness_response),
  };
}

/** A decision as 9.1 and 9.3 carry it, or null when it is not one. */
export function readIntegrityReview(value: unknown): IntegrityReview | null {
  if (!isRecord(value)) return null;
  const { decision, note, reviewer_label: label, at } = value;
  if (!(INTEGRITY_DECISIONS as readonly unknown[]).includes(decision)) return null;
  if (typeof label !== 'string' || label.trim() === '' || label.length > 64 || !isInstant(at)) return null;
  const text = typeof note === 'string' ? note.slice(0, NOTE_MAX) : '';
  return { decision: decision as IntegrityDecision, note: text, reviewer_label: label.trim(), at };
}

const STILL_COUNT = 3;

/**
 * R31 `evidence_frame_numbers`: whole numbers from 1 to 3, strictly ascending (so no repeats), as many as
 * `evidence_frames` says. Anything else is null, never a guess and never a refusal of the flag.
 */
function readStillNumbers(value: unknown, count: unknown): number[] | null {
  if (!Array.isArray(value) || !isCount(count) || value.length !== count || value.length > STILL_COUNT) return null;
  let previous = 0;
  for (const item of value) {
    if (!Number.isSafeInteger(item) || (item as number) <= previous || (item as number) > STILL_COUNT) return null;
    previous = item as number;
  }
  return [...(value as number[])];
}

const EVERY_STILL: readonly number[] = Object.freeze([1, 2, 3]);

/** The stills to ask for (R31): exactly the listed ones, else 1 to 3 as an older API needs. */
export function integrityStillNumbers(flag: Pick<IntegrityFlag, 'evidence_frame_numbers'>): readonly number[] {
  return flag.evidence_frame_numbers ?? EVERY_STILL;
}

function readFlag(value: unknown): IntegrityFlag {
  if (!isRecord(value)) malformed();
  const { flag_id, rule_id, started_at, ended_at, offset_ms, interventions, review } = value;
  if (!isUuid(flag_id) || !isWord(rule_id) || !isInstant(started_at)) malformed();
  if (ended_at !== null && ended_at !== undefined && !isInstant(ended_at)) malformed();
  if (offset_ms !== null && offset_ms !== undefined && !(isFiniteNumber(offset_ms) && offset_ms >= 0)) malformed();
  if (interventions !== undefined && !Array.isArray(interventions)) malformed();
  const list = (interventions ?? []) as unknown[];
  if (list.length > MAX_INTERVENTIONS) malformed();
  // A decision that is there but is not one is a broken answer, not "nobody decided".
  const decided = review === null || review === undefined ? null : readIntegrityReview(review);
  if (review !== null && review !== undefined && decided === null) malformed();
  return {
    flag_id: flag_id.toLowerCase(),
    rule_id,
    engine: wordOrNull(value.engine),
    origin: isWord(value.origin) ? value.origin : 'unknown',
    post_call_status: isWord(value.post_call_status) ? value.post_call_status : 'none',
    participant_role: wordOrNull(value.participant_role),
    started_at,
    ended_at: isInstant(ended_at) ? ended_at : null,
    offset_ms: isFiniteNumber(offset_ms) ? offset_ms : null,
    offset_estimated: value.offset_estimated === true,
    phase: wordOrNull(value.phase),
    excluded: value.excluded === true,
    // Every rule calibrates until the owner clears it (contract 9.1): an absent value is the default.
    calibrating: value.calibrating !== false,
    measured: readFlat(value.measured),
    thresholds: readFlat(value.thresholds),
    evidence_frames: isCount(value.evidence_frames) ? Math.min(value.evidence_frames, STILL_COUNT) : 0,
    evidence_frame_numbers: readStillNumbers(value.evidence_frame_numbers, value.evidence_frames),
    interventions: list.map(readIntervention),
    review: decided,
  };
}

const byTime = (a: IntegrityFlag, b: IntegrityFlag): number => {
  const apart = Date.parse(a.started_at) - Date.parse(b.started_at);
  if (apart !== 0) return apart;
  return a.flag_id < b.flag_id ? -1 : a.flag_id > b.flag_id ? 1 : 0;
};

function readTurnIndexes(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isCount))].sort((a, b) => a - b);
}

function readAttempt(value: unknown): IntegrityAttempt {
  if (!isRecord(value) || !isUuid(value.session_id)) malformed();
  const { flags } = value;
  if (flags !== undefined && !Array.isArray(flags)) malformed();
  const list = (flags ?? []) as unknown[];
  if (list.length > MAX_FLAGS_PER_ATTEMPT) malformed();
  return {
    session_id: value.session_id,
    health: readHealth(value.health),
    // Oldest first: the order of the recording.
    flags: list.map(readFlag).sort(byTime),
    integrity_turn_indexes: readTurnIndexes(value.integrity_turn_indexes),
  };
}

/** `GET /api/interview-rounds/:id/integrity`, read. Never throws. */
export function readR1Integrity(body: unknown): IntegrityRead {
  if (!isRecord(body) || !Array.isArray(body.attempts)) return { state: 'absent' };
  try {
    const attempts = (body.attempts as unknown[]).map(readAttempt);
    // Who may decide is the API's call; anything but a plain yes is no.
    return { state: 'ready', can_review: body.can_review === true, attempts };
  } catch (error) {
    if (error instanceof Malformed) return { state: 'malformed' };
    throw error;
  }
}

/**
 * Whether a failed read means "no integrity data here": the route is not deployed yet (404), the round
 * is not this person's (403), or the address can never work (400). Anything else is an error with Retry.
 */
export function integrityReadIsAbsent(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 400 || status === 403 || status === 404;
}

/**
 * Whether a read has something to show: an attempt with coverage or a flag. Only such a read draws the tab
 * by itself; an unreadable one does not (the review page draws the tab for it only when it was asked for).
 */
export function integrityHasContent(read: IntegrityRead): boolean {
  return read.state === 'ready' && read.attempts.some((a) => a.health !== null || a.flags.length > 0);
}

export interface IntegrityFrameLink {
  url: string;
  expiresInSec: number;
}

/** `GET …/frames/:n` (9.2): a signed https URL and its lifetime, or `r1_integrity_frame_malformed`. */
export function readIntegrityFrame(body: unknown): IntegrityFrameLink {
  const refuse = (): never => {
    throw new ApiError('r1_integrity_frame_malformed', 200, 'r1_integrity_frame_malformed');
  };
  if (!isRecord(body) || typeof body.url !== 'string') return refuse();
  let parsed: URL;
  try {
    parsed = new URL(body.url);
  } catch {
    return refuse();
  }
  if (parsed.protocol !== 'https:') return refuse();
  const life = isCount(body.expires_in) && body.expires_in > 0 ? Math.min(body.expires_in, 3600) : 300;
  return { url: parsed.href, expiresInSec: life };
}

/** `POST …/review` (9.3): the decision as saved, or `r1_integrity_review_malformed`. */
export function readIntegrityReviewSaved(body: unknown): IntegrityReview {
  const review = isRecord(body) ? readIntegrityReview(body.review) : null;
  if (!review) throw new ApiError('r1_integrity_review_malformed', 200, 'r1_integrity_review_malformed');
  return review;
}

export const INTEGRITY_NOTE_MAX = NOTE_MAX;

/* ── Numbers in words ─────────────────────────────────────────────── */

function num(flat: IntegrityFlat, key: string): number | null {
  const value = flat[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function word(flat: IntegrityFlat, key: string): string | null {
  const value = flat[key];
  return typeof value === 'string' ? value : null;
}

/** "42 s", "2 min 5 s", "3 min". Under half a second: "under 1 s". */
export function spanText(sec: number): string {
  const total = Math.round(Math.max(0, sec));
  if (total === 0) return 'under 1 s';
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/** 0.96 -> "96%". */
export function percentText(ratio: number): string {
  return `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`;
}

/** A number as a reader writes it: up to two decimals, no trailing zeros. */
function plain(value: number): string {
  return String(Number(value.toFixed(2)));
}

/** How long an episode lasted: the watcher's own figure, else its start and end. Null while it is open. */
function episodeSec(flag: IntegrityFlag): number | null {
  const measured = num(flag.measured, 'duration_s');
  if (measured !== null && measured >= 0) return measured;
  if (!flag.ended_at) return null;
  const apart = (Date.parse(flag.ended_at) - Date.parse(flag.started_at)) / 1000;
  return Number.isFinite(apart) && apart >= 0 ? apart : null;
}

/** How an episode ended, in words (the watcher's `measured.ended_by`). Unknown words say nothing. */
const ENDED_BY_TEXT: Readonly<Record<string, string>> = {
  face_back: ' It ended when a face was back in view.',
  single_face: ' It ended when one face was in view again.',
  face_gone: ' It ended when that face was no longer seen.',
  quiet: ' It ended after a quiet stretch.',
  voice_matches: ' It ended when the voice matched the start of the call again.',
  face_matches: ' It ended when the face matched the start of the call again.',
  camera_off: ' It ended when the camera was turned off.',
  call_end: ' It lasted until the call ended.',
  socket_lost: ' It ended when the live watch lost its connection.',
  superseded: ' It ended when the live watch moved to a new connection.',
  shutdown: ' It ended when the live watch stopped.',
  reclassified: ' It ended when the watch stopped following that participant.',
  not_candidate: ' It ended when the watch stopped following that participant.',
};

function endedBy(flag: IntegrityFlag): string {
  const ended = word(flag.measured, 'ended_by');
  return ended !== null && Object.hasOwn(ENDED_BY_TEXT, ended) ? ENDED_BY_TEXT[ended] : '';
}

/** A whole count from the watcher, or null. */
function whole(flat: IntegrityFlat, key: string): number | null {
  const value = num(flat, key);
  return value !== null && value >= 0 ? Math.round(value) : null;
}

/** A share from the watcher (0 to 1), or null for anything else. */
function share(flat: IntegrityFlat, key: string): number | null {
  const value = num(flat, key);
  return value !== null && value >= 0 && value <= 1 ? value : null;
}

/** A span in seconds from the watcher, or null. */
function seconds(flat: IntegrityFlat, key: string): number | null {
  const value = num(flat, key);
  return value !== null && value >= 0 ? value : null;
}

/**
 * The similarity figures of a same-person episode, measured only: "Similarity to the start of the call:
 * median 0.21, lowest 0.12." The rule's own limit is named as a limit, and only beside a measured figure:
 * it is never printed as if it were one.
 */
function similarityText(flag: IntegrityFlag, over: string | null): string {
  const median = num(flag.measured, 'sim_med');
  const lowest = num(flag.measured, 'sim_min');
  const parts: string[] = [];
  if (median !== null) parts.push(`median ${plain(median)}`);
  if (lowest !== null) parts.push(`lowest ${plain(lowest)}`);
  if (parts.length === 0) return '';
  const limit = num(flag.thresholds, 'sim');
  const counted = over ? `, over ${over}` : '';
  const below = limit !== null ? ` It counts as different below ${plain(limit)}.` : '';
  return ` Similarity to the start of the call: ${parts.join(', ')}${counted}.${below}`;
}

/** What a head or eye position is compared with (`measured.baseline`, R25). */
function baselineOf(flag: IntegrityFlag): 'ready' | 'provisional' | 'none' | null {
  const value = word(flag.measured, 'baseline');
  return value === 'ready' || value === 'provisional' || value === 'none' ? value : null;
}

/* ── One sentence per rule ────────────────────────────────────────── */

/*
 * Every figure below is a `measured` name from the watcher's table (app/r1-watch/README.md, contract
 * ruling R25). A rule's thresholds are never printed as if they were measured: where a figure is absent,
 * that part of the sentence is left out.
 */

type SentenceBuilder = (flag: IntegrityFlag) => string;

const SENTENCES: Readonly<Record<R1IntegrityRuleId, SentenceBuilder>> = {
  face_absent: (flag) => {
    const sec = episodeSec(flag);
    const ratio = share(flag.measured, 'absent_ratio');
    const coverage = share(flag.measured, 'frame_coverage');
    const window = seconds(flag.measured, 'window_s');
    let start = '';
    if (ratio !== null) {
      start = ` When it began, there was no face in ${percentText(ratio)} of the frames that arrived${window !== null ? ` over ${spanText(window)}` : ''}`;
      if (coverage !== null) start += `, and ${percentText(coverage)} of the expected frames arrived`;
      start += '.';
    }
    const head = sec !== null ? `No face was seen on the camera for ${spanText(sec)}.` : 'No face was seen on the camera.';
    return `${head}${start}${endedBy(flag)}`;
  },
  faces_multiple: (flag) => {
    const faces = whole(flag.measured, 'faces_max');
    const hits = whole(flag.measured, 'hits');
    const window = whole(flag.measured, 'window');
    const sec = episodeSec(flag);
    const who = faces === null || faces < 2 ? 'More than one face was' : faces === 2 ? '2 faces were' : `Up to ${faces} faces were`;
    const start =
      hits !== null && window !== null && window > 0 && hits <= window
        ? ` When it began, more than one face was seen in ${hits} of the last ${window} frames checked.`
        : '';
    return `${who} in view of the camera${sec !== null ? ` for ${spanText(sec)}` : ''}.${start}${endedBy(flag)}`;
  },
  still_face_in_view: (flag) => {
    const still = seconds(flag.measured, 'still_s');
    const presence = share(flag.measured, 'presence');
    const seen = presence !== null ? ` (seen in ${percentText(presence)} of the frames over that time)` : '';
    return (
      `A second face stayed in view without moving${still !== null ? ` for ${spanText(still)}` : ''}${seen}. ` +
      `It may be a photo or a poster in the background.${endedBy(flag)}`
    );
  },
  head_turned_while_speaking: (flag) => {
    const speech = seconds(flag.measured, 'speech_s');
    const turned = seconds(flag.measured, 'turned_s');
    const ratio = share(flag.measured, 'turned_ratio');
    const yaw = num(flag.measured, 'yaw_delta_med_deg');
    const pitch = num(flag.measured, 'pitch_delta_med_deg');
    const lead = speech !== null ? `During an answer of ${spanText(speech)}, the head` : 'During an answer, the head';
    const span = turned !== null ? ` for ${spanText(turned)}` : '';
    const part = ratio !== null ? ` (${percentText(ratio)} of the time the face was in view)` : '';
    const angles: string[] = [];
    if (yaw !== null && Math.abs(yaw) >= 1) angles.push(`${Math.round(Math.abs(yaw))}° to the side`);
    if (pitch !== null && Math.abs(pitch) >= 1) angles.push(`${Math.round(Math.abs(pitch))}° up or down`);
    // What the angles are measured from: only a settled reference is "their own usual position".
    const against = {
      ready: ', against the candidate’s own usual position',
      provisional: ', against an early reading of the candidate’s usual position that had not settled yet',
      none: ', against facing the camera straight on, because the candidate’s usual position had not been measured yet',
    };
    const baseline = baselineOf(flag);
    const typical = angles.length > 0 ? ` Typical turn: ${angles.join(', ')}${baseline ? against[baseline] : ''}.` : '';
    return `${lead} was turned away from the camera${span}${part}.${typical}`;
  },
  eyes_away_while_speaking: (flag) => {
    const speech = seconds(flag.measured, 'speech_s');
    const away = seconds(flag.measured, 'away_s');
    const ratio = share(flag.measured, 'away_ratio');
    const small = whole(flag.measured, 'small_eye_samples');
    const headOut = whole(flag.measured, 'head_out_samples');
    // What the eyes are measured from: only a settled reference is "their usual position".
    const from = { ready: 'their usual position', provisional: 'an early reading of their usual position', none: 'the centre' };
    const reference = { ready: '', provisional: ' That reading had not settled yet.', none: ' Their usual position had not been measured yet.' };
    const baseline = baselineOf(flag);
    const lead = speech !== null ? `During an answer of ${spanText(speech)}, the eyes` : 'During an answer, the eyes';
    const span = away !== null ? ` for ${spanText(away)}` : '';
    const part = ratio !== null ? ` (${percentText(ratio)} of the time they could be measured)` : '';
    const left: string[] = [];
    if (headOut !== null && headOut > 0) left.push('In some frames the head was turned too far to measure the eyes.');
    if (small !== null && small > 0) left.push('In some frames the eyes were too small to measure.');
    const note = baseline ? reference[baseline] : '';
    return `${lead} were away from ${baseline ? from[baseline] : 'their reference position'}${span}${part}.${note}${left.length > 0 ? ` ${left.join(' ')}` : ''}`;
  },
  speech_without_lip_movement: (flag) => {
    const voiced = seconds(flag.measured, 'voiced_s');
    const measuredSec = seconds(flag.measured, 'measured_s');
    const ratio = share(flag.measured, 'lip_moving_ratio');
    if (voiced === null && ratio === null) return 'Speech on the candidate’s microphone came with little lip movement on camera.';
    const lead = voiced !== null ? `During ${spanText(voiced)} of speech on the candidate’s microphone` : 'During speech on the candidate’s microphone';
    const lips = ratio !== null ? `, the lips were seen moving for ${percentText(ratio)} of the time they could be measured` : ', the lips were seen moving very little';
    const measurable = measuredSec !== null ? ` (${spanText(measuredSec)} could be measured)` : '';
    return `${lead}${lips}${measurable}.`;
  },
  voice_mismatch: (flag) => {
    const bad = whole(flag.measured, 'bad_windows');
    const windows = whole(flag.measured, 'windows');
    // When the voice matched again, the end replaced `windows` and the similarity figures with the whole
    // episode's; otherwise they are still the ones from its start.
    const matchedAgain = word(flag.measured, 'ended_by') === 'voice_matches';
    let count = '';
    if (bad !== null && !matchedAgain && windows !== null && windows > 0 && bad <= windows) {
      count = ` It differed in ${bad} of the last ${windows} three-second stretches of speech.`;
    } else if (bad !== null) {
      count = ` It began when ${bad} three-second stretches of speech differed.`;
    }
    const over = matchedAgain && windows !== null && windows > 0 ? `${windows} stretches` : null;
    return (
      'The voice on the candidate’s microphone measured as different from the voice at the start of the call.' +
      `${count}${similarityText(flag, over)}${endedBy(flag)}`
    );
  },
  face_mismatch: (flag) => {
    const bad = whole(flag.measured, 'bad_checks');
    const checks = whole(flag.measured, 'checks');
    const px = num(flag.measured, 'face_px_med');
    const matchedAgain = word(flag.measured, 'ended_by') === 'face_matches';
    const count = bad !== null ? ` It began when ${bad} ${bad === 1 ? 'check' : 'checks in a row'} differed.` : '';
    const over = matchedAgain && checks !== null && checks > 0 ? `${checks} ${checks === 1 ? 'check' : 'checks'}` : null;
    const size = px !== null && px > 0 ? ` The face was about ${Math.round(px)} pixels tall in those checks.` : '';
    return (
      'The face on camera measured as different from the face at the start of the call.' +
      `${count}${similarityText(flag, over)}${size}${endedBy(flag)}`
    );
  },
  identity_after_rejoin: (flag) => {
    const lead = 'After the candidate’s connection left the call and a participant joined again';
    const face = word(flag.measured, 'face_result');
    const voice = word(flag.measured, 'voice_result');
    const results: string[] = [];
    if (face === 'differ') {
      const best = num(flag.measured, 'face_sim_max');
      const checks = whole(flag.measured, 'face_checks');
      const figure = best !== null ? ` (best similarity ${plain(best)}${checks !== null && checks > 0 ? ` over ${checks} ${checks === 1 ? 'check' : 'checks'}` : ''})` : '';
      results.push(`the face measured as different from the start of the call${figure}`);
    } else if (face === 'match') {
      results.push('the face matched the start of the call');
    } else if (face === 'none') {
      results.push('the face could not be compared');
    }
    if (voice === 'differ') {
      const median = num(flag.measured, 'voice_sim_med');
      const windows = whole(flag.measured, 'voice_windows');
      const figure =
        median !== null ? ` (median similarity ${plain(median)}${windows !== null && windows > 0 ? ` over ${windows} three-second stretches` : ''})` : '';
      results.push(`the voice measured as different from the start of the call${figure}`);
    } else if (voice === 'match') {
      results.push('the voice matched the start of the call');
    } else if (voice === 'none') {
      results.push('the voice could not be compared');
    }
    // An older watcher without the two results: the rule's own definition, and no more.
    if (results.length === 0) return `${lead}, the face or voice measured as different from the start of the call.`;
    return `${lead}, ${results.join(', and ')}.`;
  },
  candidate_unclear: (flag) => {
    const humans = whole(flag.measured, 'humans');
    const guests = whole(flag.measured, 'guests');
    let count = '';
    if (humans !== null && humans > 0) {
      count = `: ${humans} ${humans === 1 ? 'person was' : 'people were'} in the call`;
      if (guests !== null && guests > 0 && guests <= humans) count += `, ${guests} of them ${guests === 1 ? 'a guest' : 'guests'}`;
    }
    return `It was not clear which participant was the candidate${count}. The checks ran on every guest.`;
  },
  participant_joined: (flag) => {
    const sec = episodeSec(flag);
    const host = flag.measured.is_host === true || flag.participant_role === 'host';
    const who = host ? 'A meeting host joined the call' : 'Another person joined the call';
    return `${who}${sec !== null ? ` and stayed ${spanText(sec)}` : ''}.`;
  },
  other_participant_speech: (flag) => {
    const voiced = seconds(flag.measured, 'voiced_s');
    const window = seconds(flag.measured, 'window_s');
    // After a quiet stretch ends it, `voiced_s` is the speech of the whole episode; before that (and when
    // the call ends first) it is the speech in the window that started it.
    if (word(flag.measured, 'ended_by') === 'quiet') {
      const sec = episodeSec(flag);
      const total = voiced !== null ? ` for ${spanText(voiced)}${sec !== null ? ` over ${spanText(sec)}` : ''}` : '';
      return `Another participant spoke${total}.${endedBy(flag)}`;
    }
    const within = voiced !== null ? ` for ${spanText(voiced)}${window !== null ? ` within ${spanText(window)}` : ''}` : '';
    return `Another participant spoke${within}.${endedBy(flag)}`;
  },
};

/** The flag in one plain sentence, with its measured values. */
export function integrityFlagSentence(flag: IntegrityFlag): string {
  return isIntegrityRuleId(flag.rule_id)
    ? SENTENCES[flag.rule_id](flag)
    : 'An observation this page does not have words for yet.';
}

/**
 * A7 and R12: the voice and face results side by side, from `measured.other_modality` (exactly
 * `differs`, `matches` or `unavailable`). "Both differ" only when the other measure differed too; one
 * alone is shown as the weaker result. Null when the API sent nothing to fuse, or a value outside the
 * contract (never a guess).
 */
export function fusedSamePersonNote(flag: IntegrityFlag): { short: string; sentence: string } | null {
  const raw = flag.measured.other_modality;
  if (raw !== 'differs' && raw !== 'matches' && raw !== 'unavailable') return null;
  if (flag.rule_id === 'identity_after_rejoin') return fusedRejoinNote(flag, raw);
  if (flag.rule_id !== 'voice_mismatch' && flag.rule_id !== 'face_mismatch') return null;
  const voice = flag.rule_id === 'voice_mismatch';
  const other: 'face' | 'voice' = voice ? 'face' : 'voice';
  const own: 'face' | 'voice' = voice ? 'voice' : 'face';
  if (raw === 'differs') {
    return {
      short: 'Voice and face both differ',
      sentence: `The ${other} also measured as different over the same stretch: voice and face both differ.`,
    };
  }
  if (raw === 'matches') {
    const checks = whole(flag.measured, 'other_checks');
    const ok = share(flag.measured, 'other_ok_ratio');
    const figure = checks !== null && checks > 0 && ok !== null ? ` (in ${percentText(ok)} of ${checks} ${checks === 1 ? 'check' : 'checks'})` : '';
    return {
      short: `Only the ${own} differs`,
      sentence: `The ${other} matched over the same stretch${figure}: only the ${own} differs, which is a weaker result.`,
    };
  }
  return {
    short: `${other === 'face' ? 'Face' : 'Voice'} not compared`,
    sentence: `The ${other} gave no clear result over the same stretch, so only the ${own} result is known.`,
  };
}

/** R12 for `identity_after_rejoin`: both results are in the one flag. */
function fusedRejoinNote(flag: IntegrityFlag, raw: 'differs' | 'matches' | 'unavailable'): { short: string; sentence: string } {
  const face = word(flag.measured, 'face_result');
  const voice = word(flag.measured, 'voice_result');
  if (raw === 'differs') {
    return { short: 'Voice and face both differ', sentence: 'The face and the voice both measured as different: voice and face both differ.' };
  }
  const differing = face === 'differ' && voice !== 'differ' ? 'face' : voice === 'differ' && face !== 'differ' ? 'voice' : null;
  if (raw === 'matches') {
    return differing
      ? {
          short: `Only the ${differing} differs`,
          sentence: `The ${differing === 'face' ? 'voice' : 'face'} matched: only the ${differing} differs, which is a weaker result.`,
        }
      : { short: 'Only one differs', sentence: 'One of the face and the voice matched: only one differs, which is a weaker result.' };
  }
  return differing
    ? {
        short: `${differing === 'face' ? 'Voice' : 'Face'} not compared`,
        sentence: `The ${differing === 'face' ? 'voice' : 'face'} could not be compared, so only the ${differing} result is known.`,
      }
    : { short: 'Only one compared', sentence: 'Only one of the face and the voice could be compared, so only that result is known.' };
}

/* ── Where a flag came from ───────────────────────────────────────── */

export function integrityOriginText(flag: Pick<IntegrityFlag, 'origin' | 'post_call_status'>): string {
  if (flag.origin === 'both' || (flag.origin === 'live' && flag.post_call_status === 'confirmed')) {
    return 'Seen live and confirmed when checked again after the call.';
  }
  if (flag.origin === 'live') {
    return flag.post_call_status === 'not_confirmed' ? 'Seen live. Not confirmed when checked again after the call.' : 'Seen live.';
  }
  if (flag.origin === 'post_call') return 'Found when checked again after the call.';
  return 'Where this came from was not recorded.';
}

/* ── When it does not count ───────────────────────────────────────── */

/** Why an excluded flag is not counted (R5: inside the transition phase, the briefing). */
export function integrityExclusionText(flag: Pick<IntegrityFlag, 'excluded' | 'phase'>): string | null {
  if (!flag.excluded) return null;
  return flag.phase === 'transition' ? 'Not counted: during the briefing.' : 'Not counted.';
}

const CARD_RULES: ReadonlySet<string> = new Set(['head_turned_while_speaking', 'eyes_away_while_speaking']);

/** The compact scenario card is on Lexy's video in the role-play (design §5): said beside a head or eye flag. */
export function integrityCardNote(flag: Pick<IntegrityFlag, 'rule_id' | 'phase' | 'excluded'>): string | null {
  return !flag.excluded && flag.phase === 'roleplay' && CARD_RULES.has(flag.rule_id)
    ? 'Lexy’s video showed a short scenario card at this point in the role-play.'
    : null;
}

/* ── What Lexy did ────────────────────────────────────────────────── */

/** A moment of the episode, as a position in the recording, or null when it cannot be placed. */
export function integrityMomentSec(flag: Pick<IntegrityFlag, 'offset_ms' | 'started_at'>, iso: string | null): number | null {
  if (flag.offset_ms === null || !iso) return null;
  const apart = Date.parse(iso) - Date.parse(flag.started_at);
  if (!Number.isFinite(apart)) return null;
  return Math.max(0, (flag.offset_ms + apart) / 1000);
}

const OUTCOME_TEXT: Readonly<Record<string, string>> = {
  cleared_first: 'Lexy was about to speak, but it ended first, so she said nothing.',
  no_clean_point: 'Lexy was going to speak, but no pause came in time, so she said nothing.',
  cap: 'Lexy said nothing: she had already spoken as often as allowed in this interview.',
  phase_blocked: 'Lexy said nothing: she does not speak about this at that point in the interview.',
  paused: 'Lexy said nothing: the interview was paused.',
  observe_only: 'Lexy would have spoken here, but the checks were only observing, so she said nothing.',
};

const AFTER_TEXT: Readonly<Record<string, string>> = {
  resolved: 'Afterwards, it stopped.',
  persisted: 'Afterwards, it continued.',
  unknown: 'Whether it continued afterwards could not be measured.',
};

const AFTER_SAME_PERSON_TEXT: Readonly<Record<string, string>> = {
  resolved: 'After the routine check, the measurements matched the start of the call.',
  persisted: 'After the routine check, the measurements still differed from the start of the call.',
  unknown: 'Whether the measurements matched after the routine check could not be measured.',
};

const LIVENESS_TEXT: Readonly<Record<string, string>> = {
  done: 'Routine check: the head turned and came back, and a voice answered, within 15 s.',
  not_done: 'Routine check: the head turn and answer were not seen within 15 s.',
  unknown: 'Routine check: whether it was done could not be measured.',
};

/**
 * What happened when the rule asked Lexy to speak, in plain sentences: whether she spoke and what came
 * next. One list per intervention; nothing when the rule never asked her.
 */
export function integrityInterventionLines(
  flag: Pick<IntegrityFlag, 'rule_id' | 'offset_ms' | 'started_at'>,
  intervention: IntegrityIntervention,
): string[] {
  const lines: string[] = [];
  if (intervention.outcome === 'spoken') {
    const at = integrityMomentSec(flag, intervention.spoken_at);
    lines.push(at !== null ? `Lexy spoke at ${clockText(at)}.` : 'Lexy spoke.');
    if (intervention.neutral_answer_used) lines.push('The candidate asked about it, and Lexy gave her routine answer once.');
  } else {
    lines.push(OUTCOME_TEXT[intervention.outcome] ?? 'What Lexy did here was recorded in a form this page does not know.');
  }
  if (intervention.liveness_response) {
    lines.push(LIVENESS_TEXT[intervention.liveness_response] ?? LIVENESS_TEXT.unknown);
  }
  if (intervention.after_check) {
    const words = SAME_PERSON_RULES.has(flag.rule_id) ? AFTER_SAME_PERSON_TEXT : AFTER_TEXT;
    lines.push(words[intervention.after_check] ?? words.unknown);
  }
  return lines;
}

/** Lexy's line for a rule, or null when it has none. Shown only when she spoke. */
export function integrityLine(ruleId: string): string | null {
  return isIntegrityRuleId(ruleId) ? (INTEGRITY_LINES[ruleId] ?? null) : null;
}

/* ── Coverage ─────────────────────────────────────────────────────── */

/** "23 of 24 min", or in seconds for a call under a minute. A part never rounds up to the whole. */
function partOf(part: number, whole: number): string {
  if (whole < 60) return `${Math.round(Math.min(part, whole))} of ${Math.round(whole)} s`;
  const wholeMin = Math.round(whole / 60);
  let partMin = Math.round(Math.min(part, whole) / 60);
  if (part < whole && partMin >= wholeMin) partMin = Math.max(0, wholeMin - 1);
  return `${partMin} of ${wholeMin} min`;
}

function minutesText(sec: number): string {
  return sec < 60 ? `${Math.round(sec)} s` : `${Math.round(sec / 60)} min`;
}

const ENROL_TEXT: Readonly<Record<'face' | 'voice', Readonly<Record<string, string>>>> = {
  face: {
    insufficient: 'Too few clear face frames to compare the face across the call.',
    restarted: 'The face reference was taken again after a reconnect.',
  },
  voice: {
    insufficient: 'Too little clear speech to compare the voice across the call.',
    restarted: 'The voice reference was taken again after a reconnect.',
  },
};

/* ── Checks that never ran (R32) ─────────────────────────────────── */

/** R32: the API made a bot for the attempt, and no health from the live checks ever arrived. */
export const NEVER_CONNECTED = 'never_connected';

/** The one line an attempt whose checks did not run gets on the Integrity tab, in place of everything else. */
export const INTEGRITY_NOT_RUN_TEXT = 'The integrity checks did not run for this attempt, so there is nothing to review here.';

/**
 * Whether the integrity checks did not run for an attempt at all (R32): the live checks never connected,
 * nothing was flagged, and no check after the call ran (verified or failed) or is running either. Such an attempt is shown
 * with `INTEGRITY_NOT_RUN_TEXT` alone: no coverage, no observations, no frames, no decision. One the
 * live checks missed but that has a flag, or a check after the call, is shown as every other attempt is.
 */
export function integrityChecksDidNotRun(attempt: Pick<IntegrityAttempt, 'health' | 'flags'>): boolean {
  const { health, flags } = attempt;
  if (health === null || health.status !== NEVER_CONNECTED || flags.length > 0) return false;
  // A check after the call that failed did run: the attempt is shown as usual, with the line that says so.
  return health.post_call !== 'verified' && health.post_call !== 'pending' && health.post_call !== 'failed';
}

/**
 * The coverage line for health `prewake: failed`: the wake that ran about 4 minutes before the slot did not
 * see every machine ready within its 120 s. The checks may still have been ready in time, so it says "not
 * confirmed" and "may", never that the start was missed.
 */
export const INTEGRITY_NOT_READY_TEXT =
  'The live checks were not confirmed ready before the interview started, so its first part may not have been watched live.';

/** The attempt's coverage, as plain lines. A2: reads correctly with the after-call check off. */
export function integrityHealthLines(health: IntegrityHealth | null): string[] {
  if (!health) return ['No coverage report was received for this attempt.'];
  const lines: string[] = [];
  const call = health.call_s;
  const watched = health.live_watched_s;
  // R32: the live checks never connected; whatever counts came with it, nothing was watched live.
  if (health.status === NEVER_CONNECTED) lines.push('Not watched live: the live checks did not run.');
  else if (watched !== null && watched === 0) lines.push('Not watched live.');
  else if (watched !== null && call !== null && call > 0) lines.push(`Watched live ${partOf(watched, call)}.`);
  else if (watched !== null) lines.push(`Watched live for ${minutesText(watched)}.`);
  // The wake before the interview was not confirmed (`prewake: failed`), so the checks may have come in
  // late. Not said where the line above already settles it: nothing was watched live (never connected,
  // or a watch of zero), or the whole call was (a failed wake can still be ready in time).
  const wholeCallWatched = watched !== null && call !== null && call > 0 && watched >= call;
  if (health.prewake === 'failed' && health.status !== NEVER_CONNECTED && watched !== 0 && !wholeCallWatched) {
    lines.push(INTEGRITY_NOT_READY_TEXT);
  }

  switch (health.post_call) {
    case 'verified': {
      const video = health.post_call_video_s;
      const audio = health.post_call_audio_s;
      if (video !== null && video > 0) lines.push(`Checked again after the call: ${call !== null && call > 0 ? partOf(video, call) : minutesText(video)}.`);
      else if (audio !== null && audio > 0) lines.push(`Checked again after the call, audio only: ${call !== null && call > 0 ? partOf(audio, call) : minutesText(audio)}.`);
      else lines.push('Checked again after the call.');
      break;
    }
    case 'pending':
      lines.push('The check after the call is still running.');
      break;
    case 'failed':
      lines.push('The check after the call could not be completed.');
      break;
    case 'off':
      lines.push('Not checked again after the call: that check is off, so everything here is from the live watch.');
      break;
    default:
      break;
  }

  const quality: string[] = [];
  if (health.stored_height !== null && health.stored_height > 0) quality.push(`Stored ${Math.round(health.stored_height)}p.`);
  if (health.cam_src_height_p50 !== null && health.cam_src_height_p50 > 0) quality.push(`Camera source mostly ${Math.round(health.cam_src_height_p50)}p.`);
  if (health.share_src_height_p50 !== null && health.share_src_height_p50 > 0) quality.push(`Screen share source ${Math.round(health.share_src_height_p50)}p.`);
  if (quality.length > 0) lines.push(quality.join(' '));

  if (health.status === 'lost') lines.push('The live watch lost its connection before the call ended.');
  for (const kind of ['face', 'voice'] as const) {
    const value = kind === 'face' ? health.face_enrol : health.voice_enrol;
    const text = value ? ENROL_TEXT[kind][value] : undefined;
    if (text) lines.push(text);
  }
  return lines;
}

/* ── The moment on the recording ──────────────────────────────────── */

/** "Play from" starts this long before the moment, so the reader sees what led to it. */
export const INTEGRITY_PLAY_LEAD_SEC = 3;

/** The flag's own position in the recording, in seconds, or null. */
export function integrityFlagSec(flag: Pick<IntegrityFlag, 'offset_ms'>): number | null {
  return flag.offset_ms === null ? null : flag.offset_ms / 1000;
}

/**
 * Where "Play from" starts: three seconds before the moment, never before the start, and never past the
 * end of the recording when its length is known (a moment after the end plays the last seconds).
 */
export function integrityPlaySec(flag: Pick<IntegrityFlag, 'offset_ms'>, endSec: number | null = null): number | null {
  const sec = integrityFlagSec(flag);
  if (sec === null) return null;
  const within = endSec !== null && Number.isFinite(endSec) && endSec > 0 ? Math.min(sec, endSec) : sec;
  return Math.max(0, within - INTEGRITY_PLAY_LEAD_SEC);
}

/** "12:03", or "≈12:03" when the position is an estimate. */
export function integrityClock(sec: number, estimated: boolean): string {
  return `${estimated ? '≈' : ''}${clockText(sec)}`;
}

/* ── The decision ─────────────────────────────────────────────────── */

export const INTEGRITY_DECISION_LABELS: Readonly<Record<IntegrityDecision, string>> = {
  no_concern: 'No concern',
  concern: 'Concern',
  unclear: 'Unclear',
};

/** "you" or "Reviewer 1a2b", as the R1 review notes name people. */
export function integrityReviewerText(label: string): string {
  return label === 'You' ? 'you' : label;
}

/**
 * Whether a failed save may still have been recorded: a server error or no answer at all. A refusal (4xx)
 * changed nothing.
 */
export function integrityReviewUncertain(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return !(typeof status === 'number' && status >= 400 && status < 500);
}

/**
 * Why a decision could not be saved, in words. "Nothing was changed" only where that is known: after a
 * server error the decision may have been recorded, so the page reads it again instead.
 */
export function integrityReviewErrorText(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 403) return 'Your role cannot record a decision on this interview.';
  if (status === 404) return 'This observation is no longer available, so the decision was not saved.';
  if (status === 400) return 'The decision was not accepted. Check the note is at most 1000 characters and try again.';
  if (!integrityReviewUncertain(error)) return 'The decision could not be saved. Nothing was changed; try again.';
  return 'The save could not be confirmed, so the decision may or may not have been recorded. The latest decision below is read again; save again if it is not yours.';
}
