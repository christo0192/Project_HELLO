/**
 * M045 S8: who is asking, for a page test.
 *
 * Pages read the identity the sign-in check already holds (`useAuthMe`, `useAuthRole`,
 * `useIsSharedViewer` in lib/auth.tsx); none asks GET /api/me itself. A page test sets
 * `signedIn.me` to the answer /api/me would have given the provider, and mocks the auth
 * module with `authModuleWith`, which derives every hook from that one answer the way
 * the provider does:
 *
 *   - `useAuthMe`: the answer as sent, or null;
 *   - `useAuthRole`: its role for staff, null for a shared viewer (never an app role);
 *   - `useIsSharedViewer`: whether it says `principal: 'shared_viewer'`.
 *
 * Everything else in the module is the real one. Use it as:
 *
 *   vi.mock('../lib/auth', async (importOriginal) =>
 *     (await import('../test/signed-in')).authModuleWith(await importOriginal()),
 *   );
 *
 * and set `signedIn.me` in `beforeEach`. Every fixture here is made up.
 */
import type * as AuthModule from '../lib/auth';
import type { MeResponse } from '../types';

export const signedIn: { me: MeResponse | null } = { me: null };

export function authModuleWith(actual: typeof AuthModule): typeof AuthModule {
  return {
    ...actual,
    useAuthMe: () => signedIn.me,
    useAuthRole: () => (signedIn.me && signedIn.me.principal !== 'shared_viewer' ? signedIn.me.role : null),
    useIsSharedViewer: () => signedIn.me?.principal === 'shared_viewer',
  };
}

export const ADMIN: MeResponse = { userId: 'u-admin', email: 'admin@example.com', role: 'admin', active: true };
export const INTERVIEWER: MeResponse = { userId: 'u-int', email: 'int@example.com', role: 'interviewer', active: true };
export const VIEWER: MeResponse = { userId: 'u-viewer', email: 'viewer@example.com', role: 'viewer', active: true };
/** What /api/me answers a shared viewer: the read-only role, and the principal. */
export const SHARED_VIEWER: MeResponse = {
  userId: 'shared-1',
  email: 'person@example.com',
  role: 'viewer',
  active: true,
  principal: 'shared_viewer',
};
