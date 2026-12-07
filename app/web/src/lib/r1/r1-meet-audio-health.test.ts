import { describe, expect, it, vi } from 'vitest';
import {
  closeR1MeetTileAudio,
  createR1MeetAudioSampler,
  r1MeetAudioX100,
  r1MeetTileAudioSection,
  readR1MeetAudioReading,
  R1_MEET_AUDIO_HEALTH_START,
  R1_MEET_AUDIO_SAMPLE_MS,
  R1_MEET_TILE_AUDIO_KEYS,
  stepR1MeetAudioHealth,
  type R1MeetAudioHealth,
  type R1MeetAudioReading,
  type R1MeetAudioStatsSource,
} from './r1-meet-audio-health';

/** An inbound-rtp audio entry as Chromium reports it (only the fields read here). */
function inbound(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'inbound-rtp',
    kind: 'audio',
    id: 'IT01A1',
    packetsReceived: 500,
    packetsLost: 5,
    jitter: 0.004,
    concealedSamples: 4_800,
    silentConcealedSamples: 960,
    concealmentEvents: 3,
    totalSamplesReceived: 480_000,
    jitterBufferDelay: 28_800,
    jitterBufferEmittedCount: 480_000,
    ...over,
  };
}

/** A reading with the given cumulative counters (the rest zero). */
function reading(over: Partial<R1MeetAudioReading> = {}): R1MeetAudioReading {
  return {
    streamId: 'IT01A1',
    packetsReceived: 0,
    packetsLost: 0,
    jitterS: 0.002,
    concealed: 0,
    concealmentEvents: 0,
    samplesReceived: 0,
    jitterBufferDelayS: 0,
    jitterBufferEmitted: 0,
    playout: null,
    ...over,
  };
}

/** 48 kHz: one second of audio in samples. */
const SECOND = 48_000;

/**
 * Feed readings every 2 s from t = 0 with `conceal(t)` concealed samples per 2 s step (and 2 s of
 * audio received per step); answers the state.
 */
function play(seconds: number, concealPerStep: (t: number) => number, source: unknown = 'track-1'): R1MeetAudioHealth {
  let state: R1MeetAudioHealth = { ...R1_MEET_AUDIO_HEALTH_START };
  let concealed = 0;
  for (let t = 0; t <= seconds * 1000; t += 2_000) {
    if (t > 0) concealed += concealPerStep(t);
    state = stepR1MeetAudioHealth(state, source, reading({
      packetsReceived: (t / 20),
      samplesReceived: (t / 1000) * SECOND,
      concealed,
    }), t);
  }
  return state;
}

describe('what one getStats answer reads', () => {
  it('the inbound audio entry: concealment without the silent part, jitter in seconds', () => {
    expect(readR1MeetAudioReading([{ type: 'transport' }, inbound()])).toEqual({
      streamId: 'IT01A1',
      packetsReceived: 500,
      packetsLost: 5,
      jitterS: 0.004,
      concealed: 3_840,
      concealmentEvents: 3,
      samplesReceived: 480_000,
      jitterBufferDelayS: 28_800,
      jitterBufferEmitted: 480_000,
      playout: null,
    });
  });

  it('ignores video and anything that is not an inbound audio entry; none, or no packet count, is null', () => {
    expect(readR1MeetAudioReading([inbound({ kind: 'video' })])).toBeNull();
    expect(readR1MeetAudioReading([inbound({ packetsReceived: undefined })])).toBeNull();
    expect(readR1MeetAudioReading([inbound({ packetsReceived: Number.NaN })])).toBeNull();
    expect(readR1MeetAudioReading([])).toBeNull();
    expect(readR1MeetAudioReading([null, 'x', 3])).toBeNull();
    // An older browser that says mediaType instead of kind.
    expect(readR1MeetAudioReading([inbound({ kind: undefined, mediaType: 'audio' })])).not.toBeNull();
  });

  it('missing counters read as 0, a missing jitter as null, negatives as 0', () => {
    const only = readR1MeetAudioReading([{ type: 'inbound-rtp', kind: 'audio', packetsReceived: 10, packetsLost: -2 }]);
    expect(only).toMatchObject({
      packetsReceived: 10, packetsLost: 0, jitterS: null, concealed: 0, samplesReceived: 0, jitterBufferEmitted: 0, streamId: '',
    });
    // More silent concealment than concealment (never real, but never negative here).
    expect(readR1MeetAudioReading([inbound({ silentConcealedSamples: 99_999 })])!.concealed).toBe(0);
  });

  it('playout glitches from the media-playout entry the inbound entry points at, when the browser has one', () => {
    const playout = { type: 'media-playout', id: 'AP', synthesizedSamplesDuration: 0.12, synthesizedSamplesEvents: 4, totalSamplesDuration: 60 };
    const other = { ...playout, id: 'AP2', synthesizedSamplesEvents: 99 };
    expect(readR1MeetAudioReading([other, playout, inbound({ playoutId: 'AP' })])!.playout)
      .toEqual({ id: 'AP', synthesizedS: 0.12, synthesizedEvents: 4, totalS: 60 });
    // No pointer: the page's one playout entry.
    expect(readR1MeetAudioReading([playout, inbound()])!.playout!.id).toBe('AP');
    // Half an entry is no entry.
    expect(readR1MeetAudioReading([{ ...playout, synthesizedSamplesEvents: undefined }, inbound()])!.playout).toBeNull();
  });
});

describe('the running totals', () => {
  it('add up across readings of one receiver (cumulative counters, the latest wins)', () => {
    let state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading({ packetsReceived: 100, packetsLost: 1 }), 0);
    state = stepR1MeetAudioHealth(state, 'a', reading({ packetsReceived: 200, packetsLost: 3 }), 2_000);
    const section = r1MeetTileAudioSection(state, 0, null);
    expect(section).toMatchObject({ samples: 2, packets_received: 200, packets_lost: 3, loss_x100: r1MeetAudioX100(3, 203) });
    expect(section.loss_x100).toBe(148);
  });

  it('a new track, a new stats id or a counter that went backwards is a new receiver: its counts go on top', () => {
    let state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading({ packetsReceived: 300, packetsLost: 3 }), 0);
    // A new track (she re-joined): the new receiver starts from zero.
    state = stepR1MeetAudioHealth(state, 'b', reading({ packetsReceived: 50, packetsLost: 1 }), 2_000);
    expect(r1MeetTileAudioSection(state, 0, null)).toMatchObject({ packets_received: 350, packets_lost: 4 });
    // The same track, but the receiver reset (its packet count went down).
    state = stepR1MeetAudioHealth(state, 'b', reading({ packetsReceived: 10, packetsLost: 0 }), 4_000);
    expect(r1MeetTileAudioSection(state, 0, null)).toMatchObject({ packets_received: 360, packets_lost: 4 });
    // A new stats id on the same track.
    state = stepR1MeetAudioHealth(state, 'b', reading({ streamId: 'IT02', packetsReceived: 5 }), 6_000);
    expect(r1MeetTileAudioSection(state, 0, null)).toMatchObject({ packets_received: 365, samples: 4 });
  });

  it('a lost count that goes down (late packets) lowers the total, never below the old receivers', () => {
    let state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading({ packetsReceived: 100, packetsLost: 6 }), 0);
    state = stepR1MeetAudioHealth(state, 'a', reading({ packetsReceived: 150, packetsLost: 4 }), 2_000);
    expect(r1MeetTileAudioSection(state, 0, null).packets_lost).toBe(4);
  });

  it('jitter: the latest and the highest, in whole ms', () => {
    let state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading({ jitterS: 0.0194 }), 0);
    state = stepR1MeetAudioHealth(state, 'a', reading({ jitterS: 0.0036 }), 2_000);
    state = stepR1MeetAudioHealth(state, 'a', reading({ jitterS: null }), 4_000);
    expect(r1MeetTileAudioSection(state, 0, null)).toMatchObject({ jitter_ms: 4, jitter_ms_max: 19 });
  });

  it('the jitter buffer delay is its average per emitted sample, in ms; null before anything was played', () => {
    const empty = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading(), 0);
    expect(r1MeetTileAudioSection(empty, 0, null).jb_ms).toBeNull();
    const state = stepR1MeetAudioHealth(empty, 'a', reading({ jitterBufferDelayS: 28_800, jitterBufferEmitted: 480_000 }), 2_000);
    expect(r1MeetTileAudioSection(state, 0, null).jb_ms).toBe(60);
  });

  it('a reading at a time that is not a number changes nothing', () => {
    const state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading({ packetsReceived: 9 }), Number.NaN);
    expect(state.samples).toBe(0);
  });
});

describe('concealment: the whole call and the worst 10-second window', () => {
  it('whole call: concealed over received samples, percent times 100', () => {
    // 1 % of every 2 s concealed, for a minute.
    const state = play(60, () => 0.02 * SECOND);
    const section = r1MeetTileAudioSection(state, 0, null);
    expect(section.conceal_x100).toBe(100);
    expect(section.worst_x100).toBe(100);
  });

  it('crackle at the start: the worst window begins at the start, the whole call stays low', () => {
    // 20 % concealed in the first 10 s (live at t = 0), nothing after, for 5 minutes.
    const state = play(300, (t) => (t <= 10_000 ? 0.4 * SECOND : 0));
    const section = r1MeetTileAudioSection(state, 0, null);
    expect(section.worst_x100).toBe(2_000);
    expect(section.worst_at_live_s).toBe(0);
    expect(section.conceal_x100).toBeLessThan(100);
  });

  it('crackle late: the worst window says when (seconds since live)', () => {
    const state = play(300, (t) => (t > 200_000 && t <= 210_000 ? 0.4 * SECOND : 0));
    const section = r1MeetTileAudioSection(state, 0, null);
    expect(section.worst_x100).toBe(2_000);
    expect(section.worst_at_live_s).toBe(200);
    // Relative to when the interview went live, not to when the page loaded.
    expect(r1MeetTileAudioSection(state, -30_000, null).worst_at_live_s).toBe(230);
  });

  it('crackle throughout: the worst window is no worse than the whole call', () => {
    const state = play(300, () => 0.1 * SECOND);
    const section = r1MeetTileAudioSection(state, 0, null);
    expect(section.conceal_x100).toBe(500);
    expect(section.worst_x100).toBe(500);
    // Of equal windows the first is kept.
    expect(section.worst_at_live_s).toBe(0);
  });

  it('no window before 10 s of readings; the first reading only sets the start', () => {
    const short = play(8, () => 0.4 * SECOND);
    expect(r1MeetTileAudioSection(short, 0, null)).toMatchObject({ worst_x100: null, worst_at_live_s: null });
    // Everything a receiver had before the first reading counts for the call, not for a window.
    let state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading({ concealed: SECOND, samplesReceived: 2 * SECOND }), 0);
    for (let t = 2_000; t <= 12_000; t += 2_000) {
      state = stepR1MeetAudioHealth(state, 'a', reading({ concealed: SECOND, samplesReceived: 2 * SECOND + (t / 1000) * SECOND }), t);
    }
    expect(r1MeetTileAudioSection(state, 0, null)).toMatchObject({ worst_x100: 0, worst_at_live_s: 0 });
  });

  it('a new receiver mid-call: its first counts land in the window that spans the change', () => {
    let state = play(20, () => 0);
    const at = state.lastAt!;
    state = stepR1MeetAudioHealth(state, 'track-2', reading({ samplesReceived: 2 * SECOND, concealed: SECOND }), at + 2_000);
    for (let t = at + 4_000; t <= at + 12_000; t += 2_000) {
      state = stepR1MeetAudioHealth(state, 'track-2', reading({ samplesReceived: ((t - at) / 1000) * SECOND, concealed: SECOND }), t);
    }
    const section = r1MeetTileAudioSection(state, 0, null);
    expect(section.worst_x100).toBeGreaterThan(0);
    expect(section.worst_at_live_s).toBeGreaterThanOrEqual(10);
  });

  it('the window keeps only about 10 s of parts (memory stays flat over a long call)', () => {
    const state = play(3_600, () => 0);
    expect(state.window.length).toBeLessThanOrEqual(6);
  });
});

describe('the section', () => {
  it('playout glitches add up across a new playout entry; null when the browser has none', () => {
    const base = reading();
    expect(r1MeetTileAudioSection(stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', base, 0), 0, null))
      .toMatchObject({ playout_synth_x100: null, playout_synth_events: null });
    let state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', { ...base, playout: { id: 'P', synthesizedS: 0.1, synthesizedEvents: 2, totalS: 10 } }, 0);
    state = stepR1MeetAudioHealth(state, 'a', { ...base, playout: { id: 'P', synthesizedS: 0.3, synthesizedEvents: 5, totalS: 30 } }, 2_000);
    // The same entry on a new track: no double count.
    state = stepR1MeetAudioHealth(state, 'b', { ...base, playout: { id: 'P', synthesizedS: 0.3, synthesizedEvents: 5, totalS: 32 } }, 4_000);
    expect(r1MeetTileAudioSection(state, 0, null)).toMatchObject({ playout_synth_x100: 94, playout_synth_events: 5 });
    // A new entry: its counts on top.
    state = stepR1MeetAudioHealth(state, 'b', { ...base, playout: { id: 'Q', synthesizedS: 0.7, synthesizedEvents: 1, totalS: 8 } }, 6_000);
    expect(r1MeetTileAudioSection(state, 0, null)).toMatchObject({ playout_synth_x100: 250, playout_synth_events: 6 });
  });

  it('long tasks as given, or null without the browser support', () => {
    const state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading(), 0);
    expect(r1MeetTileAudioSection(state, 0, { count: 3, totalMs: 240.6 })).toMatchObject({ long_tasks: 3, long_task_ms: 241 });
    expect(r1MeetTileAudioSection(state, 0, null)).toMatchObject({ long_tasks: null, long_task_ms: null });
  });

  it('a page that was live but never read her audio says so: zero samples, zero counts', () => {
    expect(r1MeetTileAudioSection(R1_MEET_AUDIO_HEALTH_START, 0, { count: 0, totalMs: 0 })).toEqual({
      samples: 0, packets_received: 0, packets_lost: 0, loss_x100: 0, jitter_ms: 0, jitter_ms_max: 0,
      conceal_x100: 0, conceal_events: 0, worst_x100: null, worst_at_live_s: null, jb_ms: null,
      playout_synth_x100: null, playout_synth_events: null, long_tasks: 0, long_task_ms: 0,
    });
  });

  it('every number is a bounded integer, whatever the browser says, and the section passes its own check', () => {
    let state = stepR1MeetAudioHealth(R1_MEET_AUDIO_HEALTH_START, 'a', reading({
      packetsReceived: 9e12, packetsLost: 9e12, jitterS: 1e6, concealed: 9e12, concealmentEvents: 9e12,
      samplesReceived: 1, jitterBufferDelayS: 1e9, jitterBufferEmitted: 1,
      playout: { id: 'P', synthesizedS: 9e9, synthesizedEvents: 9e12, totalS: 1 },
    }), 0);
    state = { ...state, worstX100: 99_999, worstFrom: 9e12 };
    const section = r1MeetTileAudioSection(state, 0, { count: 9e12, totalMs: 9e12 });
    expect(section).toEqual({
      samples: 1, packets_received: 10_000_000, packets_lost: 10_000_000, loss_x100: 5_000, jitter_ms: 10_000,
      jitter_ms_max: 10_000, conceal_x100: 10_000, conceal_events: 1_000_000, worst_x100: 10_000, worst_at_live_s: 86_400,
      jb_ms: 10_000, playout_synth_x100: 10_000, playout_synth_events: 1_000_000, long_tasks: 1_000_000,
      long_task_ms: 86_400_000,
    });
    expect(closeR1MeetTileAudio(section)).toEqual(section);
    expect(Object.keys(section)).toEqual([...R1_MEET_TILE_AUDIO_KEYS]);
  });

  it('percent times 100: rounded, capped at 100 %, 0 on nothing', () => {
    expect(r1MeetAudioX100(1, 3)).toBe(3_333);
    expect(r1MeetAudioX100(5, 1)).toBe(10_000);
    expect(r1MeetAudioX100(1, 0)).toBe(0);
    expect(r1MeetAudioX100(Number.NaN, 5)).toBe(0);
    expect(r1MeetAudioX100(-1, 5)).toBe(0);
  });
});

describe('the sampler (thin, never throws, stops at the end)', () => {
  function setup(observe: 'supported' | 'unsupported' = 'supported') {
    let now = 0;
    const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
    const longTask = { onTask: null as null | ((ms: number) => void), stopped: 0 };
    const sampler = createR1MeetAudioSampler({
      now: () => now,
      setInterval: (callback, ms) => {
        timers.push({ callback, ms, cleared: false });
        return timers.length - 1;
      },
      clearInterval: (handle) => {
        timers[handle as number]!.cleared = true;
      },
      observeLongTasks: (onTask) => {
        if (observe === 'unsupported') return null;
        longTask.onTask = onTask;
        return () => {
          longTask.stopped += 1;
        };
      },
    });
    let packets = 0;
    const read = vi.fn(async () => {
      packets += 100;
      return new Map([['IT', inbound({ packetsReceived: packets, packetsLost: 1 })]]);
    });
    const source: R1MeetAudioStatsSource = { read };
    const tick = async (ms = R1_MEET_AUDIO_SAMPLE_MS) => {
      now += ms;
      for (const timer of timers) if (!timer.cleared) timer.callback();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };
    return { sampler, read, source, tick, timers, longTask, setNow: (value: number) => { now = value; } };
  }

  it('nothing before live: no timer, no read, no section', async () => {
    const { sampler, read, source, timers } = setup();
    sampler.setSource(source);
    expect(sampler.section()).toBeNull();
    expect(timers).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it('from live on, one read at once and one every 2 s, folded into the section', async () => {
    const { sampler, read, source, tick, timers } = setup();
    sampler.setSource(source);
    sampler.start();
    await tick(0);
    expect(timers.map((timer) => timer.ms)).toEqual([R1_MEET_AUDIO_SAMPLE_MS]);
    await tick();
    await tick();
    expect(read).toHaveBeenCalledTimes(3);
    expect(sampler.section()).toMatchObject({ samples: 3, packets_received: 300, packets_lost: 1, long_tasks: 0, long_task_ms: 0 });
    // A second start does nothing.
    sampler.start();
    expect(timers).toHaveLength(1);
  });

  it('never two reads at once: a slow getStats skips the ticks until it answers', async () => {
    const { sampler, source, tick } = setup();
    let answer: (value: Map<string, unknown>) => void = () => undefined;
    const read = vi.fn(() => new Promise<Map<string, unknown>>((resolve) => {
      answer = resolve;
    }));
    sampler.setSource({ read });
    sampler.start();
    await tick();
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
    answer(new Map([['IT', inbound()]]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
    void source;
  });

  it('a read that throws, rejects or answers junk is swallowed; the next one still counts', async () => {
    const { sampler, tick } = setup();
    const answers: Array<() => unknown> = [
      () => {
        throw new Error('boom');
      },
      () => Promise.reject(new Error('gone')),
      () => Promise.resolve(undefined),
      () => Promise.resolve({ forEach: 'no' }),
      () => Promise.resolve(new Map([['x', { type: 'inbound-rtp', kind: 'video', packetsReceived: 1 }]])),
      () => Promise.resolve(new Map([['IT', inbound()]])),
    ];
    const read = vi.fn(() => answers.shift()!() as ReturnType<R1MeetAudioStatsSource['read']>);
    sampler.setSource({ read });
    sampler.start();
    for (let i = 0; i < 6; i += 1) await tick();
    expect(read).toHaveBeenCalledTimes(6);
    expect(sampler.section()).toMatchObject({ samples: 1, packets_received: 500 });
  });

  it('no source (her audio not there, or gone): no read, and the section says zero samples', async () => {
    const { sampler, read, source, tick } = setup();
    sampler.start();
    await tick();
    expect(read).not.toHaveBeenCalled();
    expect(sampler.section()).toMatchObject({ samples: 0 });
    sampler.setSource(source);
    await tick();
    sampler.setSource(null);
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('counts long tasks while live; null without the browser support', async () => {
    const supported = setup();
    supported.sampler.start();
    supported.longTask.onTask!(120);
    supported.longTask.onTask!(80.4);
    supported.longTask.onTask!(Number.NaN);
    expect(supported.sampler.section()).toMatchObject({ long_tasks: 2, long_task_ms: 200 });
    const unsupported = setup('unsupported');
    unsupported.sampler.start();
    expect(unsupported.sampler.section()).toMatchObject({ long_tasks: null, long_task_ms: null });
  });

  it('stop: the timer and the long-task observer go, nothing is read or counted after, and the section stays', async () => {
    const { sampler, read, source, tick, timers, longTask } = setup();
    sampler.setSource(source);
    sampler.start();
    await tick();
    longTask.onTask!(90);
    const before = sampler.section();
    sampler.stop();
    expect(timers[0]!.cleared).toBe(true);
    expect(longTask.stopped).toBe(1);
    const reads = read.mock.calls.length;
    timers[0]!.callback();
    longTask.onTask!(500);
    sampler.setSource(source);
    sampler.start();
    await tick();
    expect(read).toHaveBeenCalledTimes(reads);
    expect(sampler.section()).toEqual(before);
    sampler.stop();
    expect(longTask.stopped).toBe(1);
  });

  it('a read that answers after stop changes nothing', async () => {
    const { sampler, tick } = setup();
    let answer: (value: Map<string, unknown>) => void = () => undefined;
    sampler.setSource({ read: () => new Promise((resolve) => {
      answer = resolve;
    }) });
    sampler.start();
    const before = sampler.section();
    sampler.stop();
    answer(new Map([['IT', inbound()]]));
    await tick();
    expect(sampler.section()).toEqual(before);
  });
});
