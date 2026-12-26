import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createFunnelRuntime } from '../runtime.js';
import type { FunnelRuntimeConfig } from '../config.js';

const ENABLED: FunnelRuntimeConfig = {
  enabled: true,
  refreshIntervalMs: 900_000,
  windowDays: 30,
};

/** A SupabaseClient stub whose only method is rpc(). */
function clientReturning(result: { data?: unknown; error?: unknown }): {
  client: SupabaseClient;
  rpc: ReturnType<typeof vi.fn>;
} {
  const rpc = vi.fn().mockResolvedValue(result);
  return { client: { rpc } as unknown as SupabaseClient, rpc };
}

describe('createFunnelRuntime', () => {
  it.each([
    ['diff', { status: 'ok', rows: 0, changed: 0 }, 890_000, 900_000],
    // No refresh on view in this mode: an idle pass is repeated after a minute.
    ['rebuild', { status: 'ok', rows: 0 }, 1_000, 60_000],
  ] as const)('an idle loop in %s mode rests for the right time', async (mode, answer, least, most) => {
    vi.stubEnv('SCHEDULER_INTERVAL_MODE', 'honor');
    try {
      const { client } = clientReturning({ data: answer });
      const delays: number[] = [];
      let fire: () => void = () => undefined;
      const handle = createFunnelRuntime({
        config: { ...ENABLED, mode },
        client,
        scheduler: {
          setTimer: (fn, ms) => { delays.push(ms); fire = fn; return {}; },
          clearTimer: () => undefined,
          random: () => 0.999,
        },
      })!;
      handle.scheduler.start();
      for (let i = 1; i <= 5; i += 1) {
        fire();
        await vi.waitFor(() => expect(delays).toHaveLength(i + 1));
      }
      for (const ms of delays.slice(1)) {
        expect(ms).toBeGreaterThan(least);
        expect(ms).toBeLessThanOrEqual(most);
      }
      await handle.scheduler.stop();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('constructs nothing when the gate is closed', () => {
    const handle = createFunnelRuntime({ config: { ...ENABLED, enabled: false } });
    expect(handle).toBeNull();
  });

  it('returns a handle with the single rollup loop when enabled', () => {
    const { client } = clientReturning({ data: { status: 'ok', rows: 1 } });
    const handle = createFunnelRuntime({ config: ENABLED, client });
    expect(handle).not.toBeNull();
    expect(handle!.loopIntervalsMs).toEqual({ 'funnel-rollup-refresh': 900_000 });
  });

  it('calls refresh_funnel_rollup with the configured window and reports work on ok', async () => {
    const { client, rpc } = clientReturning({ data: { status: 'ok', rows: 4 } });
    const handle = createFunnelRuntime({ config: { ...ENABLED, windowDays: 14 }, client })!;
    await expect(handle.tickOnce()).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledWith('refresh_funnel_rollup', { p_window_days: 14 });
  });

  it('treats status=busy (another replica held the lock) as no work, not an error', async () => {
    const { client } = clientReturning({ data: { status: 'busy' } });
    const handle = createFunnelRuntime({ config: ENABLED, client })!;
    await expect(handle.tickOnce()).resolves.toBe(false);
  });

  it('treats an ok result that recomputed zero rows as no work', async () => {
    const { client } = clientReturning({ data: { status: 'ok', rows: 0 } });
    const handle = createFunnelRuntime({ config: ENABLED, client })!;
    await expect(handle.tickOnce()).resolves.toBe(false);
  });

  it('never throws on an RPC error result', async () => {
    const { client } = clientReturning({ error: { message: 'boom' } });
    const handle = createFunnelRuntime({ config: ENABLED, client })!;
    await expect(handle.tickOnce()).resolves.toBe(false);
  });

  it('never throws when the client itself rejects', async () => {
    const rpc = vi.fn().mockRejectedValue(new Error('network'));
    const client = { rpc } as unknown as SupabaseClient;
    const handle = createFunnelRuntime({ config: ENABLED, client })!;
    await expect(handle.tickOnce()).resolves.toBe(false);
  });

  // M045 S6. The default above (no mode) is `rebuild`, today's call exactly.
  describe('FUNNEL_ROLLUP_MODE=diff', () => {
    const DIFF: FunnelRuntimeConfig = { ...ENABLED, mode: 'diff' };

    it('keeps the one loop and its configured interval', () => {
      const { client } = clientReturning({ data: { status: 'ok', rows: 1, changed: 0 } });
      const handle = createFunnelRuntime({ config: DIFF, client })!;
      expect(handle.loopIntervalsMs).toEqual({ 'funnel-rollup-refresh': 900_000 });
    });

    it('calls refresh_funnel_rollup_diff with the window, and reports work only when a row changed', async () => {
      const { client, rpc } = clientReturning({ data: { status: 'ok', rows: 4, changed: 3 } });
      const handle = createFunnelRuntime({ config: { ...DIFF, windowDays: 14 }, client })!;
      await expect(handle.tickOnce()).resolves.toBe(true);
      expect(rpc).toHaveBeenCalledWith('refresh_funnel_rollup_diff', { p_window_days: 14 });
      expect(rpc).not.toHaveBeenCalledWith('refresh_funnel_rollup', expect.anything());
    });

    it('an unchanged pass is no work', async () => {
      const { client } = clientReturning({ data: { status: 'ok', rows: 4, changed: 0 } });
      await expect(createFunnelRuntime({ config: DIFF, client })!.tickOnce()).resolves.toBe(false);
    });

    it('busy, an error and a throw are no work and never throw', async () => {
      for (const result of [{ data: { status: 'busy' } }, { error: { message: 'boom' } }]) {
        const { client } = clientReturning(result);
        await expect(createFunnelRuntime({ config: DIFF, client })!.tickOnce()).resolves.toBe(false);
      }
      const rpc = vi.fn().mockRejectedValue(new Error('network'));
      const client = { rpc } as unknown as SupabaseClient;
      await expect(createFunnelRuntime({ config: DIFF, client })!.tickOnce()).resolves.toBe(false);
    });
  });
});
