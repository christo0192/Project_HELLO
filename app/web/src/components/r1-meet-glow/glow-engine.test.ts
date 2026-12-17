/**
 * The glow engine under jsdom, with a fake Rive runtime, a fake 2D canvas, a fake AudioContext and
 * a hand-driven frame clock. What it proves: everything Rive needs comes from our bundle; every
 * load failure has its label; the state word and the caption follow the MEASURED sound, not the
 * attribute; the meters never reach the speakers; a throwing frame stops the loop; the governor
 * ignores the start-up, steps down, climbs back and publishes what it did, and a change of level
 * never flashes; stop() frees everything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rive = vi.hoisted(() => {
  const state = {
    calls: [] as string[],
    awaitInstance: null as null | (() => Promise<unknown>),
    drawThrows: false,
    boolValue: undefined as unknown,
    inputs: ['Boolean 1'],
    machine: true as boolean,
  };
  const renderer = {
    clear: () => undefined,
    save: () => undefined,
    restore: () => undefined,
    align: () => undefined,
    flush: () => undefined,
    delete: () => {
      state.calls.push('renderer.delete');
    },
  };
  const artboard = {
    volume: 1,
    bounds: { minX: 0, minY: 0, maxX: 500, maxY: 500 },
    stateMachineByName: (name: string) => (state.machine && name === 'State Machine 1' ? { name } : null),
    draw: () => {
      if (state.drawThrows) throw new Error('draw failed');
      state.calls.push('artboard.draw');
    },
    delete: () => {
      state.calls.push('artboard.delete');
    },
  };
  const file = {
    defaultArtboard: () => artboard,
    unref: () => {
      state.calls.push('file.unref');
    },
  };
  class StateMachineInstance {
    inputCount() {
      return state.inputs.length;
    }
    input(i: number) {
      return {
        name: state.inputs[i],
        asBool: () => ({
          set value(next: unknown) {
            state.boolValue = next;
          },
          get value() {
            return state.boolValue;
          },
        }),
      };
    }
    advanceAndApply() {
      return true;
    }
    delete() {
      state.calls.push('instance.delete');
    }
  }
  const runtime = {
    load: vi.fn(async (..._args: unknown[]) => file),
    makeRenderer: vi.fn(() => renderer),
    StateMachineInstance,
    Fit: { contain: 1 },
    Alignment: { center: { x: 0, y: 0 } },
    resolveAnimationFrame: () => undefined,
    cleanup: () => {
      state.calls.push('rive.cleanup');
    },
  };
  return { state, runtime, artboard };
});

vi.mock('@rive-app/canvas-lite', () => ({
  RuntimeLoader: {
    setWasmUrl: vi.fn((url: string) => rive.state.calls.push(`setWasmUrl:${url}`)),
    setWasmFallbackUrl: vi.fn((url: string | null) => rive.state.calls.push(`setWasmFallbackUrl:${url}`)),
    setWasmThreadsUrl: vi.fn((url: string | null) => rive.state.calls.push(`setWasmThreadsUrl:${url}`)),
    awaitInstance: vi.fn(() => {
      rive.state.calls.push('awaitInstance');
      return rive.state.awaitInstance ? rive.state.awaitInstance() : Promise.resolve(rive.runtime);
    }),
  },
}));

import { createR1MeetFeed, type R1MeetFeed } from '../../lib/r1/r1-meet-feed';
import { R1_MEET_STATE_WORDS } from '../candidate-r1/r1-meet-copy';
import { startR1MeetGlowEngine, type R1GlowEngineView } from './glow-engine';
import type { R1GlowFailure } from './glow-fallback';
import type { R1GlowTuning } from './glow-governor';

/* ------------------------------------------------------------------------------- fakes */

const frames: Array<(now: number) => void> = [];
let clock = 0;
/** How long each frame "takes" (performance.now advances by this inside a frame). */
let frameCost = 1;

function fake2d() {
  return {
    clearRect: () => undefined,
    drawImage: () => undefined,
    fillRect: () => undefined,
    createRadialGradient: () => ({ addColorStop: () => undefined }),
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '',
  };
}

interface FakeContext {
  state: string;
  destination: object;
  options: unknown;
  sources: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>;
  close: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
}
const contexts: FakeContext[] = [];
/** The RMS each analysed track reads, by track id. */
const levels = new Map<string, number>();

class FakeAudioContext {
  state = 'running';
  destination = { kind: 'speakers' };
  sources: FakeContext['sources'] = [];
  close = vi.fn(() => Promise.resolve());
  resume = vi.fn(() => Promise.resolve());
  readonly options: unknown;
  constructor(options: unknown) {
    this.options = options;
    contexts.push(this as unknown as FakeContext);
  }
  createMediaStreamSource(stream: { id: string }) {
    // The analyser reads the stream of the source connected to it.
    const source = { connect: vi.fn((node: { stream?: { id: string } }) => { node.stream = stream; }), disconnect: vi.fn(), stream };
    this.sources.push(source);
    return source;
  }
  createAnalyser() {
    const analyser = {
      fftSize: 0,
      smoothingTimeConstant: 1,
      stream: undefined as { id: string } | undefined,
      disconnect: vi.fn(),
      getFloatTimeDomainData(array: Float32Array) {
        array.fill(analyser.stream ? (levels.get(analyser.stream.id) ?? 0) : 0);
      },
    };
    return analyser;
  }
}

class FakeMediaStream {
  id: string;
  constructor(tracks: Array<{ id: string }>) {
    this.id = tracks[0].id;
  }
}

const track = (id: string) => ({ id, readyState: 'live', stop: vi.fn() }) as unknown as MediaStreamTrack;
/** Amplitude for a level on the meter's scale (r1-meet-levels.ts: (dB + 60) / 50). */
const amp = (level: number) => 10 ** ((level * 50 - 60) / 20);

function elements() {
  document.body.innerHTML = `
    <section id="root"><canvas id="fx"></canvas><canvas id="orb" width="640" height="640"></canvas>
    <div id="caption"></div><p id="word" class="is-empty"></p></section>`;
  const get = (id: string) => document.getElementById(id)!;
  return {
    root: get('root'),
    fxCanvas: get('fx') as HTMLCanvasElement,
    orbCanvas: get('orb') as HTMLCanvasElement,
    caption: get('caption'),
    word: get('word'),
  };
}

function start(
  view: R1GlowEngineView = { live: true, look: 'live' },
  feed: R1MeetFeed = createR1MeetFeed(),
  tuning?: R1GlowTuning,
) {
  const els = elements();
  const onReady = vi.fn();
  const onFail = vi.fn<(reason: R1GlowFailure) => void>();
  const current = { view };
  const engine = startR1MeetGlowEngine({ ...els, feed, view: () => current.view, onReady, onFail, ...(tuning ? { tuning } : {}) });
  return { ...els, feed, onReady, onFail, engine, current };
}

/** Let the async start settle. */
async function settle() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Run n frames at 15 fps. */
function run(n: number) {
  for (let i = 0; i < n; i += 1) {
    clock += 1000 / 15;
    const callback = frames.shift();
    callback?.(clock);
  }
}

beforeEach(() => {
  frames.length = 0;
  contexts.length = 0;
  levels.clear();
  clock = 1000;
  frameCost = 1;
  Object.assign(rive.state, {
    calls: [],
    awaitInstance: null,
    drawThrows: false,
    boolValue: undefined,
    inputs: ['Boolean 1'],
    machine: true,
  });
  rive.artboard.volume = 1;
  rive.runtime.load.mockClear();
  let seenClock = -1;
  let callsAtClock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => {
    // Inside one frame the first call is its start and the second its end, `frameCost` later.
    if (clock !== seenClock) {
      seenClock = clock;
      callsAtClock = 0;
    }
    callsAtClock += 1;
    return clock + (callsAtClock >= 2 ? frameCost : 0);
  });
  vi.stubGlobal('requestAnimationFrame', (callback: (now: number) => void) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('MediaStream', FakeMediaStream);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })),
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => fake2d() as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

/* ------------------------------------------------------------------------------- tests */

describe('everything Rive needs comes from our bundle', () => {
  it('points the WASM, its fallback and the threads build at our own assets before loading', async () => {
    const { onReady } = start();
    await settle();
    expect(onReady).toHaveBeenCalledTimes(1);
    const calls = rive.state.calls;
    const loadAt = calls.indexOf('awaitInstance');
    const setUrl = calls.find((call) => call.startsWith('setWasmUrl:'))!;
    const setFallback = calls.find((call) => call.startsWith('setWasmFallbackUrl:'))!;
    expect(calls.indexOf(setUrl)).toBeLessThan(loadAt);
    expect(calls.indexOf(setFallback)).toBeLessThan(loadAt);
    expect(calls).toContain('setWasmThreadsUrl:null');
    for (const url of [setUrl.split(':').slice(1).join(':'), setFallback.split(':').slice(1).join(':')]) {
      expect(url).not.toMatch(/^[a-z]+:\/\//i);
      expect(url).toMatch(/\.wasm/);
    }
    expect(setUrl).toMatch(/rive\.wasm/);
    expect(setFallback).toMatch(/rive_fallback\.wasm/);
  });

  it('fetches the .riv from our bundle and loads it with Rive\'s asset CDN off, silenced', async () => {
    start();
    await settle();
    const fetched = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(fetched).not.toMatch(/^[a-z]+:\/\//i);
    expect(fetched).toMatch(/ai-glow\.riv/);
    const [, assetLoader, cdn] = rive.runtime.load.mock.calls[0];
    expect(assetLoader).toBeUndefined();
    expect(cdn).toBe(false);
    expect(rive.artboard.volume).toBe(0);
  });
});

describe('load failures have their label and fall back', () => {
  it.each<[string, () => void, R1GlowFailure]>([
    ['the WASM does not load', () => { rive.state.awaitInstance = () => Promise.reject(new Error('wasm')); }, 'wasm_load'],
    ['the .riv does not load', () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })));
    }, 'riv_load'],
    ['the .riv has no state machine', () => { rive.state.machine = false; }, 'riv_shape'],
    ['the .riv has no glow input', () => { rive.state.inputs = ['Number 1']; }, 'riv_shape'],
    ['there is no 2D canvas', () => {
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    }, 'canvas_unsupported'],
  ])('%s', async (_name, arrange, reason) => {
    arrange();
    const { onFail, onReady } = start();
    await settle();
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onFail).toHaveBeenCalledWith(reason);
    expect(onReady).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
  });

  it('a frame that throws stops the loop and falls back once', async () => {
    const { onFail } = start();
    await settle();
    rive.state.drawThrows = true;
    run(3);
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onFail).toHaveBeenCalledWith('frame_error');
    expect(frames).toHaveLength(0);
    expect(rive.state.calls).toContain('rive.cleanup');
  });
});

describe('the state word follows the measured sound', () => {
  async function live(feed = createReadyFeed()) {
    const started = start({ live: true, look: 'live' }, feed);
    await settle();
    return started;
  }
  function createReadyFeed() {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    feed.meetingTrack = track('meeting');
    return feed;
  }

  it('"speaking" over silence is no word at all; her audible voice is Speaking, whatever the attribute', async () => {
    const { feed, root, word } = await live();
    feed.agentState = 'speaking';
    run(3);
    expect(root.dataset.mode).toBe('idle');
    expect(word).toHaveClass('is-empty');
    levels.set('agent', amp(0.7));
    feed.agentState = 'listening';
    run(1);
    expect(root.dataset.mode).toBe('speaking');
    expect(word.textContent).toBe(R1_MEET_STATE_WORDS.speaking);
    expect(word).not.toHaveClass('is-empty');
  });

  it('Thinking only with the attribute and silence; Listening with the attribute', async () => {
    const { feed, root, word } = await live();
    feed.agentState = 'thinking';
    run(2);
    // A blip shorter than the dwell shows nothing.
    expect(word).toHaveClass('is-empty');
    run(3);
    expect(root.dataset.mode).toBe('thinking');
    expect(word.textContent).toBe(R1_MEET_STATE_WORDS.thinking);
    feed.agentState = null;
    run(5);
    expect(root.dataset.mode).toBe('idle');
    expect(word).toHaveClass('is-empty');
    feed.agentState = 'listening';
    run(5);
    expect(word.textContent).toBe(R1_MEET_STATE_WORDS.listening);
  });

  it('outside a live interview: mode off, no word, whatever is heard', async () => {
    const { feed, root, word, current } = await live();
    current.view = { live: false, look: 'ended' };
    levels.set('agent', amp(0.9));
    feed.agentState = 'speaking';
    run(2);
    expect(root.dataset.mode).toBe('off');
    expect(word).toHaveClass('is-empty');
  });

  it('falls back to LiveKit\'s reported level when Web Audio cannot run', async () => {
    vi.stubGlobal('AudioContext', undefined);
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    const { root } = start({ live: true, look: 'live' }, feed);
    await settle();
    feed.reportedAgentLevel = 0.1; // -20 dBFS
    run(1);
    expect(root.dataset.mode).toBe('speaking');
  });
});

describe('the caption', () => {
  it('shows her turn as delivered while she is audible, as text only, and clears when the candidate talks', async () => {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    feed.meetingTrack = track('meeting');
    const { caption } = start({ live: true, look: 'live' }, feed);
    await settle();
    feed.segments.push({ id: 'SG_1', text: 'Hello <img src=x onerror=alert(1)> there', final: false });
    run(1);
    expect(caption.textContent?.trim()).toBe('');
    levels.set('agent', amp(0.7));
    run(2);
    expect(caption.querySelectorAll('img')).toHaveLength(0);
    expect(caption.textContent?.replace(/\s+/g, ' ').trim()).toBe('Hello <img src=x onerror=alert(1)> there');
    // She stops, the candidate starts talking: the line goes at once.
    levels.set('agent', 0);
    levels.set('meeting', amp(0.8));
    feed.agentState = 'listening';
    run(4);
    expect(caption.querySelector('.r1-glow__line:not(.is-out)')).toBeNull();
  });
});

describe('the meters never reach the speakers', () => {
  it('asks for no output device and connects nothing to the destination', async () => {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    feed.meetingTrack = track('meeting');
    start({ live: true, look: 'live' }, feed);
    await settle();
    run(2);
    expect(contexts).toHaveLength(1);
    expect(contexts[0].options).toMatchObject({ sinkId: { type: 'none' } });
    expect(contexts[0].sources).toHaveLength(2);
    for (const source of contexts[0].sources) {
      expect(source.connect).toHaveBeenCalledTimes(1);
      expect(source.connect).not.toHaveBeenCalledWith(contexts[0].destination);
    }
    expect((feed.agentTrack as unknown as { stop: ReturnType<typeof vi.fn> }).stop).not.toHaveBeenCalled();
  });

  it('rebinds when the played track changes and releases the old meter', async () => {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent-1');
    start({ live: true, look: 'live' }, feed);
    await settle();
    run(1);
    feed.agentTrack = track('agent-2');
    run(1);
    expect(contexts[0].sources).toHaveLength(2);
    expect(contexts[0].sources[0].disconnect).toHaveBeenCalled();
  });
});

/** Past the start-up: the interview has been live for 21 s at a cheap frame cost (glow-governor.ts A). */
function settleLive() {
  run(15 * 21);
}

describe('the governor', () => {
  it('ignores a start-up burst: 20 s over budget before settling changes nothing, the same burst after it steps down', async () => {
    const { root } = start();
    await settle();
    frameCost = 40;
    run(15 * 19);
    expect(root.dataset.quality).toBe('0');
    expect(root.dataset.govSettled).toBeUndefined();
    expect(root.dataset.govDrops).toBe('0');
    // Settled (20 s live, 30 frames): the averages start afresh, then 2 s over budget steps down.
    run(15 * 2);
    expect(root.dataset.govSettled).toBe('1');
    run(40);
    expect(root.dataset.quality).toBe('1');
  });

  it('nothing is judged while the interview is not live (joining, a problem)', async () => {
    const { root } = start({ live: false, look: 'connecting' });
    await settle();
    frameCost = 40;
    run(15 * 60);
    expect(root.dataset.quality).toBe('0');
    expect(root.dataset.govSettled).toBeUndefined();
  });

  it('steps down after 2 s over budget, one level at a time, and climbs back one level after 30 s healthy', async () => {
    const { root, orbCanvas } = start();
    await settle();
    settleLive();
    expect(root.dataset.quality).toBe('0');
    frameCost = 40;
    // The average needs a few frames to cross 25 ms, then 2 s (30 frames) over budget.
    run(29);
    expect(root.dataset.quality).toBe('0');
    run(8);
    expect(root.dataset.quality).toBe('1');
    // After a step the average starts again: another 2 s over budget for each further step.
    run(32);
    expect(root.dataset.quality).toBe('2');
    run(32);
    expect(root.dataset.quality).toBe('3');
    // Level 3 never lowers the orb's resolution.
    expect(orbCanvas.width).toBe(640);
    expect(orbCanvas.height).toBe(640);
    run(32);
    expect(root.dataset.quality).toBe('4');
    // Healthy again: 30 s at each level climbs one level.
    frameCost = 1;
    run(15 * 29);
    expect(root.dataset.quality).toBe('4');
    run(15 * 2);
    expect(root.dataset.quality).toBe('3');
    run(15 * 31);
    expect(root.dataset.quality).toBe('2');
    run(15 * 62);
    expect(root.dataset.quality).toBe('0');
    run(15);
    expect(root.dataset.govDrops).toBe('4');
    expect(root.dataset.govClimbs).toBe('4');
    expect(root.dataset.govLastDrop).toBe('cost');
    expect(root.dataset.govCeiling).toBeUndefined();
  });

  it('level 3 keeps the orb sharp (full resolution) and redraws it on every second frame only', async () => {
    const { root, orbCanvas } = start();
    await settle();
    settleLive();
    frameCost = 40;
    while (String(root.dataset.quality) !== '3') run(1);
    frameCost = 1;
    const draws = () => rive.state.calls.filter((call) => call === 'artboard.draw').length;
    const before = draws();
    run(20);
    expect(root.dataset.quality).toBe('3');
    expect(draws() - before).toBe(10);
    expect(orbCanvas.width).toBe(640);
    expect(orbCanvas.height).toBe(640);
    expect(rive.state.calls).not.toContain('renderer.delete');
  });

  it('levels 0 to 2 redraw the orb on every frame', async () => {
    start();
    await settle();
    const before = rive.state.calls.filter((call) => call === 'artboard.draw').length;
    run(12);
    expect(rive.state.calls.filter((call) => call === 'artboard.draw').length - before).toBe(12);
  });

  it('a single slow frame never steps it down', async () => {
    const { root } = start();
    await settle();
    settleLive();
    frameCost = 200;
    run(1);
    frameCost = 1;
    run(60);
    expect(root.dataset.quality).toBe('0');
  });
});

describe('the governor tuning from the page URL (glow-governor.ts D, 2026-12-18)', () => {
  function speakingFeed() {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    feed.meetingTrack = track('meeting');
    return feed;
  }

  it('without a tuning the tile starts at full quality and carries no mode attribute (today)', async () => {
    const { root } = start();
    await settle();
    expect(root.dataset.quality).toBe('0');
    run(1);
    expect(root.dataset.quality).toBe('0');
    expect(root.dataset.govMode).toBeUndefined();
    expect(root.dataset.govCeiling).toBeUndefined();
  });

  it('gentle: level 3 from the first frame and through the settling window, then no climb while she speaks', async () => {
    const feed = speakingFeed();
    const { root } = start({ live: true, look: 'live' }, feed, { mode: 'gentle', maxQuality: null });
    await settle();
    expect(root.dataset.quality).toBe('3');
    expect(root.dataset.govMode).toBe('gentle');
    // She speaks her opening, cheap frames: the whole settling window stays at level 3.
    levels.set('agent', amp(0.7));
    run(1);
    expect(root.dataset.mode).toBe('speaking');
    for (let second = 0; second < 21; second += 1) {
      run(15);
      expect(root.dataset.quality).toBe('3');
    }
    expect(root.dataset.govSettled).toBe('1');
    // 40 s of headroom while she keeps speaking: still no climb.
    run(15 * 40);
    expect(root.dataset.quality).toBe('3');
    expect(root.dataset.govClimbs).toBe('0');
    // She stops: within about half a second she is no longer speaking and the tile climbs ONE level.
    levels.set('agent', 0);
    run(15);
    expect(root.dataset.mode).not.toBe('speaking');
    expect(root.dataset.quality).toBe('2');
    expect(root.dataset.govClimbs).toBe('1');
    expect(Number(root.dataset.govL0S)).toBe(0);
  });

  it('a quality limit: the static orb from the start and for good, and the ceiling is published for the report', async () => {
    const { root } = start({ live: true, look: 'live' }, createR1MeetFeed(), { mode: 'hold', maxQuality: 4 });
    await settle();
    expect(root.dataset.quality).toBe('4');
    run(15 * 90);
    expect(root.dataset.quality).toBe('4');
    expect(root.dataset.govCeiling).toBe('4');
    expect(root.dataset.govMode).toBeUndefined();
    expect(root.dataset.govClimbs).toBe('0');
  });
});

describe('what the tile publishes about the governor (the health report reads it)', () => {
  it('publishes drops, climbs, the reason, the first drop, the time and the cost at each level', async () => {
    const { root } = start();
    await settle();
    settleLive();
    frameCost = 40;
    while (String(root.dataset.quality) !== '1') run(1);
    frameCost = 3;
    run(15 * 5);
    expect(root.dataset.govDrops).toBe('1');
    expect(root.dataset.govClimbs).toBe('0');
    expect(root.dataset.govLastDrop).toBe('cost');
    // The clock starts at 1 s of page time; live from the first frame; settled after 21 s.
    expect(Number(root.dataset.govFirstDropS)).toBeGreaterThanOrEqual(23);
    expect(Number(root.dataset.govFirstDropLiveS)).toBeGreaterThanOrEqual(22);
    expect(Number(root.dataset.govL0S)).toBeGreaterThanOrEqual(22);
    expect(Number(root.dataset.govL1S)).toBeGreaterThanOrEqual(4);
    expect(root.dataset.govL2S).toBe('0');
    expect(root.dataset.govL4S).toBe('0');
    // Level 0 was last drawn over budget; level 1 is drawn now, cheaply; levels 2 and 3 never were.
    expect(Number(root.dataset.govL0Ms)).toBeGreaterThan(25);
    expect(Number(root.dataset.govL1Ms)).toBeLessThan(5);
    expect(root.dataset.govL2Ms).toBeUndefined();
    expect(root.dataset.govL3Ms).toBeUndefined();
    expect(root.dataset.govL4Ms).toBeUndefined();
    // Every attribute is a closed word or an integer.
    for (const [key, value] of Object.entries(root.dataset)) {
      if (key.startsWith('gov')) expect(value, key).toMatch(/^(?:\d{1,6}|cost|interval)$/);
    }
  });

  it('the governor attributes change in the same frame as data-quality: a reader never sees a new level with old counts', async () => {
    // CI run 47779488616: data-quality read 0 after a climb while data-gov-climbs still read 0,
    // because the governor attributes were only written on the once-a-second publish. The health
    // report reads the tile once a second and sends on a change of quality, so it could send that.
    const { root } = start();
    await settle();
    settleLive();
    const seen: Array<[string | undefined, string | undefined, string | undefined]> = [];
    const step = () => {
      run(1);
      seen.push([root.dataset.quality, root.dataset.govDrops, root.dataset.govClimbs]);
    };
    frameCost = 40;
    while (String(root.dataset.quality) !== '2') step();
    frameCost = 1;
    while (String(root.dataset.quality) !== '0') step();
    // At every frame boundary (where the report's timer can read the tile): level = drops - climbs.
    expect(seen.length).toBeGreaterThan(15 * 60);
    for (const [quality, drops, climbs] of seen) {
      expect(Number(quality), `quality ${quality} with ${drops} drops and ${climbs} climbs`).toBe(Number(drops) - Number(climbs));
    }
    expect(seen[seen.length - 1]).toEqual(['0', '2', '2']);
  });

  it('nothing stale at level 4: no frame, orb or points cost, while the interval and rAF cadence stay', async () => {
    const { root } = start();
    await settle();
    settleLive();
    run(15 * 2);
    expect(root.dataset.frameMs).toBeDefined();
    expect(root.dataset.fxMs).toBeDefined();
    expect(root.dataset.orbMs).toBeDefined();
    frameCost = 60;
    while (String(root.dataset.quality) !== '4') run(1);
    frameCost = 0;
    run(15 * 3);
    expect(root.dataset.frameMs).toBeUndefined();
    expect(root.dataset.fxMs).toBeUndefined();
    expect(root.dataset.orbMs).toBeUndefined();
    expect(Number(root.dataset.frameIntervalMs)).toBeCloseTo(1000 / 15, 0);
    expect(root.dataset.rafMs).toBeDefined();
    // Level 3's cost is the one it was last drawn at; level 4 has none.
    expect(Number(root.dataset.govL3Ms)).toBeGreaterThan(25);
    expect(root.dataset.govL4Ms).toBeUndefined();
  });

  it('after a change of level the published costs are the new level own costs', async () => {
    const { root } = start();
    await settle();
    settleLive();
    frameCost = 40;
    while (String(root.dataset.quality) !== '1') run(1);
    // Right after the step nothing from level 0 (40 ms) is shown as level 1's cost.
    frameCost = 4;
    run(1);
    expect(root.dataset.frameMs === undefined || Number(root.dataset.frameMs) < 10).toBe(true);
    run(15 * 2);
    expect(Number(root.dataset.frameMs)).toBeLessThan(10);
  });
});

describe('a change of level never flashes', () => {
  function captionFeed() {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    feed.meetingTrack = track('meeting');
    return feed;
  }

  it('the caption line survives a change of level, and its blur rule changes only once no caption is on screen', async () => {
    const feed = captionFeed();
    const { root, caption } = start({ live: true, look: 'live' }, feed);
    await settle();
    settleLive();
    frameCost = 40;
    while (String(root.dataset.quality) !== '2') run(1);
    frameCost = 1;
    // She speaks: a caption line with words that condense in.
    levels.set('agent', amp(0.7));
    feed.agentState = 'speaking';
    feed.segments.push({ id: 'SG_1', text: 'Thanks for joining today', final: false });
    run(3);
    const line = caption.querySelector('.r1-glow__line:not(.is-out)');
    expect(line).not.toBeNull();
    // Starved again mid-sentence: level 3. The words keep their element and their blur rule.
    frameCost = 40;
    while (String(root.dataset.quality) !== '3') run(1);
    frameCost = 1;
    run(2);
    expect(caption.querySelector('.r1-glow__line:not(.is-out)')).toBe(line);
    expect(line?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Thanks for joining today');
    expect(root.dataset.caption).toBeUndefined();
    // She stops; the candidate talks: the line leaves, and once it is gone the plain rule applies.
    levels.set('agent', 0);
    levels.set('meeting', amp(0.8));
    feed.agentState = 'listening';
    run(4);
    expect(root.dataset.caption).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 750));
    run(1);
    expect(caption.childElementCount).toBe(0);
    expect(root.dataset.caption).toBe('plain');
  });

  it('the bloom fades out on a drop and back in on a climb; at full quality it is exactly as approved', async () => {
    const alphas: number[] = [];
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
      const context = fake2d();
      context.drawImage = ((source: { width?: number }) => {
        // The bloom is the small (175 x 130) copy drawn back onto the points canvas.
        if (source?.width === 175 && this.width !== 175) alphas.push(context.globalAlpha);
      }) as typeof context.drawImage;
      return context as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext);
    const { root } = start();
    await settle();
    settleLive();
    expect(alphas.length).toBeGreaterThan(0);
    expect(new Set(alphas)).toEqual(new Set([0.75]));
    frameCost = 40;
    while (String(root.dataset.quality) !== '2') run(1);
    alphas.length = 0;
    frameCost = 1;
    run(30);
    // Fading, not cut: a few frames still draw it, each fainter, then none.
    expect(alphas.length).toBeGreaterThan(2);
    expect(alphas.length).toBeLessThan(30);
    for (let i = 1; i < alphas.length; i += 1) expect(alphas[i]).toBeLessThan(alphas[i - 1]);
    // Healthy: back to level 1, the bloom fades in, then holds at exactly 0.75.
    while (String(root.dataset.quality) !== '1') run(1);
    alphas.length = 0;
    run(45);
    expect(alphas[0]).toBeLessThan(0.75);
    for (let i = 1; i < alphas.length; i += 1) expect(alphas[i]).toBeGreaterThanOrEqual(alphas[i - 1]);
    expect(alphas[alphas.length - 1]).toBe(0.75);
  });
});

describe('stop', () => {
  it('cancels the frame, disposes the meters, closes the context and frees every Rive object', async () => {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    feed.segments.push({ id: 'SG_1', text: 'Hello', final: false });
    const { engine, caption } = start({ live: true, look: 'live' }, feed);
    await settle();
    levels.set('agent', amp(0.7));
    run(2);
    engine.stop();
    engine.stop();
    expect(cancelAnimationFrame).toHaveBeenCalled();
    expect(contexts[0].sources[0].disconnect).toHaveBeenCalled();
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    for (const call of ['instance.delete', 'artboard.delete', 'renderer.delete', 'file.unref', 'rive.cleanup']) {
      expect(rive.state.calls).toContain(call);
    }
    expect(caption.childElementCount).toBe(0);
    run(3);
    expect(frames).toHaveLength(0);
  });

  it('stopped while Rive is still loading: nothing starts, and the runtime is freed', async () => {
    let release!: (value: unknown) => void;
    rive.state.awaitInstance = () => new Promise((resolve) => {
      release = resolve;
    });
    const { engine, onReady } = start();
    engine.stop();
    release(rive.runtime);
    await settle();
    expect(onReady).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    expect(rive.state.calls).toContain('rive.cleanup');
  });
});

describe('the glow input', () => {
  it('is on while live and after a finished interview, off while connecting and on a problem', async () => {
    const { current } = start({ live: false, look: 'connecting' });
    await settle();
    run(1);
    expect(rive.state.boolValue).toBe(false);
    current.view = { live: true, look: 'live' };
    run(1);
    expect(rive.state.boolValue).toBe(true);
    current.view = { live: false, look: 'ended' };
    run(1);
    expect(rive.state.boolValue).toBe(true);
    current.view = { live: false, look: 'problem' };
    run(1);
    expect(rive.state.boolValue).toBe(false);
  });
});

describe('the stall watchdog (a timer, not requestAnimationFrame)', () => {
  /** Only the interval timers are faked, so the async start still settles on real timers. */
  const fakeIntervals = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  it('falls back with frame_stall when no frame completes for 3 s after the engine was ready', async () => {
    fakeIntervals();
    const { onFail, word, caption, feed } = start();
    await settle();
    feed.agentTrack = track('agent');
    levels.set('agent', amp(0.7));
    feed.segments.push({ id: 'SG_1', text: 'Hello there', final: false });
    run(3);
    expect(word.textContent).toBe(R1_MEET_STATE_WORDS.speaking);
    try {
      // requestAnimationFrame stops (the test simply stops running frames); time moves on.
      clock += 2900;
      vi.advanceTimersByTime(1000);
      expect(onFail).not.toHaveBeenCalled();
      clock += 200;
      vi.advanceTimersByTime(500);
      expect(onFail).toHaveBeenCalledTimes(1);
      expect(onFail).toHaveBeenCalledWith('frame_stall');
    } finally {
      vi.useRealTimers();
    }
    // Nothing stale survives the switch.
    expect(word.textContent).toBe('');
    expect(word).toHaveClass('is-empty');
    expect(caption.childElementCount).toBe(0);
  });

  it('does not run while the engine is still loading (the load timeout covers that)', async () => {
    rive.state.awaitInstance = () => new Promise(() => undefined);
    fakeIntervals();
    const { onFail } = start();
    try {
      clock += 60_000;
      vi.advanceTimersByTime(60_000);
      expect(onFail).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is cleared on stop', async () => {
    fakeIntervals();
    const { engine, onFail } = start();
    await settle();
    engine.stop();
    try {
      clock += 60_000;
      vi.advanceTimersByTime(60_000);
      expect(onFail).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('steady frames keep it quiet', async () => {
    fakeIntervals();
    const { onFail } = start();
    await settle();
    try {
      for (let i = 0; i < 100; i += 1) {
        run(1);
        vi.advanceTimersByTime(1000 / 15);
      }
      expect(onFail).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the frame interval reaches the governor', () => {
  it('frames that complete only 5 times a second step quality down, and the interval is published', async () => {
    const { root } = start();
    await settle();
    settleLive();
    for (let i = 0; i < 60; i += 1) {
      clock += 200 - 1000 / 15;
      run(1);
    }
    expect(Number(root.dataset.quality)).toBeGreaterThanOrEqual(1);
    expect(Number(root.dataset.frameIntervalMs)).toBeGreaterThan(150);
  });

  it('a 20 Hz requestAnimationFrame (draws every 100 ms) keeps full quality, and data-raf-ms shows the cadence', async () => {
    const { root } = start();
    await settle();
    // rAF every 50 ms: the loop draws on every second callback (100 ms apart).
    for (let i = 0; i < 300; i += 1) {
      clock += 50;
      frames.shift()?.(clock);
    }
    expect(root.dataset.quality).toBe('0');
    expect(Number(root.dataset.frameIntervalMs)).toBeCloseTo(100, 0);
    expect(Number(root.dataset.rafMs)).toBeCloseTo(50, 0);
  });
});

describe('the dead-meter guard in the engine (review G2)', () => {
  it('a meter that reads zeros while LiveKit hears her switches to the reported level, and says so', async () => {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    feed.meetingTrack = track('meeting');
    const { root } = start({ live: true, look: 'live' }, feed);
    await settle();
    run(2);
    expect(root.dataset.levels).toBe('meter');
    expect(root.dataset.meetingLevels).toBe('meter');
    // The analyser hears nothing (levels map empty) while LiveKit reports her speaking.
    feed.reportedAgentLevel = 0.1;
    run(10);
    expect(root.dataset.mode).not.toBe('speaking');
    run(8);
    expect(root.dataset.levels).toBe('reported');
    expect(root.dataset.mode).toBe('speaking');
    expect(root.dataset.meetingLevels).toBe('meter');
  });

  it('a working meter keeps the meter, and the reported level never stretches its release', async () => {
    const feed = createR1MeetFeed();
    feed.agentTrack = track('agent');
    const { root } = start({ live: true, look: 'live' }, feed);
    await settle();
    levels.set('agent', amp(0.7));
    feed.reportedAgentLevel = 0.1;
    run(3);
    levels.set('agent', 0);
    run(30);
    expect(root.dataset.levels).toBe('meter');
    expect(root.dataset.mode).not.toBe('speaking');
  });
});
