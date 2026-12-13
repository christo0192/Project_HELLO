import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  R1_BOOK_ORB_GREY,
  R1_BOOK_ORB_LOAD_TIMEOUT_MS,
  R1_BOOK_ORB_TONE,
  type R1BookOrbFailure,
  type R1BookOrbMode,
  type R1BookOrbRamp,
} from '../../lib/r1/r1-book-orb';
import type { R1BookOrbEngine } from './r1-book-orb-engine';
import { r1BookOrbRuntime } from './r1-book-orb-runtime';

interface R1BookOrbProps {
  /** How the orb looks now (`r1BookOrbMode` of the page's facts). */
  mode: R1BookOrbMode;
  /**
   * The page whose form events the orb follows, passively: typing in a field draws the shell in,
   * picking a time makes it bloom, any activity wakes an idle orb. Nothing here ever handles,
   * stops or delays an event.
   */
  scope: RefObject<HTMLElement | null>;
}

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/** A time radio of either booking page (`r1-book-time`, `r1-manage-time`). */
const isTimeRadio = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement && target.type === 'radio' && target.name.endsWith('-time');

/** A typed field: the details, never the honeypot (which a person never reaches). */
const isTypedField = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement &&
  (target.type === 'text' || target.type === 'email' || target.type === 'tel') &&
  target.name !== 'website';

/**
 * Lexy's orb on the booking pages: decoration only. It is `aria-hidden`, holds nothing focusable
 * and says nothing; the page is whole without it.
 *
 * The plain glowing core is drawn by CSS at once. When the browser can run the animated orb, the
 * engine chunk is loaded after the page has rendered: it draws the shell of points behind the core
 * and, once the Rive file is ready, the Rive orb replaces the core. If the chunk, the canvas, the
 * WASM or the file fails, or nothing is drawing within `R1_BOOK_ORB_LOAD_TIMEOUT_MS`, the core
 * simply stays: no message, no log.
 */
export function R1BookOrb({ mode, scope }: R1BookOrbProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const fxRef = useRef<HTMLCanvasElement | null>(null);
  const rvRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<R1BookOrbEngine | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  /** core: the plain core shows; points: the shell turns around it; rive: the Rive orb is drawn. */
  const [look, setLook] = useState<'core' | 'points' | 'rive'>('core');
  /** Why the core stayed (a test reads it; never shown). */
  const [fallback, setFallback] = useState<R1BookOrbFailure | undefined>(() =>
    r1BookOrbRuntime.supported() ? undefined : 'unsupported',
  );

  useEffect(() => {
    engineRef.current?.setMode(mode);
  }, [mode]);

  useEffect(() => {
    if (!r1BookOrbRuntime.supported()) return undefined;
    let cancelled = false;
    let settled = false;
    let engine: R1BookOrbEngine | null = null;
    const giveUp = (reason: R1BookOrbFailure): void => {
      settled = true;
      setFallback(reason);
    };
    const timeout = window.setTimeout(() => {
      if (!settled) giveUp('load_timeout');
    }, R1_BOOK_ORB_LOAD_TIMEOUT_MS);

    const media = window.matchMedia(REDUCED_MOTION);
    const onMotion = (): void => engine?.setReducedMotion(media.matches);
    media.addEventListener?.('change', onMotion);

    const start = (): void => {
      if (cancelled) return;
      const host = hostRef.current;
      const fx = fxRef.current;
      const rv = rvRef.current;
      if (!host || !fx || !rv) return;
      r1BookOrbRuntime
        .load()
        .then((module) => {
          if (cancelled || settled) return;
          setLook('points');
          engine = module.startR1BookOrb({
            host,
            fx,
            rv,
            mode: modeRef.current,
            reducedMotion: media.matches,
            onReady: () => {
              if (cancelled || settled) return;
              settled = true;
              window.clearTimeout(timeout);
              setLook('rive');
            },
            onFail: (reason) => {
              if (cancelled) return;
              giveUp(reason);
              window.clearTimeout(timeout);
              // A canvas or a frame that failed stops the points too; a missing Rive file does not.
              if (reason === 'canvas_unsupported' || reason === 'frame_error') setLook('core');
            },
          });
          engineRef.current = engine;
        })
        .catch(() => {
          if (!cancelled) giveUp('chunk_load');
        });
    };
    // After the page has painted and settled: the form never waits for the orb.
    const hasIdle = typeof window.requestIdleCallback === 'function';
    const idle = hasIdle ? window.requestIdleCallback(start, { timeout: 1500 }) : window.setTimeout(start, 200);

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

  // The page's own events, read passively and never handled: they only nudge the orb.
  useEffect(() => {
    const root = scope.current;
    if (!root) return undefined;
    const passive: AddEventListenerOptions = { passive: true };
    const onInput = (event: Event): void => {
      if (isTypedField(event.target)) engineRef.current?.typing();
      else engineRef.current?.wake();
    };
    const onChange = (event: Event): void => {
      if (isTimeRadio(event.target) && (event.target as HTMLInputElement).checked) engineRef.current?.pulse(1);
      else engineRef.current?.wake();
    };
    const onActivity = (): void => engineRef.current?.wake();
    root.addEventListener('input', onInput, passive);
    root.addEventListener('change', onChange, passive);
    root.addEventListener('keydown', onActivity, passive);
    root.addEventListener('pointerdown', onActivity, passive);
    root.addEventListener('pointermove', onActivity, passive);
    window.addEventListener('scroll', onActivity, passive);
    return () => {
      root.removeEventListener('input', onInput);
      root.removeEventListener('change', onChange);
      root.removeEventListener('keydown', onActivity);
      root.removeEventListener('pointerdown', onActivity);
      root.removeEventListener('pointermove', onActivity);
      window.removeEventListener('scroll', onActivity);
    };
  }, [scope]);

  return (
    <div ref={hostRef} className="r1-lexy__orb" aria-hidden="true" data-mode={mode} data-look={look} data-fallback={fallback}>
      <canvas ref={fxRef} className="r1-lexy__orb-fx" />
      <span className="r1-lexy__orb-core" />
      <canvas ref={rvRef} className="r1-lexy__orb-rv" width={1} height={1} />
      <R1BookOrbFilters />
    </div>
  );
}

/**
 * The two gradient maps the Rive canvas is drawn through on the light booking page (theme Option B,
 * 2026-12-13; the booking stylesheet picks one by the orb's mode): the Rive file's own colours cannot be
 * changed from code, so its light is read as grey and mapped onto the terracotta ramp, or onto the
 * grey ramp while a problem shows (`R1_BOOK_ORB_TONE`, `R1_BOOK_ORB_GREY`). The shape and the
 * motion are the file's own. Part of the orb, so aria-hidden with it.
 */
function R1BookOrbFilters() {
  const map = (id: string, tables: R1BookOrbRamp) => (
    <filter id={id} colorInterpolationFilters="sRGB">
      <feColorMatrix type="saturate" values="0" />
      <feComponentTransfer>
        <feFuncR type="table" tableValues={tables.r} />
        <feFuncG type="table" tableValues={tables.g} />
        <feFuncB type="table" tableValues={tables.b} />
      </feComponentTransfer>
    </filter>
  );
  return (
    <svg className="r1-lexy__orb-filters" width="0" height="0" focusable="false">
      {map('r1-lexy-orb-tone', R1_BOOK_ORB_TONE)}
      {map('r1-lexy-orb-grey', R1_BOOK_ORB_GREY)}
    </svg>
  );
}
