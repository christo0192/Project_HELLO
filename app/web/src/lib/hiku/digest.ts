/**
 * Ask Hiku (M047 S7): the per-chat "Morning digest" switch and the once-a-day digest request.
 *
 * What the server tells the page, and what it does not:
 *   - The switch's stored value is NOT in the chat read (only the opt-in PUT returns it). The page reads
 *     `conversation.digest_opt_in` when a later API sends it; until then it uses the value this browser
 *     last set for that chat (kept in localStorage). Off by default.
 *   - Whether the digest exists at all (HIKU_DIGEST_ENABLED) is NOT in the health read or anywhere else:
 *     every digest route answers 404 while it is off. So the switch shows for an active chat and is hidden
 *     for the rest of the visit once a digest route answers 404.
 *
 * On opening a chat whose switch is on, the page asks for today's digest ONCE per opening, and not again
 * that IST day once the server has answered for the day; every `posted: false` is ignored (the server
 * decides: after 09:00 IST, once per chat per day, nothing on a quiet day). A posted digest is a new
 * message: the chat is read once to show it.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '../../api';
import { ApiError } from '../api-client';

const OPT_PREFIX = 'hiku.digest.opt-in.';
const DAY_PREFIX = 'hiku.digest.asked.';

/** `posted: false` reasons that settle the day: asking again today cannot post anything. */
const FINAL_REASONS: ReadonlySet<string> = new Set(['not_due', 'nothing_to_report', 'not_posted']);

let unavailable = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Private mode or full storage: the switch still works for this visit through the server.
  }
}

/** Today's IST calendar day ("2026-12-15"). */
export function istDay(nowMs: number): string {
  return new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** The switch as this page knows it: the server's value when the chat read carries one, else this browser's. */
export function knownOptIn(conversationId: string, fromServer: boolean | undefined): boolean {
  if (typeof fromServer === 'boolean') return fromServer;
  return read(OPT_PREFIX + conversationId) === '1';
}

/** A digest route answered 404: the digest is switched off on the server. */
export function digestUnavailable(): boolean {
  return unavailable;
}

function markUnavailable(): void {
  if (unavailable) return;
  unavailable = true;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tests only. */
export function resetDigestForTests(): void {
  unavailable = false;
  emit();
}

export type OptInResult = { ok: true; optIn: boolean } | { ok: false; unavailable: boolean; error: unknown };

/** Set a chat's switch on the server; remember it here when the server took it. */
export async function saveDigestOptIn(conversationId: string, optIn: boolean): Promise<OptInResult> {
  try {
    const answer = await api.hikuDigestOptIn(conversationId, optIn);
    const stored = typeof answer?.digest_opt_in === 'boolean' ? answer.digest_opt_in : optIn;
    write(OPT_PREFIX + conversationId, stored ? '1' : '0');
    // Switching on later in the day may make today's digest due again.
    if (stored) write(DAY_PREFIX + conversationId, null);
    emit();
    return { ok: true, optIn: stored };
  } catch (error) {
    const gone = error instanceof ApiError && error.status === 404;
    if (gone) markUnavailable();
    return { ok: false, unavailable: gone, error };
  }
}

/**
 * Ask for today's digest once (the caller decides when: one call per opening). Resolves true when one was
 * posted. Never throws; a 404 hides the switch.
 */
export async function askDigest(conversationId: string, nowMs: number = Date.now()): Promise<boolean> {
  const today = istDay(nowMs);
  if (unavailable || read(DAY_PREFIX + conversationId) === today) return false;
  try {
    const answer = await api.hikuDigest(conversationId);
    if (answer?.posted === true) {
      write(DAY_PREFIX + conversationId, today);
      return true;
    }
    if (answer && answer.posted === false && FINAL_REASONS.has(answer.reason)) write(DAY_PREFIX + conversationId, today);
    return false;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) markUnavailable();
    return false;
  }
}

/** Re-renders when the switch or the digest's availability changes. */
export function useDigestState(conversationId: string | null, fromServer: boolean | undefined) {
  const gone = useSyncExternalStore(subscribe, digestUnavailable, digestUnavailable);
  // The local value is read on every render; `emit` after a save re-renders the subscribers.
  useSyncExternalStore(subscribe, () => (conversationId ? read(OPT_PREFIX + conversationId) : null), () => null);
  return { available: !gone, optIn: conversationId ? knownOptIn(conversationId, fromServer) : false };
}

/**
 * On opening an active chat whose switch is on: one digest request for this opening. `onPosted` runs when
 * a digest was posted (read the chat to show it).
 */
export function useDigestOnOpen(conversationId: string | null, ready: boolean, optIn: boolean, onPosted: () => void): void {
  const asked = useRef<string | null>(null);
  const posted = useRef(onPosted);
  useEffect(() => {
    posted.current = onPosted;
  });
  const ask = useCallback((id: string) => {
    void askDigest(id).then((done) => {
      if (done) posted.current();
    });
  }, []);
  useEffect(() => {
    if (!conversationId) {
      asked.current = null;
      return;
    }
    if (!ready || !optIn || asked.current === conversationId) return;
    asked.current = conversationId;
    ask(conversationId);
  }, [conversationId, ready, optIn, ask]);
}
