/**
 * Ask Hiku: who may see Hiku at all, and the first name the model is given. Small and free of I/O so
 * the routes (and `/api/me`) can use it without loading the engine.
 */

import { isPilotUser, type HikuConfig } from './config.js';

/** The user a staff request is, for the visibility check and the turn. */
export interface HikuStaffUser {
  id: string;
  email: string | null;
  appRole: 'admin' | 'interviewer' | 'viewer';
  shared?: boolean;
}

/** Whether Hiku exists for this user at all: switched on, in the pilot list, interviewer or admin (D11, R2 Q3). */
export function hikuVisibleFor(config: HikuConfig, user: HikuStaffUser | null | undefined): boolean {
  if (!user || user.shared === true) return false;
  if (user.appRole !== 'admin' && user.appRole !== 'interviewer') return false;
  return config.enabled && isPilotUser(config, user.id);
}

/** The first name the model sees (design 3.8: first name only), from the e-mail's local part. */
export function firstNameFromEmail(email: string | null): string {
  const local = typeof email === 'string' ? email.split(String.fromCharCode(64))[0] ?? '' : '';
  const first = local.split(/[._+-]/)[0] ?? '';
  const letters = first.replace(/[^\p{L}]/gu, '').slice(0, 40);
  if (letters === '') return 'there';
  return letters.charAt(0).toUpperCase() + letters.slice(1).toLowerCase();
}
