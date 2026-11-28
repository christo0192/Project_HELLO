/**
 * M037 S05: every staged outcome sentence (yes, conditional yes, both no lines, confirmations)
 * stays out of the scorer input, including each meaningful cut, while legacy masking is byte
 * for byte what it was. The cases are shared with the worker
 * (app/voice-livekit/tests/test_r1_staged_commitment.py) through one fixture.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  maskCommitmentLines, maskR1Turns, maskStagedCommitmentLines, R1_COMMITMENT_MASK, type R1Turn,
} from '../lib/r1/transcript.js';

interface MaskCase { id: string; text: string; staged: string; worker: boolean }
interface MaskFixture { decision_maker: string; mask_token: string; cases: MaskCase[] }

const FIXTURE = JSON.parse(readFileSync(
  fileURLToPath(new URL('./fixtures/r1-staged-outcome-masks.json', import.meta.url)), 'utf8',
)) as MaskFixture;

function expected(item: MaskCase): string {
  return item.staged.split(FIXTURE.mask_token).join(R1_COMMITMENT_MASK);
}

function roleplayTurn(index: number, text: string, speaker: R1Turn['speaker'] = 'bot'): R1Turn {
  return { index, speaker, phase: 'roleplay', interrupted: false, text };
}

describe('S05 staged outcome masks (shared fixture)', () => {
  it('covers the outcome lines, their cut points and ordinary learner speech', () => {
    expect(FIXTURE.cases.length).toBeGreaterThan(60);
    expect(FIXTURE.cases.some((item) => item.id.startsWith('ordinary-'))).toBe(true);
    expect(FIXTURE.cases.some((item) => item.id.includes('@'))).toBe(true);
  });

  it.each(FIXTURE.cases.map((item) => [item.id, item] as const))(
    'hides %s in a staged session exactly as the worker does', (_id, item) => {
      expect(maskStagedCommitmentLines(item.text)).toBe(expected(item));
      const [turn] = maskR1Turns([roleplayTurn(1, item.text)], null, 'staged_v1');
      expect(turn.text).toBe(expected(item));
    },
  );

  it('never masks candidate speech, even when it repeats an outcome sentence', () => {
    const text = "Yes, I'd like to enrol. Please send me the enrolment link and the next steps.";
    const [turn] = maskR1Turns([roleplayTurn(1, text, 'candidate')], null, 'staged_v1');
    expect(turn.text).toBe(text);
  });

  it('keeps legacy masking byte-identical for every fixture text', () => {
    const turns = FIXTURE.cases.map((item, index) => roleplayTurn(index, item.text));
    const legacy = maskR1Turns(turns, 'Ava');
    expect(JSON.stringify(maskR1Turns(turns, 'Ava', 'legacy'))).toBe(JSON.stringify(legacy));
    legacy.forEach((turn, index) => expect(turn.text).toBe(maskCommitmentLines(turns[index].text)));
    // The staged-only no lines stay visible to a legacy session's scorer, as before.
    const noAsk = FIXTURE.cases.find((item) => item.id === 'ST-NO-ASK');
    expect(noAsk).toBeDefined();
    expect(maskCommitmentLines(noAsk!.text)).toBe(noAsk!.text);
  });
});
