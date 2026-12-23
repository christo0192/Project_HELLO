/**
 * The two role rules of M056 (lib/rbac.ts): who may see and do everything on the six staff pages, and who
 * is limited to the records they own. Both are allow lists, so a role nobody has defined gets nothing.
 */
import { describe, expect, it } from 'vitest';
import { hasFullAccess, isOwnerLimited, ownerFilterOf } from '../lib/rbac.js';

const NOT_A_ROLE = ['recruiter', 'Admin', 'admin ', 'service_role', '', null, undefined];
const NOBODY = '00000000-0000-0000-0000-000000000000';

describe('hasFullAccess', () => {
  it('is true for an admin and an interviewer, and for no one else', () => {
    expect(['admin', 'interviewer', 'viewer'].map(hasFullAccess)).toEqual([true, true, false]);
    for (const role of NOT_A_ROLE) expect(hasFullAccess(role), String(role)).toBe(false);
  });
});

describe('isOwnerLimited', () => {
  it('limits no staff role, and everything that is not one', () => {
    expect(['admin', 'interviewer', 'viewer'].map(isOwnerLimited)).toEqual([false, false, false]);
    for (const role of NOT_A_ROLE) expect(isOwnerLimited(role), String(role)).toBe(true);
  });
});

describe('ownerFilterOf', () => {
  it('is null (every record) for the three roles', () => {
    for (const appRole of ['admin', 'interviewer', 'viewer']) expect(ownerFilterOf({ id: 'u-1', appRole }), appRole).toBeNull();
  });

  it('is the caller\'s own id for any other role, and an id nobody has when there is no caller or no id: never null', () => {
    expect(ownerFilterOf({ id: 'u-1', appRole: 'recruiter' })).toBe('u-1');
    expect(ownerFilterOf({ id: 'u-1' })).toBe('u-1');
    for (const user of [null, undefined, {}, { appRole: 'recruiter' }, { id: '', appRole: 'recruiter' }]) {
      expect(ownerFilterOf(user)).toBe(NOBODY);
    }
  });
});
