/**
 * whatsapp/one-answer.ts: one answer to one turn, natural chat only (rulings N115 to N118). An action (a tap, a booking) may
 * already have answered; a fixed ending never stands beside a sentence that fits. Pure, no model, no new words.
 */
import { plainOf } from './ai-answer.js';
import { readCallTime } from './book-time.js';
import { withoutCities } from './office-place.js';
import { answersNothing, onlyThanks } from './small-talk.js';
import { saysNoDetail } from './texts.js';

/** Reply codes that answered with an action: the phone rings now, or a time is set. */
const ACTED = /^(?:tap_calling|yes_in_hours|yes_soon|tap_soon|bkok_\d+|bkmoved_\d+|bkhave_\d+)$/;
/** A question of ours with its own buttons stands: her words name none of them again, least of all wrongly (N121). */
const ASKED_BUTTONS = /^(?:confirm_(?:no|stop|yes)|lexy_confirm_(?:no|stop))$/;
const NAMES_BUTTON = /\b(?:buttons?|tap|tapping|press|click|dab[ai]\w*)\b/u;

/** The code of the bot's newest message, from the history the database gave. */
export function lastBotCode(chat: unknown): string | null {
  if (!Array.isArray(chat)) return null;
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const h = chat[i] as { from?: unknown; kind?: unknown; code?: unknown } | null;
    if (h === null || typeof h !== 'object' || h.from === 'candidate') continue;
    return h.from !== 'team' && h.kind === 'reply' && typeof h.code === 'string' ? h.code : null;
  }
  return null;
}

/** A call she promises, with or without a time: "I'll call you shortly", "main aapko call karungi". */
const PROMISES_CALL = /\b(?:i will|i am|let me|main|i shall)\b[^.?!।]{0,40}\b(?:call|calling|ring|phone)\b|\bcall (?:kar(?:ungi|ti|ne|oongi)|aa(?:yegi|egi))\b|\b(?:talk|speak) (?:to you )?(?:soon|shortly)\b|\bat the time you (?:chose|picked)\b/u;
/** "The shift is 1 PM to 10 PM, and I'll call you at the time you chose.": the first half is an answer. */
const PROMISE_TAIL = /\s*,?\s+(?:and|so|aur)\s+(?:i'll|i will|i am|i'm|main)\b[^.?!।]*(?=[.?!।]*\s*$)/iu;

/**
 * What an action has already said goes. Null: her words may go as they are. `quiet`: they said thanks or ok, and nothing is left to
 * say. `listed` (N129, D-5): they said something else, and no answer is left: staff see it, never silence and never a second promise.
 */
export function afterAction(o: {
  code: string | null; state: string; words: string; unanswered: readonly string[]; asks: (t: string) => boolean; sentencesOf: (t: string) => string[];
}): 'quiet' | { text: string | null; listed: boolean } | null {
  // after the call itself, "thanks for the call" starts a new turn
  const buttons = o.code !== null && ASKED_BUTTONS.test(o.code);
  if (o.code === null || !(buttons || ACTED.test(o.code)) || /^call_(?:done|ended)$/.test(o.state)) return null;
  const said = (s: string): boolean => (buttons ? NAMES_BUTTON : PROMISES_CALL).test(plainOf(s));
  const all = o.sentencesOf(o.words.trim());
  const rest = all.map((s) => (said(s) ? s.replace(PROMISE_TAIL, '') : s)).filter((s) => !said(s));
  const same = rest.length === all.length && rest.every((s, i) => s === all[i]);
  const kept = rest.map((s) => s.trim()).join(' ');
  const asked = o.unanswered.some((t) => o.asks(t));
  // "Sorry about that. I'll call you again." to "no call came": her kind word goes, and staff see it.
  if (kept !== '' && !answersNothing(kept, o.sentencesOf)) return same ? null : { text: kept, listed: !asked };
  if (o.unanswered.every((t) => onlyThanks(t))) return buttons && same ? null : 'quiet';
  if (same && (buttons || kept !== '')) return null;
  return { text: kept === '' || asked ? null : kept, listed: true };
}

/** N116, N129 (D-6): "Shall I call you at 6:30 PM?" stands, and the strict reader reads exactly that day and hour: no second booking message. */
export function asksSameTime(code: string | null, unanswered: readonly string[], now: string): boolean {
  if (code === null || !/^bkask_/.test(code)) return false;
  const timed = unanswered.filter((t) => !onlyThanks(t));
  return timed.length > 0 && timed.every((t) => {
    const read = readCallTime(t, now);
    return read.kind === 'at' && `bkask_${read.slot}` === code;
  });
}

/** She says that she does not know, cannot do it or cannot see it, in any of the words she uses. */
const SAYS_NOT = /\b(?:do not|does not|can not|could not|not able|unable|nothing (?:more|else)|no (?:detail|details|information|idea|timeline))\b|\bnahi (?:pata|hai|bata|kar|dekh|de|bhej|ho|sakt[ia]|paungi)\b|\b(?:pata|jaankari|detail|details|possible|confirm) (?:bhi )?nahi\b/u;
const OFFERS = /\b(?:i can (?:still )?(?:tell|explain|share|help|set|send)|what i can|you can (?:still )?(?:pick|tap|ask|book|choose)|bata sakti|madad kar sakti|kar sakti hoon|ask me)\b/u;
const SMALL = new Set(['about', 'there', 'their', 'would', 'could', 'should', 'which', 'where', 'please', 'thanks', 'really', 'these', 'those', 'being', 'christy', 'interview', 'kickstart', 'aapko', 'aapke', 'aapka', 'mujhe', 'nahi', 'have', 'that', 'this', 'with', 'what', 'when', 'your', 'from', 'will', 'mein', 'hain', 'kya', 'role', 'call', 'then', 'just', 'them', 'they']);
const stems = (t: string): Set<string> => new Set(plainOf(t).split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => [...w].length >= 4 && !SMALL.has(w)).map((w) => [...w].slice(0, 5).join('')));

/**
 * N115, N129 (D-11): do her words need a fixed ending? Not when she says that she does not know, or offers something. Else they must
 * speak of more than half of what each question names; the words of the job title and its city say nothing.
 */
export function needsEnding(words: string, unanswered: readonly string[], asks: (t: string) => boolean, title: string): boolean {
  const s = plainOf(words);
  if (saysNoDetail(words) || SAYS_NOT.test(s) || OFFERS.test(s)) return false;
  const hers = stems(words);
  const known = stems(title);
  return unanswered.filter((t) => asks(t)).some((t) => {
    const theirs = [...stems(withoutCities(t))].filter((w) => !known.has(w));
    return theirs.filter((w) => hers.has(w)).length * 2 <= theirs.length;
  });
}

/** N118: with booking on, "I can't fix an exact time" is not true. */
const NO_EXACT_TIME = /\b(?:can not|could not|not able to|unable to|do not) (?:\S+ ){0,2}?(?:fix|set|promise|give|commit to|guarantee|confirm|book|choose)\b[^.?!।]{0,25}\b(?:time|slot)\b|\b(?:exact|fixed|fix|pakka) (?:time|samay|slot)\b[^.?!।]{0,30}\bnahi\b/u;
export const saysNoExactTime = (sentence: string): boolean => NO_EXACT_TIME.test(plainOf(sentence));
/** The answer without that thought: "That's fine. I can't fix an exact time, but tell me when suits you." keeps both good halves. */
export function withoutNoExactTime(text: string, sentencesOf: (t: string) => string[]): string {
  const whole = sentencesOf(text);
  const rest = whole.filter((s) => !saysNoExactTime(s));
  if (rest.length === 0) return '';
  return whole.map((s) => {
    if (!saysNoExactTime(s)) return s.trim();
    const parts = s.trim().split(/(,? (?:but|and|lekin|aur|par) )/);
    const kept = parts.filter((c, i) => i % 2 === 0 && !saysNoExactTime(c));
    if (kept.length === parts.length / 2 + 0.5) return '';
    const out = kept.join(' and ').replace(/[,\s]+$/, '').replace(/^\s*(\p{Ll})/u, (_m, c: string) => c.toUpperCase());
    return out === '' || /[.?!\u0964]$/.test(out) ? out : `${out}.`;
  }).filter((s) => s !== '').join(' ').trim();
}
