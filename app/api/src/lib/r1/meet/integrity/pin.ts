/**
 * Pinning the established candidate (M044 A4; design 1.3 lever C1, design 2 "Pinning").
 *
 * `R1_MEET_PIN_CANDIDATE` (API): unset, blank or `off` = off (the default); `on` = on; anything else =
 * off with the closed alert `r1_meet_pin_candidate_invalid`. IT STAYS OFF UNTIL RECALL CONFIRMS IN
 * WRITING that pinning works on Google Meet and what it changes (design 15 question 5): Recall's own
 * reference says it applies to the live `video_separate_h264` stream; whether the candidate can see the
 * pin is not documented.
 *
 * When on, the candidate-map route calls `pinR1IntegrityCandidate` ONCE per booking bot: the first
 * time the map gets a `candidate` row, while the booking holds a bot that is not over. It never waits
 * on the route (fire and forget) and never affects the call: a failure is logged with a closed word
 * (`r1_integrity_pin_failed`, the Recall error category) and retried at most twice, and only when
 * Recall's answer says a retry may help (network, timeout, 429, 5xx).
 */
import { createRecallClient } from '../../../../integrations/recall/client.js';
import { isRecallError } from '../../../../integrations/recall/errors.js';
import { getR1MeetConfig } from '../config.js';
import type { R1IntegrityLog } from './ask.js';

export const R1_MEET_PIN_CANDIDATE_INVALID = 'r1_meet_pin_candidate_invalid';
export const R1_INTEGRITY_PIN_DONE = 'r1_integrity_pin_done';
export const R1_INTEGRITY_PIN_FAILED = 'r1_integrity_pin_failed';
/** At most this many retries after the first try. */
export const R1_INTEGRITY_PIN_MAX_RETRIES = 2;
export const R1_INTEGRITY_PIN_RETRY_MS = 2_000;

const SETTING_NAME = 'R1_MEET_PIN_CANDIDATE';

/** `R1_MEET_PIN_CANDIDATE` as read now. Never throws. */
export function r1MeetPinCandidateSwitch(env: NodeJS.ProcessEnv): { readonly on: boolean; readonly invalid: boolean } {
  // Read by name like switch.ts `readWord` (the Meet env fence: only meet/config.ts reads Meet
  // variables as properties); a throwing getter reads as invalid.
  let raw: unknown;
  try { raw = env[SETTING_NAME]; } catch { raw = 0; }
  if (raw === undefined || raw === null) return { on: false, invalid: false };
  if (typeof raw !== 'string') return { on: false, invalid: true };
  const word = raw.trim().toLowerCase();
  if (word === '' || word === 'off') return { on: false, invalid: false };
  if (word === 'on') return { on: true, invalid: false };
  return { on: false, invalid: true };
}

/** The one Recall call pinning makes. */
export interface R1PinRecallPort {
  pinParticipant(botId: string, participantId: number): Promise<void>;
}

export interface R1PinDeps {
  readonly recall: () => R1PinRecallPort | null;
  readonly log: R1IntegrityLog;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Whether a failed pin may be tried again (Recall's own retriable flag, or a 429/5xx). */
function retriable(error: unknown): boolean {
  if (!isRecallError(error)) return false;
  if (error.retriable === true) return true;
  return error.httpStatus === 429 || (error.httpStatus !== null && error.httpStatus >= 500);
}

/** Pin one participant (see the header). Never throws; answers what happened. */
export async function pinR1IntegrityCandidate(deps: R1PinDeps, botId: string, participantId: number): Promise<'pinned' | 'failed' | 'unconfigured'> {
  const recall = deps.recall();
  if (recall === null) {
    deps.log.warn({ error_category: R1_INTEGRITY_PIN_FAILED, error_type: 'unconfigured' });
    return 'unconfigured';
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt <= R1_INTEGRITY_PIN_MAX_RETRIES; attempt += 1) {
    try {
      await recall.pinParticipant(botId, participantId);
      deps.log.info({ error_category: R1_INTEGRITY_PIN_DONE, error_type: `try_${attempt + 1}` });
      return 'pinned';
    } catch (error) {
      const word = isRecallError(error) ? `${error.category}${error.httpStatus === null ? '' : `_${error.httpStatus}`}` : 'unknown';
      deps.log.warn({ error_category: R1_INTEGRITY_PIN_FAILED, error_type: word.replace(/[^a-z0-9_]/g, '_').slice(0, 48) });
      if (attempt >= R1_INTEGRITY_PIN_MAX_RETRIES || !retriable(error)) return 'failed';
      await sleep(R1_INTEGRITY_PIN_RETRY_MS);
    }
  }
  return 'failed';
}

/**
 * The production pin port: the Recall client of the Meet configuration (the same key and base URL as
 * the Meet runtime), built on first use; null while Meet is off. Only the pin call is exposed.
 */
export function createR1PinRecallPort(): () => R1PinRecallPort | null {
  let port: R1PinRecallPort | null = null;
  return () => {
    if (port !== null) return port;
    const meet = getR1MeetConfig();
    if (!meet.enabled) return null;
    const client = createRecallClient({ apiKey: meet.recall.apiKey, baseUrl: meet.recall.baseUrl });
    port = Object.freeze({ pinParticipant: (botId: string, participantId: number) => client.pinParticipant(botId, participantId) });
    return port;
  };
}
