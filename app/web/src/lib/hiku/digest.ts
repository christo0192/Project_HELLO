/**
 * Ask Hiku (M047 S7): the per-chat "Morning digest" switch and the once-a-day digest request.
 *
 * The server is the truth (S7 follow-up): the chat read carries the switch (`conversation.digest_opt_in`,
 * read as off when absent) and the health read says whether the digest exists here at all
 * (`digest_available`). The page keeps no copy of the switch: after a saved change it writes the
 * server's answer into the cached chat and list (AskHikuPage.tsx).
 *
 * On opening a chat whose switch is on, the page asks for today's digest ONCE per opening, and not again
 * that IST day once the server has answered for the day (that memory is per browser: localStorage, or
 * this page's memory when storage is blocked). Every `posted: false` is ignored (the server decides:
 * after 09:00 IST, once per chat per day, nothing on a quiet day). A posted digest is a new message: the
 * chat is read once to show it.
 */
import { useEffect, useRef } from 'react';
import { api } from '../../api';

const DAY_PREFIX = 'hiku.digest.asked.';

/** `posted: false` reasons that settle the day: asking again today cannot post anything. */
const FINAL_REASONS: ReadonlySet<string> = new Set(['not_due', 'nothing_to_report', 'not_posted']);

/** The per-day memory when localStorage is blocked (private mode, a sandbox, full storage). */
const fallback = new Map<string, string>();

function read(key: string): string | null {
  try {
    const value = window.localStorage.getItem(key);
    return value ?? fallback.get(key) ?? null;
  } catch {
    return fallback.get(key) ?? null;
  }
}

function write(key: string, value: string | null): void {
  if (value === null) fallback.delete(key);
  else fallback.set(key, value);
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage blocked: the page's own memory above keeps the day for this visit.
  }
}

/** Today's IST calendar day ("2026-12-15"). */
export function istDay(nowMs: number): string {
  return new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** Tests only. */
export function resetDigestForTests(): void {
  fallback.clear();
}

export type OptInResult = { ok: true; optIn: boolean } | { ok: false; error: unknown };

/** Set a chat's switch on the server. The answer is the truth; the caller writes it into the cache. */
export async function saveDigestOptIn(conversationId: string, optIn: boolean): Promise<OptInResult> {
  try {
    const answer = await api.hikuDigestOptIn(conversationId, optIn);
    const stored = typeof answer?.digest_opt_in === 'boolean' ? answer.digest_opt_in : optIn;
    // Switching on later in the day may make today's digest due again.
    if (stored) write(DAY_PREFIX + conversationId, null);
    return { ok: true, optIn: stored };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Ask for today's digest once (the caller decides when: one call per opening). Resolves true when one was
 * posted. Never throws.
 */
export async function askDigest(conversationId: string, nowMs: number = Date.now()): Promise<boolean> {
  const today = istDay(nowMs);
  if (read(DAY_PREFIX + conversationId) === today) return false;
  try {
    const answer = await api.hikuDigest(conversationId);
    if (answer?.posted === true) {
      write(DAY_PREFIX + conversationId, today);
      return true;
    }
    if (answer && answer.posted === false && FINAL_REASONS.has(answer.reason)) write(DAY_PREFIX + conversationId, today);
    return false;
  } catch {
    return false;
  }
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
  useEffect(() => {
    if (!conversationId) {
      asked.current = null;
      return;
    }
    if (!ready || !optIn || asked.current === conversationId) return;
    asked.current = conversationId;
    void askDigest(conversationId).then((done) => {
      if (done) posted.current();
    });
  }, [conversationId, ready, optIn]);
}
