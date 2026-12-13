/**
 * Lexy's orb on the booking pages, as the page holds it: decoration only, a plain core at once,
 * the engine chunk loaded after the page renders, and the plain core kept silently whenever the
 * chunk, the canvas or the Rive file fails, or nothing draws in time. The page's own events reach
 * the orb passively.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  R1_BOOK_ORB_GREY,
  R1_BOOK_ORB_LOAD_TIMEOUT_MS,
  R1_BOOK_ORB_POINT_TOKENS,
  R1_BOOK_ORB_TONE,
  r1BookOrbPointPalette,
  type R1BookOrbFailure,
  type R1BookOrbMode,
  type R1BookOrbRamp,
} from '../../lib/r1/r1-book-orb';
import { R1BookOrb } from './R1BookOrb';
import type { R1BookOrbEngine, R1BookOrbEngineDeps } from './r1-book-orb-engine';
import { r1BookOrbRuntime } from './r1-book-orb-runtime';

function Harness({ mode }: { mode: R1BookOrbMode }) {
  const scope = useRef<HTMLElement | null>(null);
  return (
    <main ref={scope}>
      <R1BookOrb mode={mode} scope={scope} />
      <input type="text" aria-label="name" />
      <input type="radio" name="r1-book-time" value="a" aria-label="a" />
      <input type="radio" name="r1-book-day" value="d" aria-label="d" />
    </main>
  );
}

const orb = () => document.querySelector('.r1-lexy__orb') as HTMLElement;

interface FakeEngine extends R1BookOrbEngine {
  deps: R1BookOrbEngineDeps;
}

function fakeModule() {
  const engines: FakeEngine[] = [];
  const module = {
    startR1BookOrb: vi.fn((deps: R1BookOrbEngineDeps): R1BookOrbEngine => {
      const engine: FakeEngine = {
        deps,
        setMode: vi.fn(),
        setReducedMotion: vi.fn(),
        typing: vi.fn(),
        pulse: vi.fn(),
        wake: vi.fn(),
        stop: vi.fn(),
      };
      engines.push(engine);
      return engine;
    }),
    loadR1BookRiveOrb: vi.fn(),
  };
  return { module: module as unknown as typeof import('./r1-book-orb-engine'), engines };
}

/** Let the idle start (a 200 ms timer without requestIdleCallback) and the import settle. */
async function startEngine() {
  await act(async () => {
    vi.advanceTimersByTime(250);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('R1BookOrb', () => {
  it('is decoration: hidden from assistive technology, nothing focusable, nothing to read', () => {
    render(<Harness mode="idle" />);
    expect(orb()).toHaveAttribute('aria-hidden', 'true');
    expect(orb().querySelectorAll('a, button, input, [tabindex]')).toHaveLength(0);
    expect(orb().textContent).toBe('');
    expect(orb().querySelector('.r1-lexy__orb-core')).not.toBeNull();
  });

  it('without the browser APIs it needs, keeps the plain core and never loads the chunk', async () => {
    const load = vi.spyOn(r1BookOrbRuntime, 'load');
    render(<Harness mode="idle" />);
    await startEngine();
    expect(load).not.toHaveBeenCalled();
    expect(orb()).toHaveAttribute('data-look', 'core');
    expect(orb()).toHaveAttribute('data-fallback', 'unsupported');
  });

  it('a chunk that fails to load keeps the plain core, silently', async () => {
    vi.spyOn(r1BookOrbRuntime, 'supported').mockReturnValue(true);
    vi.spyOn(r1BookOrbRuntime, 'load').mockRejectedValue(new Error('chunk'));
    render(<Harness mode="idle" />);
    await startEngine();
    expect(orb()).toHaveAttribute('data-look', 'core');
    expect(orb()).toHaveAttribute('data-fallback', 'chunk_load');
  });

  it('a chunk that never arrives: the core stays, and the timeout says so', async () => {
    vi.spyOn(r1BookOrbRuntime, 'supported').mockReturnValue(true);
    vi.spyOn(r1BookOrbRuntime, 'load').mockReturnValue(new Promise(() => undefined));
    render(<Harness mode="idle" />);
    await startEngine();
    expect(orb()).not.toHaveAttribute('data-fallback');
    await act(async () => {
      vi.advanceTimersByTime(R1_BOOK_ORB_LOAD_TIMEOUT_MS);
    });
    expect(orb()).toHaveAttribute('data-look', 'core');
    expect(orb()).toHaveAttribute('data-fallback', 'load_timeout');
  });

  it('starts the engine with the mode, swaps the core for Rive when it draws, and follows the mode', async () => {
    const { module, engines } = fakeModule();
    vi.spyOn(r1BookOrbRuntime, 'supported').mockReturnValue(true);
    vi.spyOn(r1BookOrbRuntime, 'load').mockResolvedValue(module);
    const { rerender, unmount } = render(<Harness mode="loading" />);
    await startEngine();
    expect(engines).toHaveLength(1);
    expect(engines[0].deps.mode).toBe('loading');
    expect(engines[0].deps.reducedMotion).toBe(false);
    expect(orb()).toHaveAttribute('data-look', 'points');
    act(() => engines[0].deps.onReady());
    expect(orb()).toHaveAttribute('data-look', 'rive');
    rerender(<Harness mode="dim" />);
    expect(engines[0].setMode).toHaveBeenLastCalledWith('dim');
    expect(orb()).toHaveAttribute('data-mode', 'dim');
    unmount();
    expect(engines[0].stop).toHaveBeenCalled();
  });

  it.each([
    ['riv_load', 'points'],
    ['wasm_load', 'points'],
    ['riv_shape', 'points'],
    ['canvas_unsupported', 'core'],
    ['frame_error', 'core'],
  ] as const)('an engine failure (%s) keeps the plain core (%s look)', async (reason: R1BookOrbFailure, look) => {
    const { module, engines } = fakeModule();
    vi.spyOn(r1BookOrbRuntime, 'supported').mockReturnValue(true);
    vi.spyOn(r1BookOrbRuntime, 'load').mockResolvedValue(module);
    render(<Harness mode="idle" />);
    await startEngine();
    act(() => engines[0].deps.onFail(reason));
    expect(orb()).toHaveAttribute('data-look', look);
    expect(orb()).toHaveAttribute('data-fallback', reason);
    // A late "ready" after a failure changes nothing.
    act(() => engines[0].deps.onReady());
    expect(orb()).toHaveAttribute('data-look', look);
  });

  it('reads the page events passively: typing draws the shell in, a picked time blooms', async () => {
    const { module, engines } = fakeModule();
    vi.spyOn(r1BookOrbRuntime, 'supported').mockReturnValue(true);
    vi.spyOn(r1BookOrbRuntime, 'load').mockResolvedValue(module);
    const added = vi.spyOn(HTMLElement.prototype, 'addEventListener');
    render(<Harness mode="idle" />);
    await startEngine();
    const main = document.querySelector('main');
    const onMain = added.mock.calls.filter((_call, index) => added.mock.contexts[index] === main);
    expect(onMain.map(([type]) => type).sort()).toEqual(['change', 'input', 'keydown', 'pointerdown', 'pointermove']);
    for (const call of onMain) expect(call[2]).toEqual({ passive: true });
    const [text, time, day] = Array.from(document.querySelectorAll('input'));
    text.dispatchEvent(new Event('input', { bubbles: true }));
    expect(engines[0].typing).toHaveBeenCalledTimes(1);
    (time as HTMLInputElement).checked = true;
    time.dispatchEvent(new Event('change', { bubbles: true }));
    expect(engines[0].pulse).toHaveBeenCalledWith(1);
    (day as HTMLInputElement).checked = true;
    day.dispatchEvent(new Event('change', { bubbles: true }));
    expect(engines[0].pulse).toHaveBeenCalledTimes(1);
    expect(engines[0].wake).toHaveBeenCalled();
  });
});

/** The hex index.css declares for a token, as three channels over 255. */
function tokenChannels(name: string): number[] {
  const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
  const hex = new RegExp(`\\s${name}:\\s*(#[0-9a-fA-F]{6});`).exec(css)?.[1];
  expect(hex, `${name} is a hex in index.css`).toBeTruthy();
  return [1, 3, 5].map((i) => parseInt(hex!.slice(i, i + 2), 16) / 255);
}

describe('the orb on the light booking page (theme Option B)', () => {
  it('draws the Rive canvas through two palette gradient maps, inside the hidden orb', () => {
    render(<Harness mode="idle" />);
    const svg = orb().querySelector('svg.r1-lexy__orb-filters');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('focusable', 'false');
    const ids = Array.from(orb().querySelectorAll('filter')).map((filter) => filter.id);
    expect(ids).toEqual(['r1-lexy-orb-tone', 'r1-lexy-orb-grey']);
    const tone = orb().querySelector('#r1-lexy-orb-tone') as Element;
    // Grey first (the light of the file's own colours), then one table per channel.
    expect(tone.querySelector('feColorMatrix')).toHaveAttribute('values', '0');
    expect(tone.querySelector('feFuncR')).toHaveAttribute('tableValues', R1_BOOK_ORB_TONE.r);
    expect(tone.querySelector('feFuncB')).toHaveAttribute('tableValues', R1_BOOK_ORB_TONE.b);
    // Still decoration only: nothing focusable, nothing to read.
    expect(orb().querySelectorAll('a, button, input, [tabindex]')).toHaveLength(0);
    expect(orb().textContent).toBe('');
  });

  it.each([
    ['tone', R1_BOOK_ORB_TONE, ['--voice', '--voice-mark', '--voice-mark', '--accent-tint']],
    ['grey', R1_BOOK_ORB_GREY, ['--ink-2', '--control', '--rule']],
  ] as Array<[string, R1BookOrbRamp, string[]]>)('the %s ramp is made of palette tokens only', (_name, ramp, tokens) => {
    expect(ramp.tokens).toEqual(tokens);
    const tables = [ramp.r, ramp.g, ramp.b].map((table) => table.split(' ').map(Number));
    tokens.forEach((token, step) => {
      const channels = tokenChannels(token);
      channels.forEach((value, channel) => expect(tables[channel][step]).toBeCloseTo(value, 3));
    });
  });

  it('draws the shell of points in the page tokens: the terracotta pair, greys on a problem', () => {
    expect(R1_BOOK_ORB_POINT_TOKENS).toEqual({
      pt: '--voice-mark',
      hot: '--voice',
      haze: '--voice-mark',
      grey: '--control',
      greyHot: '--ink-2',
    });
    // The engine reads them from the page; here, from index.css itself.
    const hex = (token: string) =>
      '#' + tokenChannels(token).map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
    const palette = r1BookOrbPointPalette((token) => ` ${hex(token)}`);
    expect(palette).toEqual({ pt: '#d97757', hot: '#9c563f', haze: '#d97757', grey: '#8b8a83', greyHot: '#5c5b57' });
    // The engine holds no colour of its own any more (it was the Meet tile's cyan).
    const engine = readFileSync(resolve(process.cwd(), 'src/components/candidate-r1/r1-book-orb-engine.ts'), 'utf8');
    expect(engine).not.toMatch(/#[0-9a-fA-F]{6}\b/);
    expect(engine).toContain('r1BookOrbPointPalette((token) => styles.getPropertyValue(token))');
  });

  it('picks the grey ramp while a problem shows, in the stylesheet', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/r1-book-lexy.css'), 'utf8');
    expect(css).toMatch(/\.r1-lexy__orb-rv \{ filter: url\(#r1-lexy-orb-tone\); \}/);
    expect(css).toMatch(/\.r1-lexy__orb\[data-mode="dim"\] \.r1-lexy__orb-rv \{ filter: url\(#r1-lexy-orb-grey\); \}/);
  });
});
