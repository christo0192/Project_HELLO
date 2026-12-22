/**
 * Candidate buckets, the web side: words, colours, the shared list of the person's buckets and the bell's
 * notifications.
 *
 * The feature hides itself on an API that lacks it: a 404, a 403 or a first read that fails on the two
 * reads means "no buckets here", and nothing of the feature is drawn (no strip, checkbox, button or bell).
 * A call that is missing from a test's `api` mock is the same answer.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../api';
import { useAuthUserId } from './auth';
import type { Bucket, BucketColour, BucketMark, BucketNotificationItem } from './buckets-types';

/* ── Words ─────────────────────────────────────────────────────────── */

export const MARK_WORDS: Record<BucketMark, string> = { yes: 'Yes', no: 'No', maybe: 'Maybe' };
export const MARKS: readonly BucketMark[] = ['yes', 'no', 'maybe'];

/** The palette's own colours under the API's keys; the name is printed beside every dot, so colour is never the only signal. */
export const BUCKET_COLOURS: ReadonlyArray<{ value: BucketColour; label: string; css: string }> = [
  { value: 'terracotta', label: 'Terracotta', css: 'var(--voice-mark)' },
  { value: 'blue', label: 'Blue', css: 'var(--moving)' },
  { value: 'green', label: 'Green', css: 'var(--ready)' },
  { value: 'olive', label: 'Amber', css: 'var(--unresolved)' },
  { value: 'violet', label: 'Navy', css: 'var(--moving-deep)' },
  { value: 'grey', label: 'Grey', css: 'var(--closed)' },
];

export function bucketColourCss(colour: BucketColour): string {
  return BUCKET_COLOURS.find((c) => c.value === colour)?.css ?? 'var(--closed)';
}

/** Sharing and naming refusals in plain words. */
const ERROR_WORDS: Readonly<Record<string, string>> = {
  invalid_email: 'That is not a company email address. Use the colleague’s interviewkickstart.com or dexity.com address.',
  cannot_share_with_self: 'That is your own address, so it is already yours.',
  already_shared: 'This bucket is already shared with that person.',
  share_limit: 'A bucket can be shared with 50 people at most.',
  invalid_name: 'Give the bucket a name of 1 to 60 characters.',
  name_taken: 'You already have a bucket with that name.',
  bucket_limit: 'You have 100 buckets already. Delete one first.',
  bucket_full: 'A bucket holds 500 candidates at most.',
  thread_full: 'This conversation is full (300 messages).',
  empty_message: 'Pick Yes, No or Maybe, or write a comment of up to 2,000 characters.',
  service_unavailable: 'HIKU could not do that just now. Try again in a moment.',
  invalid_request: 'That request was not understood. Try again.',
  same_bucket: 'That candidate is already in this bucket.',
  not_found: 'This bucket could not be found. It may have been deleted or is no longer shared with you.',
};

export function bucketErrorWords(error: unknown, fallback: string): string {
  const { status, code, message } = (error ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  if (status === 0) return 'Could not reach HIKU. Check your connection and try again.';
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  for (const key of [code, message]) {
    if (typeof key === 'string' && Object.hasOwn(ERROR_WORDS, key)) return ERROR_WORDS[key];
  }
  return fallback;
}

/** "3 Mar, 14:05": the chat's time, in the one clock the app uses. */
export function bucketTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(date).replace('Sept', 'Sep');
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  return `${day}, ${time}`;
}

/** What a read that is "not on this API" looks like. Everything else is a real failure to say. */
function unavailable(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status === 404 || status === 403 || status === 405 || status === 501;
}

/* ── The person's buckets (one shared list: the strip, the menus and the bar read it) ── */

export interface BucketsSnapshot {
  owner: string | null;
  /** loading: not answered yet. off: this API has no buckets (or refused): draw nothing. */
  state: 'loading' | 'ready' | 'off';
  buckets: Bucket[];
  at: number;
}

let snapshot: BucketsSnapshot = { owner: null, state: 'loading', buckets: [], at: 0 };
const listeners = new Set<() => void>();
let inflight: { owner: string | null; run: Promise<void> } | null = null;

function publish(next: BucketsSnapshot): void {
  snapshot = next;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Read the list again. A person's answer never lands under another person's id. */
export function refreshBuckets(owner: string | null): Promise<void> {
  if (snapshot.owner !== owner) publish({ owner, state: 'loading', buckets: [], at: 0 });
  if (inflight && inflight.owner === owner) return inflight.run;
  const run = Promise.resolve()
    .then(() => api.listBuckets())
    .then(
      (answer) => {
        // Let go first: a read asked for by the render this answer causes must go out, not get this one back.
        if (inflight?.run === run) inflight = null;
        if (snapshot.owner !== owner) return;
        const buckets = Array.isArray(answer?.buckets) ? answer.buckets : [];
        publish({ owner, state: 'ready', buckets, at: Date.now() });
      },
      (error: unknown) => {
        if (inflight?.run === run) inflight = null;
        if (snapshot.owner !== owner) return;
        // A blip keeps what was held; "not on this API" draws nothing.
        publish({ owner, state: unavailable(error) ? 'off' : snapshot.state === 'ready' ? 'ready' : 'off', buckets: snapshot.state === 'ready' ? snapshot.buckets : [], at: Date.now() });
      },
    )
    .finally(() => {
      if (inflight?.run === run) inflight = null;
    });
  inflight = { owner, run };
  return run;
}

/** What a person typed in a chat and did not send, kept while they look at another candidate; keyed by person too. */
export interface BucketDraft {
  mark: BucketMark | null;
  body: string;
}
export const drafts = new Map<string, BucketDraft>();

/** Test seam: forget everything held. */
export function resetBucketsForTests(): void {
  drafts.clear();
  inflight = null;
  publish({ owner: null, state: 'loading', buckets: [], at: 0 });
}

const STALE_MS = 15_000;

export function useBuckets(): BucketsSnapshot & { refresh: () => Promise<void> } {
  const owner = useAuthUserId();
  const held = useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
  useEffect(() => {
    if (snapshot.owner !== owner || snapshot.state === 'loading' || Date.now() - snapshot.at > STALE_MS) {
      void refreshBuckets(owner);
    }
  }, [owner]);
  const refresh = useCallback(() => refreshBuckets(owner), [owner]);
  // Never another person's list, even for the render before the effect runs.
  const mine = held.owner === owner ? held : { ...held, owner, state: 'loading' as const, buckets: [] };
  return { ...mine, refresh };
}

/**
 * Whether this person's buckets are on and read: a page that only needs the yes/no (the Candidates
 * table's checkbox column) re-renders on that flip alone, never on a later refresh of the list.
 */
export function useBucketsReady(): boolean {
  const owner = useAuthUserId();
  const ready = useSyncExternalStore(
    subscribe,
    () => snapshot.state === 'ready' && snapshot.owner === owner,
    () => false,
  );
  useEffect(() => {
    if (snapshot.owner !== owner || snapshot.state === 'loading' || Date.now() - snapshot.at > STALE_MS) {
      void refreshBuckets(owner);
    }
  }, [owner]);
  return ready;
}

/**
 * The Candidates page's bucket filter: whether this person's buckets are loading, on or off, and the name
 * of the bucket the list is filtered by (null when it is not in their list). Each re-renders only when
 * its own value changes. The list itself is read by `useBucketsReady` on the same page.
 */
export function useBucketsState(): BucketsSnapshot['state'] {
  const owner = useAuthUserId();
  return useSyncExternalStore(
    subscribe,
    () => (snapshot.owner === owner ? snapshot.state : 'loading'),
    () => 'loading' as const,
  );
}

export function useBucketName(id: string | null | undefined): string | null {
  const owner = useAuthUserId();
  const key = id ? id.toLowerCase() : null;
  return useSyncExternalStore(
    subscribe,
    () => (key && snapshot.owner === owner ? snapshot.buckets.find((b) => b.id.toLowerCase() === key)?.name ?? null : null),
    () => null,
  );
}

/* ── The bell ──────────────────────────────────────────────────────── */

export interface BellState {
  /** off: no notifications on this API: draw no bell. */
  state: 'loading' | 'ready' | 'off';
  unread: number;
  items: BucketNotificationItem[];
  refresh: () => Promise<void>;
  /** Mark one bucket (and candidate) read. Resolves when the server has it. */
  markSeen: (bucketId: string, candidateId?: string | null) => Promise<void>;
  markAll: () => Promise<void>;
}

const POLL_MS = 60_000;

/** A page that has just read a thread or opened a bucket tells the bell to read again. */
export const BUCKET_NOTIFICATIONS_STALE = 'hiku:bucket-notifications-stale';
export function nudgeBell(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(BUCKET_NOTIFICATIONS_STALE));
}

/**
 * One instance per shell. Reads on load, on focus and every 60 s, and only while the page is visible.
 * `userId` comes from the shell, so a second person in the same tab starts from nothing.
 */
export function useBucketNotifications(userId: string | null, enabled = true): BellState {
  const [data, setData] = useState<{ owner: string | null; state: BellState['state']; unread: number; items: BucketNotificationItem[] }>(
    { owner: userId, state: 'loading', unread: 0, items: [] },
  );
  const who = useRef(userId);
  who.current = userId;

  const read = useCallback(async () => {
    const owner = who.current;
    try {
      const answer = await Promise.resolve().then(() => api.getBucketNotifications());
      if (who.current !== owner) return;
      setData({
        owner,
        state: 'ready',
        unread: Math.max(0, Number(answer?.unread) || 0),
        items: Array.isArray(answer?.items) ? answer.items : [],
      });
    } catch (error) {
      if (who.current !== owner) return;
      // A blip keeps what was held; "not on this API" draws no bell.
      setData((held) =>
        unavailable(error) || held.state !== 'ready' || held.owner !== owner
          ? { owner, state: 'off', unread: 0, items: [] }
          : held,
      );
    }
  }, []);

  useEffect(() => {
    if (!enabled || !userId) return undefined;
    void read();
    const onReturn = () => {
      if (document.visibilityState === 'visible') void read();
    };
    const timer = window.setInterval(onReturn, POLL_MS);
    window.addEventListener('focus', onReturn);
    window.addEventListener(BUCKET_NOTIFICATIONS_STALE, onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onReturn);
      window.removeEventListener(BUCKET_NOTIFICATIONS_STALE, onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [enabled, userId, read]);

  const markSeen = useCallback(
    async (bucketId: string, candidateId?: string | null) => {
      try {
        await api.markBucketNotificationsSeen(candidateId ? { bucket_id: bucketId, candidate_id: candidateId } : { bucket_id: bucketId });
      } catch {
        /* the bucket opens anyway; the next read shows the truth */
      }
      await read();
    },
    [read],
  );
  const markAll = useCallback(async () => {
    try {
      await api.markBucketNotificationsSeen({ all: true });
    } catch {
      /* said by the next read */
    }
    await read();
  }, [read]);

  // Never another person's bell, even for the render before the effect runs.
  const mine = data.owner === userId ? data : { ...data, state: 'loading' as const, unread: 0, items: [] };
  return { state: mine.state, unread: mine.unread, items: mine.items, refresh: read, markSeen, markAll };
}

/** The bell's line for one item, in words. */
export function notificationLine(item: BucketNotificationItem): string {
  if (item.kind === 'shared') return `${item.actor_name} shared the bucket ${item.bucket_name} with you`;
  const person = item.candidate_name ?? 'a candidate';
  if (item.count > 1) return `${item.count} new comments on ${person} in ${item.bucket_name}`;
  return `${item.actor_name} commented on ${person} in ${item.bucket_name}`;
}

/** Where a notification goes: the bucket, and the candidate's chat for a comment. */
export function notificationTarget(item: BucketNotificationItem): string {
  const base = `/buckets/${encodeURIComponent(item.bucket_id)}`;
  return item.candidate_id ? `${base}?candidate=${encodeURIComponent(item.candidate_id)}` : base;
}
