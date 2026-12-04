/**
 * Owner 2026-12-04: the HR head renamed "role-play" to "mock call", and the Meet camera tile must
 * say "mock call" wherever it used to say role-play. This fails if ANY string either Meet tile (the
 * glow tile or the classic tile) can render says "role-play" or "role play", in its text, an
 * aria-label, a title or alt text, in any stage and any phase, with the scenario card and the clock
 * on; and it checks every copy constant the tiles draw from, the glow engine's state words and the
 * clock text included. Identifiers and wire values (`roleplay`, `R1RoleplayTimer`) are not text.
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anchorClock, roleplayClockText } from '../../lib/r1/r1-clock';
import { createR1MeetFeed } from '../../lib/r1/r1-meet-feed';
import { R1_NO_PHASE_LABELS, R1_PHASE_LABELS, R1_PHASES, type R1Phase } from '../../lib/r1/r1-phase';
import type { R1GlowEngineDeps } from '../r1-meet-glow/glow-engine';
import { R1MeetGlowTile } from '../r1-meet-glow/R1MeetGlowTile';
import { R1_MEET_INTERVIEWER_NAME, R1_MEET_STATE_WORDS, R1_MEET_TILE_COPY } from './r1-meet-copy';
import { R1_SCENARIO_COPY } from './r1-scenario';
import { R1MeetTile, type MeetStage } from './R1MeetTile';

const ROLE_PLAY = /role[\s-]?play/i;

const STAGES: MeetStage[] = [
  { name: 'idle', reason: 'no_ticket' },
  { name: 'idle', reason: 'disabled' },
  { name: 'connecting', preparing: false },
  { name: 'connecting', preparing: true },
  { name: 'live' },
  { name: 'ended', reason: 'agent_ended' },
  { name: 'ended', reason: 'aborted' },
  { name: 'ended', reason: 'disconnected' },
  { name: 'unavailable', reason: 'claimed' },
  { name: 'unavailable', reason: 'no_audio' },
  { name: 'unavailable', reason: 'connect_failed' },
];

const PHASES: Array<R1Phase | null> = [null, ...R1_PHASES];
/** A clock in minutes, under a minute, and at zero: every form of the clock text. */
const CLOCK_SECONDS = [480, 30, 0];

/** Every string in a value (nested objects and arrays included). */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

/** Everything a person or a screen reader gets from the page: text, and the labelling attributes. */
function rendered(): string[] {
  const out = [document.body.textContent ?? ''];
  for (const element of document.body.querySelectorAll('*')) {
    for (const name of ['aria-label', 'aria-description', 'aria-roledescription', 'title', 'alt', 'placeholder', 'aria-valuetext']) {
      const value = element.getAttribute(name);
      if (value) out.push(value);
    }
  }
  return out;
}

function glowEngine() {
  const module = {
    startR1MeetGlowEngine: (deps: R1GlowEngineDeps) => {
      deps.onReady();
      return { stop: () => undefined };
    },
  } as unknown as typeof import('../r1-meet-glow/glow-engine');
  return () => Promise.resolve(module);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('no Meet tile string says role-play (it is a "mock call")', () => {
  it('the check itself catches every spelling', () => {
    for (const bad of ['Role-play', 'role-play', 'Role play', 'ROLEPLAY', 'roleplay']) {
      expect(ROLE_PLAY.test(bad), bad).toBe(true);
    }
    expect(ROLE_PLAY.test('Mock call · 8 min left')).toBe(false);
  });

  it('every copy constant the tiles draw from', () => {
    const all = [
      ...strings(R1_MEET_TILE_COPY),
      ...strings(R1_MEET_STATE_WORDS),
      R1_MEET_INTERVIEWER_NAME,
      ...strings(R1_PHASE_LABELS),
      ...strings(R1_NO_PHASE_LABELS),
      ...strings(R1_SCENARIO_COPY),
      ...[600, 480, 61, 59, 30, 1, 0].map(roleplayClockText),
    ];
    expect(all.length).toBeGreaterThan(40);
    expect(all.filter((text) => ROLE_PLAY.test(text))).toEqual([]);
  });

  it('says "mock call" where it used to say role-play', () => {
    expect(R1_PHASE_LABELS.transition).toEqual({ label: 'Mock call briefing', detail: 'Your interviewer is setting up the mock call.' });
    expect(R1_PHASE_LABELS.roleplay.label).toBe('Mock call');
    expect(R1_PHASE_LABELS.aside.detail).toBe('The mock call is paused for a moment.');
    expect(R1_PHASE_LABELS.roleplay_exit.label).toBe('Mock call finished');
    expect(roleplayClockText(480)).toBe('Mock call · 8 min left');
    expect(roleplayClockText(30)).toBe('Mock call · under a minute left');
    expect(roleplayClockText(0)).toBe('Mock call · wrapping up');
    expect(R1_SCENARIO_COPY.heading).toBe('Your mock call');
    expect(R1_SCENARIO_COPY.inCharacter).toBe('The interviewer stays in character until they say, “Let’s pause the mock call here.”');
  });

  it('the classic tile, in every stage and phase, with the card and the clock on', () => {
    const offenders: string[] = [];
    for (const stage of STAGES) {
      for (const phase of PHASES) {
        for (const seconds of CLOCK_SECONDS) {
          render(
            <R1MeetTile
              stage={stage}
              phase={phase}
              agentPresent
              leadName="Meera Iyer"
              leadVisible
              roleplayClock={anchorClock(seconds, performance.now())}
            />,
          );
          for (const text of rendered()) if (ROLE_PLAY.test(text)) offenders.push(`${stage.name}/${phase}: ${text}`);
          cleanup();
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the glow tile, in every stage and phase, with the card and the clock on', () => {
    const offenders: string[] = [];
    let renders = 0;
    for (const stage of STAGES) {
      for (const phase of PHASES) {
        for (const seconds of CLOCK_SECONDS) {
          render(
            <R1MeetGlowTile
              stage={stage}
              phase={phase}
              agentPresent
              leadName="Meera Iyer"
              leadVisible
              roleplayClock={anchorClock(seconds, performance.now())}
              feed={createR1MeetFeed()}
              onFallback={() => undefined}
              loadEngine={glowEngine()}
            />,
          );
          renders += 1;
          for (const text of rendered()) if (ROLE_PLAY.test(text)) offenders.push(`${stage.name}/${phase}: ${text}`);
          cleanup();
        }
      }
    }
    expect(renders).toBe(STAGES.length * PHASES.length * CLOCK_SECONDS.length);
    expect(offenders).toEqual([]);
  });

  it('the check fails on the old wording (positive control)', () => {
    render(<p aria-label="Your role-play">Role-play · 8 min left</p>);
    expect(rendered().filter((text) => ROLE_PLAY.test(text))).toHaveLength(2);
  });
});
