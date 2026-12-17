/**
 * Ask Hiku: the in-process emitter keyed by conversation (design 3.8), the pattern of
 * lib/wake-bus.ts. The engine emits after every message row it writes and on every status change;
 * the long-poll handler of a later slice waits on it (`waitFor`) so a poll on the machine running the
 * turn wakes at once. It is a wake-up, not a transport: the handler then reads the rows after its
 * `seq` from the database. Status events (`queued`, `thinking`, `tool`) overwrite each other: only
 * the latest is kept per conversation, and it is dropped when the turn ends.
 *
 * Synchronous, no I/O; a listener that throws never breaks the writer.
 */

export type HikuStatus =
  | { kind: 'queued'; position: number; text: string }
  | { kind: 'thinking' }
  /**
   * `label` is the tool's fixed label; `note` (calibration slice 1) is the model's interim line written beside
   * the call, shown instead when present: it passed both guards (engine.ts interimStatus), one line, capped.
   */
  | { kind: 'tool'; label: string; note?: string };

export type HikuEvent =
  | { type: 'message'; seq: number }
  | { type: 'status'; status: HikuStatus }
  | { type: 'turn_end'; turnId: string; state: string };

type Listener = (event: HikuEvent) => void;

/** At most this many listeners per conversation (the poll handler caps held polls separately). */
export const HIKU_EVENTS_MAX_LISTENERS = 32;

export class HikuEventBus {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly statuses = new Map<string, HikuStatus>();

  /** Subscribe; answers the unsubscribe function, or null when the conversation is at its cap. */
  subscribe(conversationId: string, listener: Listener): (() => void) | null {
    let set = this.listeners.get(conversationId);
    if (!set) {
      set = new Set();
      this.listeners.set(conversationId, set);
    }
    if (set.size >= HIKU_EVENTS_MAX_LISTENERS) return null;
    set.add(listener);
    return () => {
      const current = this.listeners.get(conversationId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(conversationId);
    };
  }

  emit(conversationId: string, event: HikuEvent): void {
    if (event.type === 'status') this.statuses.set(conversationId, event.status);
    if (event.type === 'turn_end') this.statuses.delete(conversationId);
    const set = this.listeners.get(conversationId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // A listener must never break the engine that emitted.
      }
    }
  }

  /** The latest status of a conversation's running turn, if any. */
  latestStatus(conversationId: string): HikuStatus | null {
    return this.statuses.get(conversationId) ?? null;
  }

  listenerCount(conversationId: string): number {
    return this.listeners.get(conversationId)?.size ?? 0;
  }

  /**
   * Resolve on the next event for the conversation ('event'), after `timeoutMs` ('timeout'), when
   * `signal` aborts ('aborted') or at once when the listener cap is reached ('full').
   */
  waitFor(conversationId: string, timeoutMs: number, signal?: AbortSignal): Promise<'event' | 'timeout' | 'aborted' | 'full'> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve('aborted');
        return;
      }
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (answer: 'event' | 'timeout' | 'aborted') => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        unsubscribe?.();
        signal?.removeEventListener('abort', onAbort);
        resolve(answer);
      };
      const onAbort = () => finish('aborted');
      const unsubscribe = this.subscribe(conversationId, () => finish('event'));
      if (!unsubscribe) {
        done = true;
        resolve('full');
        return;
      }
      timer = setTimeout(() => finish('timeout'), Math.max(0, timeoutMs));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
