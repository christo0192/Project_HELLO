/** A short memory of calls: an entry is forgotten after `keepMs`, and the oldest goes first above `max`. */
export interface Recent<T> {
  get(callUuid: string): T | undefined;
  set(callUuid: string, value: T): void;
  forget(callUuid: string): void;
}

export function createRecent<T>(keepMs: number, max = 5_000): Recent<T> {
  const entries = new Map<string, { readonly at: number; readonly value: T }>();
  return {
    get(callUuid) {
      const entry = entries.get(callUuid);
      return entry !== undefined && Date.now() - entry.at <= keepMs ? entry.value : undefined;
    },
    set(callUuid, value) {
      const now = Date.now();
      // Deleted first, so that the order of the map is the order of time.
      entries.delete(callUuid);
      entries.set(callUuid, { at: now, value });
      for (const [id, { at }] of entries) {
        if (entries.size <= max && now - at <= keepMs) break;
        entries.delete(id);
      }
    },
    forget(callUuid) {
      entries.delete(callUuid);
    },
  };
}
