/**
 * whatsapp/natural-ticks.ts: blue ticks and "typing..." for M066 "Natural chat" (ruling N15).
 *
 * Meta needs the raw id of the candidate's message to mark it read. That id can contain the phone number, so it
 * is never stored, logged or passed to the database: it stays in this process's memory for 15 minutes, at most
 * 2,000 ids, found again by its hash (the only form the database knows). After a restart, or when another machine
 * answers, there are no ticks and nothing else changes.
 */
export const TICK_MEMORY = Object.freeze({ keepMs: 15 * 60_000, maxEntries: 2_000 });

export interface TickMemory {
  remember(ids: ReadonlyMap<string, string>, nowMs: number): void;
  /** The raw id behind a hash, once; null when unknown or older than 15 minutes. */
  take(midSha: string | null | undefined, nowMs: number): string | null;
  size(): number;
}

export function createTickMemory(): TickMemory {
  const byHash = new Map<string, { id: string; at: number }>();
  const prune = (nowMs: number): void => {
    for (const [k, v] of byHash) {
      if (byHash.size <= TICK_MEMORY.maxEntries && nowMs - v.at <= TICK_MEMORY.keepMs) break;
      byHash.delete(k);
    }
  };
  return {
    remember(ids, nowMs) {
      for (const [sha, id] of ids) {
        byHash.delete(sha);
        byHash.set(sha, { id, at: nowMs });
      }
      prune(nowMs);
    },
    take(midSha, nowMs) {
      prune(nowMs);
      if (typeof midSha !== 'string') return null;
      const hit = byHash.get(midSha);
      if (hit === undefined) return null;
      byHash.delete(midSha);
      return nowMs - hit.at <= TICK_MEMORY.keepMs ? hit.id : null;
    },
    size: () => byHash.size,
  };
}

/** The process's one memory: the webhook fills it, the chat loop reads it. */
export const inboundTicks: TickMemory = createTickMemory();
