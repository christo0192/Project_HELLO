/**
 * Whether the signed-in person gets the Ask Hiku chat (design 8.1, rulings R2 and R3): only when GET
 * /api/me says `hiku: true` (absent means false) AND the role is interviewer or admin. A shared viewer
 * never does. With this false nothing of the chat is rendered: no nav item, and `/ask-hiku` is the
 * not-found page.
 */
import { hasFullAccess } from '../roles';
import type { MeResponse } from '../../types';

export function hikuEnabledFor(me: MeResponse | null | undefined): boolean {
  if (!me || me.hiku !== true) return false;
  if (me.principal === 'shared_viewer') return false;
  return hasFullAccess(me.role);
}
