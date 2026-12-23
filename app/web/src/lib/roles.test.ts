/** lib/roles.ts: the one rule for the six staff pages (owner, 2026-12-22), an allow list. */
import { describe, expect, it } from 'vitest';
import type { MembershipRole } from '../types';
import { hasFullAccess } from './roles';

describe('hasFullAccess', () => {
  it.each([
    ['admin', true],
    ['interviewer', true],
    ['viewer', false],
  ] as const)('%s: %s', (role, expected) => {
    expect(hasFullAccess(role)).toBe(expected);
  });

  it('is no while the role is not known (and for a shared viewer, whose role is null)', () => {
    expect(hasFullAccess(null)).toBe(false);
    expect(hasFullAccess(undefined)).toBe(false);
  });

  it('is an allow list: a role it does not name gets nothing', () => {
    for (const role of ['owner', 'Admin', 'interviewer ', '', 'constructor']) {
      expect(hasFullAccess(role as MembershipRole), role).toBe(false);
    }
  });
});
