/**
 * Bot knowledge (M057): the shell's and the route gate's view of `GET /api/bot-knowledge/overview`, and
 * the small sums the page needs (what reaches the model per bot and job, the meter, a word diff).
 *
 * Who asks (rulings 00:30: the page is admin only until an admin turns on "Let TAs use this page"):
 *   - `useBotKnowledgeArmed(role)`: the SIDEBAR. Admins only. Any other role, or the shared viewer, gets
 *     `false` with NO request, so an interviewer's or viewer's shell makes no new call and sees no 403.
 *   - `useBotKnowledgeAccess(role)`: the ROUTE GATE. Admin: armed. Interviewer: one overview call on
 *     visiting `/bot-knowledge` (a 403 means no access). Viewer: `false` with no request.
 * Both share one read per 60 seconds per signed-in person (module cache keyed by user id). An answer that
 * failed is never kept: the next caller asks again. For the sidebar any error means hidden; the route
 * gate sends a person away only on a refusal (401/403) or `armed: false`, and on any other error lets
 * the page show its own error panel with Try again. The call is wrapped in `Promise.resolve().then(...)`, as the R1 item does, so a test
 * double without the method cannot take the shell down.
 */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useAuth, type MembershipRole } from './auth';
import type {
  KnowledgeBot,
  KnowledgeItem,
  KnowledgeOverview,
  KnowledgePool,
} from './bot-knowledge-types';

export type OverviewRead =
  | { kind: 'ok'; overview: KnowledgeOverview }
  | { kind: 'denied' }
  | { kind: 'error'; error: unknown };

export const ARMED_CACHE_MS = 60_000;

/** Who wants to know when a newer overview answered (the sidebar's count of sources to review, M067). */
const listeners = new Set<(key: string, read: OverviewRead) => void>();

let cache: { key: string; at: number; read: Promise<OverviewRead> } | null = null;

/** Tests only: forget the cached overview read. */
export function resetBotKnowledgeArmedCache(): void {
  cache = null;
}

function statusOf(error: unknown): number | null {
  const s = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
  return typeof s === 'number' ? s : null;
}

/**
 * One overview read for this person, shared for 60 seconds. `fresh` always asks again (the page after a
 * change) and keeps the new answer for the next caller, but only once it has answered: a fresh read that
 * fails leaves the cached answer as it was. A failed answer is never cached.
 */
export function readBotKnowledgeOverview(key: string, options: { fresh?: boolean; now?: number } = {}): Promise<OverviewRead> {
  const now = options.now ?? Date.now();
  if (!options.fresh && cache && cache.key === key && now - cache.at < ARMED_CACHE_MS) return cache.read;
  const raw: Promise<OverviewRead> = Promise.resolve()
    .then(() => api.getBotKnowledgeOverview())
    .then(
      (overview): OverviewRead =>
        overview && typeof overview === 'object' && typeof (overview as { armed?: unknown }).armed === 'boolean'
          ? { kind: 'ok', overview }
          : { kind: 'error', error: new Error('bad_answer') },
      (error: unknown): OverviewRead => {
        const status = statusOf(error);
        return status === 401 || status === 403 ? { kind: 'denied' } : { kind: 'error', error };
      },
    );
  const read: Promise<OverviewRead> = raw.then((result) => {
    if (result.kind === 'error') {
      // Never keep a failure: the next caller asks again.
      if (cache && cache.read === read) cache = null;
    } else if (options.fresh) {
      cache = { key, at: now, read: Promise.resolve(result) };
      listeners.forEach((tell) => tell(key, result));
    }
    return result;
  });
  // A normal read is shared while it is out; a fresh one replaces the cache only once it has answered.
  if (!options.fresh) cache = { key, at: now, read };
  return read;
}

/** The sidebar: shown only on an armed answer. */
function armedOf(read: OverviewRead): boolean {
  return read.kind === 'ok' && read.overview.armed === true;
}

/** The route gate: away only on a refusal or `armed: false`; any other failure lets the page say so. */
function accessOf(read: OverviewRead): boolean {
  if (read.kind === 'ok') return read.overview.armed === true;
  return read.kind === 'error';
}

function useOverviewValue<T extends boolean | number>(enabled: boolean, off: T, decide: (read: OverviewRead) => T, follow = false): T | null {
  const { user } = useAuth();
  const key = user?.id ?? 'session';
  const [answer, setAnswer] = useState<{ key: string; value: T } | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    void readBotKnowledgeOverview(key).then((read) => {
      if (live) setAnswer({ key, value: decide(read) });
    });
    const tell = (forKey: string, read: OverviewRead) => {
      if (live && forKey === key) setAnswer({ key, value: decide(read) });
    };
    if (follow) listeners.add(tell);
    return () => {
      live = false;
      listeners.delete(tell);
    };
    // `decide` is one of the module functions of this file, never a new closure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key]);
  if (!enabled) return off;
  return answer && answer.key === key ? answer.value : null;
}

/** The sidebar entry: admins only; `null` while the answer is out (nothing flashes in). */
export function useBotKnowledgeArmed(role: MembershipRole | null): boolean | null {
  const { principal } = useAuth();
  return useOverviewValue(role === 'admin' && principal !== 'shared_viewer', false, armedOf);
}

function sourcesWaitingOf(read: OverviewRead): number {
  return read.kind === 'ok' && read.overview.armed === true ? (read.overview.sources?.waiting ?? 0) : 0;
}

/**
 * M067: how many sources wait for somebody to review them, for the sidebar. Admins only, from the read the
 * entry itself already makes: no extra request. 0 without the key `sources`. It follows the Bot knowledge
 * page, which reads the overview again after every change.
 */
export function useSourcesToReview(role: MembershipRole | null): number {
  const { principal } = useAuth();
  return useOverviewValue(role === 'admin' && principal !== 'shared_viewer', 0, sourcesWaitingOf, true) ?? 0;
}

/**
 * The route gate: admin = armed; interviewer = the overview answered (ta_access on); others: false. A
 * refusal (401/403) or `armed: false` means no page; any other failure (500, 503, 429, a timeout) lets
 * the page in, where its own error panel says so and offers Try again.
 */
export function useBotKnowledgeAccess(role: MembershipRole | null): boolean | null {
  const { principal } = useAuth();
  return useOverviewValue((role === 'admin' || role === 'interviewer') && principal !== 'shared_viewer', false, accessOf);
}

// ── Sums ──────────────────────────────────────────────────────────────────

export const DEFAULT_LIMITS = { max_items: 40, max_chars: 8000, body_max: 1200, pay_body_max: 400, question_max: 300 } as const;

export function botsOf(bot: KnowledgeBot): Array<'christy' | 'lexy'> {
  return bot === 'both' ? ['christy', 'lexy'] : [bot];
}

export function itemChars(question: string | null | undefined, body: string): number {
  return (question ?? '').trim().length + body.trim().length;
}

export function poolOf(pools: readonly KnowledgePool[], bot: 'christy' | 'lexy', job: string | null): KnowledgePool {
  return pools.find((p) => p.bot === bot && p.job_mapping_id === job) ?? { bot, job_mapping_id: job, items: 0, chars: 0 };
}

export type MeterLevel = 'ok' | 'warn' | 'full';

/** Amber from 80 percent of either cap, red at or over it. */
export function meterLevel(items: number, chars: number, maxItems: number, maxChars: number): MeterLevel {
  const share = Math.max(maxItems > 0 ? items / maxItems : 0, maxChars > 0 ? chars / maxChars : 0);
  if (share >= 1) return 'full';
  if (share >= 0.8) return 'warn';
  return 'ok';
}

export function poolShare(pool: Pick<KnowledgePool, 'items' | 'chars'>, maxItems: number, maxChars: number): number {
  return Math.max(maxItems > 0 ? pool.items / maxItems : 0, maxChars > 0 ? pool.chars / maxChars : 0);
}

/** The fullest of the given pools (ties: the first). */
export function fullestPool(pools: readonly KnowledgePool[], maxItems: number, maxChars: number): KnowledgePool | null {
  let best: KnowledgePool | null = null;
  for (const p of pools) {
    if (!best || poolShare(p, maxItems, maxChars) > poolShare(best, maxItems, maxChars)) best = p;
  }
  return best;
}

export interface Projection {
  bot: 'christy' | 'lexy';
  job_mapping_id: string | null;
  items: number;
  chars: number;
}

/**
 * What a pool would hold if this item's working copy were made live: its live copy (when it counts in
 * that pool) leaves, the working copy joins. A one-job item touches the pool of that job; an all-jobs
 * item touches the all-jobs pool and every job pool of that bot. Returns the fullest result, or null for
 * Pay (sent by code, never counted).
 */
export function projectPool(
  pools: readonly KnowledgePool[],
  draft: { bot: KnowledgeBot; job_mapping_id: string | null; heading: string; question: string | null; body: string },
  existing: KnowledgeItem | null,
  maxItems: number,
  maxChars: number,
): Projection | null {
  if (draft.heading === 'pay') return null;
  const chars = itemChars(draft.question, draft.body);
  let best: Projection | null = null;
  for (const bot of botsOf(draft.bot)) {
    const jobs: Array<string | null> =
      draft.job_mapping_id !== null
        ? [draft.job_mapping_id]
        : [null, ...pools.filter((p) => p.bot === bot && p.job_mapping_id !== null).map((p) => p.job_mapping_id)];
    for (const job of jobs) {
      const base = poolOf(pools, bot, job);
      let items = base.items + 1;
      let total = base.chars + chars;
      const live = existing?.status === 'live' ? existing.live : null;
      if (
        live &&
        live.heading !== 'pay' &&
        botsOf(live.bot).includes(bot) &&
        (live.job_mapping_id === null || live.job_mapping_id === job)
      ) {
        items -= 1;
        total -= itemChars(live.question, live.body);
      }
      const next: Projection = { bot, job_mapping_id: job, items: Math.max(0, items), chars: Math.max(0, total) };
      if (!best || poolShare(next, maxItems, maxChars) > poolShare(best, maxItems, maxChars)) best = next;
    }
  }
  return best;
}

// ── Word diff for History ─────────────────────────────────────────────────

export type DiffPart = { kind: 'same' | 'added' | 'removed'; text: string };

/** A word diff (longest common subsequence over whitespace-split words). Texts are at most 1,200 characters. */
export function wordDiff(before: string, after: string): DiffPart[] {
  const a = before.split(/\s+/).filter(Boolean);
  const b = after.split(/\s+/).filter(Boolean);
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const parts: DiffPart[] = [];
  const push = (kind: DiffPart['kind'], word: string) => {
    const last = parts[parts.length - 1];
    if (last && last.kind === kind) last.text += ` ${word}`;
    else parts.push({ kind, text: word });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push('same', a[i]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push('removed', a[i]);
      i += 1;
    } else {
      push('added', b[j]);
      j += 1;
    }
  }
  while (i < n) push('removed', a[i++]);
  while (j < m) push('added', b[j++]);
  return parts;
}
