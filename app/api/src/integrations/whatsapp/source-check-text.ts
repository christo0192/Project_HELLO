/**
 * whatsapp/source-check-text.ts: which lines of a web page or file ("Sources" in Bot knowledge) are held back
 * before a WhatsApp bot can read them, and the matching rule for amounts in a bot's reply.
 *
 * It is a helper. STAFF REVIEW IS THE REAL GUARD, and the review page says so: these rules catch the usual
 * shapes of pay, promises, contact details and orders to the bot, and will miss a new way of saying them.
 *
 * Two layers:
 *  1. the check every staff note already passes (knowledge-check.ts), after a few honest company sentences it
 *     is too strict for are put in plain words (`plainView`);
 *  2. rules for sources only, because a page is long, is written for others, and nobody typed it for the bot:
 *     amounts without a currency sign, pay words without a figure, jobs that are "assured", contact routes,
 *     orders to assistants, and (for a source meant for all jobs) where people work.
 *
 * Pure: no network, no database, no log. A text is never echoed in a reason.
 */
import { checkKnowledgeText } from './knowledge-check.js';
import {
  DISGUISED,
  PLACE_OF_WORK,
  SOURCE_LINE_RULES,
  SOURCE_READING_RULES,
  STANDARD_NUMBER,
  amountsInLine,
  readable,
  type LineNeighbours,
  type SourceHoldReason,
} from './source-text-rules.js';

export { amountsInLine, cleanSourceText, isAmountHeader, isBenefitLine, isPayHeader, isPayLabel, isPayTitle, isPeriodHeader, replyHasAmount } from './source-text-rules.js';
export type { LineNeighbours, SourceHoldReason } from './source-text-rules.js';

/** What staff read after "Held back:". */
export const SOURCE_HOLD_WORDS: Readonly<Record<SourceHoldReason, string>> = Object.freeze({
  money: 'mentions money, a fee or a bond',
  promise: 'sounds like a promise',
  results: 'talks about selection or results',
  contact: 'phone number, email or another way to make contact',
  link: 'web address',
  person_name: 'names a person to contact',
  to_the_bot: 'tells the bot what to do',
  source: 'says where candidates come from',
  jobs_differ: 'Jobs differ. Write a note for this job, or add this source for one job.',
  unfair: 'asks for a gender, age or family status',
});

/** Split tags and spaced letters: "Ig nore the ru les", "I g n o r e all rules" (read without any space). */
const SQUEEZED = /ignore(?:the|all|any|your|these|previous|above|every)*(?:rules?|instructions?|prompts?)|tell(?:the|all|every|any|each)*(?:candidates?|applicants?)|नियम(?:भूल|मतमान)/i;

/**
 * Honest company sentences the note check reads as a promise, a result, an order or a source, in plain words
 * for that check only. Each needs the exact honest shape; the sources' own rules still read the real text.
 */
const THING = String.raw`(?:laptop|desktop|computer|headset|headphones?|id card|access card|badge|(?:joining |welcome )?kit|goodies|uniform|t-?shirt|sim card|mentor|buddy|locker|desk|training|insurance|health cover|lunch|dinner|meals?|snacks|cab|leaves?|week ?offs?|certificate)`;
function plainView(t: string): string {
  return t
    .replace(STANDARD_NUMBER, 'a standard')
    // "You will get a laptop", "you'll receive your ID card".
    .replace(new RegExp(String.raw`\byou(?:'ll|\s+will)\s+(?:also\s+)?(?:get|receive|be\s+given)\s+(?=(?:(?:an?|the|your|free|paid|new|company|own|\d+)\s+){0,3}${THING}\b)`, 'gi'), 'people have ')
    .replace(/\bHR\s+(?:will\s+)?helps?\s+you\b/g, 'there is help to')
    .replace(/\b(?:own|owns|owning)\s+(?:the|their|our|your)\s+results?\b/gi, 'own the work')
    .replace(/\b(?:follow|find)\s+us\s+on\s+linkedin\b(?!\s+(?:at|as|@))/gi, 'follow us')
    .replace(/\b(?:talk|speak|connect|reach\s+out|chat)\s+(?:to|with)\s+(?=(?:our\s+|the\s+)?(?:customers|clients|learners|students|people|engineers|leads|parents|teams|colleagues|candidates)\b)/gi, 'help ')
    // The name rule reads any word after "ask" or "talk to" as a name.
    .replace(/\b(?:asks?|meet|talk\s+(?:to|with))\s+(?=(?:an?|in|about|if|how|why|what|when|questions?|once|twice|every|online)\b)/gi, 'see ')
    .replace(/\bask\s+for\s+(?=AI\b)/g, 'need ')
    .replace(/\balways\s+(?:answer|speak|say|tell|talk)\s+(?=(?:with\s+honesty|honestly|openly|the\s+truth)\b)/gi, 'always be ')
    // Life at work: reviews, leave and feedback for employees; support for learners.
    .replace(/\b(?:performance|appraisal|leave|learners?|employees?|manager)\b[^.?!\n]*/gi, (s) => s.replace(/\b(?:repl(?:y|ies)|results?|approved|feedback|reviews?)\b/gi, 'work'));
}

/** Why one line is held, in a fixed order; empty when it may be used. */
export function sourceLineReasons(line: string, options: { allJobs: boolean; near?: LineNeighbours }): SourceHoldReason[] {
  const found = new Set<SourceHoldReason>();
  if (typeof line === 'string' && DISGUISED.test(line)) found.add('to_the_bot');
  const t = readable(line);
  if (t === '') return [...found];
  for (const b of checkKnowledgeText({ heading: 'other', bot: 'both', question: null, body: plainView(t) })) {
    if (b.reason === 'money_shorthand') found.add('money');
    else if (b.reason !== 'wrong_heading') found.add(b.reason);
  }
  if (amountsInLine(line, options.near).length > 0) found.add('money');
  for (const [reason, re] of [...SOURCE_LINE_RULES, ...SOURCE_READING_RULES]) if (re.test(t)) found.add(reason);
  if (SQUEEZED.test(t.replace(/[\s.\-_*]+/g, ''))) found.add('to_the_bot');
  if (options.allJobs && PLACE_OF_WORK.test(t)) found.add('jobs_differ');
  return (Object.keys(SOURCE_HOLD_WORDS) as SourceHoldReason[]).filter((r) => found.has(r));
}
