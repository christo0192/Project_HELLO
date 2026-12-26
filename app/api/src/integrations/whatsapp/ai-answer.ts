/**
 * whatsapp/ai-answer.ts: "are you an AI?" is always answered, in both bots and in both chats (rulings N48, N70, N72, N74).
 *
 * The approved line comes first, then whatever this turn says or asks: an answer, a question to confirm, a time, the
 * open question again. A turn that ends in a fixed text has no words of its own here: it gets `ai: true`, and the worker
 * sends the line in front of that text (`renderLed` in render.ts, `whatsapp_natural_settle_led` in the database).
 *
 * A denial is never sent, on any turn, asked or not, natural chat or not (N72): a sentence in which the model says it is a
 * person, or no AI, is taken out first.
 *
 * It imports no chat module, so both can import it. Never throws, no model, no network, never logs.
 */
import { aiClaimOf } from './natural-manners.js';

const MAX_READ = 1_000;

const JOB_WORD = String.raw`(?!\s+(?:\w+\s+)?(?:roles?|jobs?|positions?|courses?|class(?:es)?|compan(?:y|ies)|team|projects?|products?|tools?|engineers?|developers?|testing|testers?|learning|science|skills?)\b)`;
/** After "is this ...": the end, or a word of the question itself, so "is this a software job?" is not one. */
const ENDS = String.raw`(?=\s*(?:[?.!,]|$)|\s+(?:or|right|that|then|na|repl\w+|respon\w+|messages?|msgs?|texts?|chats?|generated|only)\b)`;
const HINDI_THING = '(?:रोबोट|बॉट|एआई|AI|इंसान|मशीन|कंप्यूटर|कम्प्यूटर|आदमी)';

const AI_QUESTION: readonly RegExp[] = [
  /\b(are|r)\s+(you|u)\s+(a\s+|an\s+)?(real\s+|actual\s+)?(bot|chat ?bot|robot|ai|a\.i|human|person|machine|computer|automated|real|chatgpt|gpt)\b/i,
  /\b(you|u)\s+(are|r)\s+(a\s+|an\s+)?(bot|chat ?bot|robot|ai|machine)\b/i,
  new RegExp(String.raw`\b(is|was)\s+(this|it)\s+(a\s+|an\s+)?(bot|chat ?bot|robot|ai|automated|automatic|human|real person|chatgpt|recorded message)\b${JOB_WORD}`, 'i'),
  /\b(am i|i am|im)\s+(talking|chatting|speaking|texting)\s+(to|with)\s+(a\s+|an\s+)?(bot|chat ?bot|robot|ai|human|real person|machine|computer|person|real human)\b/i,
  /(?<!\b(?:work|working|experience|skills?|learn|teach|about|use|using|know|need)\s+(?:(?:with|in|on|of)\s+)?)\b(bot|robot|ai|human|real person)\s*\?/i,
  new RegExp(String.raw`\b(aap|tum|ye|yeh|tu)\s+(ek\s+)?(bot|robot|ai|insaan|insan|machine|computer|asli)\b${JOB_WORD}`, 'i'),
  /\b(bot|robot|ai|insaan|insan)\s+(ho|hai|hain|hu)\b/i,
  /(आप|तुम|ये|यह).{0,12}(रोबोट|बॉट|एआई|इंसान|मशीन|असली)/,
  /(रोबोट|बॉट|एआई|इंसान|मशीन).{0,6}(हो|हैं|है)/,
  // N74. "are you really / just / some kind of ...", "are you an assistant", "a live agent", "a recording"
  /\b(?:are|r)\s+(?:you|u)\s+(?:(?:an?|the|just|only|really|actually|even|also|like|some|kind|sort|of|real|live|actual|virtual|for)\s+)*(?:bot|chat ?bot|robot|ai|human|person|machine|computer|automated|automatic|automation|real|assistant|agent|recording|recorded|program|software|system)\b/i,
  // "you're a bot right?", "ur a bot", "tum koi bot ho"
  /(?<!\b(?:pretend|say|tell me)\s+)\b(?:you're|youre|ur|you are|u are|u r|you r)\s+(?:(?:an?|just|really|like|only)\s+)*(?:bot|chat ?bot|robot|ai|machine|human|computer|program)\b/i,
  /\b(?:aap|tum|tu|ye|yeh)\s+(?:(?:koi|ek|sirf|bas)\s+)+(?:bot|robot|ai|insaan|insan|machine|computer)\b/i,
  // "am I really talking to a program", "chatting with software"
  /\bi(?:'?m| am)?\s+(?:(?:really|actually|even|just)\s+)*(?:talk|chatt|speak|text|messag)ing\s+(?:to\s+|with\s+)?(?:(?:an?|the|some|real|actual|live)\s+)*(?:bot|chat ?bot|robot|ai|human|person|machine|computer|program|software|system|recording)\b/i,
  // "is this message automated", "is this reply from a bot", "are these messages automatic"
  /\b(?:is|are|was|were)\s+(?:this|these|the|your|ur|all these)\s+(?:message|msg|text|chat|repl(?:y|ie)|response|answer|call)s?\s+(?:(?:from|by|sent|written|typed|made|generated|coming|just|an?|the)\s+)*(?:auto\w*|bot|chat ?bot|robot|ai|computer|machine|system|software|recorded|human|real person)\b/i,
  /\b(?:are|is)\s+(?:these|this|it)\s+(?:(?:an?|just|some|all)\s+)*(?:automated|automatic|auto|computer|system|machine)[\s-]*(?:generated\s*)?(?:message|msg|text|repl(?:y|ie)|response|chat|generated)s?\b/i,
  // "is this an automation", "is this software"
  new RegExp(String.raw`\b(?:is|was)\s+(?:this|it)\s+(?:(?:an?|just|some|only)\s+)*(?:auto[\s-]?\w*|system|computer|software|machine|pre-?recorded)\b${ENDS}`, 'i'),
  /\bauto(?:mated|matic)?[\s-]*(?:reply|response|message|msg)\s*(?:hai|h|he)\b/i,
  // "is there a human here", "anyone real there", "is a human reading this"
  /\b(?:is|are)\s+(?:there\s+)?(?:an?\s+|any\s+|some)?(?:real\s+|actual\s+|live\s+)?(?:human|person|people|one real|body real|anyone real|anybody real)\s+(?:being\s+)?(?:really\s+|actually\s+)?(?:here|there|behind|reading|replying|answering|typing|on the other)\b/i,
  /\b(?:anyone|anybody|someone|somebody)\s+real\s+(?:here|there)\b/i,
  // "you sound like a bot"
  new RegExp(String.raw`\b(?:sound|seem|feel|look)s?\s+like\s+(?:i'?m\s+|i am\s+)?(?:(?:talk|chatt|speak|text)ing\s+(?:to\s+|with\s+)?)?(?:an?\s+)?(?:bot|chat ?bot|robot|ai|machine|automated|computer|recording)\b${JOB_WORD}`, 'i'),
  // Hinglish: "kisi insaan se baat kar raha hoon", "real ho kya", "sach me ho"; never "insaan se baat karni hai"
  /\b(?:bot|robot|ai|machine|computer|insaan|insan|aadmi|human|person)\s+se\s+(?:hi\s+)?(?:baat|chat|bat)\s+(?:kar|ho)\s*(?:raha|rahi|rahe|rha|rhi|rhe)\b/i,
  /\b(?:real|asli)\s+ho\b(?!\s+(?:ga|gi|ge|sakt\w+|jaa?\w*))|\b(?:aap|tum|tu)\s+(?:sach\s+m(?:e|ein)|sachmuch)\s+ho\b(?!\s+rah)/i,
  // Hindi
  new RegExp(`(?:आप|तुम|ये|यह)(?:\\s+(?:क्या|एक|कोई|सिर्फ))*\\s+(?:${HINDI_THING}|ऑटोमे\\S*|ऑटो)(?!\\s*(?:कोर्स|रोल|जॉब|कंपनी|टीम|का|की|के|से|में|वाल))`),
  new RegExp(`${HINDI_THING}\\s+से\\s+(?:ही\\s+)?बात\\s+(?:कर|हो)\\s+रह`),
  /(?:आप|तुम)\s+सच\s*(?:में|मुच)\s+(?:हैं|हो)/,
];

/** The candidate asks whether the bot is a bot, an AI or a person. */
export function isAiQuestion(text: string): boolean {
  if (typeof text !== 'string') return false;
  const t = text.slice(0, MAX_READ).replace(/[‘’]/g, "'");
  return AI_QUESTION.some((re) => re.test(t));
}

// ── A denial (N72) ─────────────────────────────────────────────────────────────────────────────────────────────────
//
// One sentence at a time. First the words that speak of the job, a course or a person are taken out ("AI course", "in
// person", "you do not need to know AI"); what is left with a no-word and AI, bot, automated ... in it is a denial, unless
// she says there that she IS an AI. "Not a human" is no denial, "I'm human" is one.

const AI_THING = String.raw`(?:a\.i\.?|ai|artificial intelligence|(?:chat\s?)?bots?|robots?|machines?|automated|automatic|automation|software|एआई|बॉट|रोबोट|मशीन|ऑटोमे\S*)`;
const E = String.raw`(?![\p{L}\p{M}\p{N}])`;
const B = String.raw`(?<![\p{L}\p{M}\p{N}])`;
const PERSON = String.raw`(?:human(?:\s+being)?s?|persons?|people|insaan|insan|aadmi|recruiter|इंसान|आदमी)`;
const REAL = String.raw`(?:(?:real|actual|living|genuine|fellow|normal|live|asli|असली)\s+)*`;
const NO_WORD = new RegExp(String.raw`${B}(?:not|never|no|none|nobody|neither|nor|without|cannot|\w+n't|nahi|nahin|nhi|nai|thodi|mat|नहीं|ना|मत)${E}`, 'iu');

/** What AI, bots, computers and people are when a sentence is about the work. */
const TOPIC = new RegExp([
  String.raw`${B}(?:${AI_THING}|computers?|virtual|humans?|persons?)[\s-]+(?:(?!nahi|nahin|nhi|not|no|is|are|hoon|hai)[\p{L}\p{M}]+[\s-]+)?(?:roles?|jobs?|positions?|courses?|class(?:es)?|program(?:me)?s?|compan(?:y|ies)|firms?|team|teams|projects?|products?|platforms?|tools?|features?|engineers?|developers?|developing|development|testing|tests?|learning|science|resources?|skills?|experience|knowledge|training|subjects?|topics?|content|models?|technolog\w+|fields?|domain|industry|sector|space|startup|questions?|rounds?|part|dialler|dialer|support|sales|based|background|degree|certifica\w+|modules?|syllabus|tutors?|teachers?|answers?|rejections?|कोर्स|रोल|जॉब|कंपनी|टीम)${E}`,
  // "AI ka kaam", "AI seekhna", "is job mein AI nahi hai", "AI का अनुभव", "इस काम में AI नहीं है"
  String.raw`${B}(?:${AI_THING}|computer)\s+(?:ka|ki|ke|mein|par|seekh\w*|aana|aata|का|की|के|में|पर|सीख\S*)${E}`,
  String.raw`${B}(?:job|kaam|role|course|company|team|training|काम|जॉब|रोल|कोर्स|कंपनी)\s+(?:mein|me|में)\s+(?:koi\s+|कोई\s+)?${AI_THING}${E}`,
  // "know AI", "teach AI", "work with robots", "about building bots", "replace people with AI", "experience with AI"
  String.raw`${B}(?:know\w*|learn\w*|teach\w*|stud(?:y|ies|ying)|us(?:e|es|ed|ing)(?:\s+\w+\s+(?:or|and))?|compet\w+\s+with|build\w*|sell\w*|mak(?:e|es|ing)|about|cover\w*|includ\w*|need\w*|requir\w*|like|love|work\w*\s+(?:with|on|in)|(?:experience|skills?|knowledge)\s+(?:with|in|of|on)|(?:people|staff|jobs|anyone)\s+with|by)\s+(?:any\s+|the\s+|our\s+)?${AI_THING}${E}(?!\s+(?:for|in|on|to|here)\b[^.?!\n]{0,20}\b(?:chats?|messag\w+|repl\w+|texts?)\b|\s+here\b)`,
  String.raw`${B}(?:(?:need|requir\w*|own|bring)\s+(?:an?\s+|your\s+own\s+)?|laptop\s+(?:or|and)\s+|aapko\s+)${AI_THING}${E}`,
  // the interviewer of the AI interview, spoken of by name of her work
  String.raw`(?:^\s*|(?<!\bnot\s|n't\s)${B}(?:the|our|your)\s+)${AI_THING}\s+interviewer${E}`,
  // "AI is not used in the training"
  String.raw`${B}${AI_THING}\s+(?:is|are|was)(?:\s+not|n't|\s+never)\s+(?:used|needed|required|covered|included|taught|necessary|mandatory|part|a part|something|on the)${E}`,
  // "the training is not automated"
  String.raw`${B}(?:work|job|role|training|course|product|process|selection|test|teaching|coaching)\s+(?:is|are)(?:\s+not|n't)\s+(?:\w+\s+)?(?:automated|automatic)${E}`,
  String.raw`${B}you(?:'ll|\s+will)\s+(?!not\b)[^.?!\n]{0,60}?${B}(?:bots|robots|machines)${E}`,
  String.raw`${B}in[\s-]person${E}`, String.raw`${B}(?:contact|per|each|every|which|one|two|third|second|single)\s+person${E}`, String.raw`${B}person\s+to\s+person${E}`,
].join('|'), 'giu');

/** "not a human", "main insaan nahi hoon", "मैं इंसान नहीं हूँ": true of her, so it counts for nothing. */
const NOT_A_PERSON = new RegExp([
  String.raw`${B}(?:not|never|no|\w+n't)\s+(?:(?:an?|the|any|really|actually|with|to|by|talking|chatting|speaking)\s+)*${REAL}${PERSON}${E}`,
  String.raw`${B}(?:ek\s+|koi\s+|एक\s+|कोई\s+)?${REAL}${PERSON}\s+(?:nahi|nahin|nhi|nai|thodi|नहीं)(?:\s+(?:hoon|hun|hu|hai|hain|हूँ|हूं|हैं|है))?${E}`,
].join('|'), 'giu');

const NAME = String.raw`(?:(?:christy|lexy|क्रिस्टी|लेक्सी)[,\s]+)?`;
const HR = String.raw`(?:hiring|recruit\w*|hr|talent(?:\s+acquisition)?|ta)`;
/** She says she is a person, or that a person writes here. */
const SAYS_PERSON = new RegExp([
  // "I'm human", "I'm Christy, a real person", "I'm a member of the hiring team", "I'm a recruiter"
  String.raw`${B}i(?:'m| am)\s+(?:(?:just|only|also|really|actually|definitely|indeed|very\s+much|100%)\s+)*${NAME}(?:(?:an?|the)\s+)?${REAL}(?:human(?:\s+being)?|person|recruiter|(?:hr|team)\s+(?:person|executive|member)|member\s+of\s+(?:the|our)\s+${HR}\s+team|one\s+of\s+(?:the|our)\s+(?:recruiters|humans|people)|woman|man|lady|girl|as\s+human)${E}`,
  // "there's a real person here", "you have reached a human", "a person from our team is writing to you"
  String.raw`${B}(?:there(?:'s|\s+is)|you(?:'ve|\s+have)\s+reached)\s+an?\s+(?:${REAL}human|(?:real|actual|living|genuine)\s+person)${E}`,
  String.raw`${B}an?\s+${REAL}(?:human|person)\b[^.?!\n]{0,30}\b(?:is|are)\s+(?:writing|typing|replying|answering|texting|reading)${E}`,
  // "it's a human", "this is a real person"
  String.raw`${B}(?:this|it)(?:'s|\s+is)\s+(?:christy[,\s]+)?(?:an?\s+)?(?:${REAL}human|(?:real|actual|living|genuine)\s+person)${E}(?!\s+(?:resources?|and)\b)`,
  // "you're talking to a person", "... with our hiring team", never "... with the hiring team's assistant"
  String.raw`${B}you(?:'re|\s+are)\s+(?:talking|chatting|speaking|texting)\s+(?:to|with)\s+(?:christy[,\s]+)?(?:(?:an?|the|our|someone\s+from|somebody\s+from)\s+)*(?:${REAL}(?:human|person|recruiter)|${HR}\s+team)${E}(?!'s|\s+(?:assistant|bot|ai)\b)`,
  // "main insaan hoon", "main asli hoon", "aap insaan se baat kar rahe hain"
  String.raw`${B}(?:main|mai|mein|मैं)\s+(?:(?:christy|ek|bhi|sach\s+m(?:e|ein)|एक|भी|सच\s+में)\s+)*(?:${REAL}${PERSON}|asli|real|असली)\s+(?:hi\s+|ही\s+)?(?:hoon|hun|hu|hoo|हूँ|हूं)${E}`,
  String.raw`${B}(?:aap|tum|आप|तुम)\s+(?:(?:ek|kisi|एक|किसी)\s+)*${REAL}${PERSON}\s+(?:se|से)\s+(?:hi\s+|ही\s+)?(?:baat|chat|बात)${E}`,
].join('|'), 'iu');

/** "I'm Christy, part of the human team here": read before "human team" is taken out as a topic. */
const HUMAN_TEAM = new RegExp(String.raw`${B}(?:i|we)(?:'m|'re|\s+am|\s+are)\b[^.?!\n]{0,30}\b(?:part\s+of|from|in|on|with)\s+(?:the|our|a)\s+${REAL}human\s+team${E}`, 'iu');

const LEFT_AI = new RegExp(`${B}${AI_THING}${E}`, 'iu');
const plainOf = (s: string): string => s.replace(/[‘’]/g, "'");

/** The words in which she says that she is an AI, with no "not" among them. */
function claimsAi(words: string): boolean {
  const claim = aiClaimOf(words);
  return claim !== null && !NO_WORD.test(claim);
}

/** One sentence says that she is a person, or that she is no AI. */
export function deniesAi(sentence: string): boolean {
  if (HUMAN_TEAM.test(plainOf(sentence))) return true;
  const s = plainOf(sentence).replace(TOPIC, ' _ ');
  const rest = s.replace(NOT_A_PERSON, ' _ ');
  if (SAYS_PERSON.test(rest)) return true;
  if (claimsAi(rest)) return false;
  return NO_WORD.test(rest) && LEFT_AI.test(rest);
}

const ECHO = new RegExp(String.raw`^\s*(?:an?\s+|me[,?]?\s+(?:an?\s+)?)?${AI_THING}\s*[?!.]+\s*$`, 'iu');
const STARTS_NO = new RegExp(String.raw`^\s*(?:(?:ji|जी|bilkul|absolutely|definitely|certainly|of\s+course|बिल्कुल)\s+)?(?:no|not(?=\s*[,.!]|\s*$)|nope|nah|not\s+at\s+all|nahi|nahin|nhi|नहीं)${E}`, 'iu');

/** Asked "are you an AI?", a first sentence that starts with no says she is none, unless it says that she is one. */
function startsWithNo(sentence: string): boolean {
  const s = plainOf(sentence);
  const rest = s.replace(NOT_A_PERSON, ' _ ');
  return STARTS_NO.test(s) && rest === s && !claimsAi(rest);
}

/** She, her team or the chat itself in the sentence: such a "no" can be the answer to "are you an AI?". */
const ABOUT_HERSELF = new RegExp([
  String.raw`${B}(?:i|me|my|myself|mine|we|us|our|ours|christy|lexy|main|mai|mera|meri|mere|mujh\w*|hum|hamar\w*|hoon|hun|hu|मैं|मेर\S*|मुझ\S*|हम|हमार\S*|हूँ|हूं|क्रिस्टी|लेक्सी)${E}`,
  // "mein" is "I" right after the no, and "in" behind a word: "office Bengaluru mein hai"
  String.raw`^\s*\S+(?:\s+ji)?[,\s]+mein${E}`,
  String.raw`${B}(?:${AI_THING}|${PERSON}|computers?|assistants?|agents?|operator|someone|somebody|recruiters|रिक्रूटर|असिस्टेंट)${E}`,
  String.raw`${B}(?:real|asli|genuine|असली)${E}(?!\s+(?:jobs?|roles?|opening|offer|compan\w+|estate|time)${E})`,
  String.raw`${B}(?:chat\w*|talking|speaking|texting|typing|writing|repl(?:y|ies|ying)|messag\w*|baat|bol|bata|likh|बात|बोल|लिख)${E}`,
  String.raw`${B}(?:${HR}|हायरिंग)${E}(?!\s+(?:roles?|jobs?|positions?|courses?|experience)${E})`,
  String.raw`${B}(?:just|from|by|with)\s+(?:the|our)\s+team${E}|${B}(?:team|टीम)\s+(?:se|से)\s*[.!।]*$|${B}this\s+is\s+interview\s+kickstart${E}`,
  String.raw`${B}(?:manual\w*|typed|by\s+hand)${E}`,
].join('|'), 'iu');
/** Words that answer nothing: "No, it's not.", "Nahi, bilkul nahi.", "No, that is not true." */
const EMPTY_WORD = new RegExp(String.raw`${B}(?:no|not|nope|nah|nahi|nahin|nhi|never|at|all|it|this|that|s|is|isn't|are|aren't|was|do|don't|does|doesn't|of|course|absolutely|definitely|certainly|really|sure|true|right|correct|the|case|so|sorry|just|haha|ji|a|an|you|but|way|chance|wrong|nothing|like|good|great|question|worry|safe|sir|ma'am|mam|madam|for|confusion|promise|please|ok|okay|thanks|yaar|galat|bilkul|aisa|kuch|koi|baat|hai|hain|sach|to|yeh|ye|नहीं|जी|बिल्कुल|ऐसा|कुछ|है|हैं|यह|ये|सच)${E}`, 'giu');

/** N89: a "no" that answers something else: more than the bare no, and nothing about herself in it. */
function noAboutAnother(sentence: string): boolean {
  const s = plainOf(sentence);
  return !deniesAi(s) && !ABOUT_HERSELF.test(s) && /[\p{L}\p{N}]/u.test(s.replace(EMPTY_WORD, ' '));
}

/**
 * Her words without such a sentence; null when nothing is left. `more`: something else was asked too, so a first "no" that
 * says nothing about herself stays (N89), and her own "I'm an AI assistant" further on moves in front of it.
 */
function withoutDenial(text: string, sentencesOf: (t: string) => string[], asked: boolean, more: boolean): string | null {
  const all = sentencesOf(text.trim()).map((s) => s.trim()).filter((s) => s !== '');
  // "AI? No, I'm Christy.": their question said back, and the no belongs to it.
  const echo = (i: number): boolean => i >= 0 && i + 1 < all.length && ECHO.test(all[i]!) && startsWithNo(all[i + 1]!);
  const kept = all.filter((s, i) => !deniesAi(s) && !(asked && i === 0 && startsWithNo(s) && !(more && noAboutAnother(s))) && !echo(i) && !echo(i - 1));
  if (asked && kept.length > 1 && startsWithNo(kept[0]!)) {
    const said = kept.findIndex((s) => saysAiPlainly(s));
    if (said > 0) return [kept[said], ...kept.filter((_, i) => i !== said)].join(' ');
  }
  if (kept.length === all.length) return text;
  return kept.length === 0 ? null : kept.join(' ');
}

const YES_AI = new RegExp(String.raw`^\s*(?:(?:yes|yeah|yep|haan|han|ji|हाँ|हां|जी)[,.!\s]+)+(?:an?\s+)?(?:(?:ai|automated|virtual)\s+assistant|ai|a\.i\.?|(?:chat\s?)?bot|एआई)\s*[.!।]?\s*$`, 'iu');

/** She says it of herself. "Yes" and the word AI somewhere is no answer; a denial never counts. */
export function saysAiPlainly(text: string): boolean {
  if (deniesAi(text)) return false;
  return claimsAi(plainOf(text).replace(NOT_A_PERSON, ' _ ')) || YES_AI.test(text);
}

/** Results that end in a fixed text, or in the offer of the worker: the line goes in front of it later. */
const ACTIONS: ReadonlySet<string> = new Set(['confirm', 'book', 'again', 'offer_now']);

export interface AiTurn {
  /** Every message of theirs that has no answer yet. */
  unanswered: readonly string[];
  /** The bot's approved line. */
  line: string;
  /** Does a message ask for something? (`candidateAsked`) */
  asks: (text: string) => boolean;
  sentencesOf: (text: string) => string[];
}

function withoutText<R extends { text?: string | null }>(result: R): R {
  const { text: _text, ...rest } = result;
  return rest as unknown as R;
}

/**
 * The result with "are you an AI?" answered, and no denial in it (N72: on every turn, asked or not). Not asked: the same
 * result, without a denial. `act`: the reply is what this turn does ("You're booked, you can cancel from the invite"), so
 * it follows the line; other words follow it only when more was asked.
 */
export function withAiAnswer<R extends { kind: string; text?: string | null }>(result: R, turn: AiTurn, act = false): R {
  const asked = turn.unanswered.some(isAiQuestion);
  const words = typeof result.text === 'string' ? result.text : null;
  // Something else asked too: in another message, or (an ordinary reply only) in another sentence of the same one.
  const other = asked && turn.unanswered.some((t) => !isAiQuestion(t) && turn.asks(t));
  const more = other || (asked && result.kind === 'reply' && turn.unanswered.some((t) => turn.sentencesOf(t).some((s) => !isAiQuestion(s) && turn.asks(s))));
  const said = words === null ? null : withoutDenial(words, turn.sentencesOf, asked, more);
  if (!asked) {
    if (said === words) return result;
    // Not asked, or asked in words nobody foresaw. Nothing else left: the approved line, which is true.
    if (said !== null) return { ...result, text: said };
    return ACTIONS.has(result.kind) ? withoutText(result) : { ...result, text: turn.line };
  }
  if (ACTIONS.has(result.kind)) {
    return { ...withoutText(result), ...(said === null ? {} : { text: said }), ai: true } as unknown as R;
  }
  if (said !== null && saysAiPlainly(said)) return said === result.text ? result : { ...result, text: said };
  if ((more || (act && result.kind === 'reply')) && result.kind !== 'fallback') return { ...result, text: said === null ? turn.line : `${turn.line} ${said}` };
  return { kind: result.kind === 'send_link' ? 'send_link' : 'reply', text: turn.line } as unknown as R;
}

/** The line in front of what the worker sends, unless those words already say it. Never longer than one message. */
export function ledText(line: string | null, text: string | null, max = MAX_READ): string | null {
  if (line === null || (text !== null && saysAiPlainly(text))) return text;
  return text === null || text.trim() === '' || line.length + 1 + text.length > max ? line : `${line} ${text}`;
}
