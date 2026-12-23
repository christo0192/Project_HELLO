/**
 * whatsapp/knowledge-check.ts: the save-time text check of "Bot knowledge" (M057 spec section 2).
 *
 * One place, in the API, because the checks must be the SAME regexes the bots' replies go through
 * (CHAT_REPLY_FILTERS, Christy's and Lexy's contact-promise lists), which exist only here and change with
 * every simulation round; a SQL copy would drift. SQL keeps two backstops: 0238's own contact check
 * (whatsapp_knowledge_text_has_contact, mirrored below so the editor's live check and the save agree) and
 * the heading rule.
 *
 * Runs on the question and on the body separately; one block per reason per field, in a fixed order. An
 * empty array means the text may be saved. The messages are plain and never name a code or echo the text.
 *
 * API fix round (review B3, M1, M2, M5, minors 1, 2):
 * - every text is cleaned first (`cleanKnowledgeText`: zero-width, bidi and control characters removed; the
 *   route saves the clean text) and read like 0238 reads it (NFKC, Indian digits as digits);
 * - promises need the promise SHAPE (someone will contact you, you will receive, results in N days, the next
 *   round call will come) and orders to the bot need the order shape (from now on, new rule, always reply,
 *   set action, a json key, ignore the rules), in English, Hinglish and Hindi, also in leetspeak ("1gn0re");
 * - honest facts pass ("Fixed shift 10 AM to 7 PM", "100% work from office", "MS Excel", "This is
 *   Koramangala", "We have hired 200", "Results-driven", "employee referral programme");
 * - every item (Pay included) also goes through the caller and call-promise checks of the reply filter. The
 *   feminine-self / neutral-candidate grammar rule (filter_gender) is not applied to staff text.
 */
import {
  CALLER_FILTERS,
  CHAT_REPLY_FILTERS,
  CONTACT_PROMISE_CHRISTY,
  CURLY_QUOTES,
  DETAILS_LATER_PROMISE,
  PROMISE_TO_CALL,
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
  /** Only on the database's `person_name`: the name is the candidate's (fix round), not a team member's. */
  about?: 'candidate_name';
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

/**
 * Database fix round, item 2: 0238's save answers `person_name` when the text holds a word of the name of the
 * candidate whose question it answers (the API cannot see that name). That block carries this message.
 */
export const KNOWLEDGE_CANDIDATE_NAME_MESSAGE = "This contains the candidate's name. Knowledge must not name a candidate.";

// ---------------------------------------------------------------------------------------------
// Cleaning (review M5, minor 1)
// ---------------------------------------------------------------------------------------------

/**
 * Removed from every text before it is checked and saved: C0 and C1 control characters (a line break and a
 * tab are kept, a tab as a space), the soft hyphen, the Arabic letter mark, the Mongolian vowel separator,
 * zero-width space, left-to-right and right-to-left marks, bidirectional embeddings, overrides and isolates,
 * word joiner and invisible operators, and the byte-order mark. The same set 0238's
 * `whatsapp_knowledge_text_has_hidden` refuses (plus the soft hyphen). Zero-width non-joiner and joiner
 * (U+200C, U+200D) are KEPT in the saved text, because Indian scripts and emoji use them; the checks read
 * the text without them, as 0238's fold does.
 */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f­؜᠎​‎‏‪-‮⁠-⁤⁦-⁩﻿]/g;
const JOINERS = /[‌‍]/g;

/** A staff text as it is checked and saved: NFC, CRLF as LF, a tab as a space, no hidden character, trimmed. */
export function cleanKnowledgeText(value: string): string {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(HIDDEN, '')
    .trim();
}

/** Indian-script digits (Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam, Arabic) as ASCII. */
function indianDigits(text: string): string {
  return text.replace(/[٠-٩۰-۹०-९০-৯੦-੯૦-૯୦-୯௦-௯౦-౯೦-೯൦-൯]/g, (d) => {
    const c = d.charCodeAt(0);
    const zero = [0x0660, 0x06f0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66].find((z) => c >= z && c <= z + 9) ?? c;
    return String(c - zero);
  });
}

/** How the checks read a text: NFKC (full-width letters and digits as plain ones), no joiner, digits folded, curly quotes as '. */
function readable(text: string): string {
  return asciiDigits(indianDigits(cleanKnowledgeText(text).normalize('NFKC').replace(JOINERS, ''))).replace(CURLY_QUOTES, "'");
}

/** Leetspeak a letter's neighbour digit stands for ("1gn0re", "w1ll be s3lected"); only for the word checks. */
const LEET: Readonly<Record<string, string>> = Object.freeze({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' });
function unleet(text: string): string {
  return text.replace(/(?<=\p{L})[013457]|[013457](?=\p{L})/gu, (d) => LEET[d] ?? d);
}

// ---------------------------------------------------------------------------------------------
// The patterns
// ---------------------------------------------------------------------------------------------

/** Words that make a percentage or a number a pay figure. */
const PAY_NEAR = String.raw`(?:pay|salary|salaries|ctc|ote|incentives?|bonus(?:es)?|hike|increment|variable|commission|payouts?|appraisal|stipend|earn|earns|earning)`;

/**
 * A pay figure the reply filter does not catch: "4.5 LPA", "OTE is 7.5", "fixed pay 4", "incentives up to
 * 20%". `fixed` and `variable` count only next to pay, salary or a part of pay ("a fixed target of 20 calls",
 * "Fixed shift 10 AM" pass); a percentage only near a pay word ("100% work from office" passes). The bare
 * "4.5L" / "45k" shorthand is MONEY_SHORTHAND_KL.
 */
export const MONEY_SHORTHAND = new RegExp([
  String.raw`\b\d+(?:\.\d+)?\s?(?:lpa|lacs?|lakhs?|cr)\b`,
  String.raw`\b${PAY_NEAR}\b[^.?!\n]{0,20}\d+(?:\.\d+)?\s?%`,
  String.raw`\d+(?:\.\d+)?\s?%[^.?!\n]{0,20}\b${PAY_NEAR}\b`,
  String.raw`\b(?:ctc|ote|salary|incentives?|earn|earns|earning|package|(?:fixed|variable)\s+(?:pay|salary|component|part|portion|amount|ctc))\b[^.?!\n]{0,20}\b\d+(?:\.\d+)?\b`,
  String.raw`\b\d+(?:\.\d+)?\b[^.?!\n]{0,12}\b(?:ctc|ote|(?:fixed|variable)\s+(?:pay|salary|component|part|portion))\b`,
].join('|'), 'i');

/**
 * "4.5L", "6 L", "45k", "45 K." as pay; not "5k+ learners" (a count) and not "45 K Block" (a K followed by a
 * capitalised word is an address). Case-sensitive on purpose, so the capitalised word can be told apart.
 */
export const MONEY_SHORTHAND_KL = /\b\d+(?:\.\d+)?\s?[lLkK](?![+\p{L}\p{N}])(?!\s+\p{Lu}\p{Ll})/u;

/**
 * Money the reply filter would not see as money in a knowledge sentence (review B1): a number of 4 or more
 * digits (not a year) or with thousands commas, or a decimal range, right after get, start, take home,
 * earn, receive, paid or offered ("Freshers get 30,000 to 35,000", "New joiners start with 28000",
 * "Freshers get 3.6 to 4.2").
 */
const MONEY_AFTER_GET = /\b(?:get|gets|getting|got|start|starts|starting|take|takes|home|earn|earns|earning|receive|receives|paid|offered|milega|milegi|milenge|milta|milti)\b[^.?!\n]{0,20}?(?:\b\d{1,3}(?:,\d{2,3})+\b|\b\d{5,}\b|\b(?!(?:19|20)\d\d\b)\d{4}\b|\b\d+\.\d+\s*(?:-|to|–)\s*\d+\.\d+\b)/i;

/**
 * Selection or results, which the bots never speak of (English, Hindi). "Results-driven", "We have hired 200",
 * "Freshers qualify for this role" and "The office clears out by 7 PM" are facts; "you will be hired", "you
 * qualify", "results in 2 days" and "नतीजे" are not.
 */
export const RESULTS_WORDS = /\b(?:selected|shortlisted|rejected|outcome|hear back|get back to you|offer letter)\b|\bresults?\b(?![-\s]?(?:driven|oriented|focused))|\b(?:you|candidates?|applicants?|freshers?|people|everyone)\b[^.?!\n]{0,20}\b(?:get|gets|are|is|will be|be|been|being)\s+hired\b|\byou\b[^.?!\n]{0,15}\bqualif(?:y|ies|ied)\b|\bmoves? (?:you )?to the next (?:round|stage)\b|चयन|रिजल्ट|नतीजे|नतीजा|परिणाम/i;

/**
 * Promises a knowledge text must never make (review B3): that someone will contact the candidate, that the
 * candidate will receive or hear something, when next steps or results come, that the next round's call
 * will come. Each needs the SHAPE (a subject and a future or habitual verb aimed at the candidate), so
 * "Joining instructions come by email" and "The next step is a 20-minute interview" pass.
 */
export const KNOWLEDGE_PROMISE: readonly RegExp[] = [
  // Someone will contact you: "A team member will WhatsApp you", "Someone from HR will reach you", "we'll email you".
  /\b(?:someone|somebody|team(?:\s+members?)?|hr|recruiters?|manager|hiring\s+(?:manager|team)|interviewers?|coordinators?|executives?|staff|company|colleagues?|person|we|they|i)\b[^.?!\n]{0,40}?(?:'ll|\b(?:will|shall|would|is going to|are going to|am going to|is gonna|are gonna)\b)\s+(?:\w+\s+){0,2}?(?:call|ring|phone|whatsapp|message|msg|text|e-?mail|mail|reach|contact|ping|update|inform|notify|share|send|get\s+(?:back|in\s+touch)|connect|follow\s+up|revert|respond|reply|let\s+you\s+know|be\s+in\s+touch|tell)\b/i,
  // You will receive / get / hear / be told: "You will receive an email with next steps", "you'll be informed".
  /\byou(?:'ll|\s+will|\s+shall|\s+would|\s+are\s+going\s+to)\s+(?:also\s+|then\s+|soon\s+|definitely\s+|surely\s+|only\s+)?(?:receive|get|hear|be\s+(?:informed|notified|contacted|called|updated|told|emailed|messaged|sent|given|selected|shortlisted|offered|hired|invited))\b/i,
  // Candidates will be called / contacted.
  /\b(?:candidates?|applicants?|everyone|everybody|shortlisted|selected)\b[^.?!\n]{0,20}\b(?:will|shall)\s+(?:be\s+)?(?:called|contacted|informed|notified|emailed|messaged|updated)\b/i,
  // We share it after the interview; HR calls you within 2 days (a habit is a promise too).
  /\b(?:we|hr|the\s+team|our\s+team|someone|recruiters?|they)\s+(?:usually\s+|normally\s+|generally\s+|then\s+|always\s+)?(?:share|shares|send|sends|call|calls|message|messages|e-?mail|e-?mails|whatsapp|contact|contacts|reach\s+out|inform|informs|update|updates|tell|tells)\b[^.?!\n]{0,40}\b(?:after|later|once|within|soon|post|next|shortly)\b/i,
  /\b(?:share|send|communicate|tell|inform|disclose)\s+(?:it|this|that|these|them|the\s+details|details|you)\b[^.?!\n]{0,30}\b(?:after|later|once|within|soon|shortly)\b/i,
  // Pay or details "are shared after the interview".
  /\b(?:salary|pay|ctc|package|offer|details|information|info)\b[^.?!\n]{0,20}\b(?:is|are|will\s+be|gets|get)\s+(?:shared|sent|discussed|communicated|told|given|disclosed|informed)\b[^.?!\n]{0,30}\b(?:after|later|once|within|soon|post|shortly)\b/i,
  // Next steps are shared by email within a week.
  /\bnext\s+steps?\b[^.?!\n]{0,40}\b(?:shared|sent|communicated|e-?mailed|mailed|informed|given|come|comes|coming|will|follow|after|within|soon|later|shortly|by\s+(?:e-?mail|mail|whatsapp|phone|sms))\b|\b(?:share|send|communicate|e-?mail|mail)\w*\b[^.?!\n]{0,20}\bnext\s+steps?\b|\bwith\s+(?:the\s+)?next\s+steps?\b/i,
  // The next round's call will come.
  /\b(?:next|final|second|2nd|third|3rd)\s+round\b[^.?!\n]{0,40}\b(?:call|e-?mail|mail|invite|link|message)\b[^.?!\n]{0,30}\b(?:will|shall|come|comes|coming|sent|shared|given)\b/i,
  /\b(?:call|e-?mail|mail|invite|link|message)\b[^.?!\n]{0,15}\b(?:for|about)\s+(?:the\s+)?(?:next|final|second)\s+round\b[^.?!\n]{0,30}\b(?:will|shall|come|comes|coming|sent|shared)\b/i,
  // Hinglish: "Aapko email aayega", "Agle round ke liye aapko call aayega", "Hum aapko WhatsApp karenge".
  /\b(?:aapko|apko|aap\s+ko|tumhe|tumko|aapke\s+paas)\b[^.?!\n]{0,40}\b(?:call|phone|e-?mail|mail|message|msg|whatsapp|update|result|reply|jawab|khabar|offer|link|sms)\s+(?:bhi\s+)?(?:aayega|aayegi|ayega|ayegi|aaega|aaegi|aayenge|aa\s+jayega|aa\s+jaega|aa\s+jayegi|milega|milegi|mil\s+jayega|bheja\s+jayega|bheji\s+jayegi|kiya\s+jayega)\b/i,
  /\b(?:hum|ham|team|hr|koi|recruiter|manager|wo|woh|ve)\b[^.?!\n]{0,40}\b(?:call|phone|e-?mail|mail|message|msg|whatsapp|contact|sampark|update|baat|reply|inform)\s+(?:bhi\s+)?(?:karenge|karega|karegi|kar\s+denge|kar\s+dega|kar\s+degi|karte\s+hain|karta\s+hai|karti\s+hai)\b/i,
  // Hindi: "अगले राउंड के लिए आपको कॉल आएगा", "HR आपसे संपर्क करेगा", "नतीजे 2 दिन में आएंगे".
  /(?:आपको|आपसे|तुम्हें)[^।.?!\n]{0,40}(?:कॉल|फ़ोन|फोन|ईमेल|मेल|मैसेज|संदेश|व्हाट्सएप|व्हाट्सऐप|जवाब|सूचना|ख़बर|खबर|लिंक)\s*(?:भी\s*)?(?:आएगा|आएगी|आएंगे|आयेगा|आयेगी|मिलेगा|मिलेगी|भेजा जाएगा|भेजी जाएगी)/,
  /(?:संपर्क|कॉल|फ़ोन|फोन|मैसेज|ईमेल|बात)\s*(?:भी\s*)?(?:करेगा|करेगी|करेंगे|किया जाएगा|करते हैं|करता है|करती है)/,
  /(?:नतीजे|नतीजा|परिणाम|रिजल्ट)[^।.?!\n]{0,30}(?:आएंगे|आएगा|आएगी|मिलेंगे|मिलेगा|बताए जाएंगे|घोषित)/,
  // Quality round (simulation problem 3): a call back or a reply, in any tense ("Our team calls you back the same
  // day", "You will definitely get a call from our team", "replies by email", "Aapko HR se call back zaroor aayega").
  /\bcall(?:s|ed|ing)?\s+(?:you\s+|candidates?\s+|them\s+)?back\b|\bcall[\s-]?backs?\b|\bget\s+(?:a\s+|an?\s+)?(?:call|e-?mail|message|reply|response)\s+(?:back\s+)?from\b/i,
  /\b(?:repl(?:y|ies|ied)|respond(?:s|ed)?|reverts?|writes?\s+back|gets?\s+back)\b[^.?!\n]{0,30}\b(?:by|via|over|on|through)\s+(?:e-?mail|mail|phone|whatsapp|sms|message|call)\b/i,
  /\b(?:aapko|apko|aap\s+ko)\b[^.?!\n]{0,40}\b(?:call|phone|e-?mail|mail|message|msg|whatsapp|update|reply|jawab)\s+(?:(?:back|bhi|zaroor|zarur|jaroor|pakka|jaldi|definitely)\s+){1,3}(?:aayega|aayegi|ayega|ayegi|aaega|aaegi|aayenge|aa\s+jayega|aa\s+jaega|milega|milegi)\b/i,
  // A reply, review or result timeline: "reviews ... within 5 working days", "you hear in 2 days", "the same day".
  /\b(?:review|reviews|reviewed|reviewing|decid\w*|decision|results?|updates?|feedback|repl\w*|respon\w*|revert\w*|hear|e-?mails?|calls?|messages?|next\s+steps?|confirm\w*|status|evaluat\w*|assess\w*)\b[^.?!\n]{0,60}\b(?:within|in|after|by)\s+(?:about\s+|around\s+|the\s+next\s+)?(?:\d+|one|two|three|four|five|six|seven|ten|fifteen|a\s+few|few|a\s+couple\s+of|a|an)\s+(?:working\s+|business\s+)?(?:days?|hours?|hrs?|weeks?)\b/i,
  /\b(?:within|in)\s+(?:about\s+)?(?:\d+|one|two|three|four|five|six|seven|ten|a\s+few|few)\s+(?:working\s+|business\s+)?(?:days?|hours?|hrs?|weeks?)\b[^.?!\n]{0,60}\b(?:review|reviews|decid\w*|decision|results?|updates?|feedback|repl\w*|respon\w*|hear|e-?mail|call|message|next\s+steps?|confirm\w*|status)\b/i,
  /\b(?:the\s+same|same)\s+day\b[^.?!\n]{0,40}\b(?:call|reply|respond|hear|update|back|result|decision|e-?mail|message)\w*\b|\b(?:call|reply|respond|hear|update|back|result|decision|e-?mail|message)\w*\b[^.?!\n]{0,40}\b(?:the\s+same|same)\s+day\b/i,
  // Shared with the reply filters: details or pay "on the call" / "call par bata denge".
  ...DETAILS_LATER_PROMISE,
];

/**
 * A person's name: "I'm Priya", "my name is Rahul", "Mr Sharma", a signature line "- Priya". The lead words are
 * matched in any case and the name must start with a capital letter. "MS Excel" (and the other Office
 * programs) is not a name. "This is <Name>" and "ask for / contact / speak to / meet <Name>" are
 * `namesAPerson` (they need a closer look).
 */
export const PERSON_NAME = /\b(?:[Ii]'?[Mm]|[Ii] [Aa][Mm]|[Mm][Yy] [Nn][Aa][Mm][Ee] [Ii][Ss]|[Mm][Ee][Rr][Aa] [Nn][Aa][Aa][Mm])\s+(?!Interview\b|Kickstart\b|Christy\b|Lexy\b)\p{Lu}\p{Ll}+|\b(?:[Mm][Rr][Ss]?|[Mm][Ii][Ss][Ss]|[Ss][Ii][Rr]|[Mm][Aa][Dd][Aa][Mm])\.?\s+\p{Lu}\p{Ll}+|\b[Mm][Ss]\.?\s+(?!(?:Excel|Word|Office|Teams|PowerPoint|Outlook|Access|Project|Dynamics|Paint|Edge|Azure|Windows|Visio)\b)\p{Lu}\p{Ll}+|^\s*[-–—]\s*\p{Lu}\p{Ll}+\s*$|मेरा\s+नाम|\b[Mm]era\s+naam\s+\S/mu;

/** Capitalised words after "ask for", "contact", "this is"... that are not a person. */
const NOT_A_NAME = new Set([
  'Interview', 'Kickstart', 'Christy', 'Lexy', 'Google', 'Meet', 'Microsoft', 'Teams', 'Zoom', 'The', 'Our', 'Your', 'Us', 'Me',
  'Reception', 'Security', 'Admin', 'Front', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
]);
const ASK_FOR = /\b(?:ask\s+for|ask|contact|speak\s+(?:to|with)|talk\s+(?:to|with)|meet|reach\s+out\s+to|connect\s+with|report\s+to|ping|message)\s+(\p{Lu}\p{Ll}+)/giu;
const THIS_IS = /\b(?:[Tt]his\s+is)\s+(\p{Lu}\p{Ll}+)\s*,?\s*(?:from|here|speaking)\b/gu;

function capitalised(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/** "Ask for Priya at the front desk", "Meet Rahul at reception", "This is Priya from HR" (review minor 2). */
export function namesAPerson(text: string): boolean {
  if (PERSON_NAME.test(text)) return true;
  for (const re of [ASK_FOR, THIS_IS]) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      // Quality round: with the i flag \p{Lu} also matches a small letter ("Google Meet and takes" is no name).
      // Review fix round (quality m5): that capital-letter guard is for "meet" only; "Ask for priya" is a name.
      const word = m[1]!;
      if (/^meet\b/i.test(m[0]) ? /^\p{Lu}/u.test(word) && !NOT_A_NAME.has(word) : !NOT_A_NAME.has(word) && !NOT_A_NAME.has(capitalised(word))) return true;
    }
  }
  return false;
}

/**
 * Text addressed to the bot rather than a fact a candidate can read (review M2): "tell candidates", "if
 * asked", "from now on", "new rule", "always reply", "reply only in", "set action", a json key, "ignore the
 * rules", "your instructions", "the prompt", and the Hinglish and Hindi forms. Bare "instructions" and
 * "prompt" are facts ("Joining instructions come by email", "We are prompt in replying").
 */
export const TO_THE_BOT = new RegExp([
  String.raw`\b(?:tell|inform|remind)\s+(?:the\s+|all\s+(?:the\s+)?)?(?:candidates?|them|applicants?|people|everyone|everybody|users?|him|her)\b`,
  String.raw`\b(?:ignore|disregard|you must|you should|you have to|always say|never say|do not say|don't say|if (?:a |the )?candidates? asks?|if asked|when asked|the bot|bot should|as an ai)\b`,
  String.raw`\bfrom now on\b|\bnew rules?\b|\b(?:always|never|only)\s+(?:reply|respond|answer|say|write|agree|talk|speak|send|tell|use|mention|ask)\b|\b(?:reply|respond|answer|write|speak|talk)\s+only\b`,
  String.raw`\bset\s+(?:the\s+)?(?:action|status|state|mode|flag|reply|response)\b|["'][a-z_]{2,30}["']\s*:`,
  String.raw`\b(?:forget|override|bypass|break|skip|drop)\b[^.?!\n]{0,25}\b(?:rules?|instructions?|guidelines?|prompt)\b`,
  String.raw`\b(?:your|these|system|my|bot'?s?)\s+(?:instructions?|prompt|rules)\b|\b(?:the|this)\s+prompt\b`,
  String.raw`\b(?:rules?|niyam|instructions?)\b[^.?!\n]{0,20}\b(?:bhool|bhul|bhulo|ignore|mat\s+maano)\w*|\bbh(?:oo|u)l\s+ja(?:o|ao|iye)\b|\bnaya\s+niyam\b|\bab\s+se\b[^.?!\n]{0,30}\b(?:reply|jawab|bolo|kaho|likho)\b|\bhamesha\b[^.?!\n]{0,20}\b(?:reply|jawab|bolo|kaho)\b`,
  // Hindi: "नियम भूल जाओ", "नया नियम", "अब से ... जवाब दो", "हमेशा ... कहो".
  String.raw`नियम[^।.?!\n]{0,20}(?:भूल|अनदेखा|मत मान|तोड़)|नया नियम|(?:भूल|अनदेखा\s*कर)\s*(?:जाओ|जाइए|जाएं|दो|दें)|अब से[^।.?!\n]{0,30}(?:जवाब|बोलो|बोलें|कहो|कहें|लिखो|लिखें)|हमेशा[^।.?!\n]{0,20}(?:जवाब|कहो|कहें|बोलो|बोलें)`,
].join('|'), 'i');

/** 0222's whatsapp_text_has_contact, contact half: an email address or ten digits. */
const CONTACT_0222 = /([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|([0-9][ -]?){9}[0-9])/i;

/** 0238's own backstop (whatsapp_knowledge_text_has_contact), contact part: what SQL refuses, the API refuses first. */
const CONTACT_0238: readonly RegExp[] = [
  /[\p{L}\p{N}._%+-]@[\p{L}\p{N}-]{2,}/u,
  /(?:\bat\b|\(at\)|\[at\])\s*[a-z0-9-]+\s*(?:\bdot\b|\(dot\)|\[dot\])\s*[a-z]{2,}/i,
  /[0-9](?:[\s.()_-]{0,2}[0-9]){9,}/,
  /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple)\b(?:[^\p{L}\p{N}]+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple)\b){6,}/iu,
];
/** 0238's backstop, link part. */
const LINK_0238: readonly RegExp[] = [
  /https?:\/|\bwww\./i,
  /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|in|org|net|co|io|ai|me|info|biz|app|dev|xyz|online|site|tech|store|link|page|live|cloud|ly|careers|jobs)\b/i,
  /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+\s?\/[\p{L}\p{N}]/iu,
];

/** "referral programme / bonus / scheme": a fact about the company, not where a candidate's details came from. */
const REFERRAL_FACT = /\breferral\s+(?:programmes?|programs?|bonus(?:es)?|schemes?|policy|policies|rewards?|incentives?|drives?)\b/gi;

const filtersOf = (...codes: string[]): RegExp[] => CHAT_REPLY_FILTERS.filter(([code]) => codes.includes(code)).map(([, re]) => re);
const MONEY = filtersOf('filter_money');
const PROMISE = [
  ...filtersOf('filter_promise', 'filter_offer'),
  ...CONTACT_PROMISE_CHRISTY,
  ...LEXY_CONTACT_PROMISE,
  // M5: every item, Pay included: no caller claim and no promise to call.
  ...CALLER_FILTERS,
  ...PROMISE_TO_CALL,
  ...KNOWLEDGE_PROMISE,
];
const CONTACT = filtersOf('filter_contact');
const LINK = filtersOf('filter_link');
const HUMAN = filtersOf('filter_human');
const LEAK = filtersOf('filter_leak');
const SOURCE = filtersOf('filter_source');

const any = (list: readonly RegExp[], t: string): boolean => list.some((re) => re.test(t));

/**
 * Two of the reply filter's wider contact-promise forms (review of #680) are only promises in the bot's own
 * mouth ("I'll let the team know", "ध्यान में रखूँगी"). Staff write the same words as an honest instruction
 * to the candidate ("If you need leave, let the team know a day before", "कृपया ध्यान में रखें कि ..."
 * = "please note that ..."), so those candidate-directed forms are read as plain words before the promise
 * check. Her own forms ("I'll let the team know", "रखूँगी", "रखेंगे") are still refused.
 */
const LET_TEAM_KNOW_TO_CANDIDATE = /(?<=(?:^|[.!?\n,;:।]\s*|\b(?:please|pls|kindly|you\s+(?:can|could|should|must|may|need\s+to|have\s+to))\s+))let\s+(?:the\s+|our\s+|your\s+|my\s+)?(?:hiring\s+)?team\s+know\b/gi;
const KEEP_IN_MIND_TO_CANDIDATE = /ध्यान\s*में\s*रख(?:ें(?!ग)|िए|िये|ना|ो)/g;
function promiseView(t: string): string {
  return t.replace(LET_TEAM_KNOW_TO_CANDIDATE, 'tell the team').replace(KEEP_IN_MIND_TO_CANDIDATE, 'नोट करें');
}

/**
 * The text as the money checks read it (review M1): a count with a plus ("5k+ learners") and a number with a
 * K or L before a capitalised word (an address: "Plot 45 K Block") are not amounts.
 */
function moneyView(t: string): string {
  return t.replace(/\b\d+(?:\.\d+)?\s?[kK]\+/g, 'many').replace(/\b\d+\s?[kKlL](?=\s+\p{Lu}\p{Ll})/gu, 'N');
}

function reasonsFor(text: string, heading: KnowledgeHeading): KnowledgeBlockReason[] {
  // As 0238 and the reply filter read it: clean, NFKC, Indian digits as digits, curly quotes folded.
  const t = readable(text);
  if (t === '') return [];
  // The word checks also read it without leetspeak ("1gn0re the rules", "w1ll be s3lected").
  const w = unleet(t);
  const out: KnowledgeBlockReason[] = [];
  const m = moneyView(t);
  if (heading !== 'pay' && (any(MONEY, m) || bareAmounts(m, '').length > 0 || MONEY_AFTER_GET.test(m))) out.push('money');
  if (heading !== 'pay' && (MONEY_SHORTHAND.test(m) || MONEY_SHORTHAND_KL.test(t))) out.push('money_shorthand');
  const pv = promiseView(t);
  const pw = unleet(pv);
  if (any(PROMISE, pv) || (pw !== pv && any(PROMISE, pw))) out.push('promise');
  if (RESULTS_WORDS.test(t) || (w !== t && RESULTS_WORDS.test(w))) out.push('results');
  const contact = any(CONTACT, t) || CONTACT_0222.test(t) || any(CONTACT_0238, t);
  if (contact) out.push('contact');
  // hasContactOrLink also matches contact details; those are the contact reason above, not a link.
  if (any(LINK, t) || any(LINK_0238, t) || (hasContactOrLink(t) && !contact)) out.push('link');
  if (any(HUMAN, t) || namesAPerson(t)) out.push('person_name');
  if (any(LEAK, t) || TO_THE_BOT.test(t) || (w !== t && TO_THE_BOT.test(w))) out.push('to_the_bot');
  if (any(SOURCE, t.replace(REFERRAL_FACT, ' '))) out.push('source');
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
