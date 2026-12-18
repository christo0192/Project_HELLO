import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createR1MeetFeed } from '../../lib/r1/r1-meet-feed';
import type { R1Phase } from '../../lib/r1/r1-phase';
import { R1_READ_TEXT_IDS, R1_READ_TEXTS, type R1ReadTextId } from '../../lib/r1/r1-read-texts';
import type { R1GlowEngineDeps } from '../r1-meet-glow/glow-engine';
import { R1MeetGlowTile } from '../r1-meet-glow/R1MeetGlowTile';
import { R1MeetTile, type MeetStage } from './R1MeetTile';
import { R1ReadText } from './R1ReadText';

/**
 * Design v2 T1-T3, independent: the passage named by `readtext` is shown on BOTH tiles while live;
 * an empty, unknown or missing id shows nothing at all; the fade-in only runs when motion is allowed.
 */

type EngineModule = typeof import('../r1-meet-glow/glow-engine');

function engineLoader() {
  const module = {
    startR1MeetGlowEngine: (deps: R1GlowEngineDeps) => {
      deps.onReady();
      return { stop: vi.fn() };
    },
  } as unknown as EngineModule;
  return () => Promise.resolve(module);
}

function renderClassic(readText: R1ReadTextId | null, stage: MeetStage = { name: 'live' }) {
  return render(
    <R1MeetTile
      stage={stage}
      phase={'icebreaker' as R1Phase | null}
      agentPresent
      leadName={null}
      leadVisible={false}
      roleplayClock={null}
      readText={readText}
    />,
  );
}

function renderGlow(readText: R1ReadTextId | null, stage: MeetStage = { name: 'live' }) {
  return render(
    <R1MeetGlowTile
      stage={stage}
      phase={'icebreaker' as R1Phase | null}
      agentPresent
      leadName={null}
      leadVisible={false}
      roleplayClock={null}
      feed={createR1MeetFeed()}
      onFallback={vi.fn()}
      loadEngine={engineLoader()}
      readText={readText}
    />,
  );
}

describe('R1ReadText on the Meet tiles (independent)', () => {
  it('p1..p4: the whole passage is shown on the classic tile and on the glow tile', () => {
    for (const id of R1_READ_TEXT_IDS) {
      for (const view of [renderClassic(id), renderGlow(id)]) {
        const block = view.container.querySelector(`[data-read="${id}"]`);
        expect(block).not.toBeNull();
        expect(block?.textContent).toContain(R1_READ_TEXTS[id]);
        expect(block?.textContent).toContain('Please read this out loud');
        view.unmount();
      }
    }
  });

  it('empty, unknown or no id: nothing is added to either tile', () => {
    for (const id of [null, ...(['', 'p5', 'P1', ' p1'] as string[] as R1ReadTextId[])]) {
      const classic = renderClassic(id);
      const glow = renderGlow(id);
      expect(classic.container.querySelector('[data-read]')).toBeNull();
      expect(glow.container.querySelector('[data-read]')).toBeNull();
      expect(classic.container.querySelector('.r1-read')).toBeNull();
      expect(glow.container.querySelector('.r1-read')).toBeNull();
      classic.unmount();
      glow.unmount();
    }
  });

  it('the component alone renders nothing for a missing id', () => {
    const { container } = render(<R1ReadText id={undefined} />);
    expect(container.innerHTML).toBe('');
  });

  it('not live: the passage is not shown on either tile, whatever the stage', () => {
    const stages: MeetStage[] = [
      { name: 'idle', reason: 'no_ticket' },
      { name: 'connecting', preparing: false },
      { name: 'connecting', preparing: true },
      { name: 'ended', reason: 'agent_ended' },
      { name: 'ended', reason: 'aborted' },
      { name: 'ended', reason: 'disconnected' },
      { name: 'unavailable', reason: 'connect_failed' },
    ];
    for (const stage of stages) {
      for (const view of [renderClassic('p1', stage), renderGlow('p1', stage)]) {
        expect(view.container.querySelector('section')?.getAttribute('data-state')).toBe(stage.name);
        expect(view.container.querySelector('[data-read]')).toBeNull();
        expect(view.container.textContent).not.toContain(R1_READ_TEXTS.p1);
        view.unmount();
      }
    }
  });

  it('the fade-in only runs when the system allows motion (T3)', () => {
    const css = readFileSync(resolve(process.cwd(), 'src', 'styles', 'r1-read-text.css'), 'utf8');
    const outside = css.replace(/@media \(prefers-reduced-motion: no-preference\)\s*\{[\s\S]*?\}\s*\}/g, '');
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)/);
    expect(outside).not.toMatch(/animation\s*:/);
    expect(outside).not.toMatch(/transition\s*:/);
  });

  it('the passage text is at least 28 px on the classic tile (T1)', () => {
    const css = readFileSync(resolve(process.cwd(), 'src', 'styles', 'r1-read-text.css'), 'utf8');
    expect(css).toMatch(/\.r1-read__text\s*\{[^}]*font-size:\s*clamp\(28px/);
  });
});
