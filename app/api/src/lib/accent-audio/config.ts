/**
 * lib/accent-audio/config.ts — the accent listening agent's switch and its scorer address (M060).
 *
 * ACCENT_AUDIO_ENABLED  exactly `on` (trimmed, any case) turns the agent on; anything else, or unset, is off.
 *                       Read at the moment of use (at build and again on every tick). Off: the runtime is not
 *                       built (no scheduler, no timer, no database call, no scorer call). Stored results stay in
 *                       the table and the assistant may still read them (its own lens switch decides that).
 * ACCENT_SCORER_URL     the scorer's plain origin, e.g. `http://project-hello-accent-scorer.flycast` (http or
 *                       https; no user, password, path, query or fragment).
 * ACCENT_SCORER_TOKEN   the shared bearer secret (a Fly secret), at least 32 characters, no whitespace.
 *
 * A missing or malformed URL or token means NO runtime, exactly as when the switch is off (the assistant then has
 * no new results). The problem is reported as a fixed code, never with the value.
 */

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.ACCENT_AUDIO_ENABLED, process.env.ACCENT_SCORER_URL, process.env.ACCENT_SCORER_TOKEN];
void _contractVisibleEnvReads;

/** The switch from a raw value: exactly `on` (trimmed, any case) is on. */
export function parseAccentAudioSwitch(raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'on';
}

/** Whether the agent is on, read from the environment at the moment of the call. */
export function isAccentAudioEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return parseAccentAudioSwitch(source.ACCENT_AUDIO_ENABLED);
}

/** The scorer's origin from a raw value, or null when it is not a plain http(s) origin. */
export function parseScorerUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== '/' && url.pathname !== '') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The token from a raw value, or null when it is shorter than 32 characters or holds whitespace. */
export function parseScorerToken(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length < 32 || /\s/.test(raw)) return null;
  return raw;
}

export type AccentAudioConfigProblem = 'disabled' | 'url_missing' | 'url_invalid' | 'token_missing' | 'token_invalid';

export type AccentAudioConfig =
  | { ok: true; scorerUrl: string; token: string }
  | { ok: false; problem: AccentAudioConfigProblem };

/** Everything the runtime needs, or the first reason it must not be built. */
export function loadAccentAudioConfig(source: NodeJS.ProcessEnv = process.env): AccentAudioConfig {
  if (!isAccentAudioEnabled(source)) return { ok: false, problem: 'disabled' };
  const rawUrl = source.ACCENT_SCORER_URL;
  if (rawUrl === undefined || rawUrl.trim() === '') return { ok: false, problem: 'url_missing' };
  const scorerUrl = parseScorerUrl(rawUrl);
  if (!scorerUrl) return { ok: false, problem: 'url_invalid' };
  const rawToken = source.ACCENT_SCORER_TOKEN;
  if (rawToken === undefined || rawToken === '') return { ok: false, problem: 'token_missing' };
  const token = parseScorerToken(rawToken);
  if (!token) return { ok: false, problem: 'token_invalid' };
  return { ok: true, scorerUrl, token };
}
