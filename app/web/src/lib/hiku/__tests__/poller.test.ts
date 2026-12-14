/**
 * The long-poll contract (design 3.8, 8.5), driven with fake timers: one poll in flight, at least 2 s
 * between poll starts, stops on turn_end / a pending card / idle / a final error, honours
 * `retry_after_ms`, backs off on transient errors, aborts on dispose, pauses when hidden > 60 s.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api-client';
import { parseConfirmCard } from '../cards';
import { HikuPoller, type PollerDeps } from '../poller';
import type { HikuEventsResponse } from '../types';

type Pending = { resolve: (r: HikuEventsResponse) => void; reject: (e: unknown) => void; signal: AbortSignal; after: number; at: number };

function harness(overrides: Partial<PollerDeps> = {}) {
  const calls: Pending[] = [];
  let active = true;
  let inFlight = 0;
  let maxInFlight = 0;
  const applied: HikuEventsResponse[] = [];
  const deps: PollerDeps = {
    fetchEvents: (after, signal) =>
      new Promise<HikuEventsResponse>((resolve, reject) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const done = () => {
          inFlight -= 1;
        };
        calls.push({
          resolve: (r) => {
            done();
            resolve(r);
          },
          reject: (e) => {
            done();
            reject(e);
          },
          signal,
          after,
          at: Date.now(),
        });
        signal.addEventListener('abort', () => {
          done();
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
    afterSeq: () => 7,
    isActive: () => active,
    apply: (r) => {
      applied.push(r);
      // The page's rule (cache.ts): a turn_end, or a message carrying a confirmation card, stops the poll.
      return r.events.some((e) => e.type === 'turn_end' || (e.type === 'message' && parseConfirmCard(e.message.card) !== null)) ? 'stop' : 'continue';
    },
    ...overrides,
  };
  const poller = new HikuPoller(deps);
  return {
    poller,
    calls,
    applied,
    setActive: (v: boolean) => {
      active = v;
    },
    maxInFlight: () => maxInFlight,
  };
}

const empty: HikuEventsResponse = { events: [] };
const thinking: HikuEventsResponse = { events: [{ type: 'status', status: { kind: 'thinking' } }] };

async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T06:30:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('HikuPoller', () => {
  it('polls at once when started, with the cursor, and never while the turn is not active', async () => {
    const h = harness();
    h.setActive(false);
    h.poller.start();
    await flush();
    expect(h.calls).toHaveLength(0);
    h.setActive(true);
    h.poller.start();
    await flush();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].after).toBe(7);
  });

  it('keeps one poll in flight and at least 2 s between poll starts', async () => {
    const h = harness();
    h.poller.start();
    h.poller.start(); // a second start while running does nothing
    await flush();
    expect(h.calls).toHaveLength(1);
    h.calls[0].resolve(thinking); // answered at once
    await flush();
    expect(h.calls).toHaveLength(1); // waits out the 2 s gap
    await vi.advanceTimersByTimeAsync(1_999);
    expect(h.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1].at - h.calls[0].at).toBeGreaterThanOrEqual(2_000);
    // A held poll answered after 20 s: the next starts at once (the gap is from start to start).
    await vi.advanceTimersByTimeAsync(20_000);
    h.calls[1].resolve(empty);
    await flush();
    expect(h.calls).toHaveLength(3);
    expect(h.maxInFlight()).toBe(1);
  });

  it('stops on turn_end', async () => {
    const h = harness();
    h.poller.start();
    await flush();
    h.calls[0].resolve({ events: [{ type: 'turn_end', turn_id: 't1', state: 'done' }] });
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls).toHaveLength(1);
    expect(h.poller.running).toBe(false);
  });

  it('stops on a pending confirmation card', async () => {
    const h = harness();
    h.poller.start();
    await flush();
    h.calls[0].resolve({
      events: [
        {
          type: 'message',
          message: {
            id: 'm1', seq: 8, author: 'hiku', kind: 'card', body: null, turn_id: 't1', created_at: '2026-12-14T06:30:00Z',
            card: {
              id: 'a1', tool: 'ashby.enable_mapping', label: 'Go live', state: 'pending',
              preview: { title: 'Ready to go live', facts: [] }, preview_hash: 'h', expires_at: '2026-12-14T06:40:00Z',
            },
          },
        },
      ],
    });
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls).toHaveLength(1);
  });

  it('stops on idle and tells the hook', async () => {
    const onIdle = vi.fn();
    const h = harness({ onIdle });
    h.poller.start();
    await flush();
    h.calls[0].resolve({ events: [], idle: true });
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls).toHaveLength(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('honours retry_after_ms', async () => {
    const h = harness();
    h.poller.start();
    await flush();
    h.calls[0].resolve({ events: [], retry_after_ms: 3_000 });
    await flush();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(h.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(2);
  });

  it('backs off on a transient error, gives up after the third, and reports it', async () => {
    const onError = vi.fn();
    const h = harness({ onError });
    h.poller.start();
    await flush();
    h.calls[0].reject(new ApiError('down', 503));
    await flush();
    expect(onError).toHaveBeenLastCalledWith(expect.any(ApiError), false);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(h.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(2);
    h.calls[1].reject(new ApiError('offline', 0));
    await flush();
    await vi.advanceTimersByTimeAsync(3_999);
    expect(h.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(3);
    h.calls[2].reject(new ApiError('down', 502));
    await flush();
    expect(onError).toHaveBeenLastCalledWith(expect.any(ApiError), true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.calls).toHaveLength(3);
    expect(h.poller.running).toBe(false);
  });

  it('a 429 waits its Retry-After (else 5 s) and is not a failure', async () => {
    const onError = vi.fn();
    const h = harness({ onError });
    h.poller.start();
    await flush();
    const limited = new ApiError('slow down', 429);
    limited.retryAfterMs = 7_000;
    h.calls[0].reject(limited);
    await flush();
    await vi.advanceTimersByTimeAsync(6_999);
    expect(h.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(2);
    h.calls[1].reject(new ApiError('slow down', 429));
    await flush();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(h.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(3);
    expect(onError).not.toHaveBeenCalled();
  });

  it('stops at once on a 4xx error (not 429)', async () => {
    const onError = vi.fn();
    const h = harness({ onError });
    h.poller.start();
    await flush();
    h.calls[0].reject(new ApiError('gone', 404));
    await flush();
    expect(onError).toHaveBeenCalledWith(expect.any(ApiError), true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.calls).toHaveLength(1);
  });

  it('aborts the poll in flight on dispose and never polls again', async () => {
    const h = harness();
    h.poller.start();
    await flush();
    const { signal } = h.calls[0];
    h.poller.dispose();
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    h.poller.start();
    await flush();
    expect(h.calls).toHaveLength(1);
  });

  it('stops before the next poll when the tab has been hidden over 60 s, then makes one catch-up poll', async () => {
    let hiddenSince: number | null = null;
    const h = harness({ hiddenSince: () => hiddenSince });
    h.poller.start();
    await flush();
    hiddenSince = Date.now();
    await vi.advanceTimersByTimeAsync(61_000);
    h.calls[0].resolve(thinking);
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.calls).toHaveLength(1);
    expect(h.poller.running).toBe(false);
    hiddenSince = null;
    h.poller.onVisible();
    await flush();
    expect(h.calls).toHaveLength(2);
  });
});
