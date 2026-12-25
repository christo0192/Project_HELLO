/**
 * No time pressure: the numbers the API and the voice worker must agree on.
 *
 *   - the API's 60-minute threshold (the over-60 warning, the join page cap) is the worker's one safety
 *     stop, `SAFETY_STOP_SECONDS` in app/voice-livekit/r1_structured_conductor.py;
 *   - the Recall call timer of a structured booking outlasts the structured worker: its residency
 *     (`STRUCTURED_RESIDENCY_SECONDS` in r1_structured_session.py) plus the no-show wait.
 *
 * The worker's constants are read from its source as literal lines, so a change on either side that
 * is not made on the other fails here. These two checks were written with the API tests of the change
 * and live in this file because they need both sides present.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { R1_MEET_STRUCTURED_CALL } from '../lib/r1/meet/profiles.js';
import { R1_STRUCTURED_SAFETY_STOP_MINUTES } from '../lib/r1/structured/estimate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const VOICE = path.resolve(here, '../../../voice-livekit');

function constantOf(file: string, name: string): number {
  const source = readFileSync(path.join(VOICE, file), 'utf8');
  const match = new RegExp(`^${name}\\s*(?::\\s*float\\s*)?=\\s*([0-9]+(?:\\.[0-9]+)?)\\s*$`, 'm').exec(source);
  expect(match, `${name} not found as a literal line in ${file}`).not.toBeNull();
  return Number(match![1]);
}

describe('structured interviews without time pressure: API and voice agree', () => {
  it("the API's 60-minute threshold is the worker's safety stop", () => {
    const stop = constantOf('r1_structured_conductor.py', 'SAFETY_STOP_SECONDS');
    expect(stop).toBe(3600);
    expect(R1_STRUCTURED_SAFETY_STOP_MINUTES * 60).toBe(stop);
  });

  it('the structured Recall call timer outlasts the structured worker and its no-show wait', () => {
    const residency = constantOf('r1_structured_session.py', 'STRUCTURED_RESIDENCY_SECONDS');
    const noShow = constantOf('r1_session.py', 'NO_SHOW_SECONDS');
    expect(residency).toBe(4680);
    expect(R1_MEET_STRUCTURED_CALL.inCallRecordingTimeoutSec).toBe(5400);
    expect(R1_MEET_STRUCTURED_CALL.inCallRecordingTimeoutSec).toBeGreaterThan(residency + noShow);
  });
});
