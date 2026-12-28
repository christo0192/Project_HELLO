/**
 * candidate-name.ts: the candidate's name as the scoring model may see it.
 *
 * The scoring prompts print the name on a line of their own, before the block
 * that is marked as candidate data. A name is read from a document, so that
 * line may carry a name and nothing else.
 *
 * An ordinary name is returned EXACTLY as stored, so its prompt, and with it
 * the score, is the same as without this step. Everything else goes through the
 * name rules the Ashby profile uses (`sanitizeName`); a value that is no name
 * after them gives null, for which the prompts already say "the candidate".
 */

import { sanitizeName } from '../../integrations/ashby/candidate-profile.js';

/** Two more than the Ashby rule: names of seven or eight words exist. */
const MAX_NAME_WORDS = 8;
/** What the rules may drop or rewrite without the name being a different one. */
const SPACE_AND_NAME_MARKS = /[ \u00a0.'-]/g;

export function scorerCandidateName(stored: unknown): string | null {
  if (typeof stored !== 'string') return null;
  // The rules know one apostrophe, one hyphen and one dot; names are typed with
  // several. Joiners (ZWNJ, ZWJ) are part of the spelling in some scripts.
  const typed = stored.normalize('NFC')
    .replace(/[\u200c\u200d]/g, '')
    .replace(/[\u2018\u2019\u05f3`\u00b4]/g, "'")
    .replace(/[\u2010\u2011\u2013]/g, '-')
    .replace(/[\u00b7\u30fb]/g, '.');
  const cleaned = sanitizeName(typed.replace(/\s+/g, ' '), MAX_NAME_WORDS);
  if (cleaned === null) return null;
  const bare = (s: string) => s.replace(SPACE_AND_NAME_MARKS, '');
  return bare(typed) === bare(cleaned) && stored.length <= 80 ? stored : cleaned;
}
