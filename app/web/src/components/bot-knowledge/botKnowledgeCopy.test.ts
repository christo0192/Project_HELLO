/**
 * Bot knowledge (M057): a cheap guard on the empty state's starting points. Each starter question is put
 * in the editor as it is and goes through the API's save-time check, which refuses results, selection,
 * promises, contact details, links, money outside Pay and names (B1 of the web review: "When will I hear
 * back?" could not be saved). The real check lives in the API; this list keeps the wording well clear of
 * it, so a starter never opens an editor that cannot save.
 */
import { describe, expect, it } from 'vitest';
import { COPY, HEADINGS, STARTERS } from './botKnowledgeCopy';

const RISKY: ReadonlyArray<[string, RegExp]> = [
  ['results or selection', /\b(?:results?|select(?:ed|ion)?|shortlist\w*|hired?|reject\w*|hear back|get back|outcome|offer|clear(?:ed|s)?|qualif\w*|pass(?:ed)?|next round|next stage)\b/i],
  ['a promise', /\b(?:promise\w*|guarantee\w*|surely|definitely|will call|call you|we will|you will)\b/i],
  ['contact details', /\b(?:e-?mail|phone number|mobile|number|contact|whatsapp|call me|reach)\b|@/i],
  ['a link', /\b(?:link|url|website|http|www)\b|\.com\b|\/\//i],
  ['a name', /\b(?:christy|lexy|i'?m|i am|this is|my name|mr|mrs|ms|sir|madam)\b/i],
];
const MONEY = /\b(?:salary|ctc|lpa|lakhs?|lac|rupees?|rs|inr|package|stipend|incentives?|earn\w*|fixed|variable|bonus)\b|₹|\d/i;

describe('the starter questions', () => {
  it('are eight, each with a real heading, and none repeats', () => {
    expect(STARTERS).toHaveLength(8);
    for (const s of STARTERS) expect(HEADINGS).toContain(s.heading);
    expect(new Set(STARTERS.map((s) => s.question)).size).toBe(8);
  });

  it.each(STARTERS.map((s) => [s.question, s.heading] as const))('"%s" has no wording the save-time check refuses', (question, heading) => {
    for (const [what, re] of RISKY) expect(question, `${what} in "${question}"`).not.toMatch(re);
    // Money may only be spoken of under Pay, and even there the question names no figure.
    if (heading !== 'pay') expect(question).not.toMatch(MONEY);
    else expect(question).not.toMatch(/\d|₹/);
    expect(question.length).toBeLessThanOrEqual(300);
  });

  it('the page never uses engineering words with staff', () => {
    const text = JSON.stringify(COPY);
    expect(text).not.toMatch(/\bby code\b|\bserver\b|\bendpoint\b|\bAPI\b|\bdatabase row\b/);
  });
});
