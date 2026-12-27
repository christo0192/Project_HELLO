/**
 * whatsapp/office-place.ts: N114, both bots, every chat. "Our office is in Bengaluru" needs a source: the job text, the notes, the
 * approved answers, a live page or the team's own message. Pure, no model.
 */
const CITIES: readonly (readonly [string, RegExp])[] = [
  ['bengaluru', /\bbengaluru\b|\bbangalore\b|\u092c\u0947\u0902\u0917\u0932\u0941\u0930\u0941|\u092c\u0948\u0902\u0917\u0932\u094b\u0930/iu],
  ['gurugram', /\bgurugram\b|\bgurgaon\b|\u0917\u0941\u0921\u093c?\u0917\u093e\u0902\u0935|\u0917\u0941\u0930\u0941\u0917\u094d\u0930\u093e\u092e/iu],
  ['mumbai', /\b(?:navi )?mumbai\b|\bbombay\b|\u092e\u0941\u0902\u092c\u0908/iu], ['pune', /\bpune\b|\u092a\u0941\u0923\u0947/iu],
  ['hyderabad', /\bhyderabad\b|\u0939\u0948\u0926\u0930\u093e\u092c\u093e\u0926/iu], ['chennai', /\bchennai\b|\u091a\u0947\u0928\u094d\u0928\u0908/iu],
  ['kolkata', /\bkolkata\b|\bcalcutta\b|\u0915\u094b\u0932\u0915\u093e\u0924\u093e/iu], ['delhi', /\bdelhi\b|\bncr\b|\u0926\u093f\u0932\u094d\u0932\u0940/iu],
  ['noida', /\bnoida\b|\u0928\u094b\u090f\u0921\u093e/iu],
  ...['jaipur', 'ahmedabad', 'kochi', 'indore', 'goa', 'lucknow', 'chandigarh', 'bhopal', 'nagpur', 'coimbatore', 'mysuru', 'santa clara', 'california', 'san francisco']
    .map((c) => [c, new RegExp(String.raw`\b${c}\b`, 'iu')] as const),
];
const OFFICE = /\b(?:offices?|branch(?:es)?|campus|(?:based|located|baithti|baithte)\b)|\u0911\u092b\u093f\u0938|\u0926\u092b\u093c?\u094d?\u0924\u0930/iu;
/** Where they live, not where the office is: "if you are in Delhi". */
const THEIRS = /\b(?:if you|you are|you're|aap)\b[^,.?!\u0964]{0,30}$/iu;
const NOT_KNOWN = /\b(?:don'?t|do not|can'?t|cannot|not sure|nahi)\b[^,.;?!\u0964]{0,40}$/iu;

export function officeWithoutSource(text: string, sources: string): boolean {
  return text.split(/(?<=[.?!\u0964\n])\s+/).some((s) => {
    if (!OFFICE.test(s)) return false;
    return CITIES.some(([, re]) => {
      const m = re.exec(s);
      if (m === null || re.test(sources)) return false;
      const before = s.slice(0, m.index);
      return !THEIRS.test(before) && !NOT_KNOWN.test(before);
    });
  });
}
