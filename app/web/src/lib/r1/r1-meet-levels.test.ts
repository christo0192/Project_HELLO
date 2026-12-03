import { describe, expect, it, vi } from 'vitest';
import { createR1MeetLevelMeter, r1MeetLevelFromRms, type R1MeetAudioContextLike } from './r1-meet-levels';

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
