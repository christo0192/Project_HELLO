/**
 * lib/roles.ts: the one rule for the six staff pages (owner, 2026-12-22): Ask Hiku, Dashboard, Candidates,
 * R1 interviews, Agents and Phone calendar, with the pages they open. An interviewer sees and does there
 * exactly what an admin does, for the whole company.
 *
 * NOT for Mission Control, Ashby Live Jobs, the Scorebar and their links, nor for Business impact,
 * Calibration and WhatsApp: those test `role === 'admin'` where they stand. Bot knowledge (M057) has its
 * own rule, lib/bot-knowledge.ts. An action follows the page it lives on.
 *
 * A UX gate only: the API checks the role on every call.
 */
import type { MembershipRole } from '../types';

/** An allow list on purpose: a role added later gets nothing until it is named here. */
const FULL_ACCESS_ROLES: ReadonlySet<MembershipRole> = new Set<MembershipRole>(['admin', 'interviewer']);

/** Whether this role has full access on the six staff pages. Unknown (null), and a shared viewer's null: no. */
export function hasFullAccess(role: MembershipRole | null | undefined): boolean {
  return role != null && FULL_ACCESS_ROLES.has(role);
}
