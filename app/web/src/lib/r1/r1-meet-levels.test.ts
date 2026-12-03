import { describe, expect, it, vi } from 'vitest';
import {
  createR1MeetLevelMeter,
  R1_MEET_METER_DEAD_AFTER_MS,
  R1_MEET_METER_GUARD_START,
  r1MeetLevelFromRms,
  stepR1MeetMeterGuard,
  type R1MeetAudioContextLike,
  type R1MeetMeterGuard,
} from './r1-meet-levels';

function fakeContext(samples: number, state = 'running') {
  const destination = { kind: 'destination' };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const analyser = {
    fftSize: 0,
    smoothingTimeConstant: 1,
    getFloatTimeDomainData: vi.fn((array: Float32Array) => array.fill(samples)),
    disconnect: vi.fn(),
  };
  const context = {
    state,
    destination,
    createMediaStreamSource: vi.fn(() => source),
    createAnalyser: vi.fn(() => analyser),
    createMediaElementSource: vi.fn(),
  };
  return { context, source, analyser, destination };
}

function fakeTrack(readyState: 'live' | 'ended' = 'live') {
  return { readyState, stop: vi.fn(), clone: vi.fn(), enabled: true } as unknown as MediaStreamTrack;
}

describe('the level scale', () => {
  it('maps -60 dBFS to 0, -10 dBFS to 1, and clamps', () => {
    expect(r1MeetLevelFromRms(0)).toBe(0);
    expect(r1MeetLevelFromRms(10 ** (-60 / 20))).toBeCloseTo(0, 6);
    expect(r1MeetLevelFromRms(10 ** (-10 / 20))).toBeCloseTo(1, 6);
    expect(r1MeetLevelFromRms(10 ** (-35 / 20))).toBeCloseTo(0.5, 6);
    expect(r1MeetLevelFromRms(1)).toBe(1);
    expect(r1MeetLevelFromRms(Number.NaN)).toBe(0);
    expect(r1MeetLevelFromRms(-1)).toBe(0);
  });
});

describe('the meter never changes what the meeting hears', () => {
  it('connects the source to its analyser and to nothing else; never to the destination', () => {
    const { context, source, analyser, destination } = fakeContext(0.1);
    const track = fakeTrack();
    const makeStream = vi.fn((tracks: MediaStreamTrack[]) => ({ tracks }) as unknown as MediaStream);
    const meter = createR1MeetLevelMeter(context as unknown as R1MeetAudioContextLike, track, makeStream);
    expect(source.connect).toHaveBeenCalledTimes(1);
    expect(source.connect).toHaveBeenCalledWith(analyser);
    expect(source.connect).not.toHaveBeenCalledWith(destination);
    expect(context.createMediaElementSource).not.toHaveBeenCalled();
    expect(makeStream).toHaveBeenCalledWith([track]);
    meter.read();
    meter.dispose();
    meter.dispose();
    expect(source.disconnect).toHaveBeenCalledTimes(1);
    expect(analyser.disconnect).toHaveBeenCalledTimes(1);
    expect((track as unknown as { stop: ReturnType<typeof vi.fn> }).stop).not.toHaveBeenCalled();
    expect((track as unknown as { clone: ReturnType<typeof vi.fn> }).clone).not.toHaveBeenCalled();
    expect(track.enabled).toBe(true);
  });

  it('reads the RMS of the current window with no smoothing', () => {
    const { context, analyser } = fakeContext(10 ** (-35 / 20));
    const meter = createR1MeetLevelMeter(context as unknown as R1MeetAudioContextLike, fakeTrack(), () => ({}) as MediaStream);
    expect(analyser.smoothingTimeConstant).toBe(0);
    expect(analyser.fftSize).toBe(1024);
    expect(meter.read()).toBeCloseTo(0.5, 5);
  });

  it('answers null when the context is not running, 0 for an ended track, null after dispose', () => {
    const suspended = fakeContext(0.5, 'suspended');
    expect(
      createR1MeetLevelMeter(suspended.context as unknown as R1MeetAudioContextLike, fakeTrack(), () => ({}) as MediaStream).read(),
    ).toBeNull();
    const running = fakeContext(0.5);
    const ended = createR1MeetLevelMeter(running.context as unknown as R1MeetAudioContextLike, fakeTrack('ended'), () => ({}) as MediaStream);
    expect(ended.read()).toBe(0);
    ended.dispose();
    expect(ended.read()).toBeNull();
  });

  it('a disconnect that throws (closed context) is swallowed', () => {
    const { context, source } = fakeContext(0.1);
    source.disconnect.mockImplementation(() => {
      throw new Error('closed');
    });
    const meter = createR1MeetLevelMeter(context as unknown as R1MeetAudioContextLike, fakeTrack(), () => ({}) as MediaStream);
    expect(() => meter.dispose()).not.toThrow();
  });
});

describe('the dead-meter guard (review G2)', () => {
  const FRAME = 1000 / 15;
  const AUDIBLE = 0.24;
  function run(samples: Array<{ meter: number | null; reported: number; track?: string }>) {
    let guard: R1MeetMeterGuard = R1_MEET_METER_GUARD_START;
    return samples.map((sample, index) => {
      const out = stepR1MeetMeterGuard(guard, {
        now: index * FRAME,
        track: sample.track ?? 'agent-1',
        meter: sample.meter,
        reported: sample.reported,
        audibleAt: AUDIBLE,
      });
      guard = out.guard;
      return out;
    });
  }

  it('a meter reading zeros while LiveKit hears her for a second is declared dead: the reported level takes over', () => {
    const out = run(Array.from({ length: 30 }, () => ({ meter: 0, reported: 0.7 })));
    const firstReported = out.findIndex((step) => step.source === 'reported');
    expect(firstReported * FRAME).toBeGreaterThanOrEqual(R1_MEET_METER_DEAD_AFTER_MS);
    expect(firstReported * FRAME).toBeLessThan(R1_MEET_METER_DEAD_AFTER_MS + FRAME + 1);
    expect(out[out.length - 1]).toMatchObject({ source: 'reported', level: 0.7 });
  });

  it('stays dead for the rest of that track, even when LiveKit then reports silence', () => {
    const out = run([
      ...Array.from({ length: 20 }, () => ({ meter: 0, reported: 0.7 })),
      ...Array.from({ length: 10 }, () => ({ meter: 0, reported: 0 })),
    ]);
    expect(out[out.length - 1]).toMatchObject({ source: 'reported', level: 0 });
  });

  it('a working meter is never replaced, and its silence is trusted (no max: the release is not stretched)', () => {
    const out = run([
      ...Array.from({ length: 5 }, () => ({ meter: 0.6, reported: 0.7 })),
      ...Array.from({ length: 30 }, () => ({ meter: 0, reported: 0.7 })),
    ]);
    expect(out.every((step) => step.source === 'meter')).toBe(true);
    expect(out[out.length - 1].level).toBe(0);
  });

  it('a short burst of reported sound is not enough', () => {
    const out = run([
      ...Array.from({ length: 10 }, () => ({ meter: 0, reported: 0.7 })),
      ...Array.from({ length: 30 }, () => ({ meter: 0, reported: 0 })),
    ]);
    expect(out.every((step) => step.source === 'meter')).toBe(true);
  });

  it('a new track starts afresh', () => {
    const out = run([
      ...Array.from({ length: 20 }, () => ({ meter: 0, reported: 0.7 })),
      { meter: 0.5, reported: 0.7, track: 'agent-2' },
    ]);
    expect(out[19].source).toBe('reported');
    expect(out[20]).toMatchObject({ source: 'meter', level: 0.5 });
  });

  it('a meter that cannot read (null) uses the reported level, as before', () => {
    expect(run([{ meter: null, reported: 0.3 }])[0]).toMatchObject({ source: 'reported', level: 0.3 });
  });

  it('a stalled page does not age the guard in one step', () => {
    let guard = stepR1MeetMeterGuard(R1_MEET_METER_GUARD_START, { now: 0, track: 't', meter: 0, reported: 0.7, audibleAt: AUDIBLE }).guard;
    const out = stepR1MeetMeterGuard(guard, { now: 10_000, track: 't', meter: 0, reported: 0.7, audibleAt: AUDIBLE });
    guard = out.guard;
    expect(out.source).toBe('meter');
    expect(guard.reportedAudibleMs).toBeLessThanOrEqual(200);
  });
});
