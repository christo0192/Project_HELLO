import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anchorClock, type R1Clock } from '../../lib/r1/r1-clock';
import { createR1MeetFeed } from '../../lib/r1/r1-meet-feed';
import { R1_NO_PHASE_LABELS, R1_PHASE_LABELS, type R1Phase } from '../../lib/r1/r1-phase';
import {
  R1_MEET_INTERVIEWER_NAME,
  R1_MEET_STATE_WORDS,
  R1_MEET_TILE_COPY,
} from '../candidate-r1/r1-meet-copy';
import { R1_SCENARIO_COPY } from '../candidate-r1/r1-scenario';
import type { MeetStage } from '../candidate-r1/R1MeetTile';
import type { R1GlowEngineDeps } from './glow-engine';
import { lookOf, R1_GLOW_LOAD_TIMEOUT_MS } from './glow-look';
import {
  R1MeetGlowBoundary,
  R1MeetGlowTile,
  type R1MeetGlowTileProps,
} from './R1MeetGlowTile';

type EngineModule = typeof import('./glow-engine');

/** A stand-in engine chunk: records what it was given, never draws. */
function fakeEngine(behaviour: 'ready' | 'fail' = 'ready') {
  const started: R1GlowEngineDeps[] = [];
  const stop = vi.fn();
  const module = {
    startR1MeetGlowEngine: (deps: R1GlowEngineDeps) => {
      started.push(deps);
      if (behaviour === 'ready') deps.onReady();
      else deps.onFail('riv_shape');
      return { stop };
    },
  } as unknown as EngineModule;
  return { started, stop, load: () => Promise.resolve(module) };
}

const LEAD = 'Meera Iyer';

function renderTile(overrides: Partial<R1MeetGlowTileProps> = {}) {
  const engine = fakeEngine();
  const onFallback = vi.fn();
  const props: R1MeetGlowTileProps = {
    stage: { name: 'live' },
    phase: 'icebreaker' as R1Phase | null,
    agentPresent: true,
    leadName: LEAD,
    leadVisible: false,
    roleplayClock: null as R1Clock | null,
    feed: createR1MeetFeed(),
    onFallback,
    loadEngine: engine.load,
    ...overrides,
  };
  const view = render(<R1MeetGlowTile {...props} />);
  return { ...view, engine, onFallback, props };
}

const root = () => document.querySelector('section[data-tile="glow"]') as HTMLElement;

afterEach(() => {
  vi.useRealTimers();
});

/** Every stage the page can be in, with the heading it must show (the classic tile's own table). */
const STAGES: Array<[string, MeetStage, string, string | null]> = [
  ['idle without a ticket', { name: 'idle', reason: 'no_ticket' }, R1_MEET_TILE_COPY.idle.title, R1_MEET_TILE_COPY.idle.body],
  ['idle with the switch off', { name: 'idle', reason: 'disabled' }, R1_MEET_TILE_COPY.idle.title, R1_MEET_TILE_COPY.idle.body],
  ['connecting', { name: 'connecting', preparing: false }, R1_MEET_TILE_COPY.connecting.title, R1_MEET_TILE_COPY.connecting.body],
  ['preparing', { name: 'connecting', preparing: true }, R1_MEET_TILE_COPY.connecting.title, R1_MEET_TILE_COPY.connecting.body],
  ['live', { name: 'live' }, R1_MEET_TILE_COPY.live.title, null],
  ['ended by the agent', { name: 'ended', reason: 'agent_ended' }, R1_MEET_TILE_COPY.ended.agent_ended.title, R1_MEET_TILE_COPY.ended.agent_ended.body],
  ['aborted', { name: 'ended', reason: 'aborted' }, R1_MEET_TILE_COPY.ended.aborted.title, R1_MEET_TILE_COPY.ended.aborted.body],
  ['disconnected', { name: 'ended', reason: 'disconnected' }, R1_MEET_TILE_COPY.ended.disconnected.title, R1_MEET_TILE_COPY.ended.disconnected.body],
  ['unavailable (claimed)', { name: 'unavailable', reason: 'claimed' }, R1_MEET_TILE_COPY.unavailable.title, R1_MEET_TILE_COPY.unavailable.body],
  ['unavailable (no audio)', { name: 'unavailable', reason: 'no_audio' }, R1_MEET_TILE_COPY.unavailable.title, R1_MEET_TILE_COPY.unavailable.body],
];

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

/** All the text the glow tile may ever show: the classic tile's set, the name line and the state words. */
const ALLOWED = new Set<string>([
  ...strings(R1_MEET_TILE_COPY),
  ...Object.values(R1_PHASE_LABELS).map((copy) => copy.label),
  ...Object.values(R1_NO_PHASE_LABELS).map((copy) => copy.label),
  ...strings(R1_SCENARIO_COPY),
  ...Object.values(R1_MEET_STATE_WORDS),
  R1_MEET_INTERVIEWER_NAME,
  LEAD,
]);

function textNodes(element: HTMLElement): string[] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const found: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent?.trim();
    if (text) found.push(text);
  }
  return found;
}

describe('the same words as the classic tile', () => {
  it.each(STAGES)('%s: the same heading, body, data-state and data-reason', (_name, stage, title, body) => {
    renderTile({ stage });
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    if (body) expect(screen.getByText(body)).toBeInTheDocument();
    expect(root()).toHaveAttribute('data-state', stage.name);
    const reason = 'reason' in stage ? stage.reason : stage.name === 'connecting' && stage.preparing ? 'preparing' : null;
    if (reason) expect(root()).toHaveAttribute('data-reason', reason);
    else expect(root()).not.toHaveAttribute('data-reason');
  });

  it.each(STAGES)('%s: shows only allowed text (never a candidate name)', (_name, stage) => {
    renderTile({ stage, leadVisible: true, phase: 'transition', roleplayClock: anchorClock(480, performance.now()) });
    for (const text of textNodes(root())) {
      const allowed = ALLOWED.has(text) || /^Mock call · /.test(text);
      expect(allowed, `unexpected text "${text}"`).toBe(true);
    }
  });

  it('names the interviewer from the one constant, with her role', () => {
    renderTile();
    expect(screen.getByText(R1_MEET_INTERVIEWER_NAME)).toBeInTheDocument();
    expect(screen.getByText(R1_MEET_TILE_COPY.eyebrow)).toBeInTheDocument();
    expect(R1_MEET_INTERVIEWER_NAME).toBe('Lexy');
  });

  it('live: the phase label in a polite status, the briefing card and the clock, as the classic tile', () => {
    const { rerender, props } = renderTile({ agentPresent: false, phase: null });
    expect(screen.getByRole('status')).toHaveTextContent(R1_NO_PHASE_LABELS.waiting.label);
    rerender(
      <R1MeetGlowTile
        {...props}
        phase="transition"
        leadVisible
        roleplayClock={anchorClock(480, performance.now())}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(R1_PHASE_LABELS.transition.label);
    const card = screen.getByRole('region', { name: R1_SCENARIO_COPY.heading });
    expect(card).toHaveTextContent(LEAD);
    expect(card).toHaveTextContent(R1_SCENARIO_COPY.intro);
    expect(card).toHaveTextContent(R1_SCENARIO_COPY.price);
    expect(screen.getByRole('timer')).toHaveTextContent('Mock call · 8 min left');
    expect(root()).toHaveAttribute('data-card', 'full');
    rerender(<R1MeetGlowTile {...props} phase="roleplay" leadVisible roleplayClock={anchorClock(480, performance.now())} />);
    expect(screen.getByRole('region', { name: R1_SCENARIO_COPY.heading })).toHaveClass('r1-scenario--compact');
    expect(root()).toHaveAttribute('data-card', 'compact');
  });

  it('paused for the camera or microphone: the label says so, the briefing card follows the resumed phase', () => {
    renderTile({ phase: 'paused_media', leadVisible: true, roleplayClock: anchorClock(480, performance.now()) });
    expect(screen.getByRole('status')).toHaveTextContent(R1_PHASE_LABELS.paused_media.label);
    expect(screen.getByRole('status')).toHaveTextContent('Interview paused');
    expect(root()).toHaveAttribute('data-card', 'compact');
  });

  it('has no control to press', () => {
    renderTile({ leadVisible: true, phase: 'transition' });
    expect(root().querySelectorAll('button, a, input, select, textarea, [tabindex]')).toHaveLength(0);
  });

  it('starts with no state word: nothing is claimed before the engine measures anything', () => {
    renderTile();
    const word = root().querySelector('.r1-glow__word')!;
    expect(word.textContent).toBe('');
    expect(word).toHaveClass('is-empty');
  });
});

describe('looks', () => {
  it('maps every stage to a look: glow on only for live and a finished interview', () => {
    expect(lookOf({ name: 'idle', reason: 'no_ticket' })).toBe('idle');
    expect(lookOf({ name: 'connecting', preparing: false })).toBe('connecting');
    expect(lookOf({ name: 'live' })).toBe('live');
    expect(lookOf({ name: 'ended', reason: 'agent_ended' })).toBe('ended');
    expect(lookOf({ name: 'ended', reason: 'aborted' })).toBe('problem');
    expect(lookOf({ name: 'ended', reason: 'disconnected' })).toBe('problem');
    expect(lookOf({ name: 'unavailable', reason: 'no_audio' })).toBe('problem');
  });
});

describe('the engine', () => {
  it('is loaded once, handed the elements and the feed, and reads the current stage each frame', async () => {
    const feed = createR1MeetFeed();
    const { engine, rerender, props } = renderTile({ feed, stage: { name: 'connecting', preparing: false } });
    await act(async () => undefined);
    expect(engine.started).toHaveLength(1);
    const deps = engine.started[0];
    expect(deps.feed).toBe(feed);
    expect(deps.orbCanvas.tagName).toBe('CANVAS');
    expect(deps.fxCanvas.tagName).toBe('CANVAS');
    expect(deps.view()).toEqual({ live: false, look: 'connecting' });
    rerender(<R1MeetGlowTile {...props} stage={{ name: 'live' }} />);
    expect(deps.view()).toEqual({ live: true, look: 'live' });
    rerender(<R1MeetGlowTile {...props} stage={{ name: 'ended', reason: 'agent_ended' }} />);
    expect(deps.view()).toEqual({ live: false, look: 'ended' });
    expect(engine.started).toHaveLength(1);
  });

  it('is stopped on unmount', async () => {
    const { engine, unmount } = renderTile();
    await act(async () => undefined);
    unmount();
    expect(engine.stop).toHaveBeenCalledTimes(1);
  });

  it('a chunk that fails to load falls back once, with the chunk_load label', async () => {
    const onFallback = vi.fn();
    renderTile({ onFallback, loadEngine: () => Promise.reject(new Error('404')) });
    await act(async () => undefined);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledWith('chunk_load');
  });

  it('an engine that fails (Rive, WASM, canvas, a frame) falls back with its label', async () => {
    const onFallback = vi.fn();
    const failing = fakeEngine('fail');
    renderTile({ onFallback, loadEngine: failing.load });
    await act(async () => undefined);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledWith('riv_shape');
    expect(failing.stop).toHaveBeenCalled();
  });

  it('an engine that never gets drawing falls back after the load timeout', async () => {
    vi.useFakeTimers();
    const onFallback = vi.fn();
    renderTile({ onFallback, loadEngine: () => new Promise<EngineModule>(() => undefined) });
    act(() => {
      vi.advanceTimersByTime(R1_GLOW_LOAD_TIMEOUT_MS - 1);
    });
    expect(onFallback).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onFallback).toHaveBeenCalledWith('load_timeout');
  });

  it('a ready engine cancels the timeout', async () => {
    vi.useFakeTimers();
    const { onFallback } = renderTile();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(R1_GLOW_LOAD_TIMEOUT_MS * 2);
    });
    expect(onFallback).not.toHaveBeenCalled();
  });
});

describe('the boundary', () => {
  function Boom(): never {
    throw new Error('render failed');
  }

  it('turns a render error into one fallback and renders nothing in its place', () => {
    const onFallback = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { container } = render(
      <R1MeetGlowBoundary onFallback={onFallback}>
        <Boom />
      </R1MeetGlowBoundary>,
    );
    expect(onFallback).toHaveBeenCalledWith('render_error');
    expect(container.innerHTML).toBe('');
    error.mockRestore();
  });
});
