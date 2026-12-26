/**
 * What `counter()` writes to the log. No metric sink is installed in production,
 * so for a background loop that fails, a halted sync or a stalled one, this line
 * is the only record in the log. A tick that went well writes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { counter, FAULT_LOG_INTERVAL_MS, resetFaultLogForTests, setMetricSink, TestMetricSink } from '../lib/metrics.js';
import { createLoopScheduler } from '../lib/scheduler.js';

type Line = { level: string; component: string; event: string; error_category?: string; error_type?: string };
let lines: Line[];
let raw: string[];

beforeEach(() => {
  lines = [];
  raw = [];
  const take = (text: unknown): boolean => {
    raw.push(String(text));
    lines.push(JSON.parse(String(text)) as Line);
    return true;
  };
  vi.spyOn(console, 'warn').mockImplementation(take);
  vi.spyOn(process.stdout, 'write').mockImplementation(take as never);
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 26) });
  resetFaultLogForTests();
});
afterEach(() => {
  setMetricSink(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A real scheduler, driven by the fake clock. */
function run(tick: () => Promise<boolean>, name = 'synthetic-loop') {
  return createLoopScheduler({ metricPrefix: 'funnel', random: () => 0.5, loops: [{ name, intervalMs: 1_000, tick }] });
}

describe('background loops', () => {
  it('a loop that fails is visible, by its own name, and never with the error text', async () => {
    const scheduler = run(async () => { throw new Error('synthetic provider text'); });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lines).toEqual([expect.objectContaining({
      level: 'warn', component: 'metrics', event: 'unknown_event',
      error_category: 'funnel_scheduler_tick_error', error_type: 'synthetic-loop',
    })]);
    expect(raw.join('')).not.toContain('provider text');
    expect(raw.join('')).not.toContain('scoring_trigger');
    await scheduler.stop();
  });

  it('keeps saying so while it goes on failing, at most once per interval', async () => {
    let ticks = 0;
    const scheduler = run(async () => { ticks += 1; throw new Error('x'); });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(FAULT_LOG_INTERVAL_MS * 4);
    expect(ticks).toBeGreaterThan(10);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.length).toBeLessThanOrEqual(5);
    await scheduler.stop();
  });

  it('two failing loops are two faults: one does not hide the other', async () => {
    const fail = async (): Promise<boolean> => { throw new Error('x'); };
    const a = run(fail, 'loop-a');
    const b = run(fail, 'loop-b');
    a.start();
    b.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lines.map((l) => l.error_type).sort()).toEqual(['loop-a', 'loop-b']);
    await Promise.all([a.stop(), b.stop()]);
  });

  it('a tick that goes well writes no line, and is still counted for a sink', async () => {
    const sink = new TestMetricSink();
    setMetricSink(sink);
    const scheduler = run(async () => true);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lines).toEqual([]);
    expect(sink.counters.length).toBeGreaterThan(10);
    expect(sink.counters.every((c) => c.name === 'funnel_scheduler_tick')).toBe(true);
    await scheduler.stop();
  });
});

describe('the Ashby sync', () => {
  it.each([
    ['ashby_reconcile_halted', { reason: 'restart_budget' }, 'restart_budget'],
    ['ashby_reconcile_halted', undefined, undefined],
    ['ashby_reconcile_stalled', undefined, undefined],
    ['ashby_reconcile_token_rejected', { code: 'sync_token_expired' }, 'sync_token_expired'],
    ['ashby_reconcile_cursor_rejected', undefined, undefined],
  ])('%s is a warning under its own name', (name, labels, detail) => {
    counter(name, 1, labels);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', event: 'unknown_event', error_category: name });
    expect(lines[0]!.error_type).toBe(detail);
  });

  it('a different reason is reported at once; the same one waits', () => {
    counter('ashby_reconcile_halted', 1, { reason: 'restart_budget' });
    counter('ashby_reconcile_halted', 1, { reason: 'restart_budget' });
    counter('ashby_reconcile_halted', 1, { reason: 'enqueue_budget' });
    expect(lines.map((l) => l.error_type)).toEqual(['restart_budget', 'enqueue_budget']);
  });

  it('every other counter keeps its debug line, under its own name', () => {
    counter('ashby_reconcile_unblocked', 1);
    expect(lines).toEqual([expect.objectContaining({ level: 'debug', event: 'unknown_event', schema: 'ashby_reconcile_unblocked' })]);
  });

  it('a count of nothing is not an event', () => {
    counter('ashby_reconcile_halted', 0);
    counter('ashby_reconcile_admitted', 0);
    expect(lines).toEqual([]);
  });
});
