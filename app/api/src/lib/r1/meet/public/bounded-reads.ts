/**
 * Bounded concurrent reads for the public booking match (0153).
 *
 * One person may now have up to 100 Ashby records and 200 applications, so the match reads Ashby
 * up to a few hundred times inside the 20 s request budget. One read after another cannot finish
 * in time; all at once would burst the API key's shared budget (1000 requests a minute, and the
 * public client makes ONE attempt, so a 429 is a 503). `readBounded` runs at most `limit` reads at
 * a time and keeps every guarantee of the sequential loop it replaces:
 *   - `check()` (the request deadline and the active gate) runs before EVERY read is started; a
 *     closed gate throws there, so no read starts after the deadline;
 *   - the results keep the order of `items`, whatever order the reads finish in;
 *   - the FIRST failure wins: no further read is started, the reads already in flight are awaited
 *     (never abandoned, so nothing runs on after the answer), then that failure is thrown.
 * Pure orchestration: no clock, no I/O of its own.
 */
export async function readBounded<T, R>(
  items: readonly T[],
  limit: number,
  read: (item: T, index: number) => Promise<R>,
  check: () => void,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('r1_public_bounded_reads_invalid');
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (failure === null && next < items.length) {
      const index = next++;
      try {
        check();
        results[index] = await read(items[index] as T, index);
      } catch (error) {
        if (failure === null) failure = { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  if (failure !== null) throw (failure as { error: unknown }).error;
  return results;
}
