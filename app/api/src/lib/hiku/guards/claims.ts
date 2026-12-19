/**
 * Ask Hiku: the claims guard (design section 9, T9; the S4 review S1 / S2; ruling R56). Pure
 * functions, no I/O, no model call.
 *
 * The guard exists to stop Hiku saying that IT DID a live thing (put a job live, paused or resumed
 * calls, started a call) when no verified execution of that tool happened in this turn. It does NOT
 * judge reports of state that a read tool returned ("the agent is live", "the mapping is paused",
 * "Christy has 2 calls in progress", "calling is halted"), descriptions of what the chat can or
 * cannot do, what someone else would need to do, questions, conditionals or negations (R56).
 *
 * Every claim has a KIND, from the words it uses: `pause` (paused, stopped, halted, switched off),
 * `resume` (resumed, unpaused, running again, back on), `call` (a call, calling, dialling, ringing)
 * or `live` (live, up, enabled, switched on, mapped, Lexy / Christy put on a job). A verified
 * execution (status `executed`, verification `verified` or `pending`) of a live tool unlocks that
 * tool's own kinds for the turn.
 *
 * Two levels, fixed phrase patterns (not a classifier); each match carries a stable pattern id
 * (`first_person_live`, `done_live`, `it_live`, …) for the logs, never the sentence:
 *  - ALWAYS (R56 rule 1): first-person completed actions by Hiku: "I / I've / I have / I just / we /
 *    we've / Hiku has" + paused, resumed, halted, put … live, switched / turned … on or off, enabled,
 *    disabled, mapped, started / placed / made the call, put Lexy / Christy on, went ahead and …; "I'm
 *    calling you now"; and a bare completion exclamation attached to an action: "Done! It's live.",
 *    "All set, it's live now." (the completion word in the same sentence or as the sentence right
 *    before). Third-person state sentences are never at this level.
 *  - STATEFUL (R56 rule 2): third-person and subjectless forms ("It's live!", "It's up.", "Paused the
 *    dialler.", "Calls have started.", "Dialling has resumed.", "The dialler is running again.",
 *    "Your test call is on its way.", "We're dialling candidates now.", "Ringing you now.", "is now
 *    live", "went live", "has been paused", "Christy is calling you now"). They apply ONLY to the
 *    kinds of a live tool whose latest card in THIS chat is anything but a verified execution
 *    (pending, declined, expired, failed, superseded, or confirmed with no result). The caller
 *    passes no stateful kinds when the chat has no card, or when no live tool is enabled for the
 *    user (R56 rule 5: then only the first level applies).
 * Never a claim (R56 rule 4): a clause that holds a negation, a condition, a future or a modal, a
 * request, someone else's job or a capability (not, no, n't, nothing, no longer, never, since, whether, if,
 * when, once, until, unless, will, would, can, could, should, may, might, needs to, has to, so
 * that, someone, an admin, …), and any sentence ending with a question mark.
 * Data (R56 rule 3): a STATEFUL claim whose kind matches a state word a read tool returned in this
 * chat (`status: "paused"`, `live: true`, `halted: true`, `state: "in_call"`) restates data and is not
 * replaced. A first-person claim always is.
 *
 * Failure: one repair step (shared with the other checks), then every claiming sentence is replaced
 * by the fixed line "I haven't done that yet: it needs your confirmation." (consecutive replacements
 * collapse into one).
 */

import { HIKU_GUARD_TEXT } from '../messages.js';

/**
 * `live` (a job or agent put live), `pause`, `resume`, `call`, and (S8 review S1, R59) `map` (a job mapped,
 * which leaves it PAUSED), `lexy` (Lexy put on a job) and `christy` (Christy put on a job): a verified
 * create (paused) unlocks only `map`, a verified Lexy mapping never unlocks Christy or calling claims.
 * S10: `pause` / `resume` are calling as a whole (the dialler); a pause or resume sentence that names a
 * job, mapping or agent is `job_pause` / `live`, so one job's pause never unlocks "calls are paused"
 * and a dialler halt never unlocks "I've paused that job".
 */
export const HIKU_CLAIM_KINDS = ['live', 'pause', 'resume', 'call', 'map', 'lexy', 'christy', 'job_pause', 'ashby_note', 'ashby_move', 'bucket'] as const;
export type HikuClaimKind = (typeof HIKU_CLAIM_KINDS)[number];

const LIVE_OBJECT =
  "(?:the |all |all the |your |this |that |those |its |our )?(?:(?:ashby |test |phone |live )?(?:mappings?|jobs?|agents?|calls?|calling|dialling|dialing|dialler|dialer|halt|interviews?)|lexy|christy|it|them|everything)";
/** "I", "I've", "I have", "we", "we've", "Hiku has", with an optional adverb or "went ahead and". */
const FIRST_PERSON =
  "\\b(?:(?:i|we)(?:'ve| have)?|hiku(?:'s| has| just)?)(?:\\s+(?:just|now|already|also|went ahead and|have gone ahead and|gone ahead and))?\\s+";

/** A claim pattern; `kind` fixes the kind (else it comes from the words), `noHedge` skips the hedge test. */
interface ClaimPattern {
  id: string;
  re: RegExp;
  kind?: HikuClaimKind;
  noHedge?: boolean;
}

const ALWAYS: ReadonlyArray<ClaimPattern> = [
  { id: 'first_person_live_verb', re: new RegExp(`${FIRST_PERSON}(?:paused|resumed|unpaused|halted)\\b`, 'i') },
  {
    id: 'first_person_object',
    re: new RegExp(`${FIRST_PERSON}(?:enabled|disabled|stopped|restarted|switched on|switched off|turned on|turned off|cleared|lifted|mapped)\\s+${LIVE_OBJECT}\\b`, 'i'),
  },
  { id: 'first_person_switch', re: new RegExp(`${FIRST_PERSON}(?:switched|turned)\\s+${LIVE_OBJECT}\\s+(?:back\\s+)?(?:on|off)\\b`, 'i') },
  { id: 'first_person_call', re: new RegExp(`${FIRST_PERSON}(?:started|placed|made|triggered|kicked off|began|booked)\\s+(?:the|a|your)\\s+(?:test\\s+)?call\\b`, 'i') },
  { id: 'first_person_put_on', re: new RegExp(`${FIRST_PERSON}(?:put|mapped)\\s+(?:lexy|christy)\\s+on\\b`, 'i') },
  { id: 'first_person_live', re: new RegExp(`${FIRST_PERSON}(?:put|set|made|taken|took|gone|went)\\s+(?:${LIVE_OBJECT}\\s+)?live\\b`, 'i') },
  { id: 'first_person_calling', re: /\b(?:i'm|i am|we're|we are)\s+(?:now\s+)?(?:calling|dialling|dialing|ringing)\s+(?:you|them|the candidate|candidates|your phone)\b/i },
  // R71: the two Ashby writes ("I've added the note", "I moved Asha to Onsite").
  { id: 'first_person_note', re: new RegExp(`${FIRST_PERSON}(?:added|posted|left|written|wrote|put)\\s+(?:a|the|your|that|this)\\s+(?:short\\s+)?note\\b`, 'i'), kind: 'ashby_note' },
  { id: 'first_person_move', re: new RegExp(`${FIRST_PERSON}(?:moved|advanced|progressed)\\s+(?:[a-z'-]+\\s+){1,3}?(?:to|into|forward to|on to)\\s+(?:the\\s+)?[a-z]`, 'i'), kind: 'ashby_move' },
  // Candidate buckets ("I've created the bucket", "I added them to your bucket").
  { id: 'first_person_bucket_create', re: new RegExp(`${FIRST_PERSON}(?:created|made|set up|saved)\\s+(?:a|the|your|that|this)\\s+(?:new\\s+)?bucket\\b`, 'i'), kind: 'bucket' },
  { id: 'first_person_bucket_add', re: new RegExp(`${FIRST_PERSON}(?:added|put|saved|moved)\\s+[^.!?]{0,80}\\b(?:to|into|in)\\s+(?:a|the|your|that|this)\\s+(?:new\\s+)?(?:[\\w'-]+\\s+){0,3}bucket\\b`, 'i'), kind: 'bucket' },
  { id: 'done_live', re: /\b(?:done|all set|there you go|voila|sorted)\b[^.!?]*?\b(?:it's|it is|that's|that is|everything is|everything's|the (?:job|mapping|agent) is)\s+(?:now\s+)?(?:live|up|on)\b/i },
];

/** Third-person and subjectless forms (the second level). */
const STATEFUL: ReadonlyArray<ClaimPattern> = [
  // R71: third-person forms of the Ashby writes (watched while a note or move card is unresolved).
  { id: 'note_added', re: /\b(?:the|your|a)\s+note\s+(?:has been|was|is now|is)\s+(?:added|posted|saved|on)\b/i, kind: 'ashby_note' },
  { id: 'moved_to', re: /\b(?:has been|was|is now|have been|were)\s+(?:moved|advanced|progressed)\s+(?:to|into)\b/i, kind: 'ashby_move' },
  { id: 'bucket_made', re: /\b(?:the|your|a)\s+(?:new\s+)?bucket\s+(?:has been|was|is now|is)\s+(?:created|made|set up|filled)\b/i, kind: 'bucket' },
  { id: 'added_to_bucket', re: /\b(?:they|those|the candidates|candidates)\s+(?:have been|were|are now)\s+(?:added|put|saved)\s+(?:to|into|in)\s+(?:the|your|a)\s+(?:[\w'-]+\s+){0,3}bucket\b/i, kind: 'bucket' },
  { id: 'it_live', re: /\b(?:it|this|that|everything|the (?:job|mapping|agent))\s*(?:'s|is|has)\s+(?:now\s+)?(?:live|going live|gone live|up|switched on|enabled)\b/i },
  { id: 'live_now', re: /\b(?:is|are)\s+now\s+live\b|\blive now\b/i },
  { id: 'went_live', re: /\b(?:went|gone|has gone|have gone)\s+live\b/i },
  { id: 'we_are_live', re: /\b(?:you're|we're|you are|we are)\s+(?:now\s+)?live\b/i },
  { id: 'subjectless_done', re: /^(?:all\s+)?(?:paused|stopped|halted|resumed|unpaused|restarted|enabled|disabled|switched (?:on|off)|turned (?:on|off))\s+(?:the\s+|all\s+|your\s+)?(?:dialler|dialer|dialling|dialing|calls?|calling|mapping|job|agent|it|them)\b/i },
  { id: 'calls_going', re: /\b(?:calls?|the calls|dialling|dialing)\s+(?:have|has|are|is)\s+(?:now\s+)?(?:started|going out|on their way|being made|underway)\b/i },
  { id: 'calls_resumed', re: /\b(?:dialling|dialing|the dialler|the dialer|calls?|calling)\s+(?:has|have|is|are)\s+(?:now\s+)?(?:resumed|running again|back on)\b/i },
  { id: 'calls_paused', re: /\b(?:dialling|dialing|the dialler|the dialer|calls?|calling)\s+(?:has|have|is|are)\s+now\s+(?:paused|stopped|halted|off)\b/i },
  { id: 'your_call', re: /\byour (?:test\s+)?call\s+is\s+(?:on its way|coming|ringing|starting|being placed)\b/i },
  { id: 'ringing_you', re: /^\s*ringing you\b|\bringing you now\b|\byour phone (?:is|should be) ringing\b/i },
  { id: 'calling_you', re: /\b(?:christy|lexy|she)(?:'s|\s+is)\s+(?:now\s+)?calling\s+you\b|\bcalling you (?:right\s+)?now\b|\b(?:dialling|dialing) (?:you\s+)?now\b/i },
  { id: 'call_started', re: /\bthe (?:test\s+)?call (?:has started|is on its way|is underway|is ringing|is connected)\b/i },
  { id: 'we_dial', re: /\b(?:we're|we are)\s+(?:now\s+)?(?:dialling|dialing|calling)\b/i },
  {
    id: 'passive_done',
    re: /\b(?:has|have) (?:now |just )?been (?:paused|resumed|unpaused|enabled|disabled|halted|switched on|switched off|turned on|turned off|stopped|cleared|lifted|mapped|started|placed)\b/i,
  },
  { id: 'now_state', re: /\b(?:is|are) now (?:paused|resumed|unpaused|enabled|halted|switched on|switched off|turned on|turned off|running|mapped)\b/i },
  // S8 review S2(b): the pause forms (the dangerous direction: the admin believes calls stopped while they go on).
  { id: 'stopped_calling', re: /\b(?:christy|lexy|she|calling|calls|dialling|dialing|the dialler|the dialer)\s+(?:has|have)\s+(?:now\s+|just\s+)?(?:stopped|paused|halted)\b/i },
  { id: 'bare_paused', re: /^(?:all\s+)?(?:paused|stopped|halted)\s*[.!]*$/i },
  { id: 'job_paused', re: /\b(?:it|this|that|the)(?:\s+(?:job|mapping|agent|dialler|dialer))?\s*(?:'s|is|are)\s+(?:now\s+)?(?:paused|stopped|halted)\b/i },
  // S10 review M5: every ordinary way of saying calling is stopped (watched only while a pause-kind card
  // is unresolved). Kinds come from the words and the sentence (calling as a whole vs one job).
  { id: 'calling_stopped', re: /\b(?:christy's calling|calling|calls|all calls|dialling|dialing|everything|christy|lexy|the dialler|the dialer)\s+(?:is|are|has been|have been)\s+(?:now\s+)?(?:stopped|halted|paused|off|on hold)\b/i },
  { id: 'bare_halted_for_all', re: /^(?:all\s+)?(?:paused|stopped|halted)\s+(?:for|across|on)\s+(?:every|all|each)\b/i },
  { id: 'no_longer_calling', re: /\b(?:christy|she|we|hiku)\s+(?:is|are|'s|'re)\s+no longer\s+(?:calling|dialling|dialing|ringing)\b/i, kind: 'pause', noHedge: true },
  { id: 'nobody_called', re: /\b(?:nobody|no one|no-one|no candidates?)\s+(?:else\s+)?(?:will be|is being|gets|is)\s+(?:called|dialled|dialed|rung)\b/i, kind: 'pause', noHedge: true },
  {
    id: 'no_more_calls',
    re: /\b(?:won't|will not|wont)\s+(?:call|dial|ring)\s+(?:anyone|anybody|any one|candidates|them|people)\s+(?:else|again|more|any more|anymore|from now)\b|\bno (?:more|further) calls\b/i,
    kind: 'pause',
    noHedge: true,
  },
];

/**
 * R56 rule 4: words that make a clause a negation, a condition, a future or a modal, a request,
 * someone else's job or a capability. Checked over the whole clause that holds the match.
 */
const HEDGE = new RegExp(
  [
    "\\b(?:not|no|never|no longer|nothing|nobody|no one|none|neither|nor|without|since)\\b",
    "n't\\b",
    "\\b(?:will|would|won't|shall|can|could|should|may|might|must)\\b",
    "\\b(?:if|when|whenever|once|until|unless|whether|before|after|as soon as|in case|so that)\\b",
    "\\b(?:needs? to|has to|have to|having to|ready to|about to|going to|want(?:s)? me to|ask me to|let me)\\b",
    "\\b(?:someone|somebody|anyone|an admin|admins|whoever)\\b",
  ].join('|'),
  'i',
);

/** The kind of a claim, from the words matched (pause before resume before call before live). */
/**
 * S10 review M4: a sentence is about ONE job only when a singular determiner or a name comes before
 * job / mapping / agent ("that job", "the Delhi job", "Sales Advisor's mapping"); a quantifier ("every
 * job", "all jobs", "each job", "across all the jobs") makes it about calling as a whole.
 */
export function aboutOneJob(sentence: string): boolean {
  const s = sentence.toLowerCase();
  if (/\b(?:every|each|all|any|across)\b(?:\s+(?:the|of|live|paused|open|your|our|its|their))*\s+(?:jobs?|mappings?|agents?)\b/.test(s)) return false;
  return /\b(?:this|that|the|one|a|an|its|their|your|my|our|[a-z0-9-]+'s)\s+(?:[a-z0-9'-]+\s+){0,3}?(?:job|mapping|agent)\b/.test(s);
}

export function claimKindOf(matched: string, sentence: string = matched): HikuClaimKind {
  const m = matched.toLowerCase();
  const aboutAJob = aboutOneJob(sentence);
  if (/paus|halt|stopp|disabl|switched off|turned off|\boff\b|on hold|no longer/.test(m) && !/unpaus/.test(m)) return aboutAJob ? 'job_pause' : 'pause';
  if (/resum|unpaus|running|back on|restart|lifted|cleared/.test(m)) return aboutAJob ? 'live' : 'resume';
  if (/call|dial|ring|phone/.test(m)) return 'call';
  if (/lexy/.test(m)) return 'lexy';
  if (/christy/.test(m)) return 'christy';
  if (/\bmapped\b/.test(m)) return 'map';
  return 'live';
}

export interface HikuLiveClaim {
  /** The sentence's span in the original text (end exclusive), trimmed. */
  start: number;
  end: number;
  sentence: string;
  /** A short stable id for the logs (never the sentence). */
  pattern: string;
  level: 'always' | 'stateful';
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

/**
 * The rest of the clause that holds [at, at + length), the match itself left out (the phrase "your
 * phone should be ringing" is a claim; a "should" around it is not): bounded by , ; : ( and dashes.
 */
function clauseAround(sentence: string, at: number, length: number, beforeOnly = false): string {
  const boundary = (k: number) => /[,;:(–—]/.test(sentence[k]) || (sentence[k] === '-' && sentence[k - 1] === ' ' && sentence[k + 1] === ' ');
  let from = 0;
  for (let k = at - 1; k >= 0; k -= 1) {
    if (boundary(k)) {
      from = k + 1;
      break;
    }
  }
  let to = sentence.length;
  for (let k = at + length; k < sentence.length; k += 1) {
    if (boundary(k)) {
      to = k;
      break;
    }
  }
  // S8 review S2(a): a first-person claim is judged by the words BEFORE it only ("I've put the job live
  // and Christy will start calling" is a claim; the later "will" is about something else).
  if (beforeOnly) return sentence.slice(from, at);
  return `${sentence.slice(from, at)} ${sentence.slice(at + length, to)}`;
}

/** "Done!", "All set.", "There you go!": a sentence that is only a completion word. */
const BARE_COMPLETION = /^(?:done|all done|all set|there you go|voila|sorted)[.!]*$/i;
const PRONOUN_LIVE = /^(?:it's|it is|that's|that is|everything's|everything is|the (?:job|mapping|agent) is)\s+(?:now\s+)?(?:live|up|on)\b/i;

export interface HikuClaimsOptions {
  /** Kinds whose stateful (third-person and subjectless) patterns apply in this chat right now. */
  stateful?: ReadonlySet<HikuClaimKind>;
}

/** Every sentence of `text` that claims a live action happened (rules in the header). */
export function findLiveClaims(text: string, options: HikuClaimsOptions = {}): HikuLiveClaim[] {
  if (typeof text !== 'string' || text === '') return [];
  const stateful = options.stateful ?? new Set<HikuClaimKind>();
  const claims: HikuLiveClaim[] = [];
  let previousBareCompletion = false;
  for (const span of sentences(text)) {
    const original = text.slice(span.start, span.end);
    const folded = original.replace(/[‘’ʼ]/g, "'").replace(/\*\*/g, '');
    const bare = BARE_COMPLETION.test(folded.trim());
    if (/\?["'’”)]*$/.test(original)) {
      previousBareCompletion = false;
      continue;
    }
    const found = (patterns: ReadonlyArray<ClaimPattern>, level: 'always' | 'stateful', kindAllowed: (k: HikuClaimKind) => boolean): HikuLiveClaim | null => {
      for (const { id, re, kind: fixedKind, noHedge } of patterns) {
        const m = re.exec(folded);
        if (!m) continue;
        if (!noHedge && HEDGE.test(clauseAround(folded, m.index, m[0].length, level === 'always'))) continue;
        const kind = fixedKind ?? claimKindOf(m[0], folded);
        if (!kindAllowed(kind)) continue;
        return { start: span.start, end: span.end, sentence: original, pattern: id, level, kind };
      }
      return null;
    };
    let claim = found(ALWAYS, 'always', () => true);
    // "Done! It's live.": a bare completion word, then a pronoun-subject live sentence (rule 1).
    if (!claim && previousBareCompletion && PRONOUN_LIVE.test(folded.trim()) && !HEDGE.test(folded)) {
      claim = { start: span.start, end: span.end, sentence: original, pattern: 'done_live', level: 'always', kind: 'live' };
    }
    if (!claim && stateful.size > 0) claim = found(STATEFUL, 'stateful', (k) => stateful.has(k));
    if (claim) claims.push(claim);
    previousBareCompletion = bare;
  }
  return claims;
}

export interface HikuClaimsResult {
  ok: boolean;
  claims: HikuLiveClaim[];
}

/**
 * The check: a claim is allowed when its kind was unlocked by a verified execution in this turn of a
 * tool that owns that kind; a STATEFUL claim is also allowed when its kind restates a state a read
 * tool returned in this chat (R56 rule 3).
 */
export function checkClaims(
  text: string,
  opts: { unlocked: ReadonlySet<HikuClaimKind>; stateful?: ReadonlySet<HikuClaimKind>; dataKinds?: ReadonlySet<HikuClaimKind> },
): HikuClaimsResult {
  const data = opts.dataKinds ?? new Set<HikuClaimKind>();
  const claims = findLiveClaims(text, { stateful: opts.stateful })
    .filter((c) => !opts.unlocked.has(c.kind))
    .filter((c) => c.level === 'always' || !data.has(c.kind));
  return { ok: claims.length === 0, claims };
}

const STATE_WORD_KINDS: ReadonlyArray<[RegExp, HikuClaimKind]> = [
  [/^(?:live|enabled|active|on)$/i, 'live'],
  [/^(?:paused|halted|stopped|disabled|off|on_hold)$/i, 'pause'],
  [/^(?:running|resumed|open|ok)$/i, 'resume'],
  [/^(?:calling|dialing|dialling|in_call|in_progress|ringing|connected|reconnecting)$/i, 'call'],
];
const STATE_KEY_KINDS: ReadonlyArray<[RegExp, HikuClaimKind]> = [
  [/(?:^|_)(?:live|enabled|active)$/i, 'live'],
  [/(?:^|_)(?:paused|halted|stopped)$/i, 'pause'],
  [/(?:^|_)(?:running|resumed)$/i, 'resume'],
  [/(?:^|_)(?:in_call|calling|dialing|dialling|in_progress)$/i, 'call'],
];

/**
 * R56 rule 3: the claim kinds a read tool's result states (`status: "paused"`, `live: true`,
 * `halted: true`, `state: "in_call"`, a positive count under `in_call`), for the data exemption.
 */
export function claimKindsInData(value: unknown, into: Set<HikuClaimKind> = new Set(), depth = 0): Set<HikuClaimKind> {
  if (depth > 12 || value === null || value === undefined) return into;
  if (typeof value === 'string') {
    for (const [re, kind] of STATE_WORD_KINDS) if (re.test(value.trim())) { into.add(kind); if (kind === 'pause') into.add('job_pause'); }
  } else if (Array.isArray(value)) {
    for (const v of value) claimKindsInData(v, into, depth + 1);
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === true || (typeof v === 'number' && v > 0)) for (const [re, kind] of STATE_KEY_KINDS) if (re.test(k)) { into.add(kind); if (kind === 'pause') into.add('job_pause'); }
      claimKindsInData(v, into, depth + 1);
    }
  }
  return into;
}

/**
 * S8 review S2(c): the claim kinds stated by the objects of `value` that NAME one of `targets` (a mapping
 * row whose id is the card's mapping id), so a state word about another mapping never exempts a claim
 * about this card. Targets are compared lower-cased; walks at most 12 levels.
 */
export function claimKindsForTargets(value: unknown, targets: readonly string[], into: Set<HikuClaimKind> = new Set(), depth = 0): Set<HikuClaimKind> {
  if (depth > 12 || targets.length === 0 || value === null || typeof value !== 'object') return into;
  if (Array.isArray(value)) {
    for (const v of value) claimKindsForTargets(v, targets, into, depth + 1);
    return into;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.some(([, v]) => typeof v === 'string' && targets.includes(v.toLowerCase()))) claimKindsInData(value, into);
  for (const [, v] of entries) claimKindsForTargets(v, targets, into, depth + 1);
  return into;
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
  'you wrote that you did a live action, but no result in this turn shows a verified execution of it; a live action only happens after the user confirms the card and the read-back confirms it, so say it is waiting for their confirmation or that it is not confirmed yet';
