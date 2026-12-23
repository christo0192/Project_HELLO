/**
 * Structured Lexy bots: the pin before admission (design v3, sections 3.4 and 3.7; rulings Q16,
 * V2-M3).
 *
 * The two places that spend a start (the browser start `POST /api/r1/attempts` and the server-side
 * admission of the Google Meet bridge) call `pinBeforeAdmission` with the round they already read,
 * just before admission. The round read carries the pin columns (`r1_bot_id`, `r1_bot_version_id`,
 * `r1_bot_resolved_at`, `r1_bot_tie_source`) in the same request, so the decision needs no read of
 * its own:
 *
 *   1. pinned already (a version is set): nothing, no call;
 *   2. unpinned with `starts_used > 0`: nothing, no call (the round already ran as the mock call,
 *      so a later attempt stays the mock call);
 *   3. tied (`r1_bot_id` set): `r1_structured_pin_round(round, r1_bot_id)`, WHATEVER the interviews
 *      switch says (a tied round is finished on its bot);
 *   4. untied and `R1_STRUCTURED_INTERVIEWS=on`: one read-only call, `r1_structured_bot_for_round`
 *      (stable SQL, no lock, no write). Null: nothing more. A bot: `r1_structured_pin_round`;
 *   5. untied and the switch off: nothing, no call;
 *   6. any error or any answer other than `ok` in steps 3 and 4: `refuse`. The caller answers 503
 *      before admission, so no start is spent and a round that has a bot is never admitted as the
 *      mock call because of a failure.
 *
 * So a role-play start runs NO new call, write or lock with the switch off, and exactly one
 * read-only call with it on (none at all once `starts_used > 0`).
 *
 * Logs carry closed words only: never a round, bot, version or candidate id.
 */
import { r1StructuredInterviewsEnabled } from '../config.js';
import type { StructuredDb } from './store.js';

/**
 * What the pin step needs of the round row (`lib/r1/candidate-store.ts` reads the pin columns with the
 * round; absent columns read as null).
 */
export interface PinRound {
  id: string;
  starts_used: number;
  r1_bot_id?: string | null;
  r1_bot_version_id?: string | null;
  r1_bot_resolved_at?: string | null;
}

export type PinOutcome =
  /** Admission may go on: the round runs as it was (pinned already, role-play, or just pinned). */
  | { kind: 'proceed'; step: 'pinned_already' | 'started' | 'roleplay' | 'switch_off' | 'pinned' }
  /** Refuse before admission (503): nothing is spent. `reason` is a closed word for the log line. */
  | { kind: 'refuse'; reason: string };

export interface PinDeps {
  /** `R1_STRUCTURED_INTERVIEWS` (read at call time). Test seam. */
  interviewsOn?: () => boolean;
}

const present = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** A pin answer's status as a closed word for a log line (never echoes an unknown value). */
const PIN_STATUSES = new Set([
  'invalid_request', 'round_not_found', 'already_pinned', 'round_started', 'round_not_live', 'round_expired',
  'bot_mismatch', 'bot_not_found', 'bot_has_no_version',
]);

async function pin(db: StructuredDb, roundId: string, botId: string, nowIso: string): Promise<PinOutcome> {
  let answer: { data: unknown; error: unknown };
  try {
    answer = await db.rpc('r1_structured_pin_round', { p_round_id: roundId, p_bot_id: botId, p_now: nowIso });
  } catch {
    return { kind: 'refuse', reason: 'pin_failed' };
  }
  if (answer.error || answer.data === null || typeof answer.data !== 'object') return { kind: 'refuse', reason: 'pin_failed' };
  const status = (answer.data as { status?: unknown }).status;
  if (status === 'ok') return { kind: 'proceed', step: 'pinned' };
  return { kind: 'refuse', reason: typeof status === 'string' && PIN_STATUSES.has(status) ? `pin_${status}` : 'pin_unexpected' };
}

/** The bot a round is tied to or pinned on, as the staff lists show it (design 3.5). */
export interface RoundBot {
  id: string;
  name: string | null;
  /** The pinned version's number; null until the round is pinned. */
  version: number | null;
}

export type RoundBotsResult = { ok: true; byRound: Map<string, RoundBot> } | { ok: false };

const ID_CHUNK = 100;

async function readByIds(db: StructuredDb, table: string, columns: string, ids: string[]): Promise<Array<Record<string, unknown>> | null> {
  const rows: Array<Record<string, unknown>> = [];
  for (let start = 0; start < ids.length; start += ID_CHUNK) {
    try {
      const { data, error } = await db.from(table).select(columns).in('id', ids.slice(start, start + ID_CHUNK));
      if (error || !Array.isArray(data)) return null;
      rows.push(...(data as Array<Record<string, unknown>>));
    } catch {
      return null;
    }
  }
  return rows;
}

/**
 * The bot (id, name, pinned version number) of every round of `rounds` that has one, keyed by round
 * id. Rounds without `r1_bot_id` (every role-play round) are skipped, and when none has a bot NO read
 * is made. Reads `r1_bots` (id, name) and `r1_bot_versions` (id, version) only. `ok: false` when a
 * read fails.
 */
export async function readRoundBots(
  db: StructuredDb,
  rounds: ReadonlyArray<{ readonly id?: unknown; readonly r1_bot_id?: unknown; readonly r1_bot_version_id?: unknown }>,
): Promise<RoundBotsResult> {
  const withBot = rounds.filter((round) => present(round.r1_bot_id));
  const byRound = new Map<string, RoundBot>();
  if (withBot.length === 0) return { ok: true, byRound };
  const botIds = [...new Set(withBot.map((round) => round.r1_bot_id as string))];
  const versionIds = [...new Set(withBot.map((round) => round.r1_bot_version_id).filter(present))];
  const [bots, versions] = await Promise.all([
    readByIds(db, 'r1_bots', 'id,name', botIds),
    versionIds.length === 0 ? Promise.resolve([]) : readByIds(db, 'r1_bot_versions', 'id,version', versionIds),
  ]);
  if (bots === null || versions === null) return { ok: false };
  const names = new Map(bots.map((row) => [String(row.id), typeof row.name === 'string' ? row.name : null]));
  const numbers = new Map(versions.map((row) => [String(row.id), typeof row.version === 'number' ? row.version : null]));
  for (const round of withBot) {
    const botId = round.r1_bot_id as string;
    const versionId = present(round.r1_bot_version_id) ? round.r1_bot_version_id : null;
    byRound.set(String(round.id), {
      id: botId,
      name: names.get(botId) ?? null,
      version: versionId === null ? null : numbers.get(versionId) ?? null,
    });
  }
  return { ok: true, byRound };
}

/** The pin step of section 3.4, run just before `r1_admit_attempt`. Never throws. */
export async function pinBeforeAdmission(
  db: StructuredDb,
  round: PinRound,
  nowMs: number,
  deps: PinDeps = {},
): Promise<PinOutcome> {
  // 1. Pinned already (the version and the resolution time are set together, 0233 CHECK).
  if (present(round.r1_bot_version_id) || present(round.r1_bot_resolved_at)) return { kind: 'proceed', step: 'pinned_already' };
  // 2. Unpinned and started: it ran as the mock call; it stays one.
  if (Number(round.starts_used) > 0) return { kind: 'proceed', step: 'started' };
  const nowIso = new Date(nowMs).toISOString();
  // 3. Tied: pinned to its own bot in every switch state.
  if (present(round.r1_bot_id)) return pin(db, round.id, round.r1_bot_id, nowIso);
  // 5. Untied and the switch off: nothing at all.
  const interviewsOn = deps.interviewsOn ?? (() => r1StructuredInterviewsEnabled());
  if (!interviewsOn()) return { kind: 'proceed', step: 'switch_off' };
  // 4. Untied and the switch on: the one read-only call.
  let found: { data: unknown; error: unknown };
  try {
    found = await db.rpc('r1_structured_bot_for_round', { p_round_id: round.id });
  } catch {
    return { kind: 'refuse', reason: 'bot_for_round_failed' };
  }
  if (found.error) return { kind: 'refuse', reason: 'bot_for_round_failed' };
  const botId = found.data !== null && typeof found.data === 'object' ? (found.data as { bot_id?: unknown }).bot_id : null;
  if (found.data === null || found.data === undefined || botId === null || botId === undefined) {
    return { kind: 'proceed', step: 'roleplay' };
  }
  if (!present(botId)) return { kind: 'refuse', reason: 'bot_for_round_unexpected' };
  return pin(db, round.id, botId, nowIso);
}
