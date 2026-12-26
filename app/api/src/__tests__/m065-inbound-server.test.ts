/**
 * The inbound call server's API side: claim, wake, wait, sleep, sweep, pilot list, settings (M065).
 *
 * The database rules (who may claim, what heals) are proven on a real Postgres by
 * app/supabase/tests/m065_server_assert.sql and scripts/test-phone-inbound-server.sh. Here a small stand-in of
 * the row is enough: what matters is what this process sends, when, and that nothing throws or hangs.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlyMachinesClient } from '../lib/fly-machines.js';
import { inboundModeAt, loadInboundServerConfig } from '../integrations/livekit-phone-inbound/server/config.js';
import { bodyBoundTransport, createInboundFly, FLY_CALL_LIMIT_MS, refusalDetail, type InboundFly } from '../integrations/livekit-phone-inbound/server/fly.js';
import { callerDigest, createPilotList, PILOT_MAX_AGE_MS } from '../integrations/livekit-phone-inbound/server/pilot.js';
import { createInboundServerRuntime, inboundServerRuntime, setInboundServerRuntimeForTest } from '../integrations/livekit-phone-inbound/server/runtime.js';
import { createInboundServer, LATE_RELEASE_MS } from '../integrations/livekit-phone-inbound/server/server.js';
import { phoneInboundServer } from '../integrations/livekit-phone-inbound/server/index.js';
import { putToSleep } from '../integrations/livekit-phone-inbound/server/sleep.js';
import { createInboundStarter } from '../integrations/livekit-phone-inbound/server/starter.js';
import { createInboundServerStore, STORE_ERROR, type InboundServerStore } from '../integrations/livekit-phone-inbound/server/store.js';
import { runInboundSweep } from '../integrations/livekit-phone-inbound/server/sweep.js';

const CALL = '00000000-0000-4000-8000-00000000000a';
const FROM = '+919000000001';
const APP = 'example-inbound-app';
const TOKEN = 'FlyV1 example';

const reject = async (): Promise<never> => { throw new Error('boom'); };

/** A clock that only moves when something sleeps. */
function clock(start = Date.parse('2027-03-01T05:30:00Z')) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => { t += ms; await Promise.resolve(); }, add: (ms: number) => { t += ms; } };
}

function fakeLog() {
  const lines: string[] = [];
  const put = (code: string, detail?: string) => { lines.push(detail ? `${code}:${detail}` : code); };
  return { lines, info: put, warn: put };
}

function fakeFly(over: Partial<InboundFly> = {}) {
  const calls: string[] = [];
  const fly: InboundFly = {
    list: async () => { calls.push('list'); return [{ id: 'aaaaaa1', state: 'suspended' }]; },
    state: async (id) => { calls.push(`state ${id}`); return 'suspended'; },
    start: async (id) => { calls.push(`start ${id}`); },
    stop: async (id) => { calls.push(`stop ${id}`); },
    suspend: async (id) => { calls.push(`suspend ${id}`); },
    authFailing: () => false,
    ...over,
  };
  return { fly, calls };
}

function fakeStore(over: Partial<InboundServerStore> = {}): InboundServerStore {
  return {
    wake: async () => ({ status: 'claimed', machineId: 'aaaaaa1' }),
    claim: async () => ({ machineId: 'aaaaaa1', phase: 'claimed' }),
    release: async () => {},
    post: async () => ({ status: 'ok', phase: 'parked', sleep: false, claim: null }),
    suspended: async () => true,
    startRefused: async () => {},
    startAgain: async () => true,
    sweepLease: async () => true,
    sweep: async () => [],
    flyAuth: async () => {},
    health: async () => ({ servers: [] }),
    pilotDigests: async () => [],
    ...over,
  };
}

const flush = async (): Promise<void> => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

afterEach(() => { setInboundServerRuntimeForTest(null); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function server(over: { store?: Partial<InboundServerStore>; fly?: Partial<InboundFly>; c?: ReturnType<typeof clock> } = {}) {
  const c = over.c ?? clock();
  const log = fakeLog();
  const { fly, calls } = fakeFly(over.fly);
  const store = fakeStore(over.store);
  const starter = createInboundStarter({ store, fly, log, now: c.now, sleep: c.sleep });
  return { c, log, calls, s: createInboundServer({ store, starter, digests: () => ['d'], log, now: c.now, sleep: c.sleep }) };
}

describe('take', () => {
  it('sends the start after every claim and never waits for Fly', async () => {
    const { s, calls } = server({ fly: { start: () => new Promise(() => {}) } });
    await expect(s.take(CALL, FROM)).resolves.toEqual({ claimed: true });
    expect(calls).toEqual([]); // The hanging start above is the one that was sent; nothing waited for it.
    const again = server();
    await again.s.take(CALL, FROM);
    await flush();
    expect(again.calls).toEqual(['start aaaaaa1']);
  });

  it('a failing or throwing start is a log code only', async () => {
    for (const start of [reject, (() => { throw new Error('sync'); }) as never]) {
      const { s, log } = server({ fly: { start } });
      await expect(s.take(CALL, FROM)).resolves.toEqual({ claimed: true });
      await flush();
      expect(log.lines).toContain('inbound_start_failed:unknown');
    }
  });

  it.each(['busy', 'refused'] as const)('%s: no start', async (status) => {
    const { s, calls } = server({ store: { wake: async () => ({ status }) } });
    await expect(s.take(CALL, FROM)).resolves.toEqual({ claimed: false, reason: status });
    await flush();
    expect(calls).toEqual([]);
  });

  it('asks nobody about a caller without a usable number', async () => {
    const wake = vi.fn();
    const { s } = server({ store: { wake } });
    for (const from of [null, '', '+4400000000', '919000000001', '+911234567890']) {
      await expect(s.take(CALL, from)).resolves.toEqual({ claimed: false, reason: 'refused' });
    }
    await expect(s.take('not-a-call', FROM)).resolves.toEqual({ claimed: false, reason: 'refused' });
    expect(wake).not.toHaveBeenCalled();
  });

  it('a second question of the same call shares the first', async () => {
    const wake = vi.fn(async () => ({ status: 'claimed' as const, machineId: 'aaaaaa1' }));
    const { s, calls } = server({ store: { wake } });
    await Promise.all([s.take(CALL, FROM), s.take(CALL, FROM)]);
    await flush();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['start aaaaaa1']);
  });

  it('a database that fails or hangs is an error within its limit, not a throw', async () => {
    await expect(server({ store: { wake: reject } }).s.take(CALL, FROM)).resolves.toEqual({ claimed: false, reason: 'error' });
    vi.useFakeTimers();
    const store = createInboundServerStore(() => new Promise(() => {}));
    const s = createInboundServer({ store, starter: { forCall: async () => {}, once: async () => true }, digests: () => [], log: fakeLog() });
    const pending = s.take(CALL, FROM);
    await vi.advanceTimersByTimeAsync(1_200);
    await expect(pending).resolves.toEqual({ claimed: false, reason: 'error' });
  });
});

describe('waitRegistered', () => {
  it('reads the row every 100 ms and answers when this call is registered', async () => {
    const phases = ['claimed', 'claimed', 'registered'];
    const { s, c } = server({ store: { claim: async () => ({ machineId: 'aaaaaa1', phase: phases.shift() ?? 'registered' }) } });
    const t0 = c.now();
    await expect(s.waitRegistered(CALL, t0 + 5_000)).resolves.toBe('registered');
    expect(c.now() - t0).toBe(200);
  });

  it('sends the start when only the answer took the claim, once', async () => {
    let n = 0;
    const { s, c, calls } = server({ store: { wake: reject, claim: async () => ({ machineId: 'aaaaaa1', phase: (n += 1) > 4 ? 'registered' : 'claimed' }) } });
    await s.take(CALL, FROM);
    await expect(s.waitRegistered(CALL, c.now() + 5_000)).resolves.toBe('registered');
    await flush();
    expect(calls).toEqual(['start aaaaaa1']);
  });

  it('sends no second start after a take', async () => {
    const { s, c, calls } = server();
    await s.take(CALL, FROM);
    await expect(s.waitRegistered(CALL, c.now() + 1_000)).resolves.toBe('timeout');
    await flush();
    expect(calls).toEqual(['start aaaaaa1']);
  });

  it('a claim that is gone is lost at once: hung up, released, or the server loads again', async () => {
    const { s, c } = server({ store: { claim: async () => null } });
    const t0 = c.now();
    await expect(s.waitRegistered(CALL, t0 + 5_000)).resolves.toBe('lost');
    expect(c.now()).toBe(t0);
  });

  it('a failed read is asked again, and the deadline holds whatever happens', async () => {
    const { s, c } = server({ store: { claim: reject } });
    const t0 = c.now();
    await expect(s.waitRegistered(CALL, t0 + 900)).resolves.toBe('timeout');
    expect(c.now() - t0).toBe(900);
    await expect(s.waitRegistered(CALL, Number.NaN)).resolves.toBe('timeout');
  });

  it('a hanging read does not outlive the deadline', async () => {
    vi.useFakeTimers();
    const s = createInboundServer({ store: createInboundServerStore(() => new Promise(() => {})), starter: { forCall: async () => {}, once: async () => true }, digests: () => [], log: fakeLog() });
    const pending = s.waitRegistered(CALL, Date.now() + 700);
    await vi.advanceTimersByTimeAsync(710);
    await expect(pending).resolves.toBe('timeout');
  });
});

describe('release', () => {
  it('waits for its own take, so a claim that commits later is still given back', async () => {
    const order: string[] = [];
    let commit: () => void = () => {};
    const { s } = server({ store: {
      wake: () => new Promise((resolve) => { commit = () => { order.push('claimed'); resolve({ status: 'claimed', machineId: 'aaaaaa1' }); }; }),
      release: async () => { order.push('released'); },
    } });
    const take = s.take(CALL, FROM);
    const release = s.release(CALL);
    await flush();
    expect(order).toEqual([]);
    commit();
    await Promise.all([take, release]);
    expect(order).toEqual(['claimed', 'released']);
  });

  it('tries again, never throws, and after a take that failed gives back once more later', async () => {
    let n = 0;
    const flaky = server({ store: { release: async () => { n += 1; if (n < 3) throw new Error('x'); } } });
    await flaky.s.release(CALL);
    expect(n).toBe(3);
    await expect(server({ store: { release: reject } }).s.release(CALL)).resolves.toBeUndefined();

    const at: number[] = [];
    const c = clock();
    const late = server({ c, store: { wake: reject, release: async () => { at.push(c.now()); } } });
    await late.s.take(CALL, FROM);
    await late.s.release(CALL);
    await flush();
    expect(at.length).toBe(2);
    expect((at[1] as number) - (at[0] as number)).toBe(LATE_RELEASE_MS);
  });
});

describe('putToSleep', () => {
  const run = (over: { store?: Partial<InboundServerStore>; fly?: Partial<InboundFly>; late?: number } = {}) => {
    const c = clock();
    const log = fakeLog();
    const { fly, calls } = fakeFly(over.fly);
    const t0 = c.now();
    c.add(over.late ?? 0);
    return { c, t0, log, calls, done: putToSleep('aaaaaa1', t0, { store: fakeStore(over.store), fly, log, now: c.now, sleep: c.sleep }) };
  };

  it('suspends, asks Fly until it is asleep, then writes it', async () => {
    const states = ['started', 'suspending', 'suspended'];
    const suspended = vi.fn(async () => true);
    const { done, calls } = run({ store: { suspended }, fly: { state: async () => states.shift() ?? 'suspended' } });
    await expect(done).resolves.toBe(true);
    expect(calls).toEqual(['suspend aaaaaa1']);
    expect(suspended).toHaveBeenCalledTimes(1);
  });

  it('writes nothing that Fly did not confirm', async () => {
    const suspended = vi.fn(async () => true);
    const never = run({ store: { suspended }, fly: { state: async () => 'started' } });
    await expect(never.done).resolves.toBe(false);
    expect(never.c.now() - never.t0).toBeLessThanOrEqual(21_000);
    await expect(run({ store: { suspended }, fly: { suspend: reject } }).done).resolves.toBe(false);
    expect(suspended).not.toHaveBeenCalled();
  });

  it('never sends a late suspend: a caller may have the machine by then', async () => {
    const late = run({ late: 5_001 });
    await expect(late.done).resolves.toBe(false);
    expect(late.calls).toEqual([]);
  });
});

describe('the sweep', () => {
  const run = (over: { store?: Partial<InboundServerStore>; fly?: Partial<InboundFly>; memory?: { authTold: boolean } } = {}) => {
    const c = clock();
    const log = fakeLog();
    const { fly, calls } = fakeFly(over.fly);
    const store = fakeStore(over.store);
    return { log, calls, done: runInboundSweep({
      store, fly, starter: createInboundStarter({ store, fly, log, now: c.now, sleep: c.sleep }), log, mode: 'suspend', owner: 'test', now: c.now, sleep: c.sleep, stopping: () => false,
    }, over.memory ?? { authTold: false }) };
  };

  it('does nothing at Fly without the lease', async () => {
    const r = run({ store: { sweepLease: async () => false } });
    await expect(r.done).resolves.toBe('not_mine');
    expect(r.calls).toEqual([]);
  });

  it('carries out what the database decided, and starts again as soon as the stop is through', async () => {
    const orders = [[{ machineId: 'aaaaaa1', action: 'stop' as const }], [{ machineId: 'aaaaaa1', action: 'start' as const }]];
    const r = run({ store: { sweep: async () => orders.shift() ?? [] }, fly: { state: async () => 'stopped' } });
    await expect(r.done).resolves.toBe('acted');
    expect(r.calls).toEqual(['list', 'stop aaaaaa1', 'list', 'start aaaaaa1']);
  });

  it('a stop that takes long is left to the next pass', async () => {
    const r = run({ store: { sweep: async () => [{ machineId: 'aaaaaa1', action: 'stop' }] }, fly: { state: async () => 'stopping' } });
    await expect(r.done).resolves.toBe('acted');
    expect(r.calls).toEqual(['list', 'stop aaaaaa1']);
  });

  it('never throws, whatever breaks', async () => {
    for (const over of [
      { store: { sweepLease: reject } }, { store: { sweep: reject } }, { fly: { list: reject } },
    ]) await expect(run(over).done).resolves.toBe('failed');
    const r = run({ store: { sweep: async () => [{ machineId: 'aaaaaa1', action: 'start' }] }, fly: { start: reject } });
    await expect(r.done).resolves.toBe('acted');
    expect(r.log.lines).toEqual(['inbound_start_failed:unknown']);
  });

  it('three refusals of the key raise the alarm once; the next good answer ends it', async () => {
    const told: boolean[] = [];
    let status = 401;
    const fly = createInboundFly({ app: APP, token: TOKEN, sleep: async () => {}, transport: async () => ({
      status, ok: status === 200, headers: { get: () => null }, text: async () => '[]' }) });
    const memory = { authTold: false };
    const pass = () => run({ store: { flyAuth: async (failed) => { told.push(failed); } }, fly, memory }).done;
    await pass(); await pass();
    expect(told).toEqual([]);
    await pass(); await pass();
    expect(told).toEqual([true]);
    status = 200;
    await pass(); await pass();
    expect(told).toEqual([true, false]);
  });
});

describe('a start that Fly refuses', () => {
  const T0 = Date.parse('2027-03-01T05:30:00Z');
  const RUNNING = ['starting', 'started'];

  /** Fly with one machine that refuses its first `noes` starts from sleep, and the row of 0258 in short. */
  function world(noes: number, o: { flyMs?: number; startAgain?: () => Promise<boolean>; startRefused?: () => Promise<void>; status?: number } = {}) {
    const c = clock(T0);
    const log = fakeLog();
    const w = { c, log, state: 'suspended', starts: [] as Array<[number, number]>, atOnce: 0, most: 0, refused: [] as Array<number | null>, sweeps: 0, stopped: false };
    const fly = createInboundFly({ app: APP, token: TOKEN, sleep: c.sleep, transport: async (req) => {
      const what = req.url.split('/').pop() as string;
      const answer = (status: number, body: object) => ({ status, ok: status === 200, headers: { get: () => null }, text: async () => JSON.stringify(body) });
      if (what === 'stop') { w.state = 'stopped'; return answer(200, {}); }
      if (what === 'machines') return answer(200, [{ id: 'aaaaaa1', state: w.state }] as unknown as object);
      if (what !== 'start') return answer(200, { id: 'aaaaaa1', state: w.state });
      w.atOnce += 1; w.most = Math.max(w.most, w.atOnce);
      const at = c.now() - T0;
      if (o.flyMs) await c.sleep(o.flyMs); else await Promise.resolve();
      w.atOnce -= 1;
      const no = w.state === 'suspended' && w.starts.filter(([, s]) => s !== 200).length < noes;
      const status = no ? (o.status ?? 412) : 200;
      w.starts.push([at, status]);
      if (!no) w.state = 'started';
      return answer(status, no ? { error: 'failed_precondition: machine 78475e3c105498 is suspending' } : {});
    } });
    const store = fakeStore({
      startRefused: async (_m, status) => { w.refused.push(status); await o.startRefused?.(); },
      startAgain: o.startAgain ?? (async () => !RUNNING.includes(w.state)),
    });
    const starter = createInboundStarter({ store, fly, log, now: c.now, sleep: c.sleep, stopping: () => w.stopped, sweepNow: () => { w.sweeps += 1; } });
    return Object.assign(w, { fly, store, starter });
  }

  it('once: the second try after half a second is for the caller who waits', async () => {
    const w = world(1);
    await w.starter.forCall('aaaaaa1', CALL);
    expect(w.starts).toEqual([[0, 412], [500, 200]]);
    expect(w.refused).toEqual([412]);
    expect(w.sweeps).toBe(0);
    expect(w.log.lines).toEqual(['inbound_start_refused:412:failed_precondition_machine_x_is_suspending']);
  });

  it('three times: again after 5 and 20 seconds, for the next caller', async () => {
    const w = world(3);
    await w.starter.forCall('aaaaaa1', CALL);
    expect(w.starts).toEqual([[0, 412], [500, 412], [5_000, 412], [20_000, 200]]);
    expect(w.refused).toEqual([412, 412, 412]);
    expect(w.sweeps).toBe(0);
    expect(w.log.lines.at(-1)).toBe('inbound_start_healed');
  });

  it('always: the sweep is asked at once, stops the machine and starts it cold', async () => {
    const w = world(Number.POSITIVE_INFINITY);
    await w.starter.forCall('aaaaaa1', CALL);
    expect(w.starts.map(([at]) => at)).toEqual([0, 500, 5_000, 20_000]);
    expect(w.state).toBe('suspended');
    expect(w.sweeps).toBe(1);
    // What phone_inbound_server_sweep answers here is S21 of m065_server_assert.sql.
    const sweep: InboundServerStore['sweep'] = async ({ machines }) => machines.flatMap((m): Array<{ machineId: string; action: 'start' | 'stop' }> =>
      (m.state === 'suspended' ? [{ machineId: m.id, action: 'stop' }]
        : m.state === 'stopped' ? [{ machineId: m.id, action: 'start' }] : []));
    await runInboundSweep({ store: { ...w.store, sweep }, fly: w.fly, starter: w.starter, log: w.log, mode: 'suspend', owner: 't',
      now: w.c.now, sleep: w.c.sleep, stopping: () => false }, { authTold: false });
    expect(w.state).toBe('started');
    expect(w.starts.at(-1)?.[1]).toBe(200);
    expect(w.log.lines.slice(-2)).toEqual(['inbound_sweep_stopped', 'inbound_sweep_started']);
  });

  it('the runtime wakes the sweep loop, not a minute later', async () => {
    vi.useFakeTimers({ now: T0 });
    const w = world(Number.POSITIVE_INFINITY);
    const lease = vi.fn(async () => false);
    const rt = createInboundServerRuntime({ config: { state: 'ok', app: APP, token: TOKEN, mode: 'suspend' }, fly: w.fly, log: w.log,
      store: { ...w.store, sweepLease: lease }, scheduler: { random: () => 0 } });
    rt.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(rt.server.take(CALL, FROM)).resolves.toEqual({ claimed: true });
    await vi.advanceTimersByTimeAsync(19_000);
    const before = lease.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lease.mock.calls.length).toBe(before + 1);
    const stopped = rt.stop(); await vi.advanceTimersByTimeAsync(1); await stopped;
  });

  it('never two starts at once, whoever asks, and one series only', async () => {
    const w = world(Number.POSITIVE_INFINITY, { flyMs: 300 });
    await Promise.all([w.starter.forCall('aaaaaa1', CALL), w.starter.forCall('aaaaaa1', `${CALL.slice(0, -1)}b`), w.starter.once('aaaaaa1')]);
    expect(w.most).toBe(1);
    expect(w.sweeps).toBe(1);
  });

  it('stops trying once the worker spoke, another call holds the machine, or this process ends', async () => {
    const w = world(9, { startAgain: async () => false });
    await w.starter.forCall('aaaaaa1', CALL);
    expect(w.starts.map(([at]) => at)).toEqual([0, 500]);
    const end = world(9);
    end.stopped = true;
    await end.starter.forCall('aaaaaa1', CALL);
    expect(end.starts.map(([at]) => at)).toEqual([0, 500]);
    expect(end.sweeps).toBe(0);
  });

  it('a slow refusal leaves the caller no second try; a key that is refused gets none at all', async () => {
    const slow = world(1, { flyMs: 1_600 });
    await slow.starter.forCall('aaaaaa1', CALL);
    expect(slow.starts.map(([at]) => at)).toEqual([0, 5_000]);
    const key = world(9, { status: 401 });
    await key.starter.forCall('aaaaaa1', CALL);
    expect(key.starts.map(([at]) => at)).toEqual([0]);
    expect([key.refused, key.sweeps]).toEqual([[], 0]);
  });

  it('no answer from Fly is written down without a status and tried again as well', async () => {
    const w = world(0);
    const fly = { ...w.fly, start: reject };
    await createInboundStarter({ store: w.store, fly, log: w.log, now: w.c.now, sleep: w.c.sleep, sweepNow: () => { w.sweeps += 1; } }).forCall('aaaaaa1', CALL);
    expect(w.refused).toEqual([null, null, null]);
    expect(w.sweeps).toBe(1);
  });

  it('a database that is down changes nothing for the caller and nothing throws', async () => {
    const w = world(9, { startRefused: reject, startAgain: reject });
    await expect(w.starter.forCall('aaaaaa1', CALL)).resolves.toBeUndefined();
    expect(w.starts.map(([at]) => at)).toEqual([0, 500]);
    expect(w.sweeps).toBe(1);
  });

  it('a slow database does not take the second try away from the caller', async () => {
    let done = (): void => {};
    const w = world(1, { startRefused: () => new Promise<void>((resolve) => { done = resolve; }) });
    await w.starter.forCall('aaaaaa1', CALL);
    expect(w.starts).toEqual([[0, 412], [500, 200]]);
    done();
  });

  it('of what Fly says only letters reach the log', () => {
    expect(refusalDetail(412, '{"error":"no capacity for +919000000001 at https://x.example/a?token=abc by me@example.com, id 0a1b2c"}'))
      .toBe('412:no_capacity_for_x_at_x_by_x_id_x');
    expect(refusalDetail(412, '')).toBe('412:no_text');
    expect(refusalDetail(409, `{"message":"${'lease held '.repeat(40)}"}`)).toHaveLength(64);
    expect(refusalDetail(412, 'machine is suspending')).toMatch(/^[a-zA-Z0-9_:.-]{1,64}$/);
  });
});

describe('the Fly client', () => {
  it('suspends with a POST to the machine, as start and stop do', async () => {
    const seen: string[] = [];
    const client = new FlyMachinesClient({ token: 't', transport: async (r) => { seen.push(`${r.method} ${r.url}`); return { status: 200, ok: true, headers: { get: () => null }, text: async () => '{"ok":true}' }; } });
    await client.suspendMachine('app-x', 'aaaaaa1');
    expect(seen).toEqual(['POST https://api.machines.dev/v1/apps/app-x/machines/aaaaaa1/suspend']);
    await expect(client.suspendMachine('app-x', '../x')).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('two tries, 200 ms apart at most, and a 429 cannot make it wait', async () => {
    const waits: number[] = [];
    let tries = 0;
    const fly = createInboundFly({ app: APP, token: TOKEN, sleep: async (ms) => { waits.push(ms); }, transport: async () => {
      tries += 1; return { status: 429, ok: false, headers: { get: () => '30' }, text: async () => '' }; } });
    await expect(fly.start('aaaaaa1')).rejects.toMatchObject({ code: 'retry_exhausted' });
    expect(tries).toBe(2);
    expect(Math.max(...waits)).toBeLessThanOrEqual(200);
  });

  it('a body that never ends is cut by the same limit', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async (_url: string, init: { signal: AbortSignal }) => ({
      status: 200, ok: true, headers: { get: () => null },
      text: () => new Promise((_, no) => { init.signal.addEventListener('abort', () => no(Object.assign(new Error('x'), { name: 'AbortError' }))); }),
    }));
    const fly = createInboundFly({ app: APP, token: TOKEN, transport: bodyBoundTransport });
    const done = expect(fly.start('aaaaaa1')).rejects.toMatchObject({ code: 'retry_exhausted' });
    await vi.advanceTimersByTimeAsync(FLY_CALL_LIMIT_MS);
    await done;
  });
});

describe('the pilot list', () => {
  it('one invented number in three spellings is one digest, the one the database stores', async () => {
    // What plivo-callback/router.ts makes of the number before anything else sees it.
    const normalise = (raw: string): string | null => {
      const digits = raw.startsWith('+') ? raw.slice(1) : raw;
      return /^91[0-9]{10}$/.test(digits) ? `+${digits}` : null;
    };
    const seen = ['919000000001', '+919000000001', normalise('919000000001') as string].map((n) => callerDigest(normalise(n)));
    expect(new Set(seen).size).toBe(1);
    // sha256_hex('+919000000001') in SQL; the assert file compares sha256_hex with sha256() there.
    expect(seen[0]).toBe(createHash('sha256').update('+919000000001', 'utf8').digest('hex'));
    expect(seen[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(callerDigest(null)).toBeNull();
    expect(callerDigest('9000000001')).toBeNull();
  });

  it('empty before the first read, the last good list after a failure, empty again after five minutes', async () => {
    const c = clock();
    let answer: () => Promise<string[]> = reject;
    const list = createPilotList(() => answer(), c.now);
    await expect(list.refresh()).resolves.toBe(false);
    expect(list.digests()).toEqual([]);
    expect(list.ageMs()).toBeNull();
    answer = async () => ['a'];
    await expect(list.refresh()).resolves.toBe(true);
    answer = reject;
    c.add(PILOT_MAX_AGE_MS);
    await list.refresh();
    expect(list.digests()).toEqual(['a']);
    c.add(1);
    expect(list.digests()).toEqual([]);
  });

  it('a digest that is not one makes the read a failure', async () => {
    const store = createInboundServerStore(async () => ({ data: ['short'], error: null }));
    await expect(store.pilotDigests(0, 100)).rejects.toThrow(STORE_ERROR);
  });
});

describe('settings', () => {
  const load = (app?: string, token?: string, mode?: string) => loadInboundServerConfig({
    PHONE_INBOUND_SERVER_APP: app, PHONE_INBOUND_FLY_TOKEN: token, PHONE_INBOUND_SERVER_MODE: mode } as NodeJS.ProcessEnv);

  it('good, missing and bad values', () => {
    expect(load(APP, TOKEN)).toEqual({ state: 'ok', app: APP, token: TOKEN, mode: 'suspend' });
    expect(load(APP, TOKEN, 'Running')).toMatchObject({ state: 'ok', mode: 'running' });
    expect(load()).toMatchObject({ state: 'off', app: null });
    expect(load(APP)).toMatchObject({ state: 'no_token', app: APP });
    expect(load(APP, 'replace_me')).toMatchObject({ state: 'no_token' });
    expect(load(APP, 'two\nlines')).toMatchObject({ state: 'no_token', token: '' });
    expect(load(APP, TOKEN, 'always')).toMatchObject({ state: 'bad_mode', app: APP, mode: 'suspend' });
  });

  it('another app of ours is never accepted: the sweep stops machines', () => {
    for (const app of ['project-hello-phone-voice', 'project-hello-voice', 'project-hello-api', 'Inbound App', '../inbound']) {
      expect(load(app, TOKEN)).toMatchObject({ state: 'bad_app', app: null });
    }
  });

  it('every value rubbish: nothing throws, no caller gets the server, nothing runs', async () => {
    for (const rubbish of ['\u0000', '   ', '{}', 'x'.repeat(5_000), '🙂', 'NaN']) {
      vi.stubEnv('PHONE_INBOUND_SERVER_APP', rubbish);
      vi.stubEnv('PHONE_INBOUND_FLY_TOKEN', rubbish);
      vi.stubEnv('PHONE_INBOUND_SERVER_MODE', rubbish);
      setInboundServerRuntimeForTest(null);
      const s = phoneInboundServer();
      expect(s.configured).toBe(false);
      await expect(s.take(CALL, FROM)).resolves.toEqual({ claimed: false, reason: 'off' });
      await expect(s.waitRegistered(CALL, Date.now() + 1_000)).resolves.toBe('off');
      await expect(s.release(CALL)).resolves.toBeUndefined();
      expect(s.pilotDigests()).toEqual([]);
      const rt = inboundServerRuntime();
      expect(() => rt.start()).not.toThrow();
      expect(rt.loops()).toEqual({ running: false, loops: [] });
      await rt.stop();
    }
  });

  it('`running` means the calling day only', () => {
    const at = (hhmm: string) => inboundModeAt('running', Date.parse(`2027-03-01T${hhmm}:00+05:30`));
    expect([at('08:44'), at('08:45'), at('12:00'), at('20:59'), at('21:00'), at('00:00')])
      .toEqual(['suspend', 'running', 'running', 'running', 'suspend', 'suspend']);
    expect(inboundModeAt('suspend', Date.parse('2027-03-01T12:00:00+05:30'))).toBe('suspend');
  });
});

describe('the runtime', () => {
  const config = { state: 'ok', app: APP, token: TOKEN, mode: 'suspend' } as const;

  it('runs both loops whatever else is off, and a bad token does not stop the sweep', async () => {
    vi.useFakeTimers();
    const lease = vi.fn(async () => true);
    const pilotDigests = vi.fn(async () => []);
    const { fly } = fakeFly();
    const rt = createInboundServerRuntime({ config: { ...config, state: 'no_token', token: '' }, store: fakeStore({ sweepLease: lease, pilotDigests }), fly, log: fakeLog() });
    rt.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(lease.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(pilotDigests.mock.calls.length).toBeGreaterThanOrEqual(20);
    expect(rt.server.configured).toBe(false);
    expect(rt.loops().loops.map((l) => [l.name, l.errors])).toEqual([['phone-inbound-server', 0], ['phone-inbound-pilot', 0]]);
    const stopped = rt.stop();
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
  });

  it('lets the worker sleep only after the answer, and never in a server that stays awake', async () => {
    vi.useFakeTimers({ now: Date.parse('2027-03-01T05:30:00Z') });
    const events: string[] = [];
    const store = fakeStore({ post: async (p) => { events.push(p.event); return { status: 'ok', phase: 'suspending', sleep: p.event === 'ask_sleep', claim: null }; } });
    const { fly, calls } = fakeFly();
    const rt = createInboundServerRuntime({ config, store, fly, log: fakeLog() });
    const post = { machineId: 'aaaaaa1', bootId: 'b0000001', event: 'ask_sleep', code: null, ok: null } as const;
    const { answer, mode } = await rt.workerPost(post);
    expect(answer).toMatchObject({ sleep: true });
    expect(mode).toBe('suspend');
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(60);
    expect(calls).toEqual(['suspend aaaaaa1', 'state aaaaaa1']);
    const awake = createInboundServerRuntime({ config: { ...config, mode: 'running' }, store, fly, log: fakeLog() });
    await expect(awake.workerPost(post)).resolves.toMatchObject({ mode: 'running', answer: { sleep: false } });
    expect(events).toEqual(['ask_sleep', 'poll']);
  });

  it('health says what is wrong and survives a database that does not answer', async () => {
    const rt = createInboundServerRuntime({ config: { ...config, state: 'bad_mode' }, store: fakeStore({ health: reject }), fly: fakeFly().fly, log: fakeLog() });
    await expect(rt.health()).resolves.toEqual({ settings: 'bad_mode', mode: 'suspend', fly_auth_failing: false, pilot_list_age_seconds: null, loop_running: false, readable: false });
    const good = createInboundServerRuntime({ config, store: fakeStore({ health: async () => ({ servers: [{ phase: 'suspended' }], turned_away_today: 2 }) }), fly: fakeFly().fly, log: fakeLog() });
    await expect(good.health()).resolves.toMatchObject({ readable: true, turned_away_today: 2, servers: [{ phase: 'suspended' }] });
  });
});
