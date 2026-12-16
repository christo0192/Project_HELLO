/**
 * Ask Hiku, "alive" (M047, ruling R70): Hiku the character, as pure rules. The drawing is the lazily
 * loaded engine (components/hiku/character/hiku-character-engine.ts: the Rive glow as the body, eyes and
 * a shell of points in code) over a CSS version that is always there (styles/hiku-alive.css).
 *
 * Moods, strongest first:
 *   - worried:   a halt, an error or Hiku switched off; still, no bounce;
 *   - success:   one calm bloom after a confirmed action went through;
 *   - found:     a quick spark when a tool result or the reply lands;
 *   - thinking:  the bands turn, the eyes wander up (a turn is on its way);
 *   - listening: leans in and ripples while the person types;
 *   - asleep:    nothing has happened for a while (any movement wakes it);
 *   - idle:      breathes, blinks, looks around, looks at the pointer.
 */

export type HikuMood = 'idle' | 'listening' | 'thinking' | 'found' | 'success' | 'worried' | 'asleep';

export const HIKU_MOODS: readonly HikuMood[] = ['idle', 'listening', 'thinking', 'found', 'success', 'worried', 'asleep'];

/** How long a moment lasts before the character goes back to what the page says. */
export const HIKU_FOUND_MS = 900;
export const HIKU_SUCCESS_MS = 1_800;
/** Typing counts as listening for this long after the last key. */
export const HIKU_LISTEN_MS = 1_500;
/** No input, pointer, key or scroll for this long: asleep (and the engine stops drawing). */
export const HIKU_SLEEP_MS = 60_000;
/** At most 30 frames a second. */
export const HIKU_FRAME_MS = 1000 / 30;
/** The Rive body must be drawing within this long, or the CSS character stays. */
export const HIKU_LOAD_TIMEOUT_MS = 12_000;

/** A moment the page saw, and when (ms since the epoch). */
export interface HikuMoment {
  kind: 'found' | 'success';
  at: number;
}

/** What the page knows that the character follows. */
export interface HikuMoodFacts {
  /** A halt, an error reply, Hiku switched off, a lost connection. */
  problem: boolean;
  /** A message, a Confirm or a turn is on its way. */
  waiting: boolean;
  /** The last moment (a reply landed, an action went through), if any. */
  moment: HikuMoment | null;
  /** When the person last typed (ms since the epoch), or null. */
  typedAt: number | null;
  /** When anything last happened on the page (ms since the epoch). */
  activeAt: number;
  now: number;
}

/** The character's mood now. Strongest first: a problem, a fresh moment, a wait, typing, sleep. */
export function hikuMood(f: HikuMoodFacts): HikuMood {
  if (f.problem) return 'worried';
  if (f.moment) {
    const age = f.now - f.moment.at;
    if (f.moment.kind === 'success' && age >= 0 && age < HIKU_SUCCESS_MS) return 'success';
    if (f.moment.kind === 'found' && age >= 0 && age < HIKU_FOUND_MS) return 'found';
  }
  if (f.waiting) return 'thinking';
  if (f.typedAt !== null && f.now - f.typedAt < HIKU_LISTEN_MS) return 'listening';
  if (f.now - f.activeAt >= HIKU_SLEEP_MS) return 'asleep';
  return 'idle';
}

/** Moods that never bounce or sparkle (plain, still). */
export function hikuMoodIsStill(mood: HikuMood): boolean {
  return mood === 'worried' || mood === 'asleep';
}

/**
 * What a click on the character does: a surprise of 1 to 1.5 s, never the same twice in a row. A
 * somersault with the shell trailing; splitting into three small Hikus that bump back together; a wink
 * with a ring of points bursting out and returning; a burst of confetti.
 */
export const HIKU_SURPRISES = ['somersault', 'split', 'wink', 'confetti'] as const;
export type HikuSurprise = (typeof HIKU_SURPRISES)[number];

/** The next surprise after `previous` (`roll` in [0, 1); a different one each time). */
export function nextSurprise(previous: HikuSurprise | null, roll: number): HikuSurprise {
  const choices = HIKU_SURPRISES.filter((s) => s !== previous);
  const i = Math.min(choices.length - 1, Math.max(0, Math.floor(roll * choices.length)));
  return choices[i];
}

/** How long a surprise plays (it never flashes: one movement, then rest). */
export const HIKU_SURPRISE_MS: Record<HikuSurprise, number> = { somersault: 1_200, split: 1_300, wink: 1_300, confetti: 1_200 };

/** What decides whether the engine may draw right now. */
export interface HikuRunFacts {
  visible: boolean;
  hidden: boolean;
  reducedMotion: boolean;
  idleMs: number;
}

/** Draw only on screen, in a visible tab, with motion allowed, and while the person is around. */
export function hikuShouldRun(f: HikuRunFacts): boolean {
  if (!f.visible || f.hidden || f.reducedMotion) return false;
  return f.idleMs < HIKU_SLEEP_MS;
}

/** The shell's points: fewer on a small screen or a small character. */
export function hikuPointCount(sizePx: number): number {
  if (sizePx < 120) return 70;
  if (sizePx < 220) return 160;
  return 260;
}

/**
 * Where the eyes look (each in -1..1), toward a point on the page, from the character's centre.
 * Far points saturate; a point on the character itself looks straight ahead.
 */
export function hikuLook(centre: { x: number; y: number }, target: { x: number; y: number } | null, reach = 360): { x: number; y: number } {
  if (!target) return { x: 0, y: 0 };
  const dx = target.x - centre.x;
  const dy = target.y - centre.y;
  const d = Math.hypot(dx, dy);
  if (d < 1) return { x: 0, y: 0 };
  const k = Math.min(1, d / reach);
  return { x: (dx / d) * k, y: (dy / d) * k };
}
