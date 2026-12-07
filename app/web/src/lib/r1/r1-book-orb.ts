/**
 * Lexy's orb on the public booking pages, `/book` and `/book/manage` ("Same Lexy", owner-approved
 * 2026-12-07): the pure rules. The orb is decoration only (aria-hidden, never focusable, never
 * announced); these functions decide how it looks from facts the pages already hold, when it may
 * animate, and how many points it draws. The drawing itself is the lazily loaded engine
 * (components/candidate-r1/r1-book-orb-engine.ts).
 */

/**
 * How the orb looks:
 *   - loading:   small, growing in, while the times (or the booking) are read;
 *   - idle:      glowing steadily, the form or the card is ready;
 *   - think:     the points sort into turning bands, a booking or a change is on its way;
 *   - confirmed: slower and calm, with one bloom, the interview is booked or moved;
 *   - dim:       grey, a problem is showing (a field error, a refused or failed outcome).
 */
export type R1BookOrbMode = 'loading' | 'idle' | 'think' | 'confirmed' | 'dim';

/** What a page knows that the orb follows. */
export interface R1BookOrbFacts {
  /** The page is reading what it needs before it can show the form or the booking. */
  loading: boolean;
  /** A booking, a move, a cancel or an agreement is on its way. */
  busy: boolean;
  /** The interview was booked or moved: the outcome card is showing. */
  confirmed: boolean;
  /** A problem is showing: a field error, the time-taken notice, or a refused or failed outcome. */
  problem: boolean;
}

/** The orb's mode for a page's facts. Loading wins, then busy, then the outcome, then a problem. */
export function r1BookOrbMode(facts: R1BookOrbFacts): R1BookOrbMode {
  if (facts.loading) return 'loading';
  if (facts.busy) return 'think';
  if (facts.confirmed) return 'confirmed';
  if (facts.problem) return 'dim';
  return 'idle';
}

/** Why the orb fell back to the plain glowing core. A closed list; never shown or logged. */
export const R1_BOOK_ORB_FAILURES = [
  'unsupported',
  'chunk_load',
  'canvas_unsupported',
  'wasm_load',
  'riv_load',
  'riv_shape',
  'load_timeout',
  'frame_error',
] as const;

export type R1BookOrbFailure = (typeof R1_BOOK_ORB_FAILURES)[number];

/** The Rive orb must be drawing within this long of the page mounting, or the plain core stays. */
export const R1_BOOK_ORB_LOAD_TIMEOUT_MS = 12_000;

/** At most 30 frames a second. */
export const R1_BOOK_ORB_FRAME_MS = 1000 / 30;

/** No input, pointer, key or scroll for this long: the orb stops animating until the next one. */
export const R1_BOOK_ORB_IDLE_MS = 60_000;

/** What decides whether the orb may animate right now. */
export interface R1BookOrbRunFacts {
  /** The orb is on screen (IntersectionObserver). */
  visible: boolean;
  /** The tab is hidden (`document.hidden`). */
  hidden: boolean;
  /** The person asked for reduced motion: the orb is drawn still. */
  reducedMotion: boolean;
  /** Milliseconds since the last input, pointer, key or scroll on the page. */
  idleMs: number;
}

/** Animate only when on screen, in a visible tab, with motion allowed and the person not long idle. */
export function r1BookOrbShouldRun(facts: R1BookOrbRunFacts): boolean {
  if (!facts.visible || facts.hidden || facts.reducedMotion) return false;
  return facts.idleMs < R1_BOOK_ORB_IDLE_MS;
}

/** The shell of points around the orb: the most on a laptop. */
export const R1_BOOK_ORB_MAX_POINTS = 560;
/** The least the shell ever draws. */
export const R1_BOOK_ORB_MIN_POINTS = 140;

/**
 * How many points to draw for an orb of radius `radiusPx` (CSS pixels): fewer on a small orb (the
 * phone header's 96 px mark draws the minimum), never more than the laptop's 560.
 */
export function r1BookOrbPoints(radiusPx: number): number {
  if (!Number.isFinite(radiusPx) || radiusPx <= 0) return R1_BOOK_ORB_MIN_POINTS;
  const scaled = Math.round((R1_BOOK_ORB_MAX_POINTS * radiusPx) / 90);
  return Math.min(R1_BOOK_ORB_MAX_POINTS, Math.max(R1_BOOK_ORB_MIN_POINTS, scaled));
}

/** The orb's radius for its box: a quarter of the shorter side, less a margin for the shell. */
export function r1BookOrbRadius(width: number, height: number): number {
  const side = Math.min(width, height);
  return side > 0 ? side / 4.3 : 0;
}
