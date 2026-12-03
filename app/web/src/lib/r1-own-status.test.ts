import { describe, expect, it } from 'vitest';
import { R1_OWN_STATUS_PREFIX, r1OwnStatus, r1OwnStatusLine } from './r1-own-status';

const at = (iso: string) => `at ${iso}`;

describe('r1OwnStatus: the R1 interview’s own status (0156), never the candidate’s screening status', () => {
  it.each([
    ['advanced', null, 'selected', 'Selected'],
    ['pending_reject', '2026-12-04T10:00:00.000Z', 'reject_pending', 'Reject pending until at 2026-12-04T10:00:00.000Z'],
    ['rejected', null, 'rejected', 'Rejected'],
    ['pending_reject_cancelled', null, 'reject_cancelled', 'Reject cancelled by HR'],
  ])('%s reads as %s', (write, until, key, text) => {
    expect(r1OwnStatus({ status_write: write, pending_reject_until: until }, at)).toEqual({ key, text });
  });

  it('a pending reject without its time still says it is pending', () => {
    expect(r1OwnStatus({ status_write: 'pending_reject', pending_reject_until: null }, at)?.text).toBe('Reject pending');
  });

  it.each(['hold_flag', 'flag_off', 'human_review', 'round_not_final', 'decision_blocked', 'pending_reject_dropped', 'cas_lost', null, undefined])(
    '%s adds no words (Borderline is carried by the AI verdict; the rest were not applied)', (write) => {
      expect(r1OwnStatus({ status_write: write, pending_reject_until: null }, at)).toBeNull();
    },
  );

  it('is always said as R1’s, never in the candidate status words', () => {
    expect(r1OwnStatusLine(r1OwnStatus({ status_write: 'advanced' }))).toBe(`${R1_OWN_STATUS_PREFIX} Selected`);
    expect(R1_OWN_STATUS_PREFIX).toBe('R1 status:');
    expect(r1OwnStatusLine(null)).toBeNull();
    // The Logsheet's candidate status words are "Advanced" and "Rejected"; R1 says "Selected".
    expect(r1OwnStatus({ status_write: 'advanced' })?.text).not.toBe('Advanced');
  });
});
