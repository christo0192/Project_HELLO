/**
 * Ask Hiku: the rule for a chat's name, as the person types it (the server's own limit: 1 to 80 characters
 * after trimming, whole characters, one line).
 */
import { HIKU_COPY } from './copy';

/** The longest chat name. */
export const CHAT_NAME_MAX = 80;

/** Why a typed name cannot be saved, or null when it can. */
export function chatNameProblem(raw: string): string | null {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name === '') return HIKU_COPY.renameEmpty;
  if (Array.from(name).length > CHAT_NAME_MAX) return HIKU_COPY.renameTooLong;
  return null;
}
