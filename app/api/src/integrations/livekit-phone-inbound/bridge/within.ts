/** livekit-phone-inbound/bridge/within.ts: the one way this feature waits for anything. */

export type Settled<T> = { readonly state: 'ok'; readonly value: T } | { readonly state: 'failed' } | { readonly state: 'late' };

/**
 * Waits for `work` at most `ms`. Never rejects: a failure is `failed` (the error is dropped, it can quote a
 * statement or an address) and a wait that ran out is `late`. The work itself goes on.
 */
export function within<T>(work: () => Promise<T>, ms: number): Promise<Settled<T>> {
  return new Promise((resolve) => {
    let promise: Promise<T>;
    try {
      promise = Promise.resolve(work());
    } catch {
      resolve({ state: 'failed' });
      return;
    }
    const timer = setTimeout(() => resolve({ state: 'late' }), Math.max(0, ms));
    promise.then(
      (value) => { clearTimeout(timer); resolve({ state: 'ok', value }); },
      () => { clearTimeout(timer); resolve({ state: 'failed' }); },
    );
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)); });
