/**
 * Why the glow tile gave up and the classic tile took over. A closed list: the one log line the
 * tile ever writes carries one of these labels and nothing else (no caption text, no names, no
 * URL, no error message).
 */
export const R1_GLOW_FAILURES = [
  'chunk_load',
  'canvas_unsupported',
  'wasm_load',
  'riv_load',
  'riv_shape',
  'load_timeout',
  'frame_error',
  'frame_stall',
  'render_error',
] as const;

export type R1GlowFailure = (typeof R1_GLOW_FAILURES)[number];

/** The log line's fixed prefix. */
export const R1_GLOW_FALLBACK_LOG = 'r1_meet_tile_fallback';

let logged = false;

/** Log the fallback once per page, as `r1_meet_tile_fallback <label>`. Never throws. */
export function logR1GlowFallback(reason: R1GlowFailure, sink: Pick<Console, 'warn'> = console): void {
  if (logged) return;
  logged = true;
  const label = (R1_GLOW_FAILURES as readonly string[]).includes(reason) ? reason : 'render_error';
  try {
    sink.warn(`${R1_GLOW_FALLBACK_LOG} ${label}`);
  } catch {
    // A console that throws is not worth anything else.
  }
}

/** Tests only: allow the next fallback to log again. */
export function resetR1GlowFallbackLog(): void {
  logged = false;
}
