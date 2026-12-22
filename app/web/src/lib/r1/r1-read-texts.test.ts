import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('livekit-client', () => ({
  ParticipantKind: { STANDARD: 0, INGRESS: 1, EGRESS: 2, SIP: 3, AGENT: 4 },
}));

import { parseReadText, R1_READ_TEXT_ATTRIBUTE, trustedReadText } from './r1-agent';
import { R1_READ_TEXT_IDS, R1_READ_TEXTS } from './r1-read-texts';

/**
 * Design v2 section 0.5 and the passages: the four read-aloud passages are frozen, and the voice
 * fixture and the web copy are identical. The voice fixture is read as text (no worker code runs);
 * a missing file fails the test, it does not skip it. The passage words below are the design's own.
 */

const VOICE_FIXTURE = resolve(process.cwd(), '..', 'voice-livekit', 'tests', 'fixtures', 'r1_read_texts.json');

const DESIGN_P1 =
  'Most mornings start the same way. I make a cup of tea, check the weather, and plan the day ahead. ' +
  'When it rains, the traffic is slow, so I leave a little earlier. On weekends I like to cook something ' +
  'new, call my family, and take a long walk in the evening. It is simple, but it keeps me steady.';

describe('read-aloud passages (independent)', () => {
  it('the web copy is the voice fixture, word for word, with exactly p1..p4', () => {
    const fixture = JSON.parse(readFileSync(VOICE_FIXTURE, 'utf8')) as Record<string, string>;
    expect([...R1_READ_TEXT_IDS]).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(Object.keys(fixture).sort()).toEqual(['p1', 'p2', 'p3', 'p4']);
    for (const id of R1_READ_TEXT_IDS) {
      expect(R1_READ_TEXTS[id]).toBe(fixture[id]);
    }
    expect(R1_READ_TEXTS.p1).toBe(DESIGN_P1);
  });

  it('the attribute is named readtext', () => {
    expect(R1_READ_TEXT_ATTRIBUTE).toBe('readtext');
  });

  it('only the four ids parse; anything else is null', () => {
    for (const id of R1_READ_TEXT_IDS) expect(parseReadText(id)).toBe(id);
    for (const bad of ['', 'p0', 'p5', 'P1', ' p1', 'p1 ', 'Most mornings', null, undefined, 1, {}, ['p1']]) {
      expect(parseReadText(bad)).toBeNull();
    }
  });

  it('only the interviewer agent may set it', () => {
    expect(trustedReadText({ kind: 4, attributes: { [R1_READ_TEXT_ATTRIBUTE]: 'p2' } })).toBe('p2');
    expect(trustedReadText({ kind: 0, attributes: { [R1_READ_TEXT_ATTRIBUTE]: 'p2' } })).toBeNull();
    expect(trustedReadText({ kind: 4, attributes: { [R1_READ_TEXT_ATTRIBUTE]: '' } })).toBeNull();
    expect(trustedReadText({ kind: 4 })).toBeNull();
    expect(trustedReadText(null)).toBeNull();
  });
});
