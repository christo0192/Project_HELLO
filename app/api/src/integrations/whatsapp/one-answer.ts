/**
 * whatsapp/one-answer.ts: one answer to one turn, natural chat only (rulings N115 to N118). An action (a tap, a booking) may
 * already have answered; a fixed ending never stands beside a sentence that fits. Pure, no model, no new words.
 */
import { plainOf } from './ai-answer.js';
import { readCallTime } from './book-time.js';
import { answersNothing } from './small-talk.js';
import { saysNoDetail } from './texts.js';

/** Reply codes that answered with an action: the phone rings now, or a time is set. */
const ACTED = /^(?:tap_calling|yes_in_hours|yes_soon|tap_soon|bkok_\d+|bkmoved_\d+|bkhave_\d+)$/;
/** A question of ours with its own buttons stands: her words name none of them again, least of all wrongly (N121). */
const ASKED_BUTTONS = /^(?:confirm_(?:no|stop|yes)|lexy_confirm_(?:no|stop))$/;
const NAMES_BUTTON = /\b(?:buttons?|tap|tapping|press|click|dab[ai]\w*)\b/u;
const ASKED_TIME = /^bkask_\d{8}(\d{2})(\d{2})$/;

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
/** "Please confirm you'll call me at 6:30": what the action has just said. */
const ONLY_CONFIRM = /\b(?:confirm\w*|pakka|sure|final)\b|\b(?:call|ring) (?:me|kar|karo|karna|karoge|kijiye|karenge|now|abhi)\b/u;

/** What an action has already said goes. Null: her words may go as they are. */
export function afterAction(o: {
  code: string | null; state: string; words: string; unanswered: readonly string[]; asks: (t: string) => boolean; sentencesOf: (t: string) => string[];
}): { text: string | null; open: boolean } | null {
  // after the call itself, "thanks for the call" starts a new turn
  const buttons = o.code !== null && ASKED_BUTTONS.test(o.code);
  if (o.code === null || !(buttons || ACTED.test(o.code)) || /^call_(?:done|ended)$/.test(o.state)) return null;
  const all = o.sentencesOf(o.words.trim());
  const rest = all.filter((s) => !(buttons ? NAMES_BUTTON : PROMISES_CALL).test(plainOf(s)));
  if (buttons && rest.length === all.length) return null;
  const open = o.unanswered.some((t) => o.sentencesOf(t).some((s) => o.asks(s) && !ONLY_CONFIRM.test(plainOf(s))));
  const kept = rest.map((s) => s.trim()).join(' ');
  if (kept === '' || answersNothing(kept, o.sentencesOf)) return { text: null, open };
  return rest.length === all.length ? null : { text: kept, open };
}

/** Another day, a time before or after it, or a no: "6 pm tomorrow", "after 6", "6 PM not possible" are new wishes, never the same time. */
const OTHER_WISH = /\b(?:tomorrow|kal|parson?|next|mon|tue\w*|wed\w*|thu\w*|fri|sat|sun|\w+day(?<!today)|after|before|baad|pehle|till|until|tak|no|not|nahi|can not|instead|but|busy|late|later|other|another|different|except)\b|कल|परसों|बाद|पहले|नहीं|तक/iu;
/**
 * N116: "Shall I call you at 6:30 PM?" stands, and every time in their words is that same one: no second booking message.
 * Where the strict reader reads a time, its day and hour decide. In doubt it is not the same: a wish is never met with silence.
 */
export function asksSameTime(code: string | null, unanswered: readonly string[], now: string): boolean {
  const m = code === null ? null : ASKED_TIME.exec(code);
  if (m === null) return false;
  const h = Number(m[1]);
  const hour = `(?:${h}|${h % 12 === 0 ? 12 : h % 12})`;
  const time = new RegExp(m[2] === '00' ? String.raw`(?<![\d:.])${hour}(?:[:.]00)?(?![\d:]|\.\d)` : String.raw`(?<![\d:.])${hour}[:.]${m[2]}(?!\d)`);
  const timed = unanswered.filter((t) => /\d/.test(t) || namesTime(t) || OTHER_WISH.test(plainOf(t)));
  return timed.length > 0 && timed.every((t) => {
    const read = readCallTime(t, now);
    return read.kind === 'at' ? `bkask_${read.slot}` === code : read.kind === 'none' && time.test(t) && !OTHER_WISH.test(plainOf(t)) && !OTHER_WISH.test(t);
  });
}

/** She says that she does not know, cannot do it or cannot see it, in any of the words she uses. */
const SAYS_NOT = /\b(?:do not|does not|can not|could not|not able|unable|nothing (?:more|else)|no (?:detail|details|information|idea|timeline))\b|\bnahi (?:pata|hai|bata|kar|dekh|de|bhej|ho|sakt[ia]|paungi)\b|\b(?:pata|jaankari|detail|details|possible|confirm) (?:bhi )?nahi\b/u;
const OFFERS = /\b(?:i can (?:still )?(?:tell|explain|share|help|set|send)|what i can|you can (?:still )?(?:pick|tap|ask|book|choose)|bata sakti|madad kar sakti|kar sakti hoon|ask me)\b/u;
const SMALL = new Set(['about', 'there', 'their', 'would', 'could', 'should', 'which', 'where', 'please', 'thanks', 'really', 'these', 'those', 'being', 'christy', 'interview', 'kickstart', 'aapko', 'aapke', 'aapka', 'mujhe', 'nahi', 'have', 'that', 'this', 'with', 'what', 'when', 'your', 'from', 'will', 'mein', 'hain', 'kya', 'role', 'call', 'then', 'just', 'them', 'they']);
const stems = (t: string): Set<string> => new Set(plainOf(t).split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => [...w].length >= 4 && !SMALL.has(w)).map((w) => [...w].slice(0, 5).join('')));

/** N115: do her words need a fixed ending? Only when they neither answer, nor say that she does not know, nor offer something. */
export function needsEnding(words: string, unanswered: readonly string[]): boolean {
  const s = plainOf(words);
  if (saysNoDetail(words) || SAYS_NOT.test(s) || OFFERS.test(s)) return false;
  const hers = stems(words);
  return !unanswered.some((t) => [...stems(t)].some((w) => hers.has(w)));
}

/** N118: with booking on, "I can't fix an exact time" is not true. */
const NO_EXACT_TIME = /\b(?:can not|could not|not able to|unable to|do not) (?:\S+ ){0,2}?(?:fix|set|promise|give|commit to|guarantee|confirm|book|choose)\b[^.?!।]{0,25}\b(?:time|slot)\b|\b(?:exact|fixed|fix|pakka) (?:time|samay|slot)\b[^.?!।]{0,30}\bnahi\b/u;
export const saysNoExactTime = (sentence: string): boolean => NO_EXACT_TIME.test(plainOf(sentence));
/** They name a time of day or ask for another one. */
const NAMES_TIME = /\b\d{1,2}(?: ?[:.] ?\d{2})? ?(?:am|pm|baje|bje|o clock)\b|\b(?:at|around|by|after|before|till|about) \d{1,2}\b|\b\d{1,2} (?:today|tomorrow|kal|aaj|works|possible|ok)\b|\b(?:other|another|different|exact|which|what) (?:time|slot)\b|\b(?:morning|evening|afternoon|tonight|subah|shaam|dopahar|tomorrow|kal)\b/u;
export const namesTime = (text: string): boolean => NAMES_TIME.test(plainOf(text));
