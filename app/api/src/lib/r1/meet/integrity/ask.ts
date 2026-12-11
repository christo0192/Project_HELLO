/**
 * Lexy's ask gate and the push (M044 S02; contracts 5, design 6.2 step 1). When a LIVE flag is
 * stored the API decides whether to ask the voice worker to say (mode `on`) or only log (mode
 * `observe`) the rule's line, and pushes the decision to the Meet bridge participant through the
 * existing attribute port (media-ports.ts); when an asked flag ends it pushes `clear`.
 *
 * THE GATE (every line must hold, else the answer word in brackets):
 *   - a newly stored flag (a repeated detection is never asked twice: its stored word);
 *   - origin `live` (post-call flags never ask) [none];
 *   - the rule is enabled, its action is `record_and_speak`, and it is not `candidate_unclear` [none];
 *   - `participant_joined` / `other_participant_speech` about the HOST never ask [none];
 *   - the booking is `in_call` with this flag's attempt bound [none];
 *   - `speak_after_s` has passed: the episode (to its end, or to now while it is open) has lasted
 *     at least that long. An open flag that has not lasted long enough yet is left UNDECIDED (no
 *     word stored; the answer is `none`) and, when the caller passes `recheck` (M044 S03, ruling
 *     R17), a delayed re-check is planned for the moment `speak_after_s` elapses
 *     (recheck.ts: a no-op if the flag has ended or was decided by then). A failure to plan it is
 *     one closed alert `r1_integrity_recheck_enqueue_failed`; the flag is kept;
 *   - not stale: a complete flag whose end is more than 120 s old, or an open flag that started more
 *     than 30 minutes ago (a replay after an outage) [stale];
 *   - under `max_per_interview` and past `cooldown_s` of this rule, counting every ask already
 *     claimed and every flag the worker reported on, serialised in the database
 *     (r1_integrity_claim_ask) [capped]. The four same-person rules share one count, at most one.
 * The interview phase is never checked here (ruling R5): the worker alone blocks a line by phase.
 *
 * THE PUSH. One attribute per rule on the bridge participant `meet-<first 8 hex of the session>`:
 * `r1_meet_int_<rule>` = `ask:<flag8>:<started ms>:<say|log>` or `clear:<flag8>:<ended ms>`. The value
 * is computed from ALL the durable asks and clears of that rule in the attempt, newest `<ms>` first, so
 * whichever request writes, it writes the newest state the database holds; after each write the rows
 * are read again and, if a newer event landed meanwhile, written again (at most 3 writes, as media.ts).
 * A push that fails (no bridge participant, LiveKit down) stores `push_failed` and raises ONE closed
 * alert `r1_integrity_push_failed`; the flag is kept and nothing is retried (design 9: "LiveKit push
 * fails: no speech; the flag is kept").
 *
 * LOGS: closed words only (never an id, a time, a value or a URL).
 */
import type { R1MeetMediaPushAnswer } from '../media.js';
import type { R1MeetLog } from '../recall-actions.js';
import { R1_INTEGRITY_NEVER_ASKED, type R1IntegrityRule } from './rules.js';
import type { R1IntegrityAskEvent, R1IntegrityBooking, R1IntegrityFlag, R1IntegrityLexy, R1IntegrityStore } from './store.js';

export const R1_INTEGRITY_PUSH_FAILED = 'r1_integrity_push_failed';
export const R1_INTEGRITY_RECHECK_ENQUEUE_FAILED = 'r1_integrity_recheck_enqueue_failed';
export const R1_INTEGRITY_ATTRIBUTE_PREFIX = 'r1_meet_int_';
/** A complete flag whose end is older than this is stale. */
export const R1_INTEGRITY_ASK_MAX_END_AGE_MS = 120_000;
/** An open flag that started longer ago than this is a replay, stale. */
export const R1_INTEGRITY_ASK_MAX_OPEN_AGE_MS = 30 * 60_000;
export const R1_INTEGRITY_PUSH_PASSES = 3;

/** Rules about another person that never ask when that person is the Meet host. */
const NEVER_FOR_HOST: ReadonlySet<string> = new Set(['participant_joined', 'other_participant_speech']);

/** The structured logger of the Meet lane (closed `error_category` / `error_type` words only). */
export type R1IntegrityLog = R1MeetLog;

/** The attribute push (media-ports.ts `push` in production). */
export type R1IntegrityPush = (
  sessionId: string,
  attributes: Readonly<Record<string, string>>,
) => Promise<R1MeetMediaPushAnswer>;

/** Plan the delayed re-check of an undecided open flag at `atMs` (epoch ms; recheck.ts). */
export type R1IntegrityRecheck = (flagId: string, atMs: number) => Promise<void>;

export interface R1IntegrityAskDeps {
  readonly store: R1IntegrityStore;
  readonly push: R1IntegrityPush;
  readonly now: () => number;
  readonly log: R1IntegrityLog;
  /** M044 S03 (ruling R17): absent = an undecided flag is not re-checked (as before). */
  readonly recheck?: R1IntegrityRecheck;
}

/** The attribute key of a rule. */
export function r1IntegrityAttributeKey(ruleId: string): string {
  return `${R1_INTEGRITY_ATTRIBUTE_PREFIX}${ruleId}`;
}

/** The value of the newest event (ties: a clear wins over an ask, then the larger flag8), or null. */
export function r1IntegrityAttributeValue(events: readonly R1IntegrityAskEvent[]): string | null {
  let newest: R1IntegrityAskEvent | null = null;
  for (const event of events) {
    if (
      newest === null
      || event.ms > newest.ms
      || (event.ms === newest.ms && event.kind === 'clear' && newest.kind === 'ask')
      || (event.ms === newest.ms && event.kind === newest.kind && event.flag8 > newest.flag8)
    ) {
      newest = event;
    }
  }
  if (newest === null) return null;
  return newest.kind === 'ask'
    ? `ask:${newest.flag8}:${newest.ms}:${newest.speech}`
    : `clear:${newest.flag8}:${newest.ms}`;
}

/** Write the rule's newest state, read again, write again (see the header). */
export async function pushR1IntegrityState(
  deps: Pick<R1IntegrityAskDeps, 'store' | 'push'>,
  sessionId: string,
  ruleId: R1IntegrityFlag['ruleId'],
): Promise<'ok' | 'no_bridge' | 'nothing'> {
  const key = r1IntegrityAttributeKey(ruleId);
  let value = r1IntegrityAttributeValue(await deps.store.askEvents(sessionId, ruleId));
  if (value === null) return 'nothing';
  for (let pass = 0; pass < R1_INTEGRITY_PUSH_PASSES; pass += 1) {
    const answer = await deps.push(sessionId, { [key]: value });
    if (answer === 'no_bridge') return 'no_bridge';
    const again = r1IntegrityAttributeValue(await deps.store.askEvents(sessionId, ruleId));
    if (again === null || again === value) return 'ok';
    value = again;
  }
  return 'ok';
}

/** Why the gate stops before the cap (pure), or null when the flag may be claimed. */
export function r1IntegrityAskBlock(
  flag: R1IntegrityFlag,
  booking: Pick<R1IntegrityBooking, 'status' | 'sessionId'>,
  rule: R1IntegrityRule,
  nowMs: number,
): 'none' | 'stale' | 'undecided' | null {
  if (flag.origin !== 'live') return 'none';
  if (!rule.enabled || rule.action !== 'record_and_speak' || R1_INTEGRITY_NEVER_ASKED.has(flag.ruleId)) return 'none';
  if (NEVER_FOR_HOST.has(flag.ruleId) && flag.participantRole === 'host') return 'none';
  if (booking.status !== 'in_call' || booking.sessionId !== flag.sessionId) return 'none';
  const startMs = Date.parse(flag.startedAt);
  const endMs = flag.endedAt === null ? null : Date.parse(flag.endedAt);
  if (!Number.isFinite(startMs) || (endMs !== null && !Number.isFinite(endMs))) return 'none';
  if (endMs !== null ? nowMs - endMs > R1_INTEGRITY_ASK_MAX_END_AGE_MS : nowMs - startMs > R1_INTEGRITY_ASK_MAX_OPEN_AGE_MS) {
    return 'stale';
  }
  if ((endMs ?? nowMs) - startMs < rule.speak_after_s * 1000) return endMs === null ? 'undecided' : 'none';
  return null;
}

/**
 * Decide and push Lexy's ask for a stored live flag (see the header). Answers the contract's `lexy`
 * word. Never throws for a push failure; a database failure throws (the route answers 503 and the
 * watcher retries the same detection: a stored decision is then answered as it is).
 */
export async function askR1Integrity(
  deps: R1IntegrityAskDeps,
  input: {
    readonly flag: R1IntegrityFlag;
    readonly created: boolean;
    readonly booking: Pick<R1IntegrityBooking, 'status' | 'sessionId'>;
    readonly rule: R1IntegrityRule;
  },
): Promise<R1IntegrityLexy> {
  const { flag, booking, rule } = input;
  // A repeated detection: no second ask, the stored word.
  if (!input.created || flag.lexy !== null) return flag.lexy ?? 'none';
  const nowMs = deps.now();
  const nowIso = new Date(nowMs).toISOString();
  const block = r1IntegrityAskBlock(flag, booking, rule, nowMs);
  if (block === 'undecided') {
    if (deps.recheck !== undefined) {
      try {
        await deps.recheck(flag.id, Date.parse(flag.startedAt) + rule.speak_after_s * 1000);
      } catch {
        deps.log.error({ error_category: R1_INTEGRITY_RECHECK_ENQUEUE_FAILED });
      }
    }
    return 'none';
  }
  if (block !== null) {
    await deps.store.setLexy(flag.id, block, nowIso);
    return block;
  }
  const claim = await deps.store.claimAsk(flag.id, rule.max_per_interview, rule.cooldown_s, nowIso);
  if (claim === 'capped' || claim === 'cooldown') {
    await deps.store.setLexy(flag.id, 'capped', nowIso);
    return 'capped';
  }
  if (claim !== 'claimed') return 'none';
  let pushed: 'ok' | 'no_bridge' | 'nothing' | 'failed';
  try {
    pushed = await pushR1IntegrityState(deps, flag.sessionId, flag.ruleId);
  } catch {
    pushed = 'failed';
  }
  if (pushed !== 'ok') {
    deps.log.error({ error_category: R1_INTEGRITY_PUSH_FAILED, error_type: pushed === 'no_bridge' ? 'no_bridge' : 'push' });
    await deps.store.setLexy(flag.id, 'push_failed', nowIso);
    return 'push_failed';
  }
  const word: R1IntegrityLexy = flag.mode === 'on' ? 'asked' : 'log_only';
  await deps.store.setLexy(flag.id, word, nowIso);
  return word;
}

/**
 * A live flag ended (contracts 3.4): when Lexy was asked about it, record the clear and push it.
 * Answers `cleared` only when the clear reached the bridge; `none` otherwise.
 */
export async function clearR1Integrity(
  deps: R1IntegrityAskDeps,
  input: { readonly flag: R1IntegrityFlag; readonly booking: Pick<R1IntegrityBooking, 'status' | 'sessionId'> },
): Promise<'cleared' | 'none'> {
  const { flag, booking } = input;
  if (flag.askClaimedAt === null || (flag.lexy !== null && flag.lexy !== 'asked' && flag.lexy !== 'log_only')) return 'none';
  await deps.store.setCleared(flag.id, new Date(deps.now()).toISOString());
  if (booking.status !== 'in_call' || booking.sessionId !== flag.sessionId) return 'none';
  let pushed: 'ok' | 'no_bridge' | 'nothing' | 'failed';
  try {
    pushed = await pushR1IntegrityState(deps, flag.sessionId, flag.ruleId);
  } catch {
    pushed = 'failed';
  }
  if (pushed === 'ok') return 'cleared';
  deps.log.error({ error_category: R1_INTEGRITY_PUSH_FAILED, error_type: pushed === 'no_bridge' ? 'no_bridge' : 'push' });
  return 'none';
}
