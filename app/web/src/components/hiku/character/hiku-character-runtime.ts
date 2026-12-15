/**
 * How the page reaches Hiku's character engine (hiku-character-engine.ts): a dynamic import, so the
 * engine, the Rive runtime and its WASM are a lazy chunk the page never waits for. An object, so a test
 * can replace either step (a browser without the APIs, a chunk that fails or never arrives).
 */
export const hikuCharacterRuntime = {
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
  load(): Promise<typeof import('./hiku-character-engine')> {
    return import('./hiku-character-engine');
  },
};
