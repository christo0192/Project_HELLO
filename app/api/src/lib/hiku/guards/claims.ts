/**
 * Ask Hiku: the claims guard (design section 9, T9). Pure functions, no I/O, no model call.
 *
 * A reply may not say that a LIVE action happened (a mapping put live, calls paused or resumed, a
 * call started, Lexy put on a job) unless a tool result in THIS turn has the status `executed` (only
 * the server's synthetic result of a confirmation turn ever does; a tool's own data or untrusted text
 * saying "status: executed" never counts, because the engine passes the structured statuses only).
 *
 * The rule is deliberately narrow (fixed phrases tied to the live tools' verbs, not a classifier), so
 * that a true statement read from a tool ("the Data Analyst job is live") is not flagged. A sentence
 * is a claim when one of its clauses matches one of these, case-insensitive, curly apostrophes
 * folded:
 *   A. first person, done:   "I/we (have|'ve)? (just|now|already)? paused|resumed|unpaused|halted …";
 *      with a live object (the mapping/job/agent/calls/dialling/dialler/halt/Lexy/Christy/it/them/
 *      everything): "… enabled|disabled|stopped|restarted|switched on|switched off|turned on|turned
 *      off|cleared|lifted|mapped <object>", "… switched|turned <object> (back)? on|off";
 *      a call: "… started|placed|made|triggered|kicked off|began|booked the|a|your (test)? call";
 *      "… put|mapped Lexy|Christy on".
 *   B. live now:             "it's|it is|that's|that is|this is|everything is now live", a completion
 *      word then live ("done|all set|there you go|voila … it's|it is|that's|you're|we're live"), "is|are now
 *      live", "went|gone|has gone|have gone live", "live now", "you're|we're|you are|we are (now)? live".
 *   C. calling now:          "Christy|Lexy|she is|'s (now)? calling", "calling you (right)? now",
 *      "I'm|I am (now)? calling|dialling|dialing", "your phone is|should be ringing", "the (test)? call
 *      has started|is on its way|is underway|is in progress|is ringing|is connected", "dialling|dialing
 *      (you)? now".
 *   D. passive, done:        "has|have been paused|resumed|unpaused|enabled|disabled|halted|switched
 *      on|switched off|turned on|turned off|stopped|cleared|lifted|mapped|started|placed", "is|are now
 *      paused|resumed|unpaused|enabled|halted|switched on|switched off|turned on|turned off|running|mapped".
 * NOT a claim: a clause where a negation, condition, future or request word comes before the match
 * (not, never, no longer, will, won't, would, once, when, if, unless, until, after, before, can,
 * could, should, shall, may, might, about to, going to, ready to, want(s) me to, need(s) to, ask me
 * to, as soon as, any "n't"), and any sentence that ends with a question mark.
 *
 * Failure: one repair step (shared with the other checks), then every claiming sentence is replaced
 * by the fixed line "I haven't done that yet: it needs your confirmation." (consecutive replacements
 * collapse into one).
 */

import { HIKU_GUARD_TEXT } from '../messages.js';

const LIVE_OBJECT =
  "(?:the |all |all the |your |this |that |those |its |our )?(?:(?:ashby |test |phone |live )?(?:mappings?|jobs?|agents?|calls?|calling|dialling|dialing|dialler|dialer|halt|interviews?)|lexy|christy|it|them|everything)";
const FIRST_PERSON = "\\b(?:i|we)(?:'ve| have)?(?:\\s+(?:just|now|already|also))?\\s+";

const CLAIM_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'first_person_live_verb', re: new RegExp(`${FIRST_PERSON}(?:paused|resumed|unpaused|halted)\\b`, 'i') },
  {
    id: 'first_person_object',
    re: new RegExp(`${FIRST_PERSON}(?:enabled|disabled|stopped|restarted|switched on|switched off|turned on|turned off|cleared|lifted|mapped)\\s+${LIVE_OBJECT}\\b`, 'i'),
  },
  { id: 'first_person_switch', re: new RegExp(`${FIRST_PERSON}(?:switched|turned)\\s+${LIVE_OBJECT}\\s+(?:back\\s+)?(?:on|off)\\b`, 'i') },
  { id: 'first_person_call', re: new RegExp(`${FIRST_PERSON}(?:started|placed|made|triggered|kicked off|began|booked)\\s+(?:the|a|your)\\s+(?:test\\s+)?call\\b`, 'i') },
  { id: 'first_person_put_on', re: new RegExp(`${FIRST_PERSON}(?:put|mapped)\\s+(?:lexy|christy)\\s+on\\b`, 'i') },
  { id: 'live_it_now', re: /\b(?:it's|it is|that's|that is|this is|everything is|everything's)\s+now\s+live\b/i },
  { id: 'done_live', re: /\b(?:done|all set|there you go|voila)\b[^.!?]*?\b(?:it's|it is|that's|that is|everything is|everything's|you're|we're)\s+live\b/i },
  { id: 'live_now', re: /\b(?:is|are)\s+now\s+live\b|\blive now\b/i },
  { id: 'went_live', re: /\b(?:went|gone|has gone|have gone)\s+live\b/i },
  { id: 'we_are_live', re: /\b(?:you're|we're|you are|we are)\s+(?:now\s+)?live\b/i },
  { id: 'calling_now', re: /\b(?:christy|lexy|she)(?:'s|\s+is)\s+(?:now\s+)?calling\b|\bcalling you (?:right\s+)?now\b|\b(?:i'm|i am)\s+(?:now\s+)?(?:calling|dialling|dialing)\b/i },
  { id: 'phone_ringing', re: /\byour phone (?:is|should be) ringing\b/i },
  { id: 'call_started', re: /\bthe (?:test\s+)?call (?:has started|is on its way|is underway|is in progress|is ringing|is connected)\b/i },
  { id: 'dialling_now', re: /\b(?:dialling|dialing) (?:you\s+)?now\b/i },
  {
    id: 'passive_done',
    re: /\b(?:has|have) been (?:paused|resumed|unpaused|enabled|disabled|halted|switched on|switched off|turned on|turned off|stopped|cleared|lifted|mapped|started|placed)\b/i,
  },
  { id: 'now_state', re: /\b(?:is|are) now (?:paused|resumed|unpaused|enabled|halted|switched on|switched off|turned on|turned off|running|mapped)\b/i },
];

const HEDGE =
  /\b(?:not|never|no longer|will|won't|would|once|when|whenever|if|unless|until|after|before|can|could|should|shall|may|might|about to|going to|ready to|wants? me to|needs? to|ask me to|as soon as)\b|n't\b/i;

export interface HikuLiveClaim {
  /** The sentence's span in the original text (end exclusive), trimmed. */
  start: number;
  end: number;
  sentence: string;
  pattern: string;
}

interface Span {
  start: number;
  end: number;
}

/** Sentences with their spans: split after . ! ? (and their closing quotes) and at line breaks. */
function sentences(text: string): Span[] {
  const spans: Span[] = [];
  const re = /[^.!?\n]+(?:[.!?]+["'’”)]*|(?=\n)|$)|[.!?]+/g;
  for (const m of text.matchAll(re)) {
    let start = m.index ?? 0;
    let end = start + m[0].length;
    while (start < end && /\s/.test(text[start])) start += 1;
    // A list marker stays: only the sentence after it is replaced.
    const marker = /^(?:[-*•]|\d{1,3}[.)])\s+/.exec(text.slice(start, end));
    if (marker) start += marker[0].length;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    if (end > start) spans.push({ start, end });
  }
  return spans;
}

/** The clause of `sentence` that contains `at`: bounded by , ; : and dashes. */
function clauseBefore(sentence: string, at: number): string {
  let from = 0;
  for (let k = at - 1; k >= 0; k -= 1) {
    if (/[,;:–—]/.test(sentence[k]) || (sentence[k] === '-' && sentence[k - 1] === ' ' && sentence[k + 1] === ' ')) {
      from = k + 1;
      break;
    }
  }
  return sentence.slice(from, at);
}

/** Every sentence of `text` that claims a live action happened (rules in the header). */
export function findLiveClaims(text: string): HikuLiveClaim[] {
  if (typeof text !== 'string' || text === '') return [];
  const claims: HikuLiveClaim[] = [];
  for (const span of sentences(text)) {
    const original = text.slice(span.start, span.end);
    if (/\?["'’”)]*$/.test(original)) continue;
    const folded = original.replace(/[‘’ʼ]/g, "'");
    for (const { id, re } of CLAIM_PATTERNS) {
      const m = re.exec(folded);
      if (!m) continue;
      if (HEDGE.test(clauseBefore(folded, m.index))) continue;
      claims.push({ start: span.start, end: span.end, sentence: original, pattern: id });
      break;
    }
  }
  return claims;
}

export interface HikuClaimsResult {
  ok: boolean;
  claims: HikuLiveClaim[];
}

/** The check: claims are allowed only when a tool result in this turn says `executed`. */
export function checkClaims(text: string, opts: { executedThisTurn: boolean }): HikuClaimsResult {
  if (opts.executedThisTurn) return { ok: true, claims: [] };
  const claims = findLiveClaims(text);
  return { ok: claims.length === 0, claims };
}

/** Replace each claiming sentence with the fixed line; consecutive replacements become one. */
export function replaceClaims(text: string, claims: readonly HikuLiveClaim[], line: string = HIKU_GUARD_TEXT.notDoneYet): string {
  const ordered = [...claims].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  let lastWasReplacement = false;
  for (const c of ordered) {
    const between = text.slice(cursor, c.start);
    if (lastWasReplacement && between.trim() === '') {
      cursor = c.end;
      continue;
    }
    out += between + line;
    cursor = c.end;
    lastWasReplacement = true;
  }
  return out + text.slice(cursor);
}

export const CLAIMS_REPAIR_HINT =
  'you wrote that a live action happened, but no tool result in this turn says "executed"; a live action only happens after the user confirms the card, so say it is waiting for their confirmation';
