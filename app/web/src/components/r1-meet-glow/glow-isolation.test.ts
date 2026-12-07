/**
 * Structural guards for the Meet glow tile: nothing from a third-party host at runtime, no WebGL,
 * the voice bridge untouched, one bounded log line, text only. These read the source (and the
 * vendored Rive runtime) directly, so a later edit or a Rive upgrade that breaks a rule fails here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB = process.cwd();
const read = (rel: string): string => readFileSync(resolve(WEB, rel), 'utf8').replace(/\r\n/g, '\n');
const code = (rel: string): string =>
  read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const GLOW_DIR = 'src/components/r1-meet-glow';
const GLOW_SOURCES = readdirSync(resolve(WEB, GLOW_DIR))
  .filter((name) => /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name))
  .map((name) => `${GLOW_DIR}/${name}`);

/** Every file the glow tile is made of, ours. */
const TILE_FILES = [
  ...GLOW_SOURCES,
  'src/styles/r1-meet-glow.css',
  'src/lib/r1/r1-meet-voice.ts',
  'src/lib/r1/r1-meet-caption.ts',
  'src/lib/r1/r1-meet-levels.ts',
  'src/lib/r1/r1-meet-feed.ts',
  'src/lib/r1/r1-meet-room.ts',
  'src/lib/r1/r1-meet-tile-report.ts',
  'src/lib/r1/r1-meet-audio-health.ts',
  'src/pages/R1MeetBridgePage.tsx',
];

const ENGINE = `${GLOW_DIR}/glow-engine.ts`;
const RIVE_JS = 'node_modules/@rive-app/canvas-lite/rive.js';

describe('nothing is fetched from a third-party host', () => {
  it('finds the files it guards', () => {
    expect(GLOW_SOURCES).toEqual(
      expect.arrayContaining([`${GLOW_DIR}/R1MeetGlowTile.tsx`, ENGINE, `${GLOW_DIR}/glow-governor.ts`]),
    );
  });

  it.each(TILE_FILES)('%s has no URL and no third-party host', (rel) => {
    const source = rel.endsWith('.css') ? read(rel).replace(/\/\*[\s\S]*?\*\//g, '') : code(rel);
    expect(source).not.toMatch(/\b(?:https?|wss?):\/\//i);
    expect(source).not.toMatch(/(?:^|[^:])\/\/[a-z0-9-]+\.[a-z]{2,}/i);
    expect(source).not.toMatch(/unpkg|jsdelivr|public\.rive\.app|rive\.app\/|googleapis|gstatic|cdnjs/i);
    expect(source).not.toMatch(/@import\s+url\(/i);
    expect(source).not.toMatch(/createElement\(\s*['"](?:script|link|iframe)/);
  });

  it('the bundled font is loaded from relative files only', () => {
    const css = read('node_modules/@fontsource-variable/figtree/wght.css');
    const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((match) => match[1]);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toMatch(/^\.\/files\/[\w.-]+\.woff2$/);
    expect(read(`${GLOW_DIR}/R1MeetGlowTile.tsx`)).toContain("import '@fontsource-variable/figtree/wght.css';");
  });

  it("the Rive runtime's only fetch targets are the three loader defaults the engine overrides", () => {
    // Every external URL in the vendored runtime. Documentation links are inert strings; the three
    // loader defaults are the only hosts it would fetch from, and the engine replaces each one.
    const found = new Set([...read(RIVE_JS).matchAll(/https?:\/\/[a-zA-Z0-9./_@-]*/g)].map((match) => match[0]));
    const documentation = [
      /^https:\/\/rive\.app(?:\/docs\/[\w/-]+)?$/,
      /^https:\/\/github\.com\/(?:braintree|rive-app)\//,
      /^https:\/\/stackoverflow\.com\//,
      /^https:\/\/developer\.mozilla\.org\//,
    ];
    const fetchable = [...found].filter((url) => !documentation.some((pattern) => pattern.test(url)));
    expect(fetchable.sort()).toEqual(['https://cdn.jsdelivr.net/npm/', 'https://unpkg.com/']);
    const engine = code(ENGINE);
    expect(engine).toMatch(/RuntimeLoader\.setWasmUrl\(riveWasmUrl\)/);
    expect(engine).toMatch(/RuntimeLoader\.setWasmFallbackUrl\(riveFallbackWasmUrl\)/);
    expect(engine).toMatch(/RuntimeLoader\.setWasmThreadsUrl\(null\)/);
    expect(engine).toMatch(/from '@rive-app\/canvas-lite\/rive\.wasm\?url'/);
    expect(engine).toMatch(/from '@rive-app\/canvas-lite\/rive_fallback\.wasm\?url'/);
    expect(engine).toMatch(/from '\.\/assets\/ai-glow\.riv\?url'/);
    // Rive's asset CDN (public.rive.app/cdn) is off: the file loads with no asset loader and `false`.
    expect(engine).toMatch(/rive\.load\(new Uint8Array\(bytes\), undefined, false\)/);
    // The URLs are set before the runtime is asked for.
    expect(engine.indexOf('RuntimeLoader.setWasmFallbackUrl(')).toBeLessThan(engine.indexOf('RuntimeLoader.awaitInstance()'));
  });
});

describe('no WebGL anywhere', () => {
  it('uses the Canvas2D lite runtime, pinned exactly, and never asks for a WebGL context', () => {
    const pkg = JSON.parse(read('package.json')) as { dependencies: Record<string, string> };
    expect(pkg.dependencies['@rive-app/canvas-lite']).toBe('2.57.1');
    expect(Object.keys(pkg.dependencies).filter((name) => name.startsWith('@rive-app/'))).toEqual(['@rive-app/canvas-lite']);
    for (const rel of TILE_FILES) {
      const source = code(rel);
      expect(source, rel).not.toMatch(/webgl|getContext\(\s*['"](?:webgl|experimental-webgl|webgpu)/i);
      expect(source, rel).not.toMatch(/from '@rive-app\/(?!canvas-lite)/);
    }
  });
});

describe('the voice bridge is untouched', () => {
  it('loads the engine only lazily: the page and the tile never import it statically', () => {
    for (const rel of [...TILE_FILES.filter((rel) => rel !== ENGINE)]) {
      const source = code(rel);
      expect(source, rel).not.toMatch(/^import (?!type\b)[^;]*from '\.\/glow-engine'/m);
      expect(source, rel).not.toMatch(/^import (?!type\b)[^;]*from '[^']*r1-meet-glow\/glow-engine'/m);
    }
    expect(code(`${GLOW_DIR}/R1MeetGlowTile.tsx`)).toContain("import('./glow-engine')");
  });

  it('never hands the <audio> element to Web Audio and never connects to the speakers', () => {
    for (const rel of TILE_FILES) {
      const source = code(rel);
      expect(source, rel).not.toMatch(/createMediaElementSource|\.destination\b(?!\s*:)/);
      expect(source, rel).not.toMatch(/\.(?:stop|clone)\(\)\s*;?\s*\/\/\s*agent/);
    }
    const levels = code('src/lib/r1/r1-meet-levels.ts');
    expect([...levels.matchAll(/\.connect\(/g)]).toHaveLength(1);
    expect(levels).toContain('source.connect(analyser)');
    const engine = code(ENGINE);
    expect(engine).not.toMatch(/\.connect\(/);
    expect(engine).toContain("sinkId: { type: 'none' }");
    expect(engine).toContain('artboard.volume = 0');
  });

  it('keeps the hidden <audio> element outside both tiles, so a fallback never re-creates it', () => {
    const page = code('src/pages/R1MeetBridgePage.tsx');
    const audioAt = page.indexOf('<audio ref={audioElementRef}');
    const shellAt = page.lastIndexOf('</R1Shell>');
    const boundaryAt = page.lastIndexOf('</R1MeetGlowBoundary>');
    expect(audioAt).toBeGreaterThan(shellAt);
    expect(audioAt).toBeGreaterThan(boundaryAt);
    expect(page.match(/<audio\b/g)).toHaveLength(1);
  });

  it('the room reports to the tile through a guard that never throws into livekit-client', () => {
    const room = code('src/lib/r1/r1-meet-room.ts');
    for (const handler of ['onAgentState', 'onAgentAudioTrack', 'onReportedLevels', 'onAgentTranscript', 'onAgentAudioStats']) {
      for (const call of room.matchAll(new RegExp(`handlers\\.${handler}\\?\\.\\(`, 'g'))) {
        const before = room.slice(Math.max(0, (call.index ?? 0) - 20), call.index);
        expect(before, handler).toMatch(/feed\(\(\) => $/);
      }
    }
  });

  it('the audio numbers only READ her receiver statistics: no Web Audio, no media element, no track control', () => {
    const room = code('src/lib/r1/r1-meet-room.ts');
    expect(room).toContain('feed(() => handlers.onAgentAudioStats?.(statsSource(track)));');
    expect(room).toContain('feed(() => handlers.onAgentAudioStats?.(null));');
    const audio = code('src/lib/r1/r1-meet-audio-health.ts');
    expect(audio).toContain('PerformanceObserver');
    expect(audio).not.toMatch(
      /AudioContext|createMediaStream|MediaStream\(|getUserMedia|\.attach\(|\.detach\(|\.mute\(|\.unmute\(|setVolume|\.volume|\.muted|srcObject|\.play\(|\.pause\(|\.stop\(\)|\.enabled|setPlayoutDelay|playoutDelayHint/,
    );
    // The page hands the sampler the room's read, and nothing of the audio element.
    const page = code('src/pages/R1MeetBridgePage.tsx');
    expect(page).toContain('onAgentAudioStats: (source) => audioSampler.setSource(source),');
    expect(page).not.toMatch(/audioSampler\.[a-zA-Z]+\([^)]*audioElementRef/);
  });
});

describe('one bounded log line, text only, nothing stored', () => {
  it('writes to the console in exactly one place, with the fixed prefix and a closed label', () => {
    const calls = TILE_FILES.flatMap((rel) =>
      [...code(rel).matchAll(/console\.(\w+)/g)].map((match) => `${rel}:${match[1]}`),
    );
    expect(calls).toEqual([]);
    const fallback = code(`${GLOW_DIR}/glow-fallback.ts`);
    expect(fallback).toContain("sink.warn(`${R1_GLOW_FALLBACK_LOG} ${label}`)");
    expect(fallback).toMatch(/sink: Pick<Console, 'warn'> = console/);
  });

  it('renders caption text with textContent only, and stores or sends nothing', () => {
    for (const rel of TILE_FILES) {
      const source = code(rel);
      expect(source, rel).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|document\.write/);
      expect(source, rel).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|XMLHttpRequest|WebSocket\(/);
    }
    // The only network read in the tile is its own .riv, from the bundle.
    const fetches = TILE_FILES.flatMap((rel) => [...code(rel).matchAll(/\bfetch\(([^,)]*)/g)].map((match) => match[1]));
    expect(fetches).toEqual(['glowRivUrl']);
  });

  it('imports its stylesheet from the glow tile only', () => {
    const importers = [] as string[];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(resolve(WEB, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (/\.(ts|tsx|css)$/.test(entry.name) && /(?:import|@import)\s*\(?\s*['"][^'"]*r1-meet-glow\.css['"]/.test(read(rel))) importers.push(rel);
      }
    };
    walk('src');
    expect(importers.filter((rel) => !/\.test\.tsx?$/.test(rel))).toEqual([`${GLOW_DIR}/R1MeetGlowTile.tsx`]);
  });
});

describe('a starved box drops the costly CSS', () => {
  it('with data-caption="plain" (governor levels 3 and 4) the caption words fade without blur', () => {
    const css = read('src/styles/r1-meet-glow.css');
    expect(css).toContain('.r1-glow[data-caption="plain"] .r1-glow__w { filter: none;');
    expect(css).toContain('.r1-glow[data-caption="plain"] .r1-glow__line.is-out { filter: none;');
    // Never keyed on the level itself: a change of level must not change a word mid-transition.
    expect(css).not.toMatch(/\[data-quality=/);
  });
});
