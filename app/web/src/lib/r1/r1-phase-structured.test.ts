import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  captionSpeakerFor,
  isLeadCardVisible,
  isR1ResumingPause,
  parseR1Phase,
  R1_PHASE_LABELS,
  R1_PHASES,
  type R1PhaseLabel,
} from './r1-phase';

/**
 * Slice S3 (design v3 5.3 and 7.6): the structured Lexy phases on the candidate page.
 *
 * The first block is a frozen copy of the vocabulary and labels on main (e0c0565e8): the role-play
 * page must read exactly as today. The second block is the new contract: `intro`, `qualify` and
 * `core` with the wording of 7.6, and the list equal to the worker's `R1Phase` enum (read from
 * `app/voice-livekit/r1_phases.py`, as `r1-phase.test.ts` does) plus the published-only
 * `paused_face` and the terminal `ended`.
 */

/** `R1_PHASES` on main, in order. */
const OLD_PHASES = [
  'pre_join',
  'opening',
  'icebreaker',
  'transition',
  'roleplay',
  'aside',
  'roleplay_exit',
  'wrapup',
  'closing',
  'finishing',
  'paused_disconnected',
  'aborted',
  'paused_media',
  'paused_face',
  'ended',
] as const;

/** `R1_PHASE_LABELS` on main. */
const OLD_LABELS: Record<(typeof OLD_PHASES)[number], R1PhaseLabel> = {
  pre_join: { label: 'Getting ready', detail: 'Your interviewer is about to join.' },
  opening: { label: 'Welcome', detail: 'Your interviewer is introducing the interview.' },
  icebreaker: { label: 'Getting to know you', detail: 'Talk through your background.' },
  transition: { label: 'Mock call briefing', detail: 'Your interviewer is setting up the mock call.' },
  roleplay: {
    label: 'Mock call',
    detail: 'You are the Program Advisor. The interviewer plays a prospective learner.',
  },
  aside: { label: 'Note from your interviewer', detail: 'The mock call is paused for a moment.' },
  roleplay_exit: {
    label: 'Mock call finished',
    detail: 'The interviewer is speaking as themselves again.',
  },
  wrapup: { label: 'Your questions', detail: 'Ask anything about the role or the next steps.' },
  closing: { label: 'Wrapping up', detail: 'The interview is ending.' },
  finishing: { label: 'Saving your interview', detail: 'Please keep this tab open.' },
  paused_disconnected: {
    label: 'Waiting for you',
    detail: 'The interview is paused until you reconnect.',
  },
  aborted: { label: 'Stopping early', detail: 'A technical problem on our side ended the interview.' },
  paused_media: {
    label: 'Interview paused',
    detail: 'Please turn on your camera and microphone to continue.',
  },
  paused_face: { label: 'Interview paused', detail: 'Your interviewer will continue in a moment.' },
  ended: { label: 'Interview complete', detail: 'Thank you for your time.' },
};

/** Design v3 7.6. */
const NEW_LABELS: Record<'intro' | 'qualify' | 'core', R1PhaseLabel> = {
  intro: { label: 'Getting started', detail: 'A few opening questions.' },
  qualify: { label: 'Questions about you', detail: 'A few short questions about your background.' },
  core: { label: 'Interview', detail: 'Your interviewer is asking about your experience.' },
};
const NEW_PHASES = Object.keys(NEW_LABELS);
const PAGE_ONLY = ['paused_face', 'ended'];

const WORKER_PHASES_FILE = resolve(process.cwd(), '..', 'voice-livekit', 'r1_phases.py');

/** The string values of `class R1Phase(...)` in the worker source, in declaration order. */
function workerPhaseValues(source: string): string[] {
  const start = source.search(/^class R1Phase\b/m);
  if (start === -1) return [];
  const values: string[] = [];
  for (const line of source.slice(start).split(/\r?\n/).slice(1)) {
    if (/^\S/.test(line)) break; // the next top-level statement ends the class body
    const member = /^ {4}[A-Z_]+ = "([a-z_]+)"/.exec(line);
    if (member) values.push(member[1]);
  }
  return values;
}

const labels = R1_PHASE_LABELS as unknown as Readonly<Record<string, R1PhaseLabel | undefined>>;
const phases = R1_PHASES as readonly string[];

describe('role-play phases on the candidate page are unchanged', () => {
  it('keeps every phase of today, in the same order', () => {
    expect(phases.filter((phase) => (OLD_PHASES as readonly string[]).includes(phase))).toEqual([
      ...OLD_PHASES,
    ]);
  });

  it('adds no phase other than the three structured ones', () => {
    const added = phases.filter((phase) => !(OLD_PHASES as readonly string[]).includes(phase));
    for (const phase of added) expect(NEW_PHASES).toContain(phase);
  });

  it('keeps every label and detail of today', () => {
    for (const phase of OLD_PHASES) expect(labels[phase]).toEqual(OLD_LABELS[phase]);
  });

  it('keeps the lead card, the caption speaker and the resuming pauses as today', () => {
    const leadCard = ['transition', 'roleplay', 'aside'];
    for (const phase of OLD_PHASES) {
      expect(isLeadCardVisible(phase, null)).toBe(leadCard.includes(phase));
      expect(captionSpeakerFor(phase)).toBe(phase === 'roleplay' ? 'learner' : 'interviewer');
      expect(isR1ResumingPause(phase)).toBe(
        ['paused_disconnected', 'paused_media', 'paused_face'].includes(phase),
      );
      expect(parseR1Phase(phase)).toBe(phase);
    }
  });
});

describe('structured phases (design v3 5.3, 7.6)', () => {
  it('lists intro, qualify and core', () => {
    for (const phase of NEW_PHASES) expect(phases).toContain(phase);
  });

  it('gives them the wording of the design', () => {
    for (const phase of NEW_PHASES) {
      expect(labels[phase]).toEqual(NEW_LABELS[phase as keyof typeof NEW_LABELS]);
    }
  });

  it('never repeats the wording of a role-play phase', () => {
    const rolePlay = new Set(
      ['transition', 'roleplay', 'aside', 'roleplay_exit'].map((phase) => OLD_LABELS[phase as 'roleplay'].label),
    );
    for (const phase of NEW_PHASES) {
      const copy = labels[phase];
      expect(copy).toBeDefined();
      expect(rolePlay.has(copy?.label ?? '')).toBe(false);
      expect(`${copy?.label} ${copy?.detail}`).not.toMatch(/mock call|learner|role-?play/i);
    }
  });

  it('parses them, never shows the lead card for them, and captions them as the interviewer', () => {
    for (const phase of NEW_PHASES) {
      const parsed = parseR1Phase(phase);
      expect(parsed).toBe(phase);
      expect(isLeadCardVisible(parsed, null)).toBe(false);
      expect(isR1ResumingPause(parsed)).toBe(false);
      expect(captionSpeakerFor(parsed)).toBe('interviewer');
      for (const pause of ['paused_disconnected', 'paused_media', 'paused_face'] as const) {
        expect(isLeadCardVisible(pause, parsed)).toBe(false);
      }
    }
  });

  it('equals the worker enum plus paused_face and ended', () => {
    expect(existsSync(WORKER_PHASES_FILE)).toBe(true);
    const worker = workerPhaseValues(readFileSync(WORKER_PHASES_FILE, 'utf8'));
    for (const phase of NEW_PHASES) expect(worker).toContain(phase);
    expect(new Set(phases)).toEqual(new Set([...worker, ...PAGE_ONLY]));
    expect(phases).toHaveLength(worker.length + PAGE_ONLY.length);
  });
});
