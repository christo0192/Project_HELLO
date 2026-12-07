/**
 * The booking pages' orb engine under jsdom, with a fake Rive runtime, a fake 2D canvas, fake
 * observers and a hand-driven frame clock. What it proves: everything Rive needs comes from our
 * bundle with Rive's asset CDN off; every load failure has its label and leaves the points turning
 * around the plain core; a throwing frame stops the loop; the loop runs only on screen, in a
 * visible tab, with motion allowed and a person present, at most 30 times a second; reduced
 * motion draws still frames; the mode reaches the Rive glow input; stop() frees everything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rive = vi.hoisted(() => {
  const state = {
    calls: [] as string[],
    awaitInstance: null as null | (() => Promise<unknown>),
    loadReturnsNull: false,
    drawThrows: false,
    boolValue: undefined as unknown,
    inputs: ['Boolean 1'],
    machine: true as boolean,
    artboard: true as boolean,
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
    defaultArtboard: () => (state.artboard ? artboard : null),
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
    load: vi.fn(async (..._args: unknown[]) => (state.loadReturnsNull ? null : file)),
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

import { R1_BOOK_ORB_IDLE_MS, type R1BookOrbFailure, type R1BookOrbMode } from '../../lib/r1/r1-book-orb';
import { startR1BookOrb } from './r1-book-orb-engine';

/* ------------------------------------------------------------------------------- fakes */

const frames: Array<(now: number) => void> = [];
let clock = 1000;
let drawn = 0;

function fake2d() {
  return {
    setTransform: () => undefined,
    clearRect: () => undefined,
    drawImage: () => {
      drawn += 1;
    },
    fillRect: () => undefined,
    createRadialGradient: () => ({ addColorStop: () => undefined }),
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '',
  };
}

let intersect: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
const observed = { io: 0, ro: 0, ioOff: 0, roOff: 0 };
class FakeIntersectionObserver {
  constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
    intersect = callback;
  }
  observe() {
    observed.io += 1;
  }
  disconnect() {
    observed.ioOff += 1;
  }
}
class FakeResizeObserver {
  observe() {
    observed.ro += 1;
  }
  disconnect() {
    observed.roOff += 1;
  }
}

function elements() {
  document.body.innerHTML = '<div id="host"><canvas id="fx"></canvas><canvas id="rv"></canvas></div>';
  const host = document.getElementById('host')!;
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
    width: 400, height: 400, top: 0, left: 0, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
  return {
    host,
    fx: document.getElementById('fx') as HTMLCanvasElement,
    rv: document.getElementById('rv') as HTMLCanvasElement,
  };
}

function start(mode: R1BookOrbMode = 'idle', reducedMotion = false) {
  const els = elements();
  const onReady = vi.fn();
  const onFail = vi.fn<(reason: R1BookOrbFailure) => void>();
  const engine = startR1BookOrb({ ...els, mode, reducedMotion, onReady, onFail });
  return { ...els, onReady, onFail, engine };
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Run n animation frames, `stepMs` apart. Returns how many drew. */
function run(n: number, stepMs = 1000 / 60): number {
  const before = drawn;
  for (let i = 0; i < n; i += 1) {
    clock += stepMs;
    const callback = frames.shift();
    callback?.(clock);
  }
  return drawn - before;
}

beforeEach(() => {
  frames.length = 0;
  clock = 1000;
  drawn = 0;
  intersect = null;
  Object.assign(observed, { io: 0, ro: 0, ioOff: 0, roOff: 0 });
  Object.assign(rive.state, {
    calls: [],
    awaitInstance: null,
    loadReturnsNull: false,
    drawThrows: false,
    boolValue: undefined,
    inputs: ['Boolean 1'],
    machine: true,
    artboard: true,
  });
  rive.artboard.volume = 1;
  rive.runtime.load.mockClear();
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal('requestAnimationFrame', (callback: (now: number) => void) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn(() => {
    frames.length = 0;
  }));
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => fake2d() as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});

describe('loading the Rive orb', () => {
  it('takes the runtime, the WASM and the file from our own bundle, with the asset CDN off', async () => {
    const { onReady, onFail, engine } = start();
    await settle();
    expect(onFail).not.toHaveBeenCalled();
    expect(onReady).toHaveBeenCalledTimes(1);
    const calls = rive.state.calls;
    const wasm = calls.find((call) => call.startsWith('setWasmUrl:'))!;
    const fallback = calls.find((call) => call.startsWith('setWasmFallbackUrl:'))!;
    expect(wasm).toMatch(/rive\.wasm/);
    expect(fallback).toMatch(/rive_fallback\.wasm/);
    for (const url of [wasm, fallback]) expect(url).not.toMatch(/https?:\/\//);
    expect(calls).toContain('setWasmThreadsUrl:null');
    // The URLs are set before the runtime is asked for.
    expect(calls.indexOf(wasm)).toBeLessThan(calls.indexOf('awaitInstance'));
    // First a HEAD of our own WASM, then the file.
    const head = vi.mocked(fetch).mock.calls[0];
    expect(String(head[0])).toMatch(/rive\.wasm/);
    expect(head[1]).toMatchObject({ method: 'HEAD', credentials: 'same-origin' });
    const fetched = vi.mocked(fetch).mock.calls[1];
    expect(String(fetched[0])).toMatch(/ai-glow\.riv/);
    expect(String(fetched[0])).not.toMatch(/https?:\/\//);
    expect(fetched[1]).toMatchObject({ credentials: 'same-origin', referrerPolicy: 'no-referrer' });
    // No asset loader, and Rive's CDN off.
    expect(rive.runtime.load.mock.calls[0].slice(1)).toEqual([undefined, false]);
    expect(rive.artboard.volume).toBe(0);
    engine.stop();
  });

  it.each([
    ['the WASM does not load', () => { rive.state.awaitInstance = () => Promise.reject(new Error('wasm')); }, 'wasm_load'],
    ['the WASM file is missing (asked first, so the runtime never logs)', () => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: !/\.wasm/.test(String(url)), arrayBuffer: async () => new ArrayBuffer(8) })));
    }, 'wasm_load'],
    ['this page may not compile WebAssembly', () => {
      vi.stubGlobal('WebAssembly', { Module: function Module() { throw new Error('refused'); } });
    }, 'wasm_load'],
    ['the .riv does not load', () => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (/\.riv/.test(String(url))) throw new Error('offline');
        return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      }));
    }, 'riv_load'],
    ['the .riv answers an error', () => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: !/\.riv/.test(String(url)), arrayBuffer: async () => new ArrayBuffer(0) })));
    }, 'riv_load'],
    ['the .riv does not parse', () => { rive.state.loadReturnsNull = true; }, 'riv_load'],
    ['the .riv has no artboard', () => { rive.state.artboard = false; }, 'riv_shape'],
    ['the .riv has no state machine', () => { rive.state.machine = false; }, 'riv_shape'],
    ['the .riv has no glow input', () => { rive.state.inputs = ['Number 1']; }, 'riv_shape'],
  ] as const)('%s: reports %s once, and the points keep turning around the plain core', async (_what, arrange, label) => {
    arrange();
    const { onReady, onFail, engine } = start();
    await settle();
    expect(onReady).not.toHaveBeenCalled();
    expect(onFail.mock.calls).toEqual([[label]]);
    // A WASM that is not there is never handed to the runtime.
    if (_what.startsWith('the WASM file') || _what.startsWith('this page')) {
      expect(rive.state.calls).not.toContain('awaitInstance');
    }
    // The shell of points still draws.
    expect(run(6)).toBeGreaterThan(0);
    expect(onFail).toHaveBeenCalledTimes(1);
    engine.stop();
  });

  it('a canvas without a 2D context: reports canvas_unsupported and draws nothing', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const { onFail, engine } = start();
    await settle();
    expect(onFail.mock.calls).toEqual([['canvas_unsupported']]);
    expect(frames).toHaveLength(0);
    expect(rive.state.calls).not.toContain('awaitInstance');
    engine.stop();
  });

  it('a throwing frame stops the loop, frees Rive and reports frame_error once', async () => {
    const { onFail } = start();
    await settle();
    rive.state.drawThrows = true;
    run(6);
    expect(onFail.mock.calls).toEqual([['frame_error']]);
    expect(rive.state.calls).toEqual(expect.arrayContaining(['instance.delete', 'artboard.delete', 'file.unref', 'rive.cleanup']));
    expect(frames).toHaveLength(0);
  });
});

describe('the loop', () => {
  it('draws at most 30 frames a second on a 60 Hz screen', async () => {
    const { engine } = start();
    await settle();
    const before = rive.state.calls.filter((call) => call === 'artboard.draw').length;
    run(60);
    const after = rive.state.calls.filter((call) => call === 'artboard.draw').length;
    expect(after - before).toBeGreaterThanOrEqual(28);
    expect(after - before).toBeLessThanOrEqual(31);
    engine.stop();
  });

  it('pauses off screen and in a hidden tab, and comes back', async () => {
    const { engine } = start();
    await settle();
    intersect?.([{ isIntersecting: false }]);
    run(3);
    expect(frames).toHaveLength(0);
    expect(run(5)).toBe(0);
    intersect?.([{ isIntersecting: true }]);
    expect(frames.length).toBeGreaterThan(0);
    expect(run(6)).toBeGreaterThan(0);

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    run(3);
    expect(frames).toHaveLength(0);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(frames.length).toBeGreaterThan(0);
    engine.stop();
  });

  it('pauses after long idleness and wakes on activity', async () => {
    const { engine } = start();
    await settle();
    clock += R1_BOOK_ORB_IDLE_MS + 10;
    run(3);
    expect(frames).toHaveLength(0);
    engine.wake();
    expect(frames.length).toBeGreaterThan(0);
    engine.typing();
    engine.pulse(1);
    expect(run(6)).toBeGreaterThan(0);
    engine.stop();
  });

  it('with motion reduced draws still frames and never loops', async () => {
    const { engine, onReady } = start('idle', true);
    await settle();
    expect(onReady).toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    expect(drawn).toBeGreaterThan(0);
    const still = drawn;
    engine.setMode('think');
    expect(drawn).toBeGreaterThan(still);
    expect(frames).toHaveLength(0);
    // Motion allowed again: the loop starts.
    engine.setReducedMotion(false);
    expect(frames.length).toBeGreaterThan(0);
    engine.stop();
  });

  it('turns the Rive glow off while loading or showing a problem, on otherwise', async () => {
    const { engine } = start('loading');
    await settle();
    run(4);
    expect(rive.state.boolValue).toBe(false);
    for (const [mode, glow] of [['idle', true], ['dim', false], ['think', true], ['confirmed', true]] as const) {
      engine.setMode(mode);
      run(4);
      expect(rive.state.boolValue, mode).toBe(glow);
    }
    engine.stop();
  });

  it('stop() cancels the frame, disconnects the observers and frees every Rive object', async () => {
    const { engine, onFail } = start();
    await settle();
    run(2);
    engine.stop();
    expect(frames).toHaveLength(0);
    expect(observed.ioOff).toBe(1);
    expect(observed.roOff).toBe(1);
    expect(rive.state.calls).toEqual(expect.arrayContaining(['instance.delete', 'artboard.delete', 'renderer.delete', 'file.unref', 'rive.cleanup']));
    expect(onFail).not.toHaveBeenCalled();
    engine.stop();
  });

  it('stopped before the file arrives: the late file is freed at once', async () => {
    let resolve: (value: unknown) => void = () => undefined;
    rive.state.awaitInstance = () => new Promise((done) => { resolve = done; });
    const { engine, onReady } = start();
    await settle();
    expect(rive.state.calls).toContain('awaitInstance');
    engine.stop();
    resolve(rive.runtime);
    await settle();
    expect(onReady).not.toHaveBeenCalled();
    expect(rive.state.calls).toEqual(expect.arrayContaining(['instance.delete', 'rive.cleanup']));
  });
});
