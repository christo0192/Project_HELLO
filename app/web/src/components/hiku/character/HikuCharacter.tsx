/**
 * Hiku the character, large, on the Ask Hiku home view (M047 "alive", R70). Decoration only: it is
 * aria-hidden and holds nothing focusable (the home view wraps it in a labelled button for its
 * surprises). The page is whole without it.
 *
 * The CSS character (a terracotta body and two eyes) is drawn at once. When the browser can run it, the
 * engine chunk is loaded after the page has painted: it draws the shell of points around the body and,
 * once the Rive file is ready, the Rive glow (through an SVG tone map onto the terracotta ramp) replaces
 * the CSS body. If the chunk, the canvas, the WASM or the file fails, or nothing is drawing within
 * HIKU_LOAD_TIMEOUT_MS, the CSS character stays: no message, no log.
 *
 * The eyes look at the pointer, or at `lookAt` (the starter the person points at or focuses).
 */
import '../../../styles/hiku-character.css';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { HIKU_LOAD_TIMEOUT_MS, HIKU_SURPRISE_MS, hikuLook, type HikuMood, type HikuSurprise } from '../../../lib/hiku/character';
import type { HikuCharacterEngine, HikuCharacterFailure } from './hiku-character-engine';
import { hikuCharacterRuntime } from './hiku-character-runtime';

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/** The terracotta ramp (dark to light: --voice, --voice-mark, --voice-mark, --accent-tint) and the grey one. */
const TONE = { r: '0.6118 0.8510 0.8510 0.9843', g: '0.3373 0.4667 0.4667 0.9373', b: '0.2471 0.3412 0.3412 0.9137' };
const GREY = { r: '0.3608 0.5451 0.9020', g: '0.3569 0.5412 0.8902', b: '0.3412 0.5137 0.8549' };

export interface HikuCharacterProps {
  mood: HikuMood;
  /** A surprise to play (a new `n` plays it again). */
  surprise?: { kind: HikuSurprise; n: number } | null;
  /** Look at this element (a hovered or focused starter); else at the pointer. */
  lookAt?: HTMLElement | null;
  /** A message was sent from here: the points shoot out (a new number plays it again). */
  sent?: number;
  /** The shared movement into the chat's waiting row (View Transitions). */
  transitionName?: string;
  className?: string;
}

export function HikuCharacter({ mood, surprise = null, lookAt = null, sent = 0, transitionName, className }: HikuCharacterProps) {
  // A span (display: block): it sits inside the home view's button, which may hold phrasing content only.
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const fxRef = useRef<HTMLCanvasElement | null>(null);
  const rvRef = useRef<HTMLCanvasElement | null>(null);
  const faceRef = useRef<HTMLSpanElement | null>(null);
  const engineRef = useRef<HikuCharacterEngine | null>(null);
  const moodRef = useRef(mood);
  moodRef.current = mood;
  const [look, setLook] = useState<'css' | 'points' | 'rive'>('css');
  const [fallback, setFallback] = useState<HikuCharacterFailure | 'unsupported' | 'chunk_load' | 'load_timeout' | undefined>(() =>
    hikuCharacterRuntime.supported() ? undefined : 'unsupported',
  );
  const [playing, setPlaying] = useState<HikuSurprise | null>(null);

  useEffect(() => {
    engineRef.current?.setMood(mood);
  }, [mood]);

  useEffect(() => {
    if (sent) engineRef.current?.send();
  }, [sent]);

  // A surprise: the CSS movement and the engine's part, once.
  useEffect(() => {
    if (!surprise) return undefined;
    setPlaying(surprise.kind);
    engineRef.current?.surprise(surprise.kind);
    const timer = window.setTimeout(() => setPlaying(null), HIKU_SURPRISE_MS[surprise.kind]);
    return () => window.clearTimeout(timer);
  }, [surprise]);

  // The engine, after the page has painted.
  useEffect(() => {
    if (!hikuCharacterRuntime.supported()) return undefined;
    let cancelled = false;
    let settled = false;
    let engine: HikuCharacterEngine | null = null;
    const giveUp = (reason: NonNullable<typeof fallback>): void => {
      settled = true;
      setFallback(reason);
    };
    const timeout = window.setTimeout(() => {
      if (!settled) giveUp('load_timeout');
    }, HIKU_LOAD_TIMEOUT_MS);
    const media = window.matchMedia(REDUCED_MOTION);
    const onMotion = (): void => engine?.setReducedMotion(media.matches);
    media.addEventListener?.('change', onMotion);
    const start = (): void => {
      if (cancelled) return;
      const host = hostRef.current;
      const fx = fxRef.current;
      const rv = rvRef.current;
      if (!host || !fx || !rv) return;
      hikuCharacterRuntime
        .load()
        .then((module) => {
          if (cancelled || settled) return;
          setLook('points');
          engine = module.startHikuCharacter({
            host,
            fx,
            rv,
            mood: moodRef.current,
            reducedMotion: media.matches,
            onReady: () => {
              if (cancelled) return;
              // Even after the time limit: a body that is drawing is shown, never left drawing unseen.
              settled = true;
              window.clearTimeout(timeout);
              setFallback(undefined);
              setLook('rive');
            },
            onFail: (reason) => {
              if (cancelled) return;
              giveUp(reason);
              window.clearTimeout(timeout);
              if (reason === 'canvas_unsupported' || reason === 'frame_error') setLook('css');
            },
          });
          engineRef.current = engine;
        })
        .catch(() => {
          if (!cancelled) giveUp('chunk_load');
        });
    };
    const hasIdle = typeof window.requestIdleCallback === 'function';
    const idle = hasIdle ? window.requestIdleCallback(start, { timeout: 1200 }) : window.setTimeout(start, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      if (hasIdle) window.cancelIdleCallback(idle);
      else window.clearTimeout(idle);
      media.removeEventListener?.('change', onMotion);
      engine?.stop();
      engineRef.current = null;
    };
  }, []);

  // Where the eyes look: the hovered or focused starter, else the pointer. Written straight to the
  // face's style (no render per move), at most once a frame.
  useEffect(() => {
    const host = hostRef.current;
    const face = faceRef.current;
    if (!host || !face) return undefined;
    let raf = 0;
    let pointer: { x: number; y: number } | null = null;
    const apply = (): void => {
      raf = 0;
      const box = host.getBoundingClientRect();
      const centre = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      let target = pointer;
      if (lookAt) {
        const b = lookAt.getBoundingClientRect();
        target = { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      }
      const { x, y } = hikuLook(centre, target);
      face.style.setProperty('--lx', x.toFixed(3));
      face.style.setProperty('--ly', y.toFixed(3));
      host.toggleAttribute('data-following', Boolean(target));
    };
    const schedule = (): void => {
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const onMove = (event: PointerEvent): void => {
      pointer = { x: event.clientX, y: event.clientY };
      engineRef.current?.wake(pointer);
      schedule();
    };
    const onLeave = (): void => {
      pointer = null;
      engineRef.current?.wake(null);
      schedule();
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave, { passive: true });
    schedule();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
    };
  }, [lookAt]);

  const style = (transitionName ? { viewTransitionName: transitionName } : {}) as CSSProperties;
  return (
    <span
      ref={hostRef}
      className={`hiku-char${className ? ` ${className}` : ''}`}
      aria-hidden="true"
      data-hiku-character=""
      data-hiku-mark=""
      data-mood={mood}
      data-look={look}
      data-fallback={fallback}
      data-surprise={playing ?? undefined}
      style={style}
    >
      <canvas ref={fxRef} className="hiku-char__fx" />
      <span className="hiku-char__core">
        <span className="hiku-char__body" />
        <canvas ref={rvRef} className="hiku-char__rv" width={1} height={1} />
        <span ref={faceRef} className="hiku-char__face">
          <span className="hiku-char__eye" />
          <span className="hiku-char__eye" />
        </span>
      </span>
      {/* Two small Hikus for the "split" surprise (hidden otherwise), over the glow. */}
      {(['l', 'r'] as const).map((side) => (
        <span key={side} className="hiku-char__twin" data-side={side}>
          <span className="hiku-char__twin-eye" />
          <span className="hiku-char__twin-eye" />
        </span>
      ))}
      <svg className="hiku-char__filters" width="0" height="0" focusable="false">
        {(
          [
            ['hiku-char-tone', TONE],
            ['hiku-char-grey', GREY],
          ] as const
        ).map(([id, t]) => (
          <filter key={id} id={id} colorInterpolationFilters="sRGB">
            <feColorMatrix type="saturate" values="0" />
            <feComponentTransfer>
              <feFuncR type="table" tableValues={t.r} />
              <feFuncG type="table" tableValues={t.g} />
              <feFuncB type="table" tableValues={t.b} />
            </feComponentTransfer>
          </filter>
        ))}
      </svg>
    </span>
  );
}
