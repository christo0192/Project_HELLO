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

const PROTECTED: readonly RegExp[] = [
  /\b(?:age|aged|ages|ageing|aging|age-?group|birth ?year|date of birth|dob)\b/,
  /\b\d{2}\s*(?:years?|yrs?)\s*old\b/,
  /\b(?:young|younger|youngest|older|oldest|elderly|millennials?|gen ?z|boomers?|twenties|thirties|forties|fifties|sixties)\b/,
  /\b(?:gender|male|males|female|females|woman|women|girls?|boys?|ladies|lady|gentlemen|transgender|non-?binary)\b/,
  /\b(?:religion|religious|hindu|hindus|muslim|muslims|christian|christians|sikh|sikhs|jain|jains|buddhist|jewish|parsi|atheist)\b/,
  /\b(?:caste|castes|brahmin|dalit|scheduled caste|obc)\b/,
  /\b(?:race|racial|ethnic|ethnicity|skin|complexion|fair-?skinned|dark-?skinned)\b/,
  /\b(?:nationality|national origin|immigrants?)\b/,
  /\b(?:married|unmarried|marital|single mothers?|single fathers?|divorced|widowed|spouse|wife|husband|fianc[eé]e?)\b/,
  /\b(?:pregnant|pregnancy|maternity|paternity)\b/,
  /\b(?:disabled|disability|disabilities|handicapped|wheelchair)\b/,
  /\b(?:gay|lesbian|bisexual|queer|lgbt\w*|sexual orientation)\b/,
  /\b(?:politics|political|party member)\b/,
];

const HEALTH: readonly RegExp[] = [
  /\b(?:medical|medicine|medication|illness|ill|sick|sickness|diagnos\w*|disease|cancer|diabetes|diabetic|asthma|covid|surgery|hospital\w*|therapy|therapist|depress\w*|anxiety|adhd|autis\w*|mental health|injur\w*|chronic)\b/,
  /\b(?:kids?|children|child|son|sons|daughters?|baby|babies|parents?|mother|father|mum|mom|dad|family|families|relatives?)\b/,
];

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

/** Why a memory's text (or subject) may not be stored, or null when it may. */
export function memoryRefusal(...parts: ReadonlyArray<string | null | undefined>): HikuMemoryRefusal | null {
  const text = parts.filter((p): p is string => typeof p === 'string').join(' \n ').normalize('NFKC').toLowerCase();
  if (text.trim() === '') return null;
  if (SECRET.some((re) => re.test(text)) || looksLikeKey(text)) return 'secret';
  if (EMAIL.test(text) || hasPhoneNumber(text) || CONTACT.some((re) => re.test(text))) return 'contact';
  if (PROTECTED.some((re) => re.test(text))) return 'protected';
  if (HEALTH.some((re) => re.test(text))) return 'health';
  return null;
}

/** The fixed sentence for a refusal (shown on the card or in the panel). */
export const MEMORY_REFUSAL_TEXT: Readonly<Record<HikuMemoryRefusal, string>> = Object.freeze({
  protected: "I don't keep anything about age, gender, religion, caste, family or other protected traits, so I can't remember that.",
  secret: "That looks like a password or a key. I never keep those.",
  health: "I don't keep medical or family details.",
  contact: "I don't keep e-mail addresses, phone numbers or profile links.",
});
