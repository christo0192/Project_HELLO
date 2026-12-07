/**
 * How the booking pages reach Lexy's orb engine (r1-book-orb-engine.ts): a dynamic import, so the
 * engine, the Rive runtime and its WASM are their own lazy chunk that the form never waits for.
 * An object, so a test can replace either step (a browser without the APIs the orb needs, a chunk
 * that never resolves or fails to load).
 */
export const r1BookOrbRuntime = {
  /**
   * The browser has what the animated orb needs. Without any of these (old browsers, and jsdom in
   * the unit tests) the page keeps the plain glowing core and never fetches the chunk.
   */
  supported(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      typeof window.requestAnimationFrame === 'function' &&
      typeof IntersectionObserver === 'function' &&
      typeof ResizeObserver === 'function' &&
      typeof WebAssembly === 'object'
    );
  },
  load(): Promise<typeof import('./r1-book-orb-engine')> {
    return import('./r1-book-orb-engine');
  },
};
