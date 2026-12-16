/**
 * Hiku the character (M047 "alive", R70): the lazily loaded chunk that draws it. HikuCharacter.tsx
 * loads it with a dynamic import after the page has painted, so the page never waits for it; anything
 * that goes wrong in here ends in `onFail(reason)` and the CSS character stays. Nothing is logged.
 *
 * What it draws, at most 30 times a second (`HIKU_FRAME_MS`), in ONE loop:
 *   - the body: the Rive file "AI Glow" by alexrengised (CC BY 4.0, credited in THIRD_PARTY_NOTICES.md;
 *     the same file the Meet tile and Lexy's booking orb bundle), played with the low-level canvas-lite
 *     runtime (Canvas 2D, no WebGL); the page draws it through an SVG tone map onto HIKU's terracotta;
 *   - around it, in code: a shell of points that breathes and trails a somersault; Hiku's own points
 *     gathered around it (densest near the body, thinning with distance, in a band no taller than the
 *     character, so never behind text), drifting round it, parting for the pointer, drawn in toward the
 *     body while the person types and shot out when they send; three ribbons turning round the body
 *     while Hiku thinks; a ring that bursts out and returns (the wink), sparks, one bloom after a
 *     confirmed action, confetti; grey and still for a problem.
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
  /** Hiku's points: the shell, the gathered points around it, the ribbons and the bursts. */
  fx: HTMLCanvasElement;
  /** The Rive body. */
  rv: HTMLCanvasElement;
  mood: HikuMood;
  reducedMotion: boolean;
  onReady: () => void;
  onFail: (reason: HikuCharacterFailure) => void;
}

export interface HikuCharacterEngine {
  setMood: (mood: HikuMood) => void;
  setReducedMotion: (reduced: boolean) => void;
  surprise: (kind: HikuSurprise) => void;
  /**
   * Activity on the page (wakes the loop); with the pointer's position the points part for it, and
   * `null` says the pointer has left the page. Ignored under reduced motion.
   */
  wake: (pointer?: { x: number; y: number } | null) => void;
  /** A message was sent: the points shoot out. */
  send: () => void;
  stop: () => void;
}

const STATE_MACHINE = 'State Machine 1';
const GLOW_INPUT = 'Boolean 1';
const FX_MAX_DPR = 1.5;
const RIV_MAX_PX = 720;
/** The Rive orb's radius in its 640 px drawing (104): the body is 32.5 % of the Rive canvas. */
const BODY_OF_RIV = 104 / 640;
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
  // From here on every Rive object made is freed again if the file turns out not to fit.
  let artboard: ReturnType<typeof file.defaultArtboard> | null = null;
  let instance: InstanceType<typeof rive.StateMachineInstance> | null = null;
  const release = (): void => {
    try {
      instance?.delete();
      artboard?.delete();
      file.unref();
    } catch {
      // Freed already.
    }
  };
  let glowInput: { value: boolean | number | undefined } | null = null;
  try {
    artboard = file.defaultArtboard();
    if (!artboard) throw new LoadError('riv_shape');
    artboard.volume = 0;
    const machine = artboard.stateMachineByName(STATE_MACHINE);
    if (!machine) throw new LoadError('riv_shape');
    instance = new rive.StateMachineInstance(machine, artboard);
    for (let i = 0; i < instance.inputCount(); i += 1) {
      const input = instance.input(i);
      if (input.name === GLOW_INPUT) glowInput = input.asBool();
    }
    if (!glowInput) throw new LoadError('riv_shape');
  } catch (error) {
    release();
    throw error instanceof LoadError ? error : new LoadError('riv_shape');
  }
  const artboardReady = artboard;
  const instanceReady = instance;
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
      instanceReady.advanceAndApply(dt);
      renderer.clear();
      renderer.save();
      renderer.align(rive.Fit.contain, rive.Alignment.center, { minX: 0, minY: 0, maxX: canvas.width, maxY: canvas.height }, artboardReady.bounds);
      artboardReady.draw(renderer);
      renderer.restore();
      renderer.flush();
      rive.resolveAnimationFrame();
    },
    cleanup() {
      if (freed) return;
      freed = true;
      try {
        instanceReady.delete();
        artboardReady.delete();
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
  gravity: boolean;
}

/** Start drawing. Returns at once; the Rive file loads in the background. */
export function startHikuCharacter(deps: HikuCharacterEngineDeps): HikuCharacterEngine {
  const { host, fx, rv } = deps;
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
  if (!g) {
    report('canvas_unsupported');
    return { setMood() {}, setReducedMotion() {}, surprise() {}, wake() {}, send() {}, stop() {} };
  }
  /** The context, for `stop()` (a hoisted function, so TypeScript cannot narrow `g` there). */
  const ctx: CanvasRenderingContext2D = g;

  let mood: HikuMood = deps.mood;
  let reduced = deps.reducedMotion;
  // The band (fx canvas) in CSS pixels, the body's centre in it, the body's radius, the shell's.
  let W = 0;
  let H = 0;
  let cx = 0;
  let cy = 0;
  let bodyR = 0;
  let shellR = 0;
  let scale = 1;
  let t = 0;
  let rot = 0;
  let spin = 0;
  let band = 0;
  let grey = mood === 'worried' ? 1 : 0;
  let energy = 1;
  let bloom = 0;
  let pull = 0;
  let shot = 0;
  let ring = -1;
  let lastActive = performance.now();
  let pointer: { x: number; y: number } | null = null;
  const particles: Particle[] = [];
  const timers: number[] = [];

  // The shell: a Fibonacci sphere.
  let count = 0;
  let px = new Float32Array(0);
  let py = new Float32Array(0);
  let pz = new Float32Array(0);
  // The gathered points: an orbit radius (as a multiple of the shell's), an angle, a speed, a size.
  let haloN = 0;
  let hr = new Float32Array(0);
  let ha = new Float32Array(0);
  let hs = new Float32Array(0);
  let hz = new Float32Array(0);
  const lay = (shellN: number, halo: number): void => {
    if (shellN !== count) {
      count = shellN;
      px = new Float32Array(shellN);
      py = new Float32Array(shellN);
      pz = new Float32Array(shellN);
      for (let i = 0; i < shellN; i += 1) {
        const y = 1 - (2 * (i + 0.5)) / shellN;
        const q = Math.sqrt(1 - y * y);
        const phase = i * 2.399963;
        px[i] = Math.cos(phase) * q;
        py[i] = y;
        pz[i] = Math.sin(phase) * q;
      }
    }
    if (halo !== haloN) {
      haloN = halo;
      hr = new Float32Array(halo);
      ha = new Float32Array(halo);
      hs = new Float32Array(halo);
      hz = new Float32Array(halo);
      for (let i = 0; i < halo; i += 1) {
        // Densest near the shell, thinning out: a skewed spread from 1.05 to 3.2 shell radii.
        const u = ((i * 0.6180339) % 1);
        hr[i] = 1.05 + Math.pow(u, 1.9) * 2.15;
        ha[i] = (i * 2.399963) % (Math.PI * 2);
        hs[i] = (0.18 + 0.35 / hr[i]) * (i % 2 === 0 ? 1 : -0.8);
        hz[i] = ((i * 0.7548776) % 1);
      }
    }
  };

  let body: RiveBody | null = null;

  // Layout sizes (offsetWidth), not painted boxes: a surprise's transform or the page's zoom never
  // changes them. The band is centred on the character and as tall as it (hiku-character.css).
  const layout = (): boolean => {
    const bandW = fx.offsetWidth;
    const bandH = fx.offsetHeight;
    const rvW = rv.offsetWidth;
    if (!bandW || !bandH || !rvW) return false;
    W = bandW;
    H = bandH;
    cx = W / 2;
    cy = H / 2;
    bodyR = rvW * BODY_OF_RIV;
    shellR = Math.min(bodyR * 1.95, H / 2 - 2);
    scale = Math.min(FX_MAX_DPR, Math.max(1, window.devicePixelRatio || 1));
    fx.width = Math.round(W * scale);
    fx.height = Math.round(H * scale);
    const rvPx = Math.min(RIV_MAX_PX, Math.round(rvW * scale));
    rv.width = rvPx;
    rv.height = rvPx;
    lay(hikuPointCount(bodyR * 2), bodyR > 50 ? 170 : 110);
    return true;
  };

  const burst = (n: number, speed: number, colours: string[], gravity: boolean, from = bodyR * 0.9): void => {
    if (reduced) return;
    for (let i = 0; i < n; i += 1) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.4;
      const v = speed * (0.6 + Math.random() * 0.6);
      particles.push({
        x: cx + Math.cos(a) * from,
        y: cy + Math.sin(a) * from,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v - (gravity ? speed * 0.6 : 0),
        life: 0,
        max: 0.9 + Math.random() * 0.5,
        colour: colours[i % colours.length],
        size: gravity ? 3 : 2,
        gravity,
      });
    }
    if (particles.length > 260) particles.splice(0, particles.length - 260);
  };

  const dot = (x: number, y: number, s: number, colour: string, alpha: number): void => {
    if (alpha <= 0.01 || x < -4 || y < -4 || x > W + 4 || y > H + 4) return;
    g.fillStyle = rgba(colour, alpha);
    g.fillRect(x - s / 2, y - s / 2, s, s);
  };

  const draw = (dt: number): void => {
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.clearRect(0, 0, W, H);
    const thinking = mood === 'thinking';
    const listening = mood === 'listening';
    const still = mood === 'worried' || mood === 'asleep';
    grey = ease(grey, mood === 'worried' ? 1 : 0, dt, 0.4);
    energy = ease(energy, still ? 0.3 : mood === 'found' || mood === 'success' ? 1.6 : 1, dt, 0.5);
    band = ease(band, thinking ? 1 : 0, dt, 0.4);
    pull = ease(pull, listening ? 1 : 0, dt, 0.35);
    shot = Math.max(0, shot - dt * 1.4);
    bloom = Math.max(0, bloom - dt * 0.8);
    rot += dt * (0.25 + band * 0.6) * energy + spin * dt;
    spin = Math.max(0, spin - dt * 7);
    const colour = grey > 0.5 ? GREY : MARK;
    const hot = grey > 0.5 ? INK2 : DEEP;

    // The bloom: one soft ring of light.
    if (bloom > 0.01) {
      const gradient = g.createRadialGradient(cx, cy, bodyR * 0.8, cx, cy, bodyR * (1.6 + (1 - bloom) * 2.2));
      gradient.addColorStop(0, rgba(TINT, 0));
      gradient.addColorStop(0.5, rgba(MARK, 0.25 * bloom));
      gradient.addColorStop(1, rgba(MARK, 0));
      g.fillStyle = gradient;
      g.fillRect(0, 0, W, H);
    }

    // Hiku's gathered points: drift round it, part for the pointer, drawn in while typing, shot out on send.
    // The pointer is in screen pixels; the band's painted box maps it into the band's own pixels.
    const fxBox = pointer ? fx.getBoundingClientRect() : null;
    const pointerX = pointer && fxBox && fxBox.width ? ((pointer.x - fxBox.left) * W) / fxBox.width : -1e4;
    const pointerY = pointer && fxBox && fxBox.height ? ((pointer.y - fxBox.top) * H) / fxBox.height : -1e4;
    const squash = Math.min(1, (H / 2 - 4) / (shellR * 3.2));
    for (let i = 0; i < haloN; i += 1) {
      ha[i] += hs[i] * dt * energy * (still ? 0.3 : 1);
      let r = hr[i] * shellR;
      r = r + (bodyR * 1.3 - r) * pull * 0.75;
      r = r * (1 + shot * 2.4);
      let x = cx + Math.cos(ha[i]) * r;
      let y = cy + Math.sin(ha[i]) * r * squash;
      const dx = x - pointerX;
      const dy = y - pointerY;
      const d = Math.hypot(dx, dy);
      if (d < 80 && d > 0.1) {
        const push = (1 - d / 80) * 26;
        x += (dx / d) * push;
        y += (dy / d) * push;
      }
      const far = (hr[i] - 1.05) / 2.15;
      const alpha = (0.62 * Math.pow(1 - far, 1.6) + 0.06) * (1 - grey * 0.5) * (1 - shot * 0.8);
      dot(x, y, 2.6 - far * 1.4 + hz[i] * 0.6, hz[i] > 0.82 ? hot : colour, alpha);
    }

    // The shell: a turning sphere of points (trails a somersault with its own spin).
    const breathe = still ? 1 : 1 + Math.sin(t * 1.6) * 0.03;
    const sr0 = shellR * (0.92 + bloom * 0.3) * breathe;
    const cr = Math.cos(rot);
    const sr = Math.sin(rot);
    for (let i = 0; i < count; i += 1) {
      const rx = px[i] * cr - pz[i] * sr;
      const rz = px[i] * sr + pz[i] * cr;
      const ty = py[i] * TILT_C - rz * TILT_S;
      const tz = py[i] * TILT_S + rz * TILT_C;
      const depth = (tz + 1) / 2;
      dot(cx + rx * sr0, cy + ty * sr0, 0.9 + depth * 1.7, depth > 0.8 ? hot : colour, (0.16 + depth * 0.5) * (1 - grey * 0.45) * (1 - band * 0.6));
    }

    // Thinking: three ribbons turning round the body, the near side bright, the far side faint.
    if (band > 0.02) {
      const tilts = [0.35, 1.2, 2.1];
      for (let k = 0; k < 3; k += 1) {
        const tilt = tilts[k];
        const ct = Math.cos(tilt);
        const st = Math.sin(tilt);
        const phase = t * (1.6 + k * 0.35) * (k % 2 === 0 ? 1 : -1);
        const rr = bodyR * (1.32 + k * 0.16);
        const steps = 56;
        let lx = 0;
        let ly = 0;
        for (let j = 0; j <= steps; j += 1) {
          const a = (j / steps) * Math.PI * 2;
          // A ring in the x-z plane, turned by `phase`, tilted by `tilt` round the x axis.
          const x0 = Math.cos(a + phase);
          const z0 = Math.sin(a + phase);
          const y1 = -z0 * st;
          const z1 = z0 * ct;
          const x = cx + x0 * rr;
          const y = cy + y1 * rr * 0.9;
          if (j > 0) {
            const depth = (z1 + 1) / 2;
            // A bright head that runs round the ribbon.
            const head = Math.pow((Math.cos(a - Math.PI / 2) + 1) / 2, 6);
            g.strokeStyle = rgba(depth > 0.5 ? hot : colour, band * (0.12 + depth * 0.55 + head * 0.35));
            g.lineWidth = 1.2 + depth * 1.8 + head * 1.2;
            g.beginPath();
            g.moveTo(lx, ly);
            g.lineTo(x, y);
            g.stroke();
          }
          lx = x;
          ly = y;
        }
      }
    }

    // The wink: a ring of points that bursts out and comes back.
    if (ring >= 0) {
      ring += dt;
      const k = Math.min(1, ring / 1.25);
      const out = Math.sin(Math.PI * k);
      const rr = bodyR * 1.05 + (shellR * 1.9 - bodyR * 1.05) * out;
      const n = 40;
      for (let i = 0; i < n; i += 1) {
        const a = (i / n) * Math.PI * 2 + ring * 0.8;
        dot(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr * squash, 3, i % 3 === 0 ? hot : colour, 0.9 * (1 - k * 0.3));
      }
      if (k >= 1) ring = -1;
    }

    for (let i = particles.length - 1; i >= 0; i -= 1) {
      const p = particles[i];
      p.life += dt;
      if (p.life >= p.max) {
        particles.splice(i, 1);
        continue;
      }
      if (p.gravity) p.vy += 300 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      dot(p.x, p.y, p.size, p.colour, 1 - p.life / p.max);
    }
  };

  // ── The loop ──
  let visible = true;
  let raf = 0;
  let last = 0;
  const running = (): boolean =>
    hikuShouldRun({ visible, hidden: document.hidden, reducedMotion: reduced, idleMs: performance.now() - lastActive });

  const frame = (now: number): void => {
    raf = 0;
    if (stopped) return;
    try {
      // At most 30 frames a second on any screen (60, 120 or 144 Hz): skip until a frame's time has passed.
      if (last && now - last < HIKU_FRAME_MS - 1) {
        if (running()) raf = requestAnimationFrame(frame);
        return;
      }
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 30;
      last = now;
      t += dt;
      draw(dt);
      body?.draw(dt, mood !== 'asleep' && mood !== 'worried');
    } catch {
      report('frame_error');
      stop();
      return;
    }
    if (running()) raf = requestAnimationFrame(frame);
  };
  /**
   * Start the loop when it may run; otherwise draw ONE still frame, and only when something changed
   * that the picture shows (a layout, a mood, reduced motion, the body arriving, coming back on screen),
   * never per pointer move, and never off screen or in a hidden tab.
   */
  const kick = (): void => {
    if (stopped || raf) return;
    if (running()) {
      last = 0;
      raf = requestAnimationFrame(frame);
      return;
    }
    if (!visible || document.hidden) return;
    try {
      draw(0);
      body?.draw(0, mood !== 'asleep' && mood !== 'worried');
    } catch {
      report('frame_error');
      stop();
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
  ro.observe(fx);
  const onVisibility = (): void => kick();
  document.addEventListener('visibilitychange', onVisibility);

  layout();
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
    for (const timer of timers) window.clearTimeout(timer);
    timers.length = 0;
    io.disconnect();
    ro.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    body?.cleanup();
    body = null;
    particles.length = 0;
    // Nothing is left half drawn (after a failed frame the CSS character shows on its own).
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, fx.width, fx.height);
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
      if (next) {
        // Nothing left mid-movement: the ring, the thrown points, the shot, the spin and the bloom end.
        ring = -1;
        particles.length = 0;
        shot = 0;
        spin = 0;
        bloom = 0;
        pointer = null;
        for (const timer of timers) window.clearTimeout(timer);
        timers.length = 0;
      }
      kick();
    },
    surprise(kind) {
      if (reduced) return;
      lastActive = performance.now();
      if (kind === 'somersault') {
        // The shell trails the body: it starts turning a moment later and keeps going after it lands.
        timers.push(window.setTimeout(() => (spin = 16), 180));
      }
      if (kind === 'split') {
        // The bump when the three come back together.
        timers.push(window.setTimeout(() => burst(14, 110, [MARK, DEEP], false, bodyR * 0.7), 1_080));
      }
      if (kind === 'wink') ring = 0;
      if (kind === 'confetti') burst(56, 240, [MARK, DEEP, TINT, INK2], true);
      kick();
    },
    wake(p) {
      if (reduced) return;
      lastActive = performance.now();
      if (p !== undefined) pointer = p;
      // Only (re)starts a loop that may run: a pointer move never draws a still frame.
      if (running()) kick();
    },
    send() {
      if (reduced) return;
      lastActive = performance.now();
      shot = 1;
      kick();
    },
    stop,
  };
}
