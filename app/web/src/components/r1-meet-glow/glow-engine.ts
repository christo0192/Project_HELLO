/**
 * The glow tile's engine: the lazily loaded chunk that draws the orb and runs the frame loop. The
 * bridge page never imports it directly; R1MeetGlowTile.tsx loads it with a dynamic import, and
 * anything that goes wrong in here ends in `onFail(label)`, which puts the classic tile back.
 *
 * What it does, at most 15 times a second (`FRAME_MS`):
 *   1. reads the real signals: her level and the meeting's level from read-only Web Audio meters
 *      (r1-meet-levels.ts; LiveKit's reported levels when Web Audio cannot run), `lk.agent.state`
 *      and her transcription from the feed the room fills (r1-meet-feed.ts);
 *   2. decides the mode (r1-meet-voice.ts) and the caption (r1-meet-caption.ts), and writes the
 *      state word and the caption into the DOM with `textContent` only;
 *   3. draws the Rive orb (canvas-lite, low-level API, Canvas2D: no WebGL anywhere) and, behind it,
 *      the shell of points, the thinking bands, the listening ripple and the bloom (the approved
 *      "V1 reworked" routine);
 *   4. measures its own cost and lets the governor step quality down, or back up once the machine
 *      has been clearly healthy (glow-governor.ts), and publishes what the governor did as
 *      `data-gov-*` attributes for the health report (r1-meet-tile-report.ts).
 *
 * Isolation rules:
 *   - Everything Rive needs is served from our bundle: the WASM (and its fallback build) and the
 *     .riv are Vite asset URLs, `setWasmUrl` / `setWasmFallbackUrl` point at them before anything
 *     loads, the threaded build is off, and the file loads with Rive's asset CDN OFF. Nothing is
 *     fetched from a third-party host.
 *   - The AudioContext is created with no output device where Chrome allows it (`sinkId: none`),
 *     and nothing is ever connected to its destination; the Rive artboard's volume is 0.
 *   - Every frame runs inside try/catch; an exception stops the loop and falls back.
 *   - `stop()` cancels the frame, clears timers, disposes the meters, closes the context and
 *     frees every Rive object (`cleanup()`).
 */

import { RuntimeLoader } from '@rive-app/canvas-lite';
import riveWasmUrl from '@rive-app/canvas-lite/rive.wasm?url';
import riveFallbackWasmUrl from '@rive-app/canvas-lite/rive_fallback.wasm?url';
import glowRivUrl from './assets/ai-glow.riv?url';
import { R1_MEET_STATE_WORDS } from '../candidate-r1/r1-meet-copy';
import {
  applyR1MeetCaptionSegments,
  R1_MEET_CAPTION_START,
  tickR1MeetCaption,
  viewR1MeetCaption,
  type R1MeetCaptionState,
  type R1MeetCaptionView,
} from '../../lib/r1/r1-meet-caption';
import { drainR1MeetSegments, type R1MeetFeed } from '../../lib/r1/r1-meet-feed';
import {
  createR1MeetLevelMeter,
  R1_MEET_METER_GUARD_START,
  r1MeetLevelFromRms,
  stepR1MeetMeterGuard,
  type R1MeetMeterGuard,
  type R1MeetAudioContextLike,
  type R1MeetLevelMeter,
} from '../../lib/r1/r1-meet-levels';
import {
  R1_MEET_AUDIBLE_LEVEL,
  R1_MEET_CANDIDATE_LEVEL,
  R1_MEET_VOICE_START,
  stepR1MeetVoice,
  type R1MeetVoiceFrame,
  type R1MeetVoiceTracker,
} from '../../lib/r1/r1-meet-voice';
import type { R1GlowFailure } from './glow-fallback';
import {
  r1GlowGovernorStart,
  r1GlowQuality,
  R1_GLOW_MAX_LEVEL,
  R1_GLOW_TUNING_DEFAULT,
  stepR1GlowGovernor,
  type R1GlowGovernor,
  type R1GlowTuning,
} from './glow-governor';

/** How the tile looks around the orb; decided by the React side from the bridge stage. */
export type R1GlowLook = 'idle' | 'connecting' | 'live' | 'ended' | 'problem';

export interface R1GlowEngineView {
  live: boolean;
  look: R1GlowLook;
}

export interface R1GlowEngineElements {
  root: HTMLElement;
  orbCanvas: HTMLCanvasElement;
  fxCanvas: HTMLCanvasElement;
  caption: HTMLElement;
  word: HTMLElement;
}

export interface R1GlowEngineDeps extends R1GlowEngineElements {
  feed: R1MeetFeed;
  view: () => R1GlowEngineView;
  onReady: () => void;
  onFail: (reason: R1GlowFailure) => void;
  /** The governor's tuning from the page URL (glow-governor.ts D); absent = today's governor. */
  tuning?: Readonly<R1GlowTuning>;
}

export interface R1GlowEngine {
  stop: () => void;
}

/** 15 frames a second: what Recall sends to the meeting. */
const FRAME_MS = 1000 / 15;
/** The approved stage: a 700x520 drawing box at the left of the 1280x720 tile, the orb centred at (350, 256). */
const W = 700;
const H = 520;
const CX = 350;
const CY = 256;
/** The orb's radius in the Rive canvas's own drawing, and how far the shell of points sits outside it. */
const ORB_R = 104;
const SHELL = 1.4;
const CAM = 3.4;
const TILT_C = Math.cos(0.38);
const TILT_S = Math.sin(0.38);
const STATE_MACHINE = 'State Machine 1';
const GLOW_INPUT = 'Boolean 1';
const PALETTE = { pt: '#7fd6ff', hot: '#ffe9f7', haze: '#2a6bff', off: '#6d7388' };
/** No completed frame for this long after the engine was ready: the classic tile takes over. */
export const R1_GLOW_STALL_MS = 3000;
const R1_GLOW_STALL_CHECK_MS = 500;
/** How long a caption line takes to leave before it is removed. */
const LINE_OUT_MS = 700;
/** How quickly the bloom fades in or out when the level changes (s): a change of level never flashes. */
const BLOOM_TAU = 0.3;
/** The governor level from which the caption words fade without blur (`data-caption="plain"`). */
const PLAIN_CAPTION_LEVEL = 3;

type RiveCanvas = Awaited<ReturnType<typeof RuntimeLoader.awaitInstance>>;

const ease = (current: number, target: number, dt: number, tau: number): number =>
  current + (target - current) * (1 - Math.exp(-dt / tau));
const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

/* ------------------------------------------------------------------------------------------ orb */

interface Orb {
  /** Advance by `dt` seconds and draw; `glow` is the state machine's "glow on" input. */
  draw: (dt: number, glow: boolean) => void;
  cleanup: () => void;
}

class GlowLoadError extends Error {
  readonly reason: R1GlowFailure;

  constructor(reason: R1GlowFailure) {
    super(reason);
    this.reason = reason;
  }
}

async function loadOrb(canvas: HTMLCanvasElement): Promise<Orb> {
  // Our bundle only: the WASM, its fallback build, never the threaded build, never a CDN.
  RuntimeLoader.setWasmUrl(riveWasmUrl);
  RuntimeLoader.setWasmFallbackUrl(riveFallbackWasmUrl);
  RuntimeLoader.setWasmThreadsUrl(null);
  let rive: RiveCanvas;
  try {
    rive = await RuntimeLoader.awaitInstance();
  } catch {
    throw new GlowLoadError('wasm_load');
  }
  let bytes: ArrayBuffer;
  try {
    const response = await fetch(glowRivUrl, { credentials: 'same-origin', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new Error('status');
    bytes = await response.arrayBuffer();
  } catch {
    throw new GlowLoadError('riv_load');
  }
  // No asset loader, and Rive's asset CDN OFF: the file draws only what it carries.
  const file = await rive.load(new Uint8Array(bytes), undefined, false).catch(() => null);
  if (!file) throw new GlowLoadError('riv_load');
  const artboard = file.defaultArtboard();
  if (!artboard) throw new GlowLoadError('riv_shape');
  // A file with sound must never add it to the meeting.
  artboard.volume = 0;
  const machine = artboard.stateMachineByName(STATE_MACHINE);
  if (!machine) throw new GlowLoadError('riv_shape');
  const instance = new rive.StateMachineInstance(machine, artboard);
  let glowInput: { value: boolean | number | undefined } | null = null;
  for (let i = 0; i < instance.inputCount(); i += 1) {
    const input = instance.input(i);
    if (input.name === GLOW_INPUT) glowInput = input.asBool();
  }
  if (!glowInput) throw new GlowLoadError('riv_shape');
  const renderer = rive.makeRenderer(canvas);
  let lastGlow: boolean | null = null;
  let freed = false;
  const input = glowInput;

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

/* ------------------------------------------------------------------------------------------- fx */

interface FxInput {
  t: number;
  dt: number;
  look: R1GlowLook;
  frame: R1MeetVoiceFrame;
  points: number;
  bloom: boolean;
}

function rgba(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/** The bristling shell of points behind the orb, from the approved routine. */
function createFx(canvas: HTMLCanvasElement) {
  const g = canvas.getContext('2d');
  const small = document.createElement('canvas');
  small.width = 175;
  small.height = 130;
  const b = small.getContext('2d');
  if (!g || !b) throw new GlowLoadError('canvas_unsupported');

  const sprites = new Map<string, HTMLCanvasElement>();
  /** A soft round sprite, drawn many times with additive blending (far cheaper than blurring). */
  const sprite = (colour: string, kind: 'dot' | 'soft'): HTMLCanvasElement => {
    const key = colour + kind;
    const cached = sprites.get(key);
    if (cached) return cached;
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 64;
    const x = c.getContext('2d');
    if (x) {
      const gradient = x.createRadialGradient(32, 32, 0, 32, 32, 32);
      if (kind === 'dot') {
        gradient.addColorStop(0, rgba(colour, 1));
        gradient.addColorStop(0.22, rgba(colour, 0.9));
        gradient.addColorStop(0.5, rgba(colour, 0.25));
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

  // A Fibonacci sphere: evenly spread points, the most the governor will ever ask for.
  const MAX = 900;
  const px = new Float32Array(MAX);
  const py = new Float32Array(MAX);
  const pz = new Float32Array(MAX);
  let count = 0;
  const lay = (n: number): void => {
    if (n === count) return;
    count = n;
    for (let i = 0; i < n; i += 1) {
      const y = 1 - (2 * (i + 0.5)) / n;
      const q = Math.sqrt(1 - y * y);
      const phase = i * 2.399963;
      px[i] = Math.cos(phase) * q;
      py[i] = y;
      pz[i] = Math.sin(phase) * q;
    }
  };
  const sx = new Float32Array(MAX);
  const sy = new Float32Array(MAX);
  const sz = new Float32Array(MAX);
  const sh = new Float32Array(MAX);
  let rot = 0;
  let wS = 0;
  let wL = 0;
  let wT = 0;
  let voice = 0;
  let ripple = 0;
  let grow = 0.3;
  /** The bloom's weight: 1 at full quality, eased to 0 (and back) when the level drops (or climbs). */
  let bloomMix = 1;

  return {
    /** Returns the orb's breathing scale for this frame. */
    draw(input: FxInput): number {
      const { t, dt, look, frame } = input;
      const off = look === 'problem' || look === 'idle';
      wS = ease(wS, frame.mode === 'speaking' ? 1 : 0, dt, 0.1);
      wL = ease(wL, frame.mode === 'listening' ? 1 : 0, dt, 0.14);
      wT = ease(wT, frame.mode === 'thinking' ? 1 : 0, dt, 0.2);
      voice = ease(voice, frame.speaking ? frame.voice : 0, dt, 0.06);
      ripple = ease(ripple, frame.ripple, dt, 0.08);
      grow = ease(grow, look === 'connecting' ? 0.7 : off ? 0.72 : 1, dt, 0.5);
      // The orb breathes: a slow swell at rest; it swells with her voice and moves with the meeting's.
      const breathe = grow * (1 + 0.025 * Math.sin(t * 1.7) + 0.13 * voice - 0.05 * wL + 0.04 * ripple);
      const rr = ORB_R * breathe;
      rot += dt * (0.3 + 0.6 * wT + 0.5 * voice);
      lay(input.points);

      g.clearRect(0, 0, W, H);
      g.globalCompositeOperation = 'lighter';
      if (!off && voice > 0.001) {
        g.globalAlpha = 0.42 * voice;
        const hz = rr * 2.5;
        g.drawImage(sprite(PALETTE.haze, 'soft'), CX - hz, CY - hz, hz * 2, hz * 2);
      }

      const cr = Math.cos(rot);
      const sr = Math.sin(rot);
      const shell = rr * SHELL;
      for (let i = 0; i < count; i += 1) {
        let x = px[i];
        let y = py[i];
        let z = pz[i];
        if (wT > 0.01) {
          // Thinking: the points sort into turning bands.
          const y2 = y + (Math.round(y * 5) / 5 - y) * wT;
          const k = Math.sqrt(Math.max(0, 1 - y2 * y2)) / Math.sqrt(Math.max(1e-6, 1 - y * y));
          x *= k;
          z *= k;
          y = y2;
        }
        const n = Math.sin(x * 5.3 + t * 2.6) * Math.sin(y * 4.7 - t * 2.1) * Math.sin(z * 5.1 + t * 2.4);
        // Speaking: points leap outward where her voice pushes them.
        const heat = Math.min(1.5, wS * voice * Math.pow(Math.max(0, n), 1.2) * 2.8);
        // Listening: the shell draws in, and ripples only with the meeting's real sound.
        const d = 1 + 0.28 * heat + 0.05 * voice + wL * -0.08 + 0.09 * ripple * Math.sin(y * 9 - t * 7);
        x *= d;
        y *= d;
        z *= d;
        const x1 = x * cr + z * sr;
        const z1 = -x * sr + z * cr;
        const y1 = y * TILT_C - z1 * TILT_S;
        const z2 = y * TILT_S + z1 * TILT_C;
        const p = CAM / (CAM - z2);
        sx[i] = CX + x1 * shell * p;
        sy[i] = CY + y1 * shell * p;
        sz[i] = z2;
        sh[i] = heat;
      }
      const dot = sprite(off ? PALETTE.off : PALETTE.pt, 'dot');
      const hotDot = sprite(off ? PALETTE.off : PALETTE.hot, 'dot');
      const lift = 0.6 + 0.4 * (wS + wT * 0.8 + wL * 0.4);
      for (let i = 0; i < count; i += 1) {
        const depth = clamp01((sz[i] + 1.3) / 2.6);
        const hot = sh[i] > 0.12;
        const size = hot ? 5 + 7 * Math.min(1, sh[i]) + 3 * depth : 3.5 + 4.5 * depth;
        g.globalAlpha = hot ? 0.55 + 0.4 * depth : (0.12 + 0.45 * depth) * lift;
        g.drawImage(hot ? hotDot : dot, sx[i] - size / 2, sy[i] - size / 2, size, size);
      }

      bloomMix = input.bloom ? (bloomMix > 0.98 ? 1 : ease(bloomMix, 1, dt, BLOOM_TAU)) : ease(bloomMix, 0, dt, BLOOM_TAU);
      if (bloomMix < 0.02) bloomMix = 0;
      if (bloomMix > 0) {
        // A soft, enlarged copy of everything above, so the points glow like the orb does.
        b.clearRect(0, 0, 175, 130);
        b.drawImage(canvas, 0, 0, 175, 130);
        g.globalAlpha = 0.75 * bloomMix;
        g.drawImage(small, 0, 0, W, H);
      }
      g.globalCompositeOperation = 'source-over';
      g.globalAlpha = 1;
      return breathe;
    },
    clear() {
      g.clearRect(0, 0, W, H);
    },
  };
}

/* -------------------------------------------------------------------------------------- caption */

/** Keeps the caption box in step with the view: one line per chunk, a span per word, textContent only. */
export function createR1GlowCaption(box: HTMLElement) {
  let key: string | null = null;
  let line: HTMLElement | null = null;
  let spans: HTMLElement[] = [];
  let lineHeight = 40;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const retire = (element: HTMLElement): void => {
    element.classList.add('is-out');
    const timer = setTimeout(() => {
      timers.delete(timer);
      element.remove();
    }, LINE_OUT_MS);
    timers.add(timer);
  };

  return {
    render(view: R1MeetCaptionView | null): void {
      if (!view) {
        if (line) retire(line);
        line = null;
        key = null;
        spans = [];
        return;
      }
      if (view.key !== key) {
        if (line) retire(line);
        // Never more than the new line and one leaving line in the box.
        while (box.childElementCount > 1) box.firstElementChild?.remove();
        key = view.key;
        line = document.createElement('p');
        line.className = 'r1-glow__line';
        box.appendChild(line);
        spans = [];
        lineHeight = parseFloat(getComputedStyle(line).lineHeight) || 40;
      }
      const current = line;
      if (!current) return;
      let changed = false;
      // Words already shown condense in (they get `is-on` one frame after they appear).
      for (const span of spans) if (!span.classList.contains('is-on')) span.classList.add('is-on');
      view.words.forEach((word, index) => {
        let span = spans[index];
        if (!span) {
          span = document.createElement('span');
          span.className = 'r1-glow__w';
          current.appendChild(span);
          current.appendChild(document.createTextNode(' '));
          spans.push(span);
          changed = true;
        }
        if (span.textContent !== word) {
          span.textContent = word;
          changed = true;
        }
        span.classList.toggle('is-now', index === view.words.length - 1);
      });
      while (spans.length > view.words.length) {
        const extra = spans.pop();
        extra?.nextSibling?.remove();
        extra?.remove();
      }
      // At most two lines: if a chunk of long words wraps to a third, the oldest words of the
      // chunk give way, so the word being spoken is always on screen. Measured by the words'
      // layout positions (offsetTop ignores the condense transform), not by scroll overflow.
      // Only when the words changed: reading layout every frame would force a layout every frame.
      if (!changed) return;
      const last = spans[spans.length - 1];
      let first = spans.findIndex((span) => !span.classList.contains('is-gone'));
      while (last && first >= 0 && first < spans.length - 1 && last.offsetTop - spans[first].offsetTop > lineHeight * 1.5) {
        spans[first].classList.add('is-gone');
        first += 1;
      }
    },
    clear(): void {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      box.replaceChildren();
      line = null;
      key = null;
      spans = [];
    },
  };
}

/* ----------------------------------------------------------------------------------------- loop */

interface Meters {
  context: (R1MeetAudioContextLike & { close?: () => Promise<void>; resume?: () => Promise<void> }) | null;
  agent: { track: MediaStreamTrack; meter: R1MeetLevelMeter } | null;
  meeting: { track: MediaStreamTrack; meter: R1MeetLevelMeter } | null;
}

function createAudioContext(): Meters['context'] {
  const Ctor = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
  if (!Ctor) return null;
  try {
    // No output device at all where Chrome supports it: the meters can add nothing to the meeting.
    return new Ctor({ latencyHint: 'interactive', sinkId: { type: 'none' } } as AudioContextOptions);
  } catch {
    try {
      return new Ctor({ latencyHint: 'interactive' });
    } catch {
      return null;
    }
  }
}

/** Keep a meter bound to the feed's current track; null when it cannot measure. */
function bind(
  meters: Meters,
  slot: 'agent' | 'meeting',
  track: MediaStreamTrack | null,
): R1MeetLevelMeter | null {
  const current = meters[slot];
  if (current && current.track === track) return current.meter;
  current?.meter.dispose();
  meters[slot] = null;
  if (!track || !meters.context) return null;
  try {
    meters[slot] = { track, meter: createR1MeetLevelMeter(meters.context, track) };
  } catch {
    return null;
  }
  return meters[slot]?.meter ?? null;
}

/** Whole seconds from ms, for the `data-gov-*` attributes. */
const seconds = (ms: number): string => String(Math.floor(ms / 1000));

/**
 * What the governor did, as `data-gov-*` attributes on the tile (read by the health report):
 * settled or not, drops and climbs, why the last drop happened, the first drop in page time and in
 * live time, the ceiling (absent while there is none), the whole seconds spent at each level, and
 * the cost of one frame at each level when it was last drawn there (absent where it never was).
 * Closed words and integers only.
 */
export function publishR1GlowGovernor(root: HTMLElement, governor: Readonly<R1GlowGovernor>): void {
  const set = (key: string, value: string | null): void => {
    if (value === null) delete root.dataset[key];
    else if (root.dataset[key] !== value) root.dataset[key] = value;
  };
  set('govSettled', governor.settledAt === null ? null : '1');
  set('govDrops', String(governor.drops));
  set('govClimbs', String(governor.climbs));
  set('govLastDrop', governor.lastDrop);
  set('govCeiling', governor.ceiling > 0 ? String(governor.ceiling) : null);
  set('govFirstDropS', governor.firstDropAt === null ? null : seconds(governor.firstDropAt));
  set('govFirstDropLiveS', governor.firstDropLiveMs === null ? null : seconds(governor.firstDropLiveMs));
  for (let level = 0; level <= R1_GLOW_MAX_LEVEL; level += 1) {
    set(`govL${level}S`, seconds(governor.levelMs[level] ?? 0));
    if (level < R1_GLOW_MAX_LEVEL) {
      const cost = governor.levelCost[level];
      set(`govL${level}Ms`, cost === null || cost === undefined ? null : String(Math.round(cost)));
    }
  }
}

export function startR1MeetGlowEngine(deps: R1GlowEngineDeps): R1GlowEngine {
  const { root, orbCanvas, fxCanvas, caption, word, feed } = deps;
  let stopped = false;
  let frameId: number | null = null;
  let orb: Orb | null = null;
  let fx: ReturnType<typeof createFx> | null = null;
  const captionView = createR1GlowCaption(caption);
  const meters: Meters = { context: null, agent: null, meeting: null };
  let voiceTracker: R1MeetVoiceTracker = R1_MEET_VOICE_START;
  let agentGuard: R1MeetMeterGuard = R1_MEET_METER_GUARD_START;
  let meetingGuard: R1MeetMeterGuard = R1_MEET_METER_GUARD_START;
  const shownSources: [string, string] = ['', ''];
  let captionState: R1MeetCaptionState = R1_MEET_CAPTION_START;
  const tuning: Readonly<R1GlowTuning> = deps.tuning ?? R1_GLOW_TUNING_DEFAULT;
  let governor: R1GlowGovernor = r1GlowGovernorStart(tuning);
  /** Whether she was speaking in the frame just drawn (the governor's gentle climb rule). */
  let speakingNow = false;
  /** Frames drawn since the level last changed, for the orb's every-n-th-frame redraw. */
  let orbFrame = 0;
  /** Time the orb has not been advanced by yet (s): a skipped frame's dt goes to the next orb draw. */
  let orbDt = 0;
  let shownWord = '';
  let shownMode = '';
  let shownLevel = -1;
  let last = 0;
  /** When the last frame completed (for the governor's interval), null right after a step. */
  let lastDoneAt: number | null = null;
  let intervalAverage: number | null = null;
  let lastCallbackAt: number | null = null;
  let rafAverage: number | null = null;
  /** When any frame last completed, for the stall watchdog. */
  let frameDoneAt = 0;
  let watchdog: ReturnType<typeof setInterval> | null = null;
  let started = 0;
  let staticDrawn = false;
  let drawnLook: R1GlowLook | null = null;
  /** The average frame cost, published once a second as `data-frame-ms` (no content, a number). */
  let costAverage: number | null = null;
  /** What one orb (Rive) draw costs, published beside it as `data-orb-ms` (at level 3 the orb draws on every second frame only). */
  let orbAverage: number | null = null;
  /** The points' (fx canvas's) share, as `data-fx-ms`. */
  let fxAverage: number | null = null;
  let costReportedAt = 0;
  /** Whether the caption words currently fade without blur (`data-caption="plain"`). */
  let captionPlain = false;

  const fail = (reason: R1GlowFailure): void => {
    if (stopped) return;
    stop();
    deps.onFail(reason);
  };

  function frame(now: number): void {
    if (stopped) return;
    frameId = requestAnimationFrame(frame);
    // The raw rAF cadence, drawn or skipped, for `data-raf-ms`.
    if (lastCallbackAt !== null && now > lastCallbackAt) {
      const gap = now - lastCallbackAt;
      rafAverage = rafAverage === null ? gap : rafAverage + (gap - rafAverage) * 0.1;
    }
    lastCallbackAt = now;
    if (now - last < FRAME_MS - 2) return;
    const dt = Math.min(0.2, last === 0 ? FRAME_MS / 1000 : (now - last) / 1000);
    last = now;
    const begin = performance.now();
    try {
      const view = deps.view();
      const t = (now - started) / 1000;

      // 1. Real signals.
      const agentMeter = bind(meters, 'agent', feed.agentTrack);
      const meetingMeter = bind(meters, 'meeting', feed.meetingTrack);
      // The meters, unless one reads silence while LiveKit hears sound (the dead-meter guard).
      const agentPick = stepR1MeetMeterGuard(agentGuard, {
        now,
        track: feed.agentTrack,
        meter: agentMeter?.read() ?? null,
        reported: r1MeetLevelFromRms(feed.reportedAgentLevel),
        audibleAt: R1_MEET_AUDIBLE_LEVEL,
      });
      const meetingPick = stepR1MeetMeterGuard(meetingGuard, {
        now,
        track: feed.meetingTrack,
        meter: meetingMeter?.read() ?? null,
        reported: r1MeetLevelFromRms(feed.reportedLocalLevel),
        audibleAt: R1_MEET_CANDIDATE_LEVEL,
      });
      agentGuard = agentPick.guard;
      meetingGuard = meetingPick.guard;
      const agentLevel = agentPick.level;
      const candidateLevel = meetingPick.level;
      if (agentPick.source !== shownSources[0]) {
        root.dataset.levels = agentPick.source;
        shownSources[0] = agentPick.source;
      }
      if (meetingPick.source !== shownSources[1]) {
        root.dataset.meetingLevels = meetingPick.source;
        shownSources[1] = meetingPick.source;
      }

      // 2. Mode, caption, word.
      const step = stepR1MeetVoice(voiceTracker, {
        now,
        live: view.live,
        agentLevel,
        candidateLevel,
        agentState: feed.agentState,
      });
      voiceTracker = step.tracker;
      const voice = step.frame;
      speakingNow = voice.speaking;
      captionState = applyR1MeetCaptionSegments(captionState, drainR1MeetSegments(feed));
      captionState = tickR1MeetCaption(captionState, {
        now,
        live: view.live,
        speaking: voice.speaking,
        audible: voice.audible,
        candidateActive: voice.candidateActive,
        agentState: feed.agentState,
      });
      captionView.render(viewR1MeetCaption(captionState));
      const nextWord =
        voice.mode === 'speaking' || voice.mode === 'listening' || voice.mode === 'thinking'
          ? R1_MEET_STATE_WORDS[voice.mode]
          : '';
      if (nextWord !== shownWord) {
        // An empty word keeps the last text while it fades, then is cleared by the next one.
        if (nextWord) word.textContent = nextWord;
        word.classList.toggle('is-empty', nextWord === '');
        shownWord = nextWord;
      }
      if (voice.mode !== shownMode) {
        root.dataset.mode = voice.mode;
        shownMode = voice.mode;
      }

      // 3. Draw.
      const quality = r1GlowQuality(governor.level);
      if (governor.level !== shownLevel) {
        root.dataset.quality = String(governor.level);
        shownLevel = governor.level;
        staticDrawn = false;
        orbFrame = 0;
        // The published costs were measured at the previous level: they say nothing until this
        // level has its own (and level 4, which draws nothing per frame, never has any).
        costAverage = null;
        orbAverage = null;
        fxAverage = null;
        delete root.dataset.frameMs;
        delete root.dataset.orbMs;
        delete root.dataset.fxMs;
        // What the governor did is written in the SAME frame as the new level, not on the next
        // once-a-second publish: the health report reads the tile between frames and sends on a
        // change of quality, so it must never see a new level with the old drop or climb count.
        publishR1GlowGovernor(root, governor);
      }
      // The caption's blur rule changes only while no caption is on screen (no line, no leaving
      // line), so a word that is condensing in never jumps when the level changes.
      const plain = governor.level >= PLAIN_CAPTION_LEVEL;
      if (plain !== captionPlain && caption.childElementCount === 0) {
        if (plain) root.dataset.caption = 'plain';
        else delete root.dataset.caption;
        captionPlain = plain;
      }
      const glow = view.look === 'live' || view.look === 'ended';
      if (view.look !== drawnLook) {
        drawnLook = view.look;
        staticDrawn = false;
        // A new look shows on the orb at once, whatever its cadence.
        orbFrame = 0;
      }
      if (quality.animate || !staticDrawn) {
        const fxBegin = performance.now();
        const breathe = fx
          ? fx.draw({ t, dt, look: view.look, frame: voice, points: quality.points, bloom: quality.bloom })
          : 1;
        const fxCost = performance.now() - fxBegin;
        if (quality.animate) fxAverage = fxAverage === null ? fxCost : fxAverage + (fxCost - fxAverage) * 0.1;
        // The orb, on every frame or (level 3) every second one: always at full resolution. A
        // skipped frame's time is added to the next draw, so her animation keeps real time.
        orbDt += dt;
        const drawOrb = !quality.animate || orbFrame % quality.orbEvery === 0;
        orbFrame += 1;
        if (drawOrb) {
          orbCanvas.style.transform = `scale(${breathe.toFixed(4)})`;
          const orbBegin = performance.now();
          orb?.draw(quality.animate ? Math.min(0.4, orbDt) : 0, glow);
          const orbCost = performance.now() - orbBegin;
          if (quality.animate) orbAverage = orbAverage === null ? orbCost : orbAverage + (orbCost - orbAverage) * 0.1;
          orbDt = 0;
        }
        staticDrawn = !quality.animate;
      }
    } catch {
      fail('frame_error');
      return;
    }
    // 4. Govern.
    const end = performance.now();
    const cost = end - begin;
    const levelBefore = governor.level;
    governor = stepR1GlowGovernor(governor, {
      cost,
      now,
      interval: lastDoneAt === null ? null : end - lastDoneAt,
      live: drawnLook === 'live',
      speaking: speakingNow,
    }, tuning);
    // After a step (down or up) the interval starts again from the next frame.
    lastDoneAt = governor.level === levelBefore ? end : null;
    frameDoneAt = end;
    intervalAverage = governor.interval ?? intervalAverage;
    // Level 4 draws nothing per frame: its loop cost is not a frame cost, and is not published.
    if (levelBefore < R1_GLOW_MAX_LEVEL && governor.level === levelBefore) {
      costAverage = costAverage === null ? cost : costAverage + (cost - costAverage) * 0.1;
    }
    if (now - costReportedAt >= 1000) {
      if (costAverage !== null) root.dataset.frameMs = costAverage.toFixed(1);
      if (intervalAverage !== null) root.dataset.frameIntervalMs = intervalAverage.toFixed(1);
      if (rafAverage !== null) root.dataset.rafMs = rafAverage.toFixed(1);
      if (orbAverage !== null) root.dataset.orbMs = orbAverage.toFixed(1);
      if (fxAverage !== null) root.dataset.fxMs = fxAverage.toFixed(1);
      publishR1GlowGovernor(root, governor);
      costReportedAt = now;
    }
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
    if (watchdog !== null) clearInterval(watchdog);
    watchdog = null;
    // Nothing stale may survive: no caption, no state word.
    captionView.clear();
    word.textContent = '';
    word.classList.add('is-empty');
    delete root.dataset.mode;
    meters.agent?.meter.dispose();
    meters.meeting?.meter.dispose();
    meters.agent = null;
    meters.meeting = null;
    const context = meters.context;
    meters.context = null;
    try {
      void context?.close?.()?.catch(() => undefined);
    } catch {
      // Closed already.
    }
    orb?.cleanup();
    orb = null;
    fx?.clear();
  }

  const start = async (): Promise<void> => {
    try {
      fx = createFx(fxCanvas);
    } catch (error) {
      fail(error instanceof GlowLoadError ? error.reason : 'canvas_unsupported');
      return;
    }
    try {
      orb = await loadOrb(orbCanvas);
    } catch (error) {
      fail(error instanceof GlowLoadError ? error.reason : 'wasm_load');
      return;
    }
    if (stopped) {
      orb.cleanup();
      return;
    }
    meters.context = createAudioContext();
    if (meters.context && meters.context.state !== 'running') {
      // Best effort: Recall's Chrome needs no gesture. If it stays suspended, LiveKit's levels stand in.
      void meters.context.resume?.()?.catch(() => undefined);
    }
    root.dataset.quality = String(governor.level);
    // Which governor runs, for a person looking at the tile (gentle only; the health report has no
    // field for it). Absent in the default mode, so the default tile is unchanged.
    if (tuning.mode === 'gentle') root.dataset.govMode = 'gentle';
    started = performance.now();
    deps.onReady();
    frameDoneAt = performance.now();
    frameId = requestAnimationFrame(frame);
    // The frame loop rides on requestAnimationFrame. If the browser throttles or stops it, the
    // tile would freeze on a stale word and caption: a timer (not rAF) watches for that.
    watchdog = setInterval(() => {
      if (!stopped && performance.now() - frameDoneAt > R1_GLOW_STALL_MS) fail('frame_stall');
    }, R1_GLOW_STALL_CHECK_MS);
  };
  void start();

  return { stop };
}
