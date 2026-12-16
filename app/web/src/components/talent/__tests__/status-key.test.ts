/**
 * M045 S9: the display status key lives in ./status-key.ts, one module the API's list read model
 * compiles too (a byte-identical copy, pinned by the API test candidate-facts-status-key.test.ts).
 * These tests pin the cases both packages share, and that the page's own helpers (the badge key,
 * the arriving-shell flag, the date added) agree with the shared functions for every combination
 * the read model stores.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addedAtOf, candidateStatusKeyOf, isInFlightShellOf, viewerPhoneStateReason } from '../status-key';
import { candidateStatusKey } from '../status';
import { candidateAddedAt, isInFlightShell } from '../candidateFilters';
import type { Candidate } from '../../../types';

interface KeyCase {
  status: string | null;
  phone_state: string | null;
  phone_state_reason: string | null;
  key: string;
  viewer_key: string;
}
const cases = JSON.parse(
  // The repo's pattern for a web test that reads a file (theme.test.ts, global-palette.test.ts): the
  // package root is the working directory; import.meta.url is not a file URL under jsdom.
  readFileSync(resolve(process.cwd(), 'src/components/talent/status-key.cases.json'), 'utf8'),
) as { cases: KeyCase[] };

const STATUSES = ['new', 'queued', 'screening', 'screened', 'advanced', 'rejected', 'consent_declined', 'custom_state', '', ' queued ', null];
const PHONE_STATES = [
  null, '', 'pending_prereqs', 'eligible', 'scheduled', 'dialing', 'in_call', 'reconnecting', 'awaiting_retry', 'completed',
  'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled', 'bogus',
];
const REASONS = [null, 'screening_abandoned', 'assessment_aborted', 'no_answer_budget_exhausted', 'hr_cancelled', 'candidate_opt_out'];

describe('the shared status key cases', () => {
  it.each(cases.cases.map((c) => [`${String(c.status)} / ${String(c.phone_state)} / ${String(c.phone_state_reason)}`, c] as const))(
    '%s', (_label, c) => {
      const input = { status: c.status, phone_state: c.phone_state, phone_state_reason: c.phone_state_reason };
      expect(candidateStatusKeyOf(input)).toBe(c.key);
      expect(candidateStatusKeyOf({ ...input, phone_state_reason: viewerPhoneStateReason(c.phone_state_reason) })).toBe(c.viewer_key);
      // The page's own key (what the Filters panel and the bar count) is the shared one.
      expect(candidateStatusKey(input as never)).toBe(c.key);
    },
  );
});

describe('the page agrees with the shared functions for every combination the read model stores', () => {
  it(`status key: ${STATUSES.length * PHONE_STATES.length * REASONS.length} combinations`, () => {
    for (const status of STATUSES) for (const phone_state of PHONE_STATES) for (const phone_state_reason of REASONS) {
      const input = { status, phone_state, phone_state_reason };
      expect(candidateStatusKey(input as never), JSON.stringify(input)).toBe(candidateStatusKeyOf(input));
    }
  });

  it('arriving shell and date added', () => {
    const names = [null, '', '   ', 'Made Up', ' x '];
    const reviews = [null, 'processing', 'ready', 'needs_review', 'cancelled'];
    const intakes = [null, 'resume_parsing', 'phone_parsing'];
    for (const name of names) for (const resume_review of reviews) for (const intake_type of intakes) {
      const c = { name, resume_review, intake_type } as unknown as Candidate;
      expect(isInFlightShell(c), JSON.stringify(c)).toBe(isInFlightShellOf(c));
    }
    // The date added is the same for every status and phone state: created_at, or null when unreadable.
    for (const status of STATUSES) for (const phone_state of PHONE_STATES) {
      for (const created_at of ['2026-11-20T10:00:00.000Z', '2026-11-20T10:00:00.123456+00:00', 'not a date', '']) {
        const c = { status, phone_state, phone_state_reason: null, created_at } as unknown as Candidate;
        expect(candidateAddedAt(c), JSON.stringify(c)).toBe(addedAtOf(created_at));
        expect(candidateAddedAt(c), JSON.stringify(c)).toBe(created_at === 'not a date' || created_at === '' ? null : created_at);
      }
    }
  });
});
