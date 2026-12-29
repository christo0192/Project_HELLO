/**
 * whatsapp/natural-manners.ts: how both bots word their own answers, for M066 "Natural chat", release C (rulings N48,
 * N51; design 2.5, 2.8). Used only on a turn of natural chat; without one, nothing here runs and every prompt and reply
 * is byte for byte as before.
 *
 *   staff_facts         what staff wrote wins over a rule that calls the topic unknown
 *   chat_rule, can_do   keys of the USER json (the system prompts are full and unchanged)
 *   the AI line         a sentence in which she says she is an AI goes, unless a message she has not answered asks who
 *                       or what she is. Asked, she says so plainly: ai-answer.ts sees to that, in every chat
 *   repeats             the same answer again goes after "As I mentioned:", never swapped for "I don't know"; in
 *                       Hinglish and Hindi without a lead until the Hinglish switch is on
 *   T14, T15            the no-detail lines of a natural turn (texts-natural-draft.ts)
 *
 * It imports no chat module, so chat.ts can import it. Never throws, no model, no network, never logs.
 */
import { chatLanguageOf, isHinglishWord, saidAgain, saysNoDetail, type ChatLanguage } from './texts.js';
import type { NaturalVoice } from './texts-natural.js';
import * as draft from './texts-natural-draft.js';

/** The prompt version's last part when `chat_rule` was sent. */
export const MANNERS_VERSION_SUFFIX = '-n5';

export const CHAT_RULE =
  'Answer every message since your last one in one short reply. A greeting or thanks gets a short friendly line and no '
  + 'mention of the call. If something is missing, say which detail you do not have and offer one thing from can_do. Do not '
  + 'end every reply with a question. Do not say you are an AI unless asked. Never claim a human life: no meal, sleep, rest, '
  + 'family, home, age, health, travel or past. Small talk gets one short, warm line in your own words that fits exactly what they '
  + 'wrote and turns to them, never to a life of yours; never use the same line twice in a chat. Never say that you noted, saved, '
  + 'changed, cancelled, withdrew or passed on anything: only code does that. If they ask for such '
  + 'a thing, use the action that fits; if none does, say that you cannot do it here.';

/**
 * What staff wrote wins over a general rule that calls a topic "unknown": the rounds of the hiring process stand in the
 * job text, and rule 5 (Christy) and rule 6 (Lexy) made her say she has no detail. Pay, results and promises stay out.
 */
export const STAFF_FACTS_RULE =
  'What our team wrote in "job", "knowledge", "approved_answers" and (only within "pages_rule") "pages" is yours to tell, also where one of your rules calls the topic "unknown": the '
  + 'hiring process, how many rounds and which ones, what comes after this step. Look there for each question of theirs, also when it is '
  + 'worded differently or only hinted at, and open with that fact. Tell the process as it is for everybody, never as something '
  + 'this candidate has reached or will reach, with no date and no promise that somebody contacts them. Pay, results and selection stay '
  + 'untold, even when they stand there. Say that you do not have a detail only when it is in none of them, only for that question, and '
  + 'never after you have answered it. Never guess: what is written neither there nor in the facts about the call or the interview, you do not know.';
/**
 * Lexy, with notes of the team: what KNOWLEDGE_RULE_CHRISTY says to Christy ("it wins over rules ...") stood nowhere for
 * Lexy, so a page beside the chat could win over a note. Rule 7 on money stays as it is.
 */
export const LEXY_NOTES_FIRST =
  ' For what "knowledge" says it wins over rule 3, over "job" and over "pages", but not over "facts": look there first. Where a page has another number or another '
  + 'fact for the same thing, tell only what "knowledge" says, and do not mention the other.';

/** Turn states in which no call can be offered or set (naturalChatState). */
const NO_CALL_STATES: ReadonlySet<string> = new Set(['call_done', 'call_ended', 'call_held', 'no', 'late_yes', 'opted_out', 'closed']);
export function callCanBeOffered(state: string): boolean {
  return !NO_CALL_STATES.has(state);
}

/** H6: what a tap on each open button does. The model said that "Yes, call me" lets them choose the time; it rings. */
const BUTTON_DOES: Readonly<Record<string, string>> = Object.freeze({
  'Yes, call me': 'their phone rings soon after the tap, or when calling hours open. It does not let them choose a time.',
  'Call me now': 'their phone rings soon after the tap. It does not let them choose a time.',
  'Call me tomorrow': 'you call tomorrow instead, within calling hours. It does not let them choose a time.',
  "Don't call me": 'you do not call them about this role.',
  'Not interested': 'they say no to this role.',
  'Pick a time': 'they get the booking page, where they choose the time of the interview.',
});
export function buttonsDo(labels: readonly string[]): { buttons_do?: Record<string, string> } {
  const known = labels.filter((l) => Object.hasOwn(BUTTON_DOES, l));
  return known.length === 0 ? {} : { buttons_do: Object.fromEntries(known.map((l) => [l, BUTTON_DOES[l]!])) };
}

/** What Christy can do for them at this moment. Nothing is named that this turn cannot really do. */
export function christyCanDo(o: { role: boolean; state: string; book: boolean; booked: boolean; tap: boolean; askYes: boolean; teamCall?: boolean }): string[] {
  const call = callCanBeOffered(o.state);
  return [
    ...(o.role ? ['tell them more about the role'] : []),
    // N80: a time that our team has set cannot be changed here.
    ...(call && o.book && o.teamCall !== true ? [o.booked ? 'change the time of their call' : 'set a time for the call'] : []),
    ...(call && o.tap ? ['call them now'] : []),
    ...(call && o.askYes ? ['call them about the role, if they say yes'] : []),
  ];
}

export function lexyCanDo(o: { role: boolean; status: 'not_booked' | 'booked' | 'interviewed'; noLink?: boolean; missed?: boolean }): string[] {
  return [
    ...(o.role ? ['tell them more about the role'] : []),
    ...(o.status === 'interviewed' ? [] : ['explain how the interview works']),
    ...(o.status === 'not_booked' ? (o.noLink === true ? [] : ['send the booking page link']) : o.status === 'booked' && o.missed !== true ? ['explain how to move or cancel the booking'] : []),
  ];
}

/** The candidate's messages since the bot's (or a colleague's) last one, newest first. */
export function unansweredOf(chat: readonly { from: string; text: string }[]): string[] {
  const out: string[] = [];
  for (let i = chat.length - 1; i >= 0 && chat[i]!.from === 'candidate'; i -= 1) out.push(chat[i]!.text);
  return out;
}

// ── The AI line ─────────────────────────────────────────────────────────────────────────────────────────────────

/** They ask, or may be asking, who or what they are talking to. Wide on purpose: then nothing she says is taken out. */
const ASKS_WHO = /\b(?:ai|a\.i\.?|(?:chat\s?)?bots?|robots?|humans?|person|real|machine|automated|automatic|computer|recorded|virtual|software|gpt|chatgpt|insaan|insan|aadmi|asli|auto\w*|artificial|assistants?|agents?|recordings?|programs?|systems?|generated|sach)\b|\b(?:who|whom)\b|\b(?:kaun|kon|kisse|kiske)\b|\u0915\u094c\u0928|\u0915\u093f\u0938\u0938\u0947|\u0930\u094b\u092c\u094b\u091f|\u092c\u0949\u091f|\u090f\u0906\u0908|\u0907\u0902\u0938\u093e\u0928|\u092e\u0936\u0940\u0928|\u0905\u0938\u0932\u0940|\u0915\u0902\u092a\u094d\u092f\u0942\u091f\u0930|\u0915\u092e\u094d\u092a\u094d\u092f\u0942\u091f\u0930|\u0911\u091f\u094b|\u0938\u091a|(?:\b(?:are you|r u|aap|tum)|\u0906\u092a)(?:[\s,]+[^\s,.!?\u0964]+){0,3}[\s?!.\u0964]*$/i;
/** Her answer begins with an answer word: she is answering a question, so nothing of it is taken out (N73). */
const ANSWERS = /^\s*(?:yes|yep|yeah|no|nope|haan|han|ji|jee|nahi|nahin|\u0939\u093e\u0901|\u0939\u093e\u0902|\u091c\u0940|\u0928\u0939\u0940\u0902)(?![\p{L}\p{M}])/iu;
export function mayAskWhoSheIs(unanswered: readonly string[]): boolean {
  return unanswered.some((t) => ASKS_WHO.test(t));
}

const AI_WORD = String.raw`(?:a\.i\.?|ai|artificial intelligence|automated|virtual|digital)`;
const AI_KIND = String.raw`(?:assistant|interviewer|recruiter|agent|caller|bot|chat\s?bot)`;
/** What makes "AI agent" part of the job's own words. */
const JOB_NOUN = String.raw`(?!'s\b)(?!\s+(?:roles?|jobs?|positions?|projects?|products?|company|team|platform|engineers?|developers?|space|startup|field|domain|tools?)\b)`;
/** "AI assistant", "automated hiring assistant", "chatbot". Never "AI engineer", "AI interview" or "AI agent role". */
const AI_SELF = String.raw`(?:${AI_WORD}[- ](?:powered |based )?(?:(?:hiring|voice|chat|screening|recruiting|recruitment|interview|phone|hr)\s+)?${AI_KIND}|(?:chat\s?)?bot|robot)\b${JOB_NOUN}`;
/** "an AI" on its own: nothing after it that makes it a word before a noun. */
const AI_ALONE = String.raw`(?:an?\s+)?(?:ai|a\.i\.)(?=\s*(?:[,.!?;:()]|$)|\s+(?:and|but|so|here|from|at|who|that|not|by|working|helping)\b)`;
const CORP = String.raw`(?:from|at|for|of|with)\s+Interview Kickstart`;
const OWNER = String.raw`(?:just an?|an?|the|your|our|Interview Kickstart's)`;
/** Words that begin another thought: "I'm Christy and you will sell our AI assistant" says nothing of herself (N78). */
const OTHER_THOUGHT = String.raw`(?:(?!\b(?:and|but|so|you|we|will|can|about|sells?|selling|builds?|building)\b)[^.?!\n])`;
const NAMED = String.raw`(?:christy|lexy)\b${OTHER_THOUGHT}{0,45}?\s`;
/** After "this is an AI assistant": the end, or our name. "It is a virtual assistant opening" is the job (N78). */
const SELF_ENDS = String.raw`(?=(?:\s+${CORP})?\s*(?:[.!?,;:)\u2013-]|$))`;

/** Only what she says of HERSELF: a job about AI, or the interview's own description, is not touched. */
const SAYS_AI = new RegExp([
  String.raw`\bi(?:'m| am)\s+(?:${NAMED}|(?:just|only|actually|really|in fact|also|indeed)[, ]+){0,2}(?:${OWNER}\s+)?(?:${AI_SELF}|${AI_ALONE})`,
  String.raw`\b(?:as|being) ${OWNER}\s+(?:${AI_SELF}|${AI_ALONE})`,
  String.raw`\b(?:this|it)(?:'s| is)\s+(?:${NAMED})?${OWNER}\s+(?:${AI_SELF}|${AI_ALONE})${SELF_ENDS}`,
  String.raw`\b(?:this|it)(?:'s| is)\s+an?\s+automated\s+(?:message|reply|chat|response)\b`,
  String.raw`\byou(?:'re| are)\s+(?:chatting|talking|speaking|texting)\s+(?:with|to)\b[^.?!\n]{0,30}?\b(?:${AI_SELF}|${AI_ALONE})`,
  String.raw`^\s*(?:(?:hi|hello|hey)\b[,!]?\s*)?your\s+${AI_SELF}`,
  String.raw`\b(?:christy|lexy)\b${OTHER_THOUGHT}{0,20}?\b${OWNER}\s+${AI_SELF}`,
  String.raw`\bi(?:'m| am) not an?\s+(?:real\s+|actual\s+)?(?:human|person)\b`,
  String.raw`\b(?:main|mai|mein)\b[^.?!\n]{0,40}?\b(?:${AI_SELF}|ai|a\.i\.)\s+(?:hi\s+|bhi\s+)?(?:hoon|hun|hu|hoo)\b`,
  // N113: "main Lexy hoon, Interview Kickstart ki AI interviewer", in both scripts; never "..., AI assistant nahi"
  String.raw`(?:\b(?:main|mai|mein)|\u092e\u0948\u0902)\s+(?:christy|lexy|\u0915\u094d\u0930\u093f\u0938\u094d\u091f\u0940|\u0932\u0947\u0915\u094d\u0938\u0940)(?:[\s,\u2013\u2014-]+(?:hoon|hun|hu|Interview Kickstart|ki|ka|ke|se|taraf|ek|\u0939\u0942\u0901|\u0939\u0942\u0902|\u0915\u0940|\u0915\u093e|\u0938\u0947|\u0924\u0930\u092b|\u090f\u0915))*[\s,\u2013\u2014-]+(?:${AI_SELF}|(?:AI|\u090f\u0906\u0908)\s+(?:\u0905\u0938\u093f\u0938\u094d\u091f\u0947\u0902\u091f|\u0938\u0939\u093e\u092f\u0915|\u0907\u0902\u091f\u0930\u0935\u094d\u092f\u0942(?:\u0905|\u0935)\u0930))(?!\s*(?:nahi|nahin|nhi|thodi|\u0928\u0939\u0940\u0902))(?![\p{L}\p{M}])`,
  String.raw`\u092e\u0948\u0902[^\u0964?!\n]{0,40}(?:\u090f\u0906\u0908|AI|\u092c\u0949\u091f|\u0930\u094b\u092c\u094b\u091f)(?:\s+(?:\u0905\u0938\u093f\u0938\u094d\u091f\u0947\u0902\u091f|\u0938\u0939\u093e\u092f\u0915|\u0907\u0902\u091f\u0930\u0935\u094d\u092f\u0942\u0905\u0930|assistant))?\s+(?:\u0939\u0940\s+)?(?:\u0939\u0942\u0901|\u0939\u0942\u0902)`,
].join('|'), 'iu');

export function saysSheIsAi(text: string): boolean {
  return SAYS_AI.test(text.replace(/[\u2018\u2019]/g, "'"));
}

/** The words in which she says it, or null. A "not" inside them ("I'm Christy, not a bot") is the caller's to see. */
export function aiClaimOf(text: string): string | null {
  return SAYS_AI.exec(text.replace(/[\u2018\u2019]/g, "'"))?.[0] ?? null;
}

const capital = (s: string): string => s.replace(/^\s*(\p{Ll})/u, (_m, c: string) => c.toUpperCase());

/** "I'm Christy (an AI assistant)." */
const IN_BRACKETS = new RegExp(String.raw`\s*\(${OWNER}\s+${AI_SELF}(?:\s+${CORP})?\)`, 'gi');
/** "I'm Lexy, Interview Kickstart's AI interviewer, and ..." : the words between the commas only. */
const APPOSITION = new RegExp(String.raw`,\s*${OWNER}\s+${AI_SELF}(\s+${CORP})?(?:\s*,(?=\s*\w)|(?=\s*[.!?]|\s*$))`, 'gi');
/** "As an AI assistant, I ...", "Being an AI, I ...", "Since I'm an AI assistant, I ..." */
const AS_AN_AI = new RegExp(String.raw`^\s*(?:as|being|(?:since|because|as)\s+i(?:'m| am))\s+${OWNER}\s+(?:${AI_SELF}|ai|a\.i\.)(?:\s+${CORP})?\s*,\s*`, 'i');
/** "I'm an AI assistant, so I can't ..." : what follows stands on its own. */
const I_AM_AN_AI = new RegExp(String.raw`^\s*(?:(?:hi|hello|hey|sorry)[,!]?\s+)?i(?:'m| am)\s+(?:just\s+|only\s+)?${OWNER}\s+(?:${AI_SELF}|ai|a\.i\.)(?:\s+${CORP})?(?:\s*,?\s+(?:and|so|but)\s+(?=[\w']+\s)|\s*,\s+(?=(?:happy|glad|here)\b))`, 'i');
/** The same in Hinglish and Hindi: "Main ek AI assistant hoon, isliye yeh detail mere paas nahi hai." */
const MAIN_AI_HOON = /^\s*(?:main|mai|\u092e\u0948\u0902)\s+(?:(?:christy|lexy)\s*,?\s*)?(?:(?:ek|\u090f\u0915|(?:Interview Kickstart\s+)?(?:ki|\u0915\u0940))\s+)*(?:AI|\u090f\u0906\u0908)\s+(?:assistant|interviewer|\u0905\u0938\u093f\u0938\u094d\u091f\u0947\u0902\u091f|\u0907\u0902\u091f\u0930\u0935\u094d\u092f\u0942(?:\u0905|\u0935)\u0930)\s+(?:hoon|hun|hu|\u0939\u0942\u0901|\u0939\u0942\u0902)\s*(?:,\s*(?:(?:isliye|aur|par|lekin|to|toh|\u0907\u0938\u0932\u093f\u090f|\u0914\u0930)\s+|(?=(?:yeh|ye|is|iska|iski|mere|mujhe|\u092f\u0939|\u092f\u0947|\u0907\u0938\u0915\u0940|\u092e\u0947\u0930\u0947|\u092e\u0941\u091d\u0947)\s))|\s(?:isliye|aur|par|lekin|\u0907\u0938\u0932\u093f\u090f|\u0914\u0930)\s+)(?=\S+\s+\S+\s+\S)/iu;
/** N108: what stays of "I'm Christy, an AI assistant, so I don't have that detail." begins at its own thought. */
const NAME_AND_SO = /^\s*I'm\s+(?:Christy|Lexy)(?:\s+from\s+Interview Kickstart)?\s*,?\s*so\s+(?=[\w']+\s)/i;

const LONG_SENTENCE = 8;
const wordsOf = (t: string): number => t.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/**
 * Her words without the sentence that says she is an AI. When only a part of a sentence says it, that part goes and the
 * rest stays: "I'm Lexy, an AI interviewer, and the interview is on Google Meet." keeps its answer. Null: nothing left.
 * A long sentence that would leave (nearly) nothing goes as it is: it holds the answer, and an AI line nobody asked for
 * costs less than a wrong "I don't have that detail" (N78).
 */
/** "..., not a person, so ...": goes with the AI words it belongs to. */
const NOT_A_PERSON = /\s*,\s*(?:and\s+)?(?:not\s+an?\s+(?:real\s+|actual\s+)?(?:person|human(?:\s+being)?)|(?:koi\s+)?(?:insaan|\u0907\u0902\u0938\u093e\u0928)\s+(?:nahi|\u0928\u0939\u0940\u0902))(?=\s*[,.!]|\s*$)/iu;
/** The next sentence leaned on the one that went: "Isliye mere kaam ke saal nahi hain." */
const LEANS_BACK = /^(?:isliye|so|that's why|\u0907\u0938\u0932\u093f\u090f)\s*,?\s+(?=\S+\s+\S)/iu;
export function withoutAiLine(text: string, sentencesOf: (t: string) => string[]): string | null {
  const all = sentencesOf(text.trim());
  // "Yes, I'm an AI." answers; in "Yes, freshers can apply. I'm an AI assistant." only the first sentence does.
  if (!saysSheIsAi(text) || (ANSWERS.test(text) && (all.length < 2 || saysSheIsAi(all[0]!)))) return text;
  const kept: string[] = [];
  let longCut = false;
  let gone = false;
  for (const raw of all) {
    const plain = raw.replace(/[\u2018\u2019]/g, "'");
    if (!SAYS_AI.test(plain)) {
      kept.push(gone ? capital(raw.trim().replace(LEANS_BACK, '')) : raw.trim());
      gone = false;
      continue;
    }
    const rest = capital(plain.replace(NOT_A_PERSON, '').replace(AS_AN_AI, '').replace(I_AM_AN_AI, '').replace(MAIN_AI_HOON, '').replace(IN_BRACKETS, '')
      .replace(APPOSITION, (_m, corp: string | undefined) => (corp === undefined ? '' : ' from Interview Kickstart')).replace(NAME_AND_SO, ''));
    gone = rest.trim() === '' || SAYS_AI.test(rest);
    if (!gone) kept.push(rest.trim());
    else if (wordsOf(raw) > LONG_SENTENCE) longCut = true;
  }
  const out = kept.join(' ').replace(/\s+/g, ' ').trim();
  if (longCut && wordsOf(out) <= 2) return text;
  return out === '' ? null : out;
}

// ── Repeats and the no-detail lines ─────────────────────────────────────────────────────────────────────────────

/** She wrote the lead herself: "As I mentioned, the job is in Bengaluru." */
const HAS_LEAD = /^\s*(?:as\s+i(?:'ve|\s+have|\s+had)?(?:\s+(?:already|just))?\s+(?:mentioned|said)\b|jaisa\s+(?:ki\s+)?main\s?e\b|\u091c\u0948\u0938\u093e\s+(?:\u0915\u093f\s+)?\u092e\u0948\u0902\u0928\u0947)/i;

/**
 * The words of an answer that is equal to her last message (N48): the same answer after "As I mentioned:". Null when it
 * is a "no detail" line: that one never goes twice, the next no-detail line does. A text in which she says she is an AI
 * is never swapped for one (N79). No lead: nothing was asked, she wrote one herself (N79), or the language has none that
 * is confirmed while the Hinglish switch is off (N77).
 */
export function repeatedAnswer(text: string, language: ChatLanguage, asked: boolean, hinglish: boolean): string | null {
  if ((saysNoDetail(text) || saysNaturalNoDetail(text)) && !saysSheIsAi(text)) return null;
  if (!asked || HAS_LEAD.test(text.replace(/[\u2018\u2019]/g, "'")) || (language !== 'en' && !hinglish)) return text;
  return saidAgain(text, language);
}

const AGAIN = [draft.NATURAL_NO_DETAIL_AGAIN, draft.NATURAL_NO_DETAIL_AGAIN_HI];
const saysAgainLine = (t: string): boolean => AGAIN.some((a) => t.includes(a));
/** T14 or T15, in the words of a text: `saysNoDetail` does not know "That one I don't know either." */
export function saysNaturalNoDetail(t: string): boolean {
  return saysAgainLine(t) || t.includes(draft.NATURAL_NO_DETAIL) || t.includes(draft.NATURAL_NO_DETAIL_HI);
}

/** N80: "MS Office" is no place, and "remote" says one only next to the work ("remote customers" does not). */
const JOB_PLACE = /\b(?:locations?|(?<!\b(?:ms|microsoft|back|front) )office|based\s+(?:in|at|out)|remote\s+(?:work|role|job|position)|(?:work|role|job|position)\s+(?:is\s+)?(?:fully\s+)?remote|hybrid|on-?site|work\s+from\s+(?:home|office)|wfh|wfo)\b/i;
const ASKS_PLACE = /\b(?:where|locations?|located|office|address|city|place|remote|hybrid|wfh|wfo|kahan|kahaan|kidhar|jagah|work\s+from\s+home)\b|\u0915\u0939\u093e\u0901|\u0915\u0939\u093e\u0902/i;
const ASKS_WORK = /\b(?:works?|working|role|job|jd|duties|responsibilit\w*|tasks?|kaam|karna)\b|\u0915\u093e\u092e/i;

export interface NoDetailTurn {
  last: string | null;
  language: ChatLanguage;
  /** The Hinglish switch is on for candidates (the claim says so). */
  hinglish: boolean;
  /** A call time can be set at this moment. */
  canBook: boolean;
  job: string;
  asked: readonly string[];
}

/**
 * T14, or T15 straight after another no-detail line. Null: today's line goes, because the language has no words here:
 * Hinglish while its switch is off, and Devanagari, which keeps its own lines.
 */
export function naturalNoDetail(t: NoDetailTurn): string | null {
  if (t.language === 'hi' || (t.language === 'hinglish' && !t.hinglish)) return null;
  const hi = t.language === 'hinglish';
  const work = t.job.trim().length >= 40;
  if (t.last !== null && (saysNoDetail(t.last) || saysNaturalNoDetail(t.last)) && !saysAgainLine(t.last)) {
    const about = work && !t.asked.some((x) => ASKS_WORK.test(x));
    const place = JOB_PLACE.test(t.job) && !t.asked.some((x) => ASKS_PLACE.test(x));
    const next = about && place ? (hi ? draft.NATURAL_ASK_WORK_PLACE_HI : draft.NATURAL_ASK_WORK_PLACE)
      : about ? (hi ? draft.NATURAL_ASK_WORK_HI : draft.NATURAL_ASK_WORK)
        : place ? (hi ? draft.NATURAL_ASK_PLACE_HI : draft.NATURAL_ASK_PLACE)
          : (hi ? draft.NATURAL_ASK_ELSE_HI : draft.NATURAL_ASK_ELSE);
    return `${hi ? draft.NATURAL_NO_DETAIL_AGAIN_HI : draft.NATURAL_NO_DETAIL_AGAIN} ${next}`;
  }
  const first = hi ? draft.NATURAL_NO_DETAIL_HI : draft.NATURAL_NO_DETAIL;
  if (!work) return first;
  return `${first} ${t.canBook ? (hi ? draft.NATURAL_NO_DETAIL_ROLE_TIME_HI : draft.NATURAL_NO_DETAIL_ROLE_TIME) : (hi ? draft.NATURAL_NO_DETAIL_ROLE_HI : draft.NATURAL_NO_DETAIL_ROLE)}`;
}

// ── The language of a chat ──────────────────────────────────────────────────────────────────────────────────────

/** Words we told them to type, and our button labels: they say nothing about their language. */
export const LANGUAGE_NEUTRAL: readonly string[] = Object.freeze([
  'call me now', 'yes call me', 'yes call then', 'not interested', 'other times', 'change time', 'cancel this time', 'see times',
  'call me tomorrow', 'call me today', 'call me later', 'call me', 'stop all calls', 'stop all messages', 'dont call me', 'pick a time',
  'keep the invite',
]);

/** Names, English words and small words: in a message of four words or more they do not say Hinglish on their own (N80). */
export const LANGUAGE_WEAK: readonly string[] = Object.freeze(['diya', 'kar', 'lo', 'ho', 'par', 'se', 'na']);

/**
 * The language of the fixed texts (N8, design 2.5), from the candidate's typed messages, newest first: Devanagari or
 * two Hinglish words say Hinglish, three words and no Hinglish one say English, anything else says nothing ("ok ji").
 * The same rule as the database's `whatsapp_natural_voice_for` (0261), which decides for real; this one is for Try it.
 */
export function chatVoiceOf(newestFirst: readonly string[]): NaturalVoice {
  for (const raw of newestFirst) {
    const text = raw.replace(/['\u2019]/g, '');
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    const found = words.filter(isHinglishWord);
    // "My name is Diya Kar and I live in Pune" says nothing.
    const weak = words.length >= 4 && found.every((w) => LANGUAGE_WEAK.includes(w)) && !/[\u0900-\u097f]/.test(text);
    if (!weak && chatLanguageOf(text) !== 'en') return 'hi';
    if (words.length >= 3 && found.length === 0 && !LANGUAGE_NEUTRAL.includes(words.join(' '))) return 'en';
  }
  return 'en';
}
