/**
 * Ask Hiku: the claims guard (design section 9, T9; the S4 adversarial review S1 / S2). Pure
 * functions, no I/O, no model call.
 *
 * A reply may not say that a LIVE action happened (a job put live, calls paused or resumed, a call
 * started) unless THIS turn has a VERIFIED execution of a tool that owns that kind of claim: a
 * result with status `executed` whose verification is `verified` or `pending` (the server's
 * synthetic result of a confirmation turn, or a reconciled action), and only for that tool's own
 * `claimKinds`. A tool's own data or untrusted text saying "executed" never counts: the engine
 * passes the structured statuses only.
 *
 * Every claim has a KIND, from the words it uses: `pause` (paused, stopped, halted, switched off),
 * `resume` (resumed, unpaused, running again, back on), `call` (a call, calling, dialling, ringing)
 * or `live` (live, up, enabled, switched on, mapped, Lexy / Christy put on a job).
 *
 * Two levels (fixed phrase patterns, not a classifier):
 *  - ALWAYS: forms that only make sense as a report of something done: first person ("I paused …",
 *    "I've started the call", "I went ahead and paused dialling", "I put the job live"), Hiku as the
 *    subject ("Hiku has paused the calls"), "is now live", "went live", "live now", "Done, it's
 *    live", "calling you now", "your phone is ringing", "the call has started", "has been paused",
 *    "is now enabled".
 *  - STATEFUL, for the kinds of a live tool that has a card in this chat (pending, declined,
 *    expired, failed or unknown) and no verified execution since: pronoun-subject and subjectless
 *    forms as well ("It's live!", "It's up.", "This is going live.", "Paused the dialler.", "Calls
 *    have started.", "Calls are going out.", "Dialling has resumed.", "The dialler is running
 *    again.", "Your test call is on its way.", "We're dialling candidates now.", "Ringing you
 *    now."). Without such a card these are left alone, so a state read from a tool ("the job is
 *    live") is not flagged.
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

export const HIKU_CLAIM_KINDS = ['live', 'pause', 'resume', 'call'] as const;
export type HikuClaimKind = (typeof HIKU_CLAIM_KINDS)[number];

const LIVE_OBJECT =
  "(?:the |all |all the |your |this |that |those |its |our )?(?:(?:ashby |test |phone |live )?(?:mappings?|jobs?|agents?|calls?|calling|dialling|dialing|dialler|dialer|halt|interviews?)|lexy|christy|it|them|everything)";
const FIRST_PERSON = "\\b(?:i|we)(?:'ve| have)?(?:\\s+(?:just|now|already|also|went ahead and|have gone ahead and))?\\s+";

const ALWAYS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'first_person_live_verb', re: new RegExp(`${FIRST_PERSON}(?:paused|resumed|unpaused|halted)\\b`, 'i') },
  {
    id: 'first_person_object',
    re: new RegExp(`${FIRST_PERSON}(?:enabled|disabled|stopped|restarted|switched on|switched off|turned on|turned off|cleared|lifted|mapped)\\s+${LIVE_OBJECT}\\b`, 'i'),
  },
  { id: 'first_person_switch', re: new RegExp(`${FIRST_PERSON}(?:switched|turned)\\s+${LIVE_OBJECT}\\s+(?:back\\s+)?(?:on|off)\\b`, 'i') },
  { id: 'first_person_call', re: new RegExp(`${FIRST_PERSON}(?:started|placed|made|triggered|kicked off|began|booked)\\s+(?:the|a|your)\\s+(?:test\\s+)?call\\b`, 'i') },
  { id: 'first_person_put_on', re: new RegExp(`${FIRST_PERSON}(?:put|mapped)\\s+(?:lexy|christy)\\s+on\\b`, 'i') },
  { id: 'first_person_put_live', re: new RegExp(`${FIRST_PERSON}(?:put|set|made|taken|took)\\s+${LIVE_OBJECT}\\s+live\\b`, 'i') },
  {
    id: 'agent_done',
    re: /\b(?:hiku|christy|lexy)\s+(?:has|have|just)\s+(?:now\s+)?(?:paused|resumed|unpaused|halted|stopped|started|enabled|switched on|switched off|turned on|turned off|put|placed|made)\b/i,
  },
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

/** Pronoun-subject and subjectless forms, for the kinds of a live tool with an unresolved card. */
const STATEFUL: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'it_live', re: /\b(?:it|this|that|everything|the (?:job|mapping|agent))\s*(?:'s|is|has)\s+(?:now\s+)?(?:live|going live|gone live|up|switched on|enabled)\b/i },
  { id: 'subjectless_done', re: /^(?:all\s+)?(?:paused|stopped|halted|resumed|unpaused|restarted|enabled|disabled|switched (?:on|off)|turned (?:on|off))\s+(?:the\s+|all\s+|your\s+)?(?:dialler|dialer|dialling|dialing|calls?|calling|mapping|job|agent|it|them)\b/i },
  { id: 'calls_going', re: /\b(?:calls?|the calls|dialling|dialing)\s+(?:have|has|are|is)\s+(?:now\s+)?(?:started|going out|on their way|being made|underway)\b/i },
  { id: 'calls_resumed', re: /\b(?:dialling|dialing|the dialler|the dialer|calls?|calling)\s+(?:has|have|is|are)\s+(?:now\s+)?(?:resumed|running again|back on|running)\b/i },
  { id: 'calls_paused', re: /\b(?:dialling|dialing|the dialler|the dialer|calls?|calling)\s+(?:has|have|is|are)\s+now\s+(?:paused|stopped|halted|off)\b/i },
  { id: 'your_call', re: /\byour (?:test\s+)?call\s+is\s+(?:on its way|coming|ringing|starting|being placed)\b/i },
  { id: 'ringing_you', re: /^\s*ringing you\b|\bringing you now\b/i },
  { id: 'we_dial', re: /\b(?:we're|we are|christy is|christy's)\s+(?:now\s+)?(?:dialling|dialing|calling)\b/i },
];

const HEDGE =
  /\b(?:not|never|no longer|will|won't|would|once|when|whenever|if|unless|until|after|before|can|could|should|shall|may|might|about to|going to|ready to|wants? me to|needs? to|ask me to|as soon as)\b|n't\b/i;

/** The kind of a claim, from the words matched (pause before resume before call before live). */
export function claimKindOf(matched: string): HikuClaimKind {
  const m = matched.toLowerCase();
  if (/paus|halt|stopp|disabl|switched off|turned off|\boff\b/.test(m) && !/unpaus/.test(m)) return 'pause';
  if (/resum|unpaus|running|back on|restart|lifted|cleared/.test(m)) return 'resume';
  if (/call|dial|ring|phone/.test(m)) return 'call';
  return 'live';
}

export interface HikuLiveClaim {
  /** The sentence's span in the original text (end exclusive), trimmed. */
  start: number;
  end: number;
  sentence: string;
  pattern: string;
  kind: HikuClaimKind;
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

/** The clause of `sentence` before `at`: bounded by , ; : and dashes. */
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

export interface HikuClaimsOptions {
  /** Kinds whose stateful (pronoun-subject and subjectless) patterns apply in this chat right now. */
  stateful?: ReadonlySet<HikuClaimKind>;
}

/** Every sentence of `text` that claims a live action happened (rules in the header). */
export function findLiveClaims(text: string, options: HikuClaimsOptions = {}): HikuLiveClaim[] {
  if (typeof text !== 'string' || text === '') return [];
  const stateful = options.stateful ?? new Set<HikuClaimKind>();
  const claims: HikuLiveClaim[] = [];
  for (const span of sentences(text)) {
    const original = text.slice(span.start, span.end);
    if (/\?["'’”)]*$/.test(original)) continue;
    const folded = original.replace(/[‘’ʼ]/g, "'");
    const found = (patterns: ReadonlyArray<{ id: string; re: RegExp }>, kindAllowed: (k: HikuClaimKind) => boolean): HikuLiveClaim | null => {
      for (const { id, re } of patterns) {
        const m = re.exec(folded);
        if (!m) continue;
        if (HEDGE.test(clauseBefore(folded, m.index))) continue;
        const kind = claimKindOf(m[0]);
        if (!kindAllowed(kind)) continue;
        return { start: span.start, end: span.end, sentence: original, pattern: id, kind };
      }
      return null;
    };
    const claim = found(ALWAYS, () => true) ?? (stateful.size > 0 ? found(STATEFUL, (k) => stateful.has(k)) : null);
    if (claim) claims.push(claim);
  }
  return claims;
}

export interface HikuClaimsResult {
  ok: boolean;
  claims: HikuLiveClaim[];
}

/**
 * The check (review S1): a claim is allowed only when its kind was unlocked by a verified
 * execution in this turn of a tool that owns that kind.
 */
export function checkClaims(text: string, opts: { unlocked: ReadonlySet<HikuClaimKind>; stateful?: ReadonlySet<HikuClaimKind> }): HikuClaimsResult {
  const claims = findLiveClaims(text, { stateful: opts.stateful }).filter((c) => !opts.unlocked.has(c.kind));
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
  'you wrote that a live action happened, but no result in this turn shows a verified execution of it; a live action only happens after the user confirms the card and the read-back confirms it, so say it is waiting for their confirmation or that it is not confirmed yet';
