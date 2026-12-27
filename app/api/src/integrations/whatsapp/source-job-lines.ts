/**
 * whatsapp/source-job-lines.ts: what differs from job to job, so a source for ALL jobs never answers it (M067, S7):
 * where people work, the shift or working hours, weekly offs, the notice period and how long training is.
 *
 * Two uses. `withoutJobLines` takes such sentences out of an all-jobs page before the model reads it: what it never
 * saw it cannot say. source-reply-check.ts then checks the reply itself against everything else the bot may use.
 *
 * It knows these subjects by their words, so a sentence that says one of them in other words still passes: of 40 new
 * sentences written to avoid the lists 37 passed, and after those were added 18 of 20 more. The rule in the prompt and
 * the staff who read a page before it goes live are the guard for the rest.
 * Pure; imports types only.
 */
import type { SourcePage } from './source-pages.js';

const REMOTE = /\bremote(?:ly)?\b|\bwfh\b|\bwork(?:ing|s)?[\s-]+(?:from|at)[\s-]+(?:home|anywhere)\b|\bfrom\s+(?:home|anywhere)\b|\bghar\s+(?:se|par|pe)\b|\blocation[- ]agnostic\b|\bwork\b[^.?!\n]{0,20}\b(?:wherever|anywhere)\b|\b(?:sit|based)\s+anywhere\b|\bdistributed\s+(?:\w+\s+)?team\b|\b(?:their|your)\s+(?:own\s+)?homes?\b|\bcommut\w+|\bhome[- ]based\b|\bliving\s+rooms?\b|\bwork\b[^.?!\n]{0,20}\bonline\b|\beverything\s+is\s+online\b|\bfrom\s+your\s+(?:own\s+)?(?:city|town)\b|घर(?:ों)?\s+(?:से|बैठे)|\bvirtual\s+(?:role|job|position|team)\b|\bghar\s+baithe\b|\bkahi+n?\s+se\s+bhi\b|\b(?:no|without\s+an?|ditched\s+the)\s+office\b|घर\s+(?:से|पर)|रिमोट|वर्क\s+फ्रॉ?म\s+होम|कहीं\s+से\s+भी/iu;
const OFFICE = /\bwfo\b|\bwork(?:ing|s)?\s+(?:from|at|in|out\s+of)\s+(?:the\s+|our\s+|an\s+)?office\b|\bfrom\s+(?:the\s+|our\s+)?office\b|\bin[- ]office\b|\bon[- ]?site\b|\boffice[- ](?:based|only|job|role)\b|\boffice\s+(?:se|mein|me|main|aan[ae]|an[ae]|jaan[ae]|jan[ae])\b|\bto\s+(?:the\s+|our\s+|an\s+|any\s+)?office\b|\bout\s+of\s+(?:our|the|a)\s+(?:\w+\s+)?office\b|\brelocat\w+|\bsit(?:s|ting)?\b[^.?!\n]{0,30}\b(?:building|floor|office)\b|\bdaftar\b|दफ़?्तर|दफ़्तर|\bsales\s+floor\b|आकर\s+रहना|(?:ऑफिस|दफ़?्तर|दफ़्तर)\s+(?:से|में|आन[ाे]|जान[ाे]|आकर)/iu;
const HYBRID = /\bhybrid\b|हाइब्रिड/iu;
export const MODES = [REMOTE, OFFICE, HYBRID];

/** A part of the day near a word for working, a weekday near a word for working or resting: the subject without its name. */
const PART = String.raw`(?:\b(?:evenings?|nights?|mornings?|late|sh?aam|sham|raat|subah)\b|शाम|रात|सुबह)`;
const LABOUR = String.raw`(?:\b(?:work(?:s|ing)?(?!\s+(?:for|too|well|better|fine|best)\b)|kaam|(?:teams?|people|floor)\b[^.?!\n]{0,15}\b(?:starts?|busy))\b|काम)`;
const WEEKDAY = String.raw`(?:\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b|(?:सोम|मंगल|बुध|गुरु|शुक्र|शनि|रवि)वार)`;
const REST = String.raw`(?:\b(?:rest|free|off|closed|work(?:s|ing)?(?!\s+(?:for|too|well|better|fine|best)\b)|holidays?|kaam|chh?utti|band|aana\s+(?:padega|hoga|hota))\b|बंद|काम|छुट्टी|आना\s+(?:पड़|हो))`;
export const SHIFT = new RegExp(String.raw`\bshifts?\b|\btimings?\b|\b(?:working|work|office|duty|login)\s+(?:hours?|times?)\b|\bflexi(?:ble)?\s+(?:\w+\s+)?(?:hours?|timings?|time|schedules?|working)\b|\b(?:timings?|hours?|schedules?|time)\s+(?:is|are|hai|hain)\s+(?:\w+\s+)?(?:flexible|fixed)\b|\bkaam\s+k[aei]\s+(?:samay|time|ghante)\b|\b\d{1,2}\s+(?:hours?|ghante)\s+(?:a|per|ka|ki|daily|every)\b|\bhours?\s+a\s+day\b|शिफ़?्ट|टाइमिंग|काम\s+(?:के|का|की)\s+(?:घंटे|समय|टाइम)|\b(?:night|us|uk)\s+(?:hours?|job|work|time)\b|\braat\s+(?:ko|mein|me|ki|bhar)\s+(?:kaam|job|duty|shift)\b|\b(?:own|choose|fixed)\s+(?:\w+\s+)?(?:hours?|schedule|timings?)\b|\bapne\s+(?:time|hisaab)\s+(?:pe|par|se)\s+kaam\b|\b(?:nine|eight|ten|\d{1,2})\s+hours?\s+(?:daily|every\s+day|a\s+week|per\s+week)\b|\bday\s+(?:starts?|begins?|ends?)\s+at\b|\b(?:begin|start|finish|own)\b[^.?!\n]{0,20}\byour\s+day\b|\byour\s+own\s+(?:working\s+)?day\b|${PART}[^.?!\n]{0,40}${LABOUR}|${LABOUR}[^.?!\n]{0,40}${PART}|लचील|फ्लेक्सिबल|रात\s+(?:को|में|की)\s+(?:काम|ड्यूटी|शिफ़?्ट)`, 'iu');
export const WEEK_OFF = new RegExp(String.raw`\bweek(?:ly|end)?[\s-]*offs?\b|\bweekends?\b|\b(?:\d|five|six|paanch|chhe|che)[\s-]+days?[\s-]+(?:a\s+|per\s+)?(?:week|working|work)\b|\b(?:\d|paanch|chhe|che)\s+din\b[^.?!\n]{0,12}\b(?:kaam|work|office)\b|\bhafte\s+(?:mein|me)\s+\S+\s+din\b|\bdays?\s+off\b|(?:साप्ताहिक|वीक)\s*(?:अवकाश|ऑफ|छुट्टी)|हफ़?्ते\s+में|वीकेंड|\b(?:sat(?:urday)?|sun(?:day)?)\s*(?:-|–|and|&|,|aur)?\s*(?:sat(?:urday)?|sun(?:day)?)?\s+(?:off|chh?utti|holiday)\b|\brotat\w*\s+(?:week\s*)?offs?\b|(?:शनिवार|रविवार)[^.?!।\n]{0,15}(?:ऑफ|छुट्टी|अवकाश)|सप्ताह\s+में[^.?!।\n]{0,15}(?:छुट्टी|ऑफ|काम)|\bmonday\s+(?:to|se)\s+(?:friday|saturday)\b|${WEEKDAY}[^.?!।\n]{0,40}${REST}|${REST}[^.?!।\n]{0,40}${WEEKDAY}`, 'iu');
export const NOTICE = /\bnotice\b(?!\s+(?:board|that|how|this))|\bserve\b[^.?!\n]{0,25}\b(?:months?|days?|weeks?)\b|\bbefore\s+leaving\b|\bresign\w*|\b(?:naukri|job|kaam)\s+chh?od\w*|इस्तीफ|(?:नौकरी|काम)\s+छोड़|नोटिस/iu;
export const TRAINING = /\btrain(?:s|ing|ings|ed)?\b|\bonboarding\b|\binduction\b|ट्रेनिंग|प्रशिक्षण/iu;

export const COUNT: Readonly<Record<string, number>> = Object.freeze({
  one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, sixty: 60, ninety: 90,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, chhe: 6, che: 6, saat: 7, aath: 8, das: 10, pandrah: 15, bees: 20, tees: 30,
  एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, छह: 6, सात: 7, आठ: 8, दस: 10, पंद्रह: 15, बीस: 20, तीस: 30,
});
export const N = String.raw`\d+(?:\.\d+)?|${Object.keys(COUNT).sort((x, y) => y.length - x.length).join('|')}`;
const LENGTH = new RegExp(String.raw`(?<![\p{L}\p{M}\d.])(${N})(?:\s*(?:-|–|to|or|se)\s*(${N}))?[\s-]*(days?|weeks?|months?|din|dino|hafte|hafta|hafton|mahin[ae]|mahino|दिन|हफ़?्त[ाे]|महीन[ाे])(?![\p{L}\p{M}])`, 'giu');
/** Lengths in days ("2 weeks" = "14 din", "1 month" = "30 days"). */
export function lengths(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(LENGTH)) {
    const unit = /^(?:w|h|ह)/iu.test(m[3]!) ? 7 : /^(?:m|म)/iu.test(m[3]!) ? 30 : 1;
    for (const n of [m[1], m[2]]) if (n !== undefined) out.push(Math.round((COUNT[n.toLowerCase()] ?? Number(n)) * unit));
  }
  return out;
}

/** "The first month goes into learning": training without its name. Our courses teach too, so not in a sentence about one. */
export const LEARNING = /\b(?:learn(?:s|ing)?|seekh\w*|sikh\w*)\b|सीख/iu;
const COURSE = /\b(?:courses?|programmes?|programs?|class(?:es)?|cohorts?|webinars?|sessions?|tracks?)\b|कोर्स|क्लास/iu;
const SPELL = /\b(?:first|initial|pehl[aei]|shuru)\b[^.?!\n]{0,20}\b(?:days?|weeks?|months?|hafte|hafta|mahin[ae])\b|(?:पहल[ाे]|शुरू)[^.?!।\n]{0,15}(?:हफ़?्त|महीन|दिन)/iu;
export const saysLearningTime = (s: string): boolean => LEARNING.test(s) && !COURSE.test(s) && (SPELL.test(s) || lengths(s).length > 0);

/** The sentence says one of these subjects. A course's length ("8-16 weeks typical course length") is about our product. */
export const saysJobFact = (sentence: string): boolean => (
  [...MODES, SHIFT, WEEK_OFF, NOTICE].some((re) => re.test(sentence)) || (TRAINING.test(sentence) && lengths(sentence).length > 0) || saysLearningTime(sentence));

/**
 * A page for all jobs without the sentences S7 forbids; a page of one job as it is. Null when nothing is left, or when
 * the title itself says one ("Fully remote", "Working hours"): its lines would then answer it whatever they say.
 */
export function withoutJobLines(page: SourcePage): SourcePage | null {
  if (page.oneJob) return page;
  if (saysJobFact(page.title)) return null;
  const text = page.text.split('\n').map((line) => (
    line.split(/(?<=[.!?।])\s+/).filter((s) => !saysJobFact(s)).join(' '))).filter((line) => line.trim() !== '').join('\n');
  if (text === '') return null;
  return text === page.text ? page : { ...page, text };
}
