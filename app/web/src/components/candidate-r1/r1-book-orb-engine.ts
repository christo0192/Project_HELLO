/**
 * Lexy's orb on the booking pages: the lazily loaded chunk that draws it. R1BookOrb.tsx loads it
 * with a dynamic import after the page has rendered, so the form never waits for it; anything that
 * goes wrong in here ends in `onFail(label)`, and the plain glowing core (CSS, drawn by the page)
 * stays in its place. Nothing is logged and nothing is shown.
 *
 * What it draws, at most 30 times a second (`R1_BOOK_ORB_FRAME_MS`):
 *   - the orb itself: the Rive file "AI Glow" by alexrengised (CC BY 4.0, credited in
 *     THIRD_PARTY_NOTICES.md and next to the asset), the same file the Meet camera tile bundles,
 *     played with the low-level canvas-lite runtime (Canvas 2D, no WebGL) and its state machine
 *     `State Machine 1`, input `Boolean 1` (glow on);
 *   - behind it, in code: the shell of points (the approved tile's technique), the ripple while the
 *     person types, the bloom when a time is picked, the turning bands while a booking is sent, the
 *     calm settle when it is booked, and grey points while a problem shows.
 *
 * Isolation rules (the same as the Meet tile's engine, which this file does not touch or import):
 *   - Everything Rive needs comes from our bundle: the WASM and its fallback build are Vite asset
 *     URLs set before the runtime is asked for, the threaded build is off, and the .riv loads with
 *     Rive's asset CDN OFF. Nothing is fetched from a third-party host.
 *   - The artboard's volume is 0.
 *   - Every frame runs inside try/catch; an exception stops the loop and reports `frame_error`.
 *   - It animates only while the orb is on screen, the tab is visible, motion is allowed and the
 *     person is not long idle (`r1BookOrbShouldRun`); with motion reduced it draws still frames.
 *   - `stop()` cancels the frame, disconnects the observers and frees every Rive object.
 */

import { RuntimeLoader } from '@rive-app/canvas-lite';
import riveWasmUrl from '@rive-app/canvas-lite/rive.wasm?url';
import riveFallbackWasmUrl from '@rive-app/canvas-lite/rive_fallback.wasm?url';
import glowRivUrl from '../r1-meet-glow/assets/ai-glow.riv?url';
import {
  R1_BOOK_ORB_FRAME_MS,
  r1BookOrbPointPalette,
  r1BookOrbPoints,
  r1BookOrbRadius,
  r1BookOrbShouldRun,
  type R1BookOrbFailure,
  type R1BookOrbMode,
} from '../../lib/r1/r1-book-orb';

export interface R1BookOrbEngineDeps {
  /** The orb's box: measured for the canvases, watched for being on screen. */
  host: HTMLElement;
  /** The shell of points, behind the orb. */
  fx: HTMLCanvasElement;
  /** The Rive orb. */
  rv: HTMLCanvasElement;
  mode: R1BookOrbMode;
  reducedMotion: boolean;
  /** Rive is drawing: the page swaps the plain core for it. */
  onReady: () => void;
  /** The orb cannot be drawn (or stopped drawing): the plain core stays. Called at most once. */
  onFail: (reason: R1BookOrbFailure) => void;
}

export interface R1BookOrbEngine {
  setMode: (mode: R1BookOrbMode) => void;
  setReducedMotion: (reduced: boolean) => void;
  /** The person typed in a field: the shell draws in and ripples. */
  typing: () => void;
  /** A time was picked: the orb blooms and throws its points outward. */
  pulse: (strength?: number) => void;
  /** Any activity on the page: an idle orb starts again. */
  wake: () => void;
  stop: () => void;
}

const STATE_MACHINE = 'State Machine 1';
const GLOW_INPUT = 'Boolean 1';
/** In the Rive file's 640 px drawing the orb has radius 104 and its centre sits at (327, 334). */
const RIV_SIZE = 640;
const RIV_R = 104;
const RIV_DX = 7;
const RIV_DY = 14;
/** Backing-store caps: the orb is a soft glow, a larger buffer only costs time. */
const RIV_MAX_PX = 720;
const FX_MAX_DPR = 1.5;
const CAM = 3.4;
const TILT_C = Math.cos(0.38);
const TILT_S = Math.sin(0.38);

type RiveCanvas = Awaited<ReturnType<typeof RuntimeLoader.awaitInstance>>;

class OrbLoadError extends Error {
  readonly reason: R1BookOrbFailure;
  constructor(reason: R1BookOrbFailure) {
    super(reason);
    this.reason = reason;
  }
}

const ease = (current: number, target: number, dt: number, tau: number): number =>
  current + (target - current) * (1 - Math.exp(-dt / tau));
const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

function rgba(hex: string, alpha: number): string {
  // A token the page did not declare draws nothing rather than an invalid colour.
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return `rgba(0,0,0,0)`;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/* ------------------------------------------------------------------------------------------ rive */

interface RiveOrb {
  /** Advance by `dt` seconds and draw; `glow` is the state machine's "glow on" input. */
  draw: (dt: number, glow: boolean) => void;
  cleanup: () => void;
}

/** The smallest valid WebAssembly module: the magic number and version 1. */
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

/**
 * Before the runtime is asked for: can this page compile WebAssembly at all (a policy may forbid
 * it), and is our WASM file there? The runtime itself reports a missing or refused file with
 * several console errors and an uncaught abort; asking first keeps a failure silent.
 */
async function wasmAvailable(): Promise<boolean> {
  try {
    new WebAssembly.Module(EMPTY_WASM);
    const response = await fetch(riveWasmUrl, {
      method: 'HEAD',
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Load the runtime and the file from our own bundle, and find the state machine and its input. */
export async function loadR1BookRiveOrb(canvas: HTMLCanvasElement): Promise<RiveOrb> {
  if (!(await wasmAvailable())) throw new OrbLoadError('wasm_load');
  // Our bundle only: the WASM, its fallback build, never the threaded build, never a CDN.
  RuntimeLoader.setWasmUrl(riveWasmUrl);
  RuntimeLoader.setWasmFallbackUrl(riveFallbackWasmUrl);
  RuntimeLoader.setWasmThreadsUrl(null);
  let rive: RiveCanvas;
  try {
    rive = await RuntimeLoader.awaitInstance();
  } catch {
    throw new OrbLoadError('wasm_load');
  }
  let bytes: ArrayBuffer;
  try {
    const response = await fetch(glowRivUrl, { credentials: 'same-origin', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new Error('status');
    bytes = await response.arrayBuffer();
  } catch {
    throw new OrbLoadError('riv_load');
  }
  // No asset loader, and Rive's asset CDN OFF: the file draws only what it carries.
  const file = await rive.load(new Uint8Array(bytes), undefined, false).catch(() => null);
  if (!file) throw new OrbLoadError('riv_load');
  const artboard = file.defaultArtboard();
  if (!artboard) throw new OrbLoadError('riv_shape');
  artboard.volume = 0;
  const machine = artboard.stateMachineByName(STATE_MACHINE);
  if (!machine) throw new OrbLoadError('riv_shape');
  const instance = new rive.StateMachineInstance(machine, artboard);
  let glowInput: { value: boolean | number | undefined } | null = null;
  for (let i = 0; i < instance.inputCount(); i += 1) {
    const input = instance.input(i);
    if (input.name === GLOW_INPUT) glowInput = input.asBool();
  }
  if (!glowInput) throw new OrbLoadError('riv_shape');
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
      renderer.align(
        rive.Fit.contain,
        rive.Alignment.center,
        { minX: 0, minY: 0, maxX: canvas.width, maxY: canvas.height },
        artboard.bounds,
      );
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
        // Freed already, or the runtime is gone: nothing more to release.
      }
    },
  };
}

/* -------------------------------------------------------------------------------------- engine */

/** Start drawing. Returns at once; the Rive file loads in the background. */
export function startR1BookOrb(deps: R1BookOrbEngineDeps): R1BookOrbEngine {
  const { host, fx, rv } = deps;
  /**
   * The points' colours on the light booking page (theme Option B, 2026-12-13; they were the Meet
   * tile's cyan), read once from the page's own tokens (`R1_BOOK_ORB_POINT_TOKENS`).
   */
  const styles = getComputedStyle(host);
  const PALETTE = r1BookOrbPointPalette((token) => styles.getPropertyValue(token));
  /** The loop is over for good: a fatal failure (the canvas, a throwing frame). */
  let failed = false;
  let stopped = false;
  let reported = false;
  /** Tell the page once; a missing Rive file alone leaves the points turning around the core. */
  const report = (reason: R1BookOrbFailure): void => {
    if (reported || stopped) return;
    reported = true;
    deps.onFail(reason);
  };

  const g = fx.getContext('2d');
  const bloomCanvas = document.createElement('canvas');
  const b = bloomCanvas.getContext('2d');
  if (!g || !b) {
    failed = true;
    report('canvas_unsupported');
    return { setMode() {}, setReducedMotion() {}, typing() {}, pulse() {}, wake() {}, stop() {} };
  }

  const sprites = new Map<string, HTMLCanvasElement>();
  /** A soft round sprite, drawn many times with additive blending (far cheaper than blurring). */
  const sprite = (colour: string, kind: 'disc' | 'soft'): HTMLCanvasElement => {
    const key = colour + kind;
    const cached = sprites.get(key);
    if (cached) return cached;
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 64;
    const x = c.getContext('2d');
    if (x) {
      const gradient = x.createRadialGradient(32, 32, 0, 32, 32, 32);
      if (kind === 'disc') {
        gradient.addColorStop(0, rgba(colour, 1));
        gradient.addColorStop(0.62, rgba(colour, 1));
        gradient.addColorStop(0.86, rgba(colour, 0.45));
        gradient.addColorStop(1, rgba(colour, 0));
      } else {
        gradient.addColorStop(0, rgba(colour, 0.9));
        gradient.addColorStop(0.5, rgba(colour, 0.3));
        gradient.addColorStop(1, rgba(colour, 0));
      }
      x.fillStyle = gradient;
      x.fillRect(0, 0, 64, 64);
    }
    sprites.set(key, c);
    return c;
  };

  let mode: R1BookOrbMode = deps.mode;
  let reduced = deps.reducedMotion;
  let W = 0;
  let H = 0;
  let R = 0;
  let cx = 0;
  let cy = 0;
  let fxScale = 1;
  let t = 0;
  let rot = 0;
  let grow = 0.4;
  let wL = 0;
  let wT = 0;
  let lv = 0;
  let cand = 0;
  let typeUntil = -1;
  let calm = 0;
  let dim = mode === 'dim' ? 1 : 0;

  // A Fibonacci sphere: evenly spread points.
  let count = 0;
  let px = new Float32Array(0);
  let py = new Float32Array(0);
  let pz = new Float32Array(0);
  let sx = new Float32Array(0);
  let sy = new Float32Array(0);
  let sz = new Float32Array(0);
  let sh = new Float32Array(0);
  const lay = (n: number): void => {
    if (n === count) return;
    count = n;
    px = new Float32Array(n);
    py = new Float32Array(n);
    pz = new Float32Array(n);
    sx = new Float32Array(n);
    sy = new Float32Array(n);
    sz = new Float32Array(n);
    sh = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const y = 1 - (2 * (i + 0.5)) / n;
      const q = Math.sqrt(1 - y * y);
      const phase = i * 2.399963;
      px[i] = Math.cos(phase) * q;
      py[i] = y;
      pz[i] = Math.sin(phase) * q;
    }
  };

  let orb: RiveOrb | null = null;

  const layout = (): boolean => {
    const box = host.getBoundingClientRect();
    if (!box.width || !box.height) return false;
    W = box.width;
    H = box.height;
    R = r1BookOrbRadius(W, H);
    cx = W / 2;
    cy = H / 2;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    fxScale = Math.min(FX_MAX_DPR, dpr);
    fx.width = Math.max(1, Math.round(W * fxScale));
    fx.height = Math.max(1, Math.round(H * fxScale));
    fx.style.width = `${W}px`;
    fx.style.height = `${H}px`;
    bloomCanvas.width = Math.max(1, Math.round(fx.width / 4));
    bloomCanvas.height = Math.max(1, Math.round(fx.height / 4));
    // The Rive canvas: sized so its orb has radius R and sits on the box's centre.
    const size = (R * RIV_SIZE) / RIV_R;
    const dx = (RIV_DX * size) / RIV_SIZE;
    const dy = (RIV_DY * size) / RIV_SIZE;
    const backing = Math.max(1, Math.min(RIV_MAX_PX, Math.round(size * dpr)));
    if (rv.width !== backing) {
      rv.width = backing;
      rv.height = backing;
    }
    rv.style.width = `${size}px`;
    rv.style.height = `${size}px`;
    rv.style.left = `${cx - size / 2 - dx}px`;
    rv.style.top = `${cy - size / 2 - dy}px`;
    rv.style.transformOrigin = `${size / 2 + dx}px ${size / 2 + dy}px`;
    lay(r1BookOrbPoints(R));
    return true;
  };

  const glowOn = (): boolean => mode === 'idle' || mode === 'think' || mode === 'confirmed';

  /** One frame of `dt` seconds: the points, then the Rive orb over them. */
  const frame = (dt: number): void => {
    t += dt;
    const typing = t < typeUntil;
    grow = ease(grow, mode === 'loading' ? 0.62 : mode === 'dim' ? 0.88 : 1, dt, 0.35);
    wL = ease(wL, typing ? 1 : 0, dt, 0.18);
    wT = ease(wT, mode === 'think' ? 1 : 0, dt, 0.25);
    calm = ease(calm, mode === 'confirmed' ? 1 : 0, dt, 0.8);
    dim = ease(dim, mode === 'dim' ? 1 : 0, dt, 0.25);
    lv = ease(lv, 0, dt, 0.42);
    cand = ease(cand, 0, dt, 0.28);
    const motion = reduced ? 0 : 1;
    const breathe =
      grow * (1 + motion * 0.025 * Math.sin(t * 1.7) * (1 - 0.6 * calm) + 0.12 * lv - 0.05 * wL + 0.05 * wL * cand);
    rv.style.transform = `scale(${breathe.toFixed(4)})`;
    rot += motion * dt * (0.28 + 0.9 * wT + 0.5 * lv) * (1 - 0.55 * calm);
    const rr = R * breathe;

    g.setTransform(fxScale, 0, 0, fxScale, 0, 0);
    g.clearRect(0, 0, W, H);
    g.globalCompositeOperation = 'lighter';
    const k = Math.max(0.42, R / 104);
    const grey = dim > 0.5;
    if (lv > 0.01 && !grey) {
      g.globalAlpha = 0.4 * lv;
      const hz = rr * 2.5;
      g.drawImage(sprite(PALETTE.haze, 'soft'), cx - hz, cy - hz, hz * 2, hz * 2);
    }
    const cr = Math.cos(rot);
    const sr = Math.sin(rot);
    const shell = rr * (1.4 - 0.08 * calm);
    const tt = motion ? t * 0.9 : 1.3;
    for (let i = 0; i < count; i += 1) {
      let x = px[i];
      let y = py[i];
      let z = pz[i];
      if (wT > 0.01) {
        // Booking: the points sort into turning bands.
        const y2 = y + (Math.round(y * 5) / 5 - y) * wT;
        const q = Math.sqrt(Math.max(0, 1 - y2 * y2)) / Math.sqrt(Math.max(1e-6, 1 - y * y));
        x *= q;
        z *= q;
        y = y2;
      }
      const n = Math.sin(x * 5.3 + tt * 2.6) * Math.sin(y * 4.7 - tt * 2.1) * Math.sin(z * 5.1 + tt * 2.4);
      // A picked time: points leap outward where the bloom pushes them.
      const heat = Math.min(1.5, lv * Math.pow(Math.max(0, n), 1.2) * 3.2);
      // Typing: the shell draws in and ripples.
      const d = 1 + 0.32 * heat + 0.05 * lv + wL * (-0.07 + 0.1 * cand * Math.sin(y * 9 - t * 7));
      x *= d;
      y *= d;
      z *= d;
      const x1 = x * cr + z * sr;
      const z1 = -x * sr + z * cr;
      const y1 = y * TILT_C - z1 * TILT_S;
      const z2 = y * TILT_S + z1 * TILT_C;
      const p = CAM / (CAM - z2);
      sx[i] = cx + x1 * shell * p;
      sy[i] = cy + y1 * shell * p;
      sz[i] = z2;
      sh[i] = heat;
    }
    const dot = sprite(grey ? PALETTE.grey : PALETTE.pt, 'disc');
    const hotDot = sprite(grey ? PALETTE.greyHot : PALETTE.hot, 'disc');
    for (let i = 0; i < count; i += 1) {
      const depth = clamp01((sz[i] + 1.3) / 2.6);
      const hot = sh[i] > 0.12;
      const size = k * (hot ? 4 + 4 * Math.min(1, sh[i]) + 3 * depth : 2.6 + 3.6 * depth);
      g.globalAlpha =
        (hot ? 0.6 + 0.35 * depth : (0.22 + 0.5 * depth) * (0.65 + 0.35 * (wT + wL * 0.6 + lv))) *
        (1 - 0.25 * calm) *
        (grey ? 0.55 : 1);
      g.drawImage(hot ? hotDot : dot, sx[i] - size / 2, sy[i] - size / 2, size, size);
    }
    if (R > 40) {
      // A soft, enlarged copy of everything above, so the points glow like the orb does.
      b.clearRect(0, 0, bloomCanvas.width, bloomCanvas.height);
      b.drawImage(fx, 0, 0, bloomCanvas.width, bloomCanvas.height);
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = 0.6;
      g.drawImage(bloomCanvas, 0, 0, fx.width, fx.height);
    }
    g.globalCompositeOperation = 'source-over';
    g.globalAlpha = 1;
    if (orb) orb.draw(motion ? dt : 0, glowOn());
  };

  /** A still frame (reduced motion, or the first paint): the orb settled into its mode. */
  const still = (): void => {
    try {
      if (!W && !layout()) return;
      for (let i = 0; i < 8; i += 1) frame(0.25);
      // Let the Rive state machine reach its resting look for this mode.
      if (orb) for (let i = 0; i < 6; i += 1) orb.draw(0.25, glowOn());
    } catch {
      halt('frame_error');
    }
  };

  // ── The loop: rAF, capped at 30 fps, only while it may run ───────────────────────────────
  let raf = 0;
  let last = 0;
  let acc = 0;
  let visible = true;
  let lastActivity = performance.now();
  const mayRun = (): boolean =>
    r1BookOrbShouldRun({
      visible,
      hidden: document.hidden,
      reducedMotion: reduced,
      idleMs: performance.now() - lastActivity,
    });

  const tick = (now: number): void => {
    raf = 0;
    if (stopped || failed) return;
    if (!mayRun()) return;
    raf = requestAnimationFrame(tick);
    let dt = (now - last) / 1000;
    last = now;
    if (!(dt > 0)) dt = 1 / 30;
    acc += Math.min(0.1, dt);
    if (acc * 1000 + 0.5 < R1_BOOK_ORB_FRAME_MS) return;
    try {
      if (!W && !layout()) return;
      frame(Math.min(0.1, acc));
    } catch {
      halt('frame_error');
    }
    acc = 0;
  };

  const kick = (): void => {
    if (stopped || failed || raf) return;
    if (!mayRun()) return;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  };

  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) visible = entry.isIntersecting;
    kick();
  });
  io.observe(host);
  const ro = new ResizeObserver(() => {
    if (stopped || failed) return;
    if (layout() && reduced) still();
  });
  ro.observe(host);
  const onVisibility = (): void => kick();
  document.addEventListener('visibilitychange', onVisibility);

  function teardown(): void {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    io.disconnect();
    ro.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    orb?.cleanup();
    orb = null;
  }

  function halt(reason: R1BookOrbFailure): void {
    failed = true;
    teardown();
    report(reason);
  }

  layout();
  if (reduced) still();
  kick();

  // The Rive orb loads in the background; until it draws, the page's plain core shows.
  loadR1BookRiveOrb(rv)
    .then((loaded) => {
      if (stopped || failed) {
        loaded.cleanup();
        return;
      }
      orb = loaded;
      try {
        if (!W) layout();
        orb.draw(0, glowOn());
      } catch {
        halt('frame_error');
        return;
      }
      if (reduced) still();
      deps.onReady();
      kick();
    })
    .catch((error: unknown) => {
      if (stopped) return;
      // The points keep turning around the plain core: only Rive itself is missing.
      report(error instanceof OrbLoadError ? error.reason : 'wasm_load');
    });

  return {
    setMode(next) {
      if (next === mode) return;
      const was = mode;
      mode = next;
      // One bloom on success.
      if (next === 'confirmed' && was !== 'confirmed') lv = Math.max(lv, 1);
      lastActivity = performance.now();
      if (reduced) still();
      else kick();
    },
    setReducedMotion(next) {
      if (next === reduced) return;
      reduced = next;
      if (reduced) {
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        still();
      } else {
        kick();
      }
    },
    typing() {
      cand = Math.min(1, cand + 0.45);
      typeUntil = t + 1.1;
      lastActivity = performance.now();
      kick();
    },
    pulse(strength = 1) {
      lv = Math.max(lv, strength);
      lastActivity = performance.now();
      if (reduced) still();
      else kick();
    },
    wake() {
      lastActivity = performance.now();
      kick();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      teardown();
    },
  };
}
