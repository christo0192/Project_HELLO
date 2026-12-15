/**
 * Hiku the character (M047 "alive", R70): the lazily loaded chunk that draws it. HikuCharacter.tsx
 * loads it with a dynamic import after the page has painted, so the page never waits for it; anything
 * that goes wrong in here ends in `onFail(reason)` and the CSS character stays. Nothing is logged.
 *
 * What it draws, at most 30 times a second (`HIKU_FRAME_MS`), in ONE loop:
 *   - the body: the Rive file "AI Glow" by alexrengised (CC BY 4.0, credited in THIRD_PARTY_NOTICES.md;
 *     the same file the Meet tile and Lexy's booking orb bundle), played with the low-level canvas-lite
 *     runtime (Canvas 2D, no WebGL); the page draws it through an SVG tone map onto HIKU's terracotta;
 *   - around it, in code: a shell of points that breathes, sorts into turning bands while Hiku thinks,
 *     ripples while the person types, sparks when something lands, blooms once after a confirmed
 *     action, throws confetti for a surprise, and goes grey and still for a problem;
 *   - on the home view only, a very light field of points behind everything that moves away from the
 *     pointer.
 * The eyes are the page's own (DOM), so they stay crisp and work without this chunk.
 *
 * Engineering rules, the same as the booking orb's (whose files this one does not import or change):
 * our own WASM and .riv only, Rive's CDN off, no threads; volume 0; every frame in try/catch; draws only
 * on screen, in a visible tab, with motion allowed and the person around (`hikuShouldRun`); reduced
 * motion draws one still frame; `stop()` cancels the frame, disconnects the observers and frees every
 * Rive object.
 */

import { RuntimeLoader } from '@rive-app/canvas-lite';
import riveWasmUrl from '@rive-app/canvas-lite/rive.wasm?url';
import riveFallbackWasmUrl from '@rive-app/canvas-lite/rive_fallback.wasm?url';
import glowRivUrl from '../../r1-meet-glow/assets/ai-glow.riv?url';
import { HIKU_FRAME_MS, hikuPointCount, hikuShouldRun, type HikuMood, type HikuSurprise } from '../../../lib/hiku/character';

export type HikuCharacterFailure = 'canvas_unsupported' | 'wasm_load' | 'riv_load' | 'riv_shape' | 'frame_error';

export interface HikuCharacterEngineDeps {
  host: HTMLElement;
  /** The shell of points, behind the body. */
  fx: HTMLCanvasElement;
  /** The Rive body. */
  rv: HTMLCanvasElement;
  /** The home view's field of points (optional). */
  field?: HTMLCanvasElement | null;
  mood: HikuMood;
  reducedMotion: boolean;
  onReady: () => void;
  onFail: (reason: HikuCharacterFailure) => void;
}

export interface HikuCharacterEngine {
  setMood: (mood: HikuMood) => void;
  setReducedMotion: (reduced: boolean) => void;
  surprise: (kind: HikuSurprise) => void;
  /** Activity on the page (wakes the loop); with a pointer position for the field. */
  wake: (pointer?: { x: number; y: number }) => void;
  stop: () => void;
}

const STATE_MACHINE = 'State Machine 1';
const GLOW_INPUT = 'Boolean 1';
const FX_MAX_DPR = 1.5;
const RIV_MAX_PX = 600;
const TILT_C = Math.cos(0.42);
const TILT_S = Math.sin(0.42);
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

type RiveCanvas = Awaited<ReturnType<typeof RuntimeLoader.awaitInstance>>;

class LoadError extends Error {
  readonly reason: HikuCharacterFailure;
  constructor(reason: HikuCharacterFailure) {
    super(reason);
    this.reason = reason;
  }
}

const ease = (current: number, target: number, dt: number, tau: number): number => current + (target - current) * (1 - Math.exp(-dt / tau));

function rgba(hex: string, alpha: number): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return 'rgba(0,0,0,0)';
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
}

async function wasmAvailable(): Promise<boolean> {
  try {
    new WebAssembly.Module(EMPTY_WASM);
    const response = await fetch(riveWasmUrl, { method: 'HEAD', credentials: 'same-origin', referrerPolicy: 'no-referrer' });
    return response.ok;
  } catch {
    return false;
  }
}

interface RiveBody {
  draw: (dt: number, glow: boolean) => void;
  cleanup: () => void;
}

async function loadRiveBody(canvas: HTMLCanvasElement): Promise<RiveBody> {
  if (!(await wasmAvailable())) throw new LoadError('wasm_load');
  RuntimeLoader.setWasmUrl(riveWasmUrl);
  RuntimeLoader.setWasmFallbackUrl(riveFallbackWasmUrl);
  RuntimeLoader.setWasmThreadsUrl(null);
  let rive: RiveCanvas;
  try {
    rive = await RuntimeLoader.awaitInstance();
  } catch {
    throw new LoadError('wasm_load');
  }
  let bytes: ArrayBuffer;
  try {
    const response = await fetch(glowRivUrl, { credentials: 'same-origin', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new Error('status');
    bytes = await response.arrayBuffer();
  } catch {
    throw new LoadError('riv_load');
  }
  const file = await rive.load(new Uint8Array(bytes), undefined, false).catch(() => null);
  if (!file) throw new LoadError('riv_load');
  const artboard = file.defaultArtboard();
  if (!artboard) throw new LoadError('riv_shape');
  artboard.volume = 0;
  const machine = artboard.stateMachineByName(STATE_MACHINE);
  if (!machine) throw new LoadError('riv_shape');
  const instance = new rive.StateMachineInstance(machine, artboard);
  let glowInput: { value: boolean | number | undefined } | null = null;
  for (let i = 0; i < instance.inputCount(); i += 1) {
    const input = instance.input(i);
    if (input.name === GLOW_INPUT) glowInput = input.asBool();
  }
  if (!glowInput) throw new LoadError('riv_shape');
  const renderer = rive.makeRenderer(canvas);
  const input = glowInput;
  let lastGlow: boolean | null = null;
  let freed = false;
  return {
    draw(dt, glow) {
      if (freed) return;
      if (glow !== lastGlow) {
        input.value = glow;
        lastGlow = glow;
      }
      instance.advanceAndApply(dt);
      renderer.clear();
      renderer.save();
      renderer.align(rive.Fit.contain, rive.Alignment.center, { minX: 0, minY: 0, maxX: canvas.width, maxY: canvas.height }, artboard.bounds);
      artboard.draw(renderer);
      renderer.restore();
      renderer.flush();
      rive.resolveAnimationFrame();
    },
    cleanup() {
      if (freed) return;
      freed = true;
      try {
        instance.delete();
        artboard.delete();
        renderer.delete();
        file.unref();
        rive.cleanup();
      } catch {
        // Freed already.
      }
    },
  };
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  colour: string;
  size: number;
}

/** Start drawing. Returns at once; the Rive file loads in the background. */
export function startHikuCharacter(deps: HikuCharacterEngineDeps): HikuCharacterEngine {
  const { host, fx, rv } = deps;
  const field = deps.field ?? null;
  const styles = getComputedStyle(host);
  // The page's own tokens (theme Option B); a token the page did not declare draws nothing.
  const token = (name: string) => styles.getPropertyValue(name).trim();
  const MARK = token('--voice-mark');
  const DEEP = token('--voice');
  const TINT = token('--accent-tint');
  const GREY = token('--control');
  const INK2 = token('--ink-2');

  let stopped = false;
  let reported = false;
  const report = (reason: HikuCharacterFailure): void => {
    if (reported || stopped) return;
    reported = true;
    deps.onFail(reason);
  };
  const g = fx.getContext('2d');
  const fg = field ? field.getContext('2d') : null;
  if (!g) {
    report('canvas_unsupported');
    return { setMood() {}, setReducedMotion() {}, surprise() {}, wake() {}, stop() {} };
  }

  let mood: HikuMood = deps.mood;
  let reduced = deps.reducedMotion;
  let W = 0;
  let H = 0;
  let R = 0;
  let cx = 0;
  let cy = 0;
  let scale = 1;
  let FW = 0;
  let FH = 0;
  let t = 0;
  let rot = 0;
  let spin = 0;
  let band = 0;
  let grey = mood === 'worried' ? 1 : 0;
  let energy = 1;
  let bloom = 0;
  let ripple = 0;
  let lastActive = performance.now();
  let pointer: { x: number; y: number } | null = null;
  const particles: Particle[] = [];

  // The shell: a Fibonacci sphere.
  let count = 0;
  let px = new Float32Array(0);
  let py = new Float32Array(0);
  let pz = new Float32Array(0);
  const lay = (n: number): void => {
    if (n === count) return;
    count = n;
    px = new Float32Array(n);
    py = new Float32Array(n);
    pz = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const y = 1 - (2 * (i + 0.5)) / n;
      const q = Math.sqrt(1 - y * y);
      const phase = i * 2.399963;
      px[i] = Math.cos(phase) * q;
      py[i] = y;
      pz[i] = Math.sin(phase) * q;
    }
  };

  // The field (home only): drifting points, a few per 10,000 square pixels.
  let fieldX = new Float32Array(0);
  let fieldY = new Float32Array(0);
  let fieldP = new Float32Array(0);

  let body: RiveBody | null = null;

  const layout = (): boolean => {
    const box = host.getBoundingClientRect();
    if (!box.width || !box.height) return false;
    W = box.width;
    H = box.height;
    R = Math.min(W, H) * 0.3;
    cx = W / 2;
    cy = H / 2;
    scale = Math.min(FX_MAX_DPR, Math.max(1, window.devicePixelRatio || 1));
    fx.width = Math.round(W * scale);
    fx.height = Math.round(H * scale);
    const rvPx = Math.min(RIV_MAX_PX, Math.round(Math.min(W, H) * scale));
    rv.width = rvPx;
    rv.height = rvPx;
    lay(hikuPointCount(Math.min(W, H)));
    if (field && fg) {
      const fb = field.getBoundingClientRect();
      FW = fb.width;
      FH = fb.height;
      field.width = Math.round(FW * scale);
      field.height = Math.round(FH * scale);
      const n = Math.min(140, Math.round((FW * FH) / 9_000));
      fieldX = new Float32Array(n);
      fieldY = new Float32Array(n);
      fieldP = new Float32Array(n);
      for (let i = 0; i < n; i += 1) {
        fieldX[i] = ((i * 0.6180339) % 1) * FW;
        fieldY[i] = ((i * 0.7548776) % 1) * FH;
        fieldP[i] = (i * 2.399963) % (Math.PI * 2);
      }
    }
    return true;
  };

  const burst = (n: number, speed: number, colours: string[], gravity: boolean): void => {
    for (let i = 0; i < n; i += 1) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.4;
      const v = speed * (0.6 + Math.random() * 0.6);
      particles.push({
        x: cx + Math.cos(a) * R * 0.9,
        y: cy + Math.sin(a) * R * 0.9,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v - (gravity ? speed * 0.6 : 0),
        life: 0,
        max: 0.9 + Math.random() * 0.5,
        colour: colours[i % colours.length],
        size: gravity ? 2.6 : 1.8,
      });
    }
    if (particles.length > 220) particles.splice(0, particles.length - 220);
  };

  const drawShell = (dt: number): void => {
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.clearRect(0, 0, W, H);
    const thinking = mood === 'thinking';
    const listening = mood === 'listening';
    const still = mood === 'worried' || mood === 'asleep';
    grey = ease(grey, mood === 'worried' ? 1 : 0, dt, 0.4);
    energy = ease(energy, still ? 0.35 : mood === 'found' || mood === 'success' ? 1.6 : 1, dt, 0.5);
    band = ease(band, thinking ? 1 : 0, dt, 0.5);
    ripple = ease(ripple, listening ? 1 : 0, dt, 0.25);
    bloom = Math.max(0, bloom - dt * 0.8);
    rot += dt * (0.25 + band * 0.9) * energy + spin * dt;
    spin = Math.max(0, spin - dt * 9);
    const breathe = still ? 1 : 1 + Math.sin(t * 1.6) * 0.025;
    const shellR = R * (1.55 + ripple * 0.08 * Math.sin(t * 9) + bloom * 0.35) * breathe;
    const cr = Math.cos(rot);
    const sr = Math.sin(rot);
    const colour = grey > 0.5 ? GREY : MARK;
    const hot = grey > 0.5 ? INK2 : DEEP;

    // The bloom: one soft ring of light.
    if (bloom > 0.01) {
      const gradient = g.createRadialGradient(cx, cy, R * 0.6, cx, cy, R * (1.4 + (1 - bloom) * 1.4));
      gradient.addColorStop(0, rgba(TINT, 0));
      gradient.addColorStop(0.5, rgba(MARK, 0.22 * bloom));
      gradient.addColorStop(1, rgba(MARK, 0));
      g.fillStyle = gradient;
      g.fillRect(0, 0, W, H);
    }

    for (let i = 0; i < count; i += 1) {
      let x = px[i];
      let y = py[i];
      let z = pz[i];
      // Thinking: each point slides toward the nearest of three bands.
      if (band > 0.01) {
        const target = Math.round(y * 1.5) / 1.5;
        y = y + (target - y) * band * 0.85;
        const q = Math.sqrt(Math.max(0, 1 - y * y));
        const len = Math.hypot(x, z) || 1;
        x = (x / len) * q;
        z = (z / len) * q;
      }
      const rx = x * cr - z * sr;
      const rz = x * sr + z * cr;
      const ty = y * TILT_C - rz * TILT_S;
      const tz = y * TILT_S + rz * TILT_C;
      const depth = (tz + 1) / 2;
      const sx = cx + rx * shellR;
      const sy = cy + ty * shellR;
      const alpha = (0.18 + depth * 0.55) * (1 - grey * 0.45);
      g.fillStyle = rgba(depth > 0.8 ? hot : colour, alpha);
      const s = 0.8 + depth * 1.6;
      g.fillRect(sx - s / 2, sy - s / 2, s, s);
    }

    for (let i = particles.length - 1; i >= 0; i -= 1) {
      const p = particles[i];
      p.life += dt;
      if (p.life >= p.max) {
        particles.splice(i, 1);
        continue;
      }
      p.vy += p.size > 2 ? 260 * dt : 0;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      g.fillStyle = rgba(p.colour, 1 - p.life / p.max);
      g.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
    }
  };

  const drawField = (dt: number): void => {
    if (!field || !fg) return;
    fg.setTransform(scale, 0, 0, scale, 0, 0);
    fg.clearRect(0, 0, FW, FH);
    const fieldBox = field.getBoundingClientRect();
    const p = pointer ? { x: pointer.x - fieldBox.left, y: pointer.y - fieldBox.top } : null;
    fg.fillStyle = rgba(MARK, 0.22);
    for (let i = 0; i < fieldX.length; i += 1) {
      fieldP[i] += dt * 0.4;
      let x = fieldX[i] + Math.sin(fieldP[i]) * 6;
      let y = fieldY[i] + Math.cos(fieldP[i] * 0.8) * 6;
      if (p) {
        const dx = x - p.x;
        const dy = y - p.y;
        const d = Math.hypot(dx, dy);
        if (d < 110 && d > 0.1) {
          const push = (1 - d / 110) * 22;
          x += (dx / d) * push;
          y += (dy / d) * push;
        }
      }
      fg.fillRect(x - 1, y - 1, 2, 2);
    }
  };

  // ── The loop ──
  let visible = true;
  let raf = 0;
  let last = 0;
  let accumulated = 0;
  const running = (): boolean =>
    hikuShouldRun({ visible, hidden: document.hidden, reducedMotion: reduced, idleMs: performance.now() - lastActive });

  const frame = (now: number): void => {
    raf = 0;
    if (stopped) return;
    try {
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 30;
      accumulated += now - last;
      if (last && accumulated < HIKU_FRAME_MS - 1) {
        if (running()) raf = requestAnimationFrame(frame);
        return;
      }
      accumulated = 0;
      last = now;
      t += dt;
      drawShell(dt);
      drawField(dt);
      body?.draw(dt, mood !== 'asleep' && mood !== 'worried');
    } catch {
      report('frame_error');
      stop();
      return;
    }
    if (running()) raf = requestAnimationFrame(frame);
  };
  const kick = (): void => {
    if (stopped || raf) return;
    if (running()) {
      last = 0;
      raf = requestAnimationFrame(frame);
    } else {
      // A still frame: reduced motion, asleep, or just coming back.
      try {
        drawShell(0);
        drawField(0);
        body?.draw(0, mood !== 'asleep' && mood !== 'worried');
      } catch {
        report('frame_error');
      }
    }
  };

  const io = new IntersectionObserver((entries) => {
    visible = entries.some((e) => e.isIntersecting);
    kick();
  });
  io.observe(host);
  const ro = new ResizeObserver(() => {
    if (layout()) kick();
  });
  ro.observe(host);
  if (field) ro.observe(field);
  const onVisibility = (): void => kick();
  document.addEventListener('visibilitychange', onVisibility);

  if (!layout()) {
    // Measured again by the ResizeObserver once the box has a size.
  }
  kick();

  void loadRiveBody(rv)
    .then((loaded) => {
      if (stopped) {
        loaded.cleanup();
        return;
      }
      body = loaded;
      deps.onReady();
      kick();
    })
    .catch((error: unknown) => {
      report(error instanceof LoadError ? error.reason : 'wasm_load');
    });

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    io.disconnect();
    ro.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    body?.cleanup();
    body = null;
    particles.length = 0;
  }

  return {
    setMood(next) {
      if (next === mood) return;
      const before = mood;
      mood = next;
      if (next === 'found' && before !== 'found') burst(18, 120, [MARK, DEEP], false);
      if (next === 'success' && before !== 'success') bloom = 1;
      lastActive = performance.now();
      kick();
    },
    setReducedMotion(next) {
      reduced = next;
      kick();
    },
    surprise(kind) {
      lastActive = performance.now();
      if (kind === 'spin') spin = 14;
      if (kind === 'confetti') burst(46, 220, [MARK, DEEP, TINT, INK2], true);
      if (kind === 'wink' || kind === 'hop') burst(10, 90, [MARK], false);
      kick();
    },
    wake(p) {
      lastActive = performance.now();
      if (p) pointer = p;
      kick();
    },
    stop,
  };
}
