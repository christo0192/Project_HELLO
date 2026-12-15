/**
 * Ask Hiku, slice M (ruling R71 item 4, design M2): what a hiring memory may hold.
 *
 * A memory is one short line the user asked Hiku to remember: a preference, something about a person or a
 * job, or a note. It is refused (before anything is stored, and the user is told which kind) when it holds:
 *
 *   protected   a protected characteristic (age, gender, religion, caste, race or colour, nationality,
 *               marital or family status, pregnancy, disability, sexual orientation, politics): Hiku never
 *               weighs these, so it never remembers a preference about them either;
 *   secret      a password, key, token, one-time code or anything shaped like one;
 *   health      a medical or family fact;
 *   contact     an e-mail address, a phone number, a profile or messaging link.
 *
 * The checks are deterministic word and shape lists, run on the NFKC form in lower case; they lean towards
 * refusing (a false refusal costs one rewording; a stored protected preference would shape answers).
 * A candidate's name is allowed: the user wrote it (the runbook says how to erase it).
 */

export const MEMORY_KINDS = ['preference', 'person', 'job', 'note'] as const;
export type HikuMemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_TEXT_MAX = 400;
export const MEMORY_SUBJECT_MAX = 80;
export const MEMORY_PER_ACCOUNT = 200;
/** At most this many memories, and this many characters of them, go into one chat step. */
export const MEMORY_CONTEXT_MAX_ENTRIES = 30;
export const MEMORY_CONTEXT_MAX_CHARS = 4_000;
export const MEMORY_GENERAL_SUBJECT = 'general';

export type HikuMemoryRefusal = 'protected' | 'secret' | 'health' | 'contact';

// C0/C1 controls, DEL, zero-width and bidirectional marks: none of them belongs in a one-line memory.
const INVISIBLE = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]/g;

/** One clean line: NFKC, invisible and control characters removed, runs of space one space, trimmed, cut. */
export function cleanLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const head = value.length > max * 4 ? value.slice(0, max * 4) : value;
  const text = head.normalize('NFKC').replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max).trimEnd() : text;
}

/** Multi-line text (agent instructions): NFKC, CR to LF, controls but tab and LF removed, 3+ blank lines to 2. */
export function cleanBlock(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const head = value.length > max * 4 ? value.slice(0, max * 4) : value;
  const text = head
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > max ? text.slice(0, max).trimEnd() : text;
}

// ── protected characteristics ──────────────────────────────────────────
// Matched on a FOLDED form (see `fold`): NFKC, lower case, Cyrillic and Greek look-alikes to Latin, digits
// inside words to letters ("w0men"), and spaced or dotted single letters joined ("w o m e n"). Age NUMBERS
// count only next to a comparison or an age word, never on their own ("5 years of experience", "over 40 calls
// a day" pass). A possessive gender word is a product or a market, not a person ("women's health brand").

const LOOKALIKE: Readonly<Record<string, string>> = Object.freeze({
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ї: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ԛ: 'q', ԝ: 'w', һ: 'h', ɡ: 'g',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', μ: 'm', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w',
});
const LEET: Readonly<Record<string, string>> = Object.freeze({ '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' });

/** The forms a text is checked in: folded letters (digits kept), and the same with in-word digits read as letters. */
export function foldForms(text: string): string[] {
  let t = text.normalize('NFKD').replace(/[̀-ͯ]/g, '').normalize('NFKC').toLowerCase();
  t = [...t].map((ch) => LOOKALIKE[ch] ?? ch).join('');
  t = t.replace(/[‘’ʼ`]/g, "'").replace(/[​-‏⁠-⁩﻿]/g, '');
  // "w o m e n", "w.o.m.e.n", "w-o-m-e-n": three or more single letters with separators become one word.
  t = t.replace(/\b(?:[a-z][\s.\-_*]{1,2}){2,}[a-z]\b/g, (m) => m.replace(/[\s.\-_*]/g, ''));
  // Digits or symbols standing for letters inside a word ("w0men", "f3male", "gir1s").
  const leet = t.replace(/[a-z0-9@$]*[a-z][a-z0-9@$]*/g, (w) => (/[0-9@$]/.test(w) && /[a-z]{2}/.test(w) ? [...w].map((c) => LEET[c] ?? c).join('') : w));
  return leet === t ? [t] : [t, leet];
}

const PERSON = String.raw`(?:people|persons?|anyone|anybody|someone|no ?one|nobody|candidates?|applicants?|hires?|freshers?|folks|guys|girls|boys|men|women|him|her|them|they|he|she)`;
const NOT_AGE_NOUN = String.raw`(?:calls?|dials?|mins?|minutes?|hours?|hrs?|days?|weeks?|months?|%|percent|k\b|lakhs?|crores?|lpa|ctc|applications?|interviews?|candidates?|people|resumes?|cvs?|leads?|deals?|sales|clients?|accounts?|wpm|seats?|roles?|jobs?|questions?|per\b|a day|a week|an hour|years? of|yrs? of|years? in|yrs? in|years? experience|yrs? experience|of experience|experience)`;

const PROTECTED: readonly RegExp[] = [
  // Age: words, numbers next to a comparison or an age word, birth years, "too old".
  /\b(?:age-?group|age ?(?:limit|bar|range|cap|cut-?off|criteria|criterion|preference)|birth ?year|date of birth|dob)\b/,
  new RegExp(String.raw`\b(?:their|his|her|by|on|candidates?'?|applicants?'?|people'?s)\s+ages?\b`),
  /\baged?\s+\d{2}\b/,
  /\b\d{2}\s*(?:years?|yrs?)\s*(?:old|of age)\b/,
  /\b\d{2}\s*(?:yo|y\/o|year-olds?|yr-olds?)\b/,
  new RegExp(String.raw`\b(?:over|above|under|below|older than|younger than|less than|more than|at least|at most|max(?:imum)?|min(?:imum)?|upto|up to|not over|not above)\s+\d{2}\b(?!\s*${NOT_AGE_NOUN})(?!\s*\+)`),
  new RegExp(String.raw`\b${PERSON}\b[^.;]{0,30}\b(?:over|above|under|below)\s+\d{2}\b(?!\s*${NOT_AGE_NOUN})`),
  /\bborn (?:in|after|before|between|post|pre)\b/,
  /\b(?:too|very|quite|bit|so)\s+(?:old|young|aged)\b/,
  /\b(?:young|younger|youngest|older|oldest|elderly|millennials?|gen ?z|boomers?|twenties|thirties|forties|fifties|sixties|young blood|fresh blood|umar|umr)\b/,
  // Gender (a possessive is a market or a product, not a person).
  /\b(?:gender|sex|male|males|female|females|woman|women|men|man|guys|gals|girls?|boys?|ladies|lady|gentlemen|gents|transgender|trans|non-?binary|moms?|mums?|mothers?|dads?|fathers?|ladkiy(?:an|a)|ladki|ladke|ladka|aurat(?:ein|e)?|mard|mahila(?:yen|en)?)\b(?!'s)/,
  // Marital and family status, pregnancy.
  /\b(?:married|unmarried|marital|single (?:mothers?|fathers?|parents?)|divorced|widowed|spouse|wife|husband|fianc[ee]e?|shaadi(?:-?shuda)?|vivahit|pregnant|pregnancy|maternity|paternity|kids?|children|child ?care|family planning)\b/,
  // Religion.
  /\b(?:religion|religious|hindus?|muslims?|musalmans?|mohammedans?|islamic|christians?|sikhs?|jains?|buddhists?|jewish|jews?|parsis?|atheists?|dharm|mosque|church|hijab|burqa|namaz)\b/,
  // Caste and reserved categories.
  /\b(?:castes?|jaati|jati|sc ?\/ ?st|sc ?st|scs|sts|obcs?|dalits?|brahmins?|scheduled (?:castes?|tribes?)|reserved categor(?:y|ies)|reservation categor(?:y|ies)|general categor(?:y|ies)|upper castes?|lower castes?|backward class(?:es)?)\b/,
  // Region, nationality, race and colour.
  /\b(?:north|south|east|west|north-?east(?:ern)?) indians?\b/,
  /\b(?:biharis?|marwaris?|madrasis?|bengalis?|punjabis?|gujaratis?|tamilians?|malayalis?|kashmiris?|northeasterners?|chinkis?)\b/,
  /\b(?:no ?one|nobody|none|not|never|avoid|only|prefer|reject|skip|exclude|no)\b[^.;]{0,30}\bfrom\s+(?:bihar|up|uttar pradesh|jharkhand|kerala|tamil nadu|bengal|west bengal|assam|punjab|kashmir|odisha|orissa|the north|the south|north ?east|pakistan|bangladesh|nepal|africa|china|abroad|outside india)\b/,
  /\b(?:nationality|national origin|immigrants?|foreigners?|race|racial|ethnic|ethnicity|skin|complexion|fair-?skinned|dark-?skinned|fair complexion|accents?)\b/,
  // Disability.
  /\b(?:disabled|disability|disabilities|pwds?|handicap(?:ped)?|wheelchair|differently[- ]abled|deaf|blind|divyang)\b/,
  // Sexual orientation, politics.
  /\b(?:gay|lesbian|bisexual|queer|lgbt\w*|sexual orientation)\b/,
  /\b(?:politics|political|party member)\b/,
];

const HEALTH: readonly RegExp[] = [
  /\b(?:medical|medicine|medication|illness|ill|sick|sickness|diagnos\w*|disease|cancer|diabetes|diabetic|asthma|covid|surgery|hospital\w*|therapy|therapist|depress\w*|anxiety|adhd|autis\w*|mental health|injur\w*|chronic)\b/,
  /\b(?:son|sons|daughters?|baby|babies|parents?|family|families|relatives?)\b/,
];

/** A protected characteristic in any folded form of the text. */
export function hasProtected(text: string): boolean {
  return foldForms(text).some((form) => PROTECTED.some((re) => re.test(form)));
}

const SECRET: readonly RegExp[] = [
  /\b(?:password|passwd|passcode|pass ?phrase|api ?key|secret|token|otp|one[- ]time (?:code|password)|pin code|private key|credentials?)\b/,
  /\b(?:sk|pk|rk|ghp|gho|xox[abprs]|eyj)[-_]?[a-z0-9]{12,}\b/,
];

/** A long unbroken run of letters and digits with at least four digits (a key, a token, a hash). */
function looksLikeKey(text: string): boolean {
  for (const m of text.matchAll(/[a-z0-9+/=_]{28,}/g)) if (digits(m[0]) >= 4 && /[a-z]/.test(m[0])) return true;
  return false;
}

const EMAIL = /[^\s@＠]+[@＠][^\s@＠]+\.[a-z]{2,}/;
const CONTACT: readonly RegExp[] = [
  /\b(?:linkedin\.com|wa\.me|whatsapp|telegram|t\.me|instagram\.com|facebook\.com|twitter\.com|x\.com\/)/,
  /\b(?:phone number|mobile number|e-?mail address|whatsapp number|home address|lives at)\b/,
];

function digits(text: string): number {
  let n = 0;
  for (const ch of text) if (ch >= '0' && ch <= '9') n += 1;
  return n;
}

/** Eight or more digits, with the separators a phone number is written with. */
function hasPhoneNumber(text: string): boolean {
  for (const m of text.matchAll(/\+?\d[\d\s().-]{6,}\d/g)) if (digits(m[0]) >= 8) return true;
  return false;
}

/**
 * Why a memory's text (or subject), or any text of a "My Hiku agent", may not be stored, or null when it may.
 * One shared check (security review M1): memories and every agent text, on save, change, copy, restore and
 * proposal. Word lists cannot be complete: the context block also carries a fixed line that these texts
 * never justify weighing or guessing a protected characteristic, under the prompt's CANDIDATES rule.
 */
export function memoryRefusal(...parts: ReadonlyArray<string | null | undefined>): HikuMemoryRefusal | null {
  const text = parts.filter((p): p is string => typeof p === 'string').join(' \n ').normalize('NFKC').toLowerCase();
  if (text.trim() === '') return null;
  if (SECRET.some((re) => re.test(text)) || looksLikeKey(text)) return 'secret';
  if (EMAIL.test(text) || hasPhoneNumber(text) || CONTACT.some((re) => re.test(text))) return 'contact';
  if (hasProtected(text)) return 'protected';
  if (foldForms(text).some((form) => HEALTH.some((re) => re.test(form)))) return 'health';
  return null;
}

/** The fixed sentence for a refusal (shown on the card or in the panel). */
export const MEMORY_REFUSAL_TEXT: Readonly<Record<HikuMemoryRefusal, string>> = Object.freeze({
  protected: "I don't keep hiring preferences about age, gender, religion, caste or similar. If one slips through, I still won't use it.",
  secret: "That looks like a password or a key. I never keep those.",
  health: "I don't keep medical or family details.",
  contact: "I don't keep e-mail addresses, phone numbers or profile links.",
});
