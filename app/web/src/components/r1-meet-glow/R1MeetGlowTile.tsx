import '@fontsource-variable/figtree/wght.css';
import '../../styles/r1-meet-glow.css';
import { Component, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { R1Clock } from '../../lib/r1/r1-clock';
import type { R1MeetFeed } from '../../lib/r1/r1-meet-feed';
import { R1_NO_PHASE_LABELS, R1_PHASE_LABELS, type R1Phase } from '../../lib/r1/r1-phase';
import type { R1ReadTextId } from '../../lib/r1/r1-read-texts';
import { R1ReadText } from '../candidate-r1/R1ReadText';
import { R1RoleplayTimer } from '../candidate-r1/R1RoleplayTimer';
import { R1ScenarioCard } from '../candidate-r1/R1ScenarioCard';
import { R1_MEET_INTERVIEWER_NAME, R1_MEET_TILE_COPY } from '../candidate-r1/r1-meet-copy';
import type { MeetStage } from '../candidate-r1/R1MeetTile';
import type { R1GlowEngine, R1GlowEngineView } from './glow-engine';
import type { R1GlowFailure } from './glow-fallback';
import type { R1GlowTuning } from './glow-governor';
import { lookOf, R1_GLOW_LOAD_TIMEOUT_MS } from './glow-look';

/** The 1280x720 stage the Recall bot renders and sends; any other window scales it to fit. */
const STAGE_W = 1280;
const STAGE_H = 720;

export interface R1MeetGlowTileProps {
  stage: MeetStage;
  phase: R1Phase | null;
  agentPresent: boolean;
  leadName: string | null;
  leadVisible: boolean;
  roleplayClock: R1Clock | null;
  /** The read-aloud passage the interviewer names (`readtext`), or null/absent for none. */
  readText?: R1ReadTextId | null;
  /** The live signals the room writes (r1-meet-feed.ts). */
  feed: R1MeetFeed;
  /** The glow tile cannot run: the page puts the classic tile back. Called at most once. */
  onFallback: (reason: R1GlowFailure) => void;
  /**
   * The governor's tuning from the page URL (glow-governor.ts D), read once when the engine starts;
   * absent = today's governor.
   */
  tuning?: Readonly<R1GlowTuning>;
  /** Test seam: how the engine chunk is loaded. */
  loadEngine?: () => Promise<typeof import('./glow-engine')>;
}

/** The machine reason a test reads from `data-reason`; never shown (as R1MeetTile). */
function reasonOf(stage: MeetStage): string | undefined {
  switch (stage.name) {
    case 'idle':
    case 'ended':
    case 'unavailable':
      return stage.reason;
    case 'connecting':
      return stage.preparing ? 'preparing' : undefined;
    default:
      return undefined;
  }
}

/** The same title and body as the classic tile, for every stage. */
function textOf(stage: MeetStage): { title: string; body: string | null } {
  switch (stage.name) {
    case 'idle':
      return R1_MEET_TILE_COPY.idle;
    case 'connecting':
      return R1_MEET_TILE_COPY.connecting;
    case 'live':
      return { title: R1_MEET_TILE_COPY.live.title, body: null };
    case 'ended':
      return R1_MEET_TILE_COPY.ended[stage.reason];
    case 'unavailable':
      return R1_MEET_TILE_COPY.unavailable;
  }
}

/**
 * The Meet camera tile, "V1 reworked" (owner-approved design, 2026-12-03): a Rive glowing orb with a
 * shell of points behind it, her current turn as a caption under it, and a right-hand column with
 * her name, role, what she is doing right now, the phase, the scenario facts and the role-play clock.
 *
 * Everything here is the classic tile's own wording (r1-meet-copy.ts, r1-phase.ts, the scenario
 * card and the role-play timer, reused as they are), plus the name line and the state word. The
 * tile still has no source for the candidate's name and no control to press.
 *
 * This component is plain layout. The drawing (Rive, the points, the frame loop, the caption and
 * the state word) is the engine chunk, loaded lazily on mount; if it cannot load or run, or this
 * component throws, `onFallback` puts the classic tile back (see R1MeetBridgePage).
 */
export function R1MeetGlowTile(props: R1MeetGlowTileProps) {
  const { stage, phase, agentPresent, leadName, leadVisible, roleplayClock, feed } = props;
  const readText = props.readText ?? null;
  const rootRef = useRef<HTMLElement | null>(null);
  const orbRef = useRef<HTMLCanvasElement | null>(null);
  const fxRef = useRef<HTMLCanvasElement | null>(null);
  const captionRef = useRef<HTMLDivElement | null>(null);
  const wordRef = useRef<HTMLParagraphElement | null>(null);
  const [scale, setScale] = useState(1);

  const live = stage.name === 'live';
  const look = lookOf(stage);
  const viewRef = useRef<R1GlowEngineView>({ live, look });
  viewRef.current = { live, look };
  const fallbackRef = useRef(props.onFallback);
  fallbackRef.current = props.onFallback;
  const loadRef = useRef(props.loadEngine);
  const tuningRef = useRef(props.tuning);

  // Scale the 1280x720 stage to the window (Recall's window is exactly that: scale 1).
  useLayoutEffect(() => {
    const fit = (): void => {
      const next = Math.min(window.innerWidth / STAGE_W, window.innerHeight / STAGE_H);
      setScale(Number.isFinite(next) && next > 0 ? next : 1);
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  // The engine: loaded once, stopped on unmount. Any failure is reported once.
  useEffect(() => {
    let cancelled = false;
    let engine: R1GlowEngine | null = null;
    let failed = false;
    const fail = (reason: R1GlowFailure): void => {
      if (failed || cancelled) return;
      failed = true;
      window.clearTimeout(timeout);
      engine?.stop();
      fallbackRef.current(reason);
    };
    const timeout = window.setTimeout(() => fail('load_timeout'), R1_GLOW_LOAD_TIMEOUT_MS);
    const root = rootRef.current;
    const orbCanvas = orbRef.current;
    const fxCanvas = fxRef.current;
    const caption = captionRef.current;
    const word = wordRef.current;
    if (!root || !orbCanvas || !fxCanvas || !caption || !word) {
      fail('render_error');
      return () => window.clearTimeout(timeout);
    }
    const load = loadRef.current ?? (() => import('./glow-engine'));
    load()
      .then((module) => {
        if (cancelled || failed) return;
        engine = module.startR1MeetGlowEngine({
          root,
          orbCanvas,
          fxCanvas,
          caption,
          word,
          feed,
          view: () => viewRef.current,
          onReady: () => window.clearTimeout(timeout),
          onFail: fail,
          // Only when the page has one: the default engine call is exactly as before.
          ...(tuningRef.current ? { tuning: tuningRef.current } : {}),
        });
        // An engine that failed while starting is stopped all the same.
        if (failed) engine.stop();
      })
      .catch(() => fail('chunk_load'));
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      engine?.stop();
    };
  }, [feed]);

  const { title, body } = textOf(stage);
  const label = phase
    ? R1_PHASE_LABELS[phase].label
    : R1_NO_PHASE_LABELS[agentPresent ? 'inProgress' : 'waiting'].label;
  const showLead = live && leadVisible;
  const card = showLead ? (phase === 'transition' ? 'full' : 'compact') : 'none';

  return (
    <section
      ref={rootRef}
      className="r1-glow"
      aria-labelledby="r1-meet-title"
      data-tile="glow"
      data-state={stage.name}
      data-reason={reasonOf(stage)}
      data-look={look}
      data-card={card}
    >
      <div className="r1-glow__stage" style={{ transform: `translate(-50%, -50%) scale(${scale})` }}>
        <canvas ref={fxRef} className="r1-glow__fx" width={700} height={520} aria-hidden="true" />
        <canvas ref={orbRef} className="r1-glow__orb" width={640} height={640} aria-hidden="true" />
        <div ref={captionRef} className="r1-glow__caption" aria-hidden="true" />
        <div className="r1-glow__col">
          <div className="r1-glow__who">
            <p className="r1-glow__name">{R1_MEET_INTERVIEWER_NAME}</p>
            <p className="r1-glow__role">{R1_MEET_TILE_COPY.eyebrow}</p>
          </div>
          <div className="r1-glow__mid">
            <p ref={wordRef} className="r1-glow__word is-empty" aria-hidden="true" />
            {live ? (
              <>
                <h1 id="r1-meet-title" className="r1-glow__hidden">
                  {title}
                </h1>
                <div
                  className="r1-phase r1-glow__phase"
                  data-phase={phase ?? (agentPresent ? 'unannounced' : 'none')}
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  <p className="r1-phase__label r1-glow__label">{label}</p>
                </div>
              </>
            ) : (
              <>
                <h1 id="r1-meet-title" className="r1-glow__label">
                  {title}
                </h1>
                {body !== null && <p className="r1-glow__body">{body}</p>}
              </>
            )}
          </div>
          {showLead && <R1ScenarioCard leadName={leadName} compact={phase !== 'transition'} />}
          {showLead && roleplayClock && (
            <R1RoleplayTimer clock={roleplayClock} running={phase === 'roleplay'} />
          )}
        </div>
        {live && <R1ReadText id={readText} className="r1-glow__read" />}
      </div>
    </section>
  );
}

interface R1MeetGlowBoundaryProps {
  children: ReactNode;
  onFallback: (reason: R1GlowFailure) => void;
}

/** Any render error in the glow tile puts the classic tile back; it never reaches the bridge page. */
export class R1MeetGlowBoundary extends Component<R1MeetGlowBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(): void {
    this.props.onFallback('render_error');
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
