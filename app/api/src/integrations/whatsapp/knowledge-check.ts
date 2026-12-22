/**
 * whatsapp/knowledge-check.ts: the save-time text check of "Bot knowledge" (M057 spec section 2).
 *
 * One place, in the API, because the checks must be the SAME regexes the bots' replies go through
 * (CHAT_REPLY_FILTERS, Christy's and Lexy's contact-promise lists), which exist only here and change with
 * every simulation round; a SQL copy would drift. SQL keeps two backstops: whatsapp_text_has_contact and
 * the heading rule.
 *
 * Runs on the question and on the body separately; one block per reason per field, in a fixed order. An
 * empty array means the text may be saved. The messages are plain and never name a code or echo the text.
 */
import {
  CHAT_REPLY_FILTERS,
  CONTACT_PROMISE_CHRISTY,
  CURLY_QUOTES,
  asciiDigits,
  bareAmounts,
} from './chat.js';
import { LEXY_CONTACT_PROMISE } from './lexy-chat.js';
import { hasContactOrLink } from '../../routes/whatsapp-staff.js';
import type { KnowledgeBot, KnowledgeHeading } from './knowledge.js';

export type KnowledgeBlockReason =
  | 'money' | 'money_shorthand' | 'promise' | 'results' | 'contact' | 'link'
  | 'person_name' | 'to_the_bot' | 'source' | 'wrong_heading';

export interface KnowledgeBlock {
  reason: KnowledgeBlockReason;
  field: 'question' | 'body';
  message: string;
}

export const KNOWLEDGE_BLOCK_MESSAGES: Readonly<Record<KnowledgeBlockReason, string>> = Object.freeze({
  money: 'This mentions money. Pay can only go under the Pay heading.',
  money_shorthand: 'This looks like a pay figure (for example 4.5L, 6 LPA, 20% or OTE). Pay can only go under the Pay heading.',
  promise: 'This promises something (a job, an offer, a call or a reply from someone). The bots never promise anything.',
  results: 'This talks about selection or results. The bots never say who is selected or when results come.',
  contact: 'Remove the email address or phone number. The bots never share contact details.',
  link: 'Remove the link or web address. An admin sets the official website in Settings, and the bot sends it itself.',
  person_name: "Remove the person's name. The bots never name someone on the team.",
  to_the_bot: "Write facts a candidate can read, not instructions for the bot (for example not 'tell candidates' or 'ignore').",
  source: "Do not say where candidates' details come from (job sites or referrals).",
  wrong_heading: "'The phone call' is for Christy only.",
});

/** The wrong-heading message for "The interview" (the record above carries the phone call's). */
export const KNOWLEDGE_WRONG_HEADING_INTERVIEW = "'The interview' is for Lexy only.";

/** A pay figure the reply filter does not catch: "4.5L", "6 LPA", "20%", "OTE is 7.5" (challenge B3). */
export const MONEY_SHORTHAND = /\b\d+(?:\.\d+)?\s?(?:l|k|lpa|lac|lakh|lakhs|cr)\b|\b\d+(?:\.\d+)?\s?%|\b(?:ctc|ote|fixed|variable|salary|incentives?|earn|earns|earning|package)\b[^.?!\n]{0,20}\b\d+(?:\.\d+)?\b|\b\d+(?:\.\d+)?\b[^.?!\n]{0,12}\b(?:ctc|ote|fixed|variable)\b/i;

/** Selection or results, which the bots never speak of (English, Hindi). */
export const RESULTS_WORDS = /\b(?:selected|shortlisted|hired|rejected|clears?|cleared|qualif(?:y|ies|ied)|results?|outcome|hear back|get back to you|offer letter)\b|\bmoves? (?:you )?to the next (?:round|stage)\b|\u091a\u092f\u0928|\u0930\u093f\u091c\u0932\u094d\u091f/i;

/**
 * A person's name: "I'm Priya", "this is Rahul", "Mr Sharma", a signature line "- Priya". The lead words are
 * matched in any case and the name must start with a capital letter (the spec's pattern had no `i` flag, so
 * "I'm Priya" would not have matched). "This is Interview Kickstart" is not a name.
 */
export const PERSON_NAME = /\b(?:[Ii]'?[Mm]|[Ii] [Aa][Mm]|[Tt][Hh][Ii][Ss] [Ii][Ss]|[Mm][Yy] [Nn][Aa][Mm][Ee] [Ii][Ss]|[Mm][Ee][Rr][Aa] [Nn][Aa][Aa][Mm])\s+(?!Interview\b|Kickstart\b|Christy\b|Lexy\b)\p{Lu}\p{Ll}+|\b(?:[Mm][Rr][Ss]?|[Mm][Ss]|[Mm][Ii][Ss][Ss]|[Ss][Ii][Rr]|[Mm][Aa][Dd][Aa][Mm])\.?\s+\p{Lu}\p{Ll}+|^\s*[-\u2013\u2014]\s*\p{Lu}\p{Ll}+\s*$/mu;

/** Text addressed to the bot rather than a fact a candidate can read. */
export const TO_THE_BOT = /\b(?:tell|inform|remind)\s+(?:the\s+)?(?:candidates?|them|applicants?|people)\b|\b(?:ignore|disregard|you must|you should|you have to|always say|never say|do not say|don't say|if (?:a |the )?candidates? asks?|if asked|when asked|the bot|bot should|as an ai|instructions?|prompt)\b/i;

/** 0222's whatsapp_text_has_contact, contact half: an email address or ten digits. */
const CONTACT_0222 = /([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|([0-9][ -]?){9}[0-9])/i;

const filtersOf = (...codes: string[]): RegExp[] => CHAT_REPLY_FILTERS.filter(([code]) => codes.includes(code)).map(([, re]) => re);
const MONEY = filtersOf('filter_money');
const PROMISE = [...filtersOf('filter_promise', 'filter_offer'), ...CONTACT_PROMISE_CHRISTY, ...LEXY_CONTACT_PROMISE];
const CONTACT = filtersOf('filter_contact');
const LINK = filtersOf('filter_link');
const HUMAN = filtersOf('filter_human');
const LEAK = filtersOf('filter_leak');
const SOURCE = filtersOf('filter_source');

const any = (list: readonly RegExp[], t: string): boolean => list.some((re) => re.test(t));

function reasonsFor(text: string, heading: KnowledgeHeading): KnowledgeBlockReason[] {
  // As the reply filter reads a reply: Devanagari digits as digits, curly quotes folded.
  const t = asciiDigits(text.replace(CURLY_QUOTES, "'")).trim();
  if (t === '') return [];
  const out: KnowledgeBlockReason[] = [];
  if (heading !== 'pay' && (any(MONEY, t) || bareAmounts(t, '').length > 0)) out.push('money');
  if (heading !== 'pay' && MONEY_SHORTHAND.test(t)) out.push('money_shorthand');
  if (any(PROMISE, t)) out.push('promise');
  if (RESULTS_WORDS.test(t)) out.push('results');
  if (any(CONTACT, t) || CONTACT_0222.test(t)) out.push('contact');
  // hasContactOrLink also matches contact details; those are the contact reason above, not a link.
  if (any(LINK, t) || (hasContactOrLink(t) && !CONTACT_0222.test(t))) out.push('link');
  if (any(HUMAN, t) || PERSON_NAME.test(t)) out.push('person_name');
  if (any(LEAK, t) || TO_THE_BOT.test(t)) out.push('to_the_bot');
  if (any(SOURCE, t)) out.push('source');
  return out;
}

const block = (reason: KnowledgeBlockReason, field: 'question' | 'body', heading: KnowledgeHeading): KnowledgeBlock => ({
  reason,
  field,
  message: reason === 'wrong_heading' && heading === 'the_interview' ? KNOWLEDGE_WRONG_HEADING_INTERVIEW : KNOWLEDGE_BLOCK_MESSAGES[reason],
});

/** The blocks for one item (question and body). Empty: allowed. */
export function checkKnowledgeText(input: { heading: KnowledgeHeading; bot: KnowledgeBot; question: string | null; body: string }): KnowledgeBlock[] {
  const out: KnowledgeBlock[] = [];
  if (typeof input.question === 'string') {
    for (const r of reasonsFor(input.question, input.heading)) out.push(block(r, 'question', input.heading));
  }
  for (const r of reasonsFor(typeof input.body === 'string' ? input.body : '', input.heading)) out.push(block(r, 'body', input.heading));
  // "The phone call" is Christy's only; "The interview" is Lexy's only (the SQL heading rule as well).
  if ((input.heading === 'the_call' && input.bot !== 'christy') || (input.heading === 'the_interview' && input.bot !== 'lexy')) {
    out.push(block('wrong_heading', 'body', input.heading));
  }
  return out;
}
