/**
 * Hiku the character (R70): decoration only; the CSS character stays when the engine cannot run (no
 * APIs, the chunk fails, the Rive file fails); the Rive body replaces the CSS body once ready; a
 * surprise plays once; unmounting stops the engine.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HikuCharacter } from '../character/HikuCharacter';
import { hikuCharacterRuntime } from '../character/hiku-character-runtime';
import type { HikuCharacterEngineDeps } from '../character/hiku-character-engine';

const realSupported = hikuCharacterRuntime.supported;
const realLoad = hikuCharacterRuntime.load;

function fakeEngine() {
  const calls: string[] = [];
  let deps: HikuCharacterEngineDeps | null = null;
  const engine = {
    setMood: (m: string) => calls.push(`mood:${m}`),
    setReducedMotion: () => calls.push('reduced'),
    surprise: (k: string) => calls.push(`surprise:${k}`),
    wake: () => undefined,
    send: () => calls.push('send'),
    stop: () => calls.push('stop'),
  };
  const module = {
    startHikuCharacter: (d: HikuCharacterEngineDeps) => {
      deps = d;
      return engine;
    },
  } as unknown as typeof import('../character/hiku-character-engine');
  return { calls, module, deps: () => deps };
}

describe('HikuCharacter', () => {
  const realMatch = window.matchMedia;
  beforeEach(() => {
    vi.useFakeTimers();
    window.matchMedia = ((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    window.requestIdleCallback = undefined as unknown as typeof window.requestIdleCallback;
  });
  afterEach(() => {
    vi.useRealTimers();
    window.matchMedia = realMatch;
    hikuCharacterRuntime.supported = realSupported;
    hikuCharacterRuntime.load = realLoad;
  });

  it('is hidden from screen readers, holds nothing focusable, and keeps the CSS character without the APIs', () => {
    hikuCharacterRuntime.supported = () => false;
    const load = vi.fn();
    hikuCharacterRuntime.load = load;
    const { container } = render(<HikuCharacter mood="idle" />);
    const host = container.querySelector('[data-hiku-character]')!;
    expect(host).toHaveAttribute('aria-hidden', 'true');
    expect(host).toHaveAttribute('data-look', 'css');
    expect(host).toHaveAttribute('data-fallback', 'unsupported');
    expect(host.querySelectorAll('button, a, input, [tabindex]')).toHaveLength(0);
    act(() => vi.advanceTimersByTime(20_000));
    expect(load).not.toHaveBeenCalled();
  });

  it('a chunk that fails to load leaves the CSS character, quietly', async () => {
    hikuCharacterRuntime.supported = () => true;
    hikuCharacterRuntime.load = () => Promise.reject(new Error('offline'));
    const { container } = render(<HikuCharacter mood="idle" />);
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    const host = container.querySelector('[data-hiku-character]')!;
    expect(host).toHaveAttribute('data-look', 'css');
    expect(host).toHaveAttribute('data-fallback', 'chunk_load');
  });

  it('the Rive body replaces the CSS body once ready; moods and surprises reach the engine; unmount stops it', async () => {
    hikuCharacterRuntime.supported = () => true;
    const fake = fakeEngine();
    hikuCharacterRuntime.load = () => Promise.resolve(fake.module);
    const { container, rerender, unmount } = render(<HikuCharacter mood="idle" />);
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    const host = container.querySelector('[data-hiku-character]')!;
    expect(host).toHaveAttribute('data-look', 'points');
    act(() => fake.deps()!.onReady());
    expect(host).toHaveAttribute('data-look', 'rive');
    rerender(<HikuCharacter mood="thinking" />);
    expect(fake.calls).toContain('mood:thinking');
    expect(host).toHaveAttribute('data-mood', 'thinking');
    rerender(<HikuCharacter mood="thinking" surprise={{ kind: 'split', n: 1 }} />);
    expect(fake.calls).toContain('surprise:split');
    expect(host).toHaveAttribute('data-surprise', 'split');
    act(() => vi.advanceTimersByTime(1_400));
    expect(host).not.toHaveAttribute('data-surprise');
    unmount();
    expect(fake.calls).toContain('stop');
  });

  it('a Rive file that fails keeps the shell of points around the CSS body', async () => {
    hikuCharacterRuntime.supported = () => true;
    const fake = fakeEngine();
    hikuCharacterRuntime.load = () => Promise.resolve(fake.module);
    const { container } = render(<HikuCharacter mood="idle" />);
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => fake.deps()!.onFail('riv_load'));
    const host = container.querySelector('[data-hiku-character]')!;
    expect(host).toHaveAttribute('data-look', 'points');
    expect(host).toHaveAttribute('data-fallback', 'riv_load');
  });

  it('nothing drawing within the time limit: the CSS character stays', async () => {
    hikuCharacterRuntime.supported = () => true;
    hikuCharacterRuntime.load = () => new Promise(() => {});
    const { container } = render(<HikuCharacter mood="idle" />);
    act(() => vi.advanceTimersByTime(13_000));
    expect(container.querySelector('[data-hiku-character]')).toHaveAttribute('data-fallback', 'load_timeout');
  });
});
