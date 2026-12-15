/**
 * Security review M1: one shared content check for memories and every agent text. At least 60 sentences it
 * must refuse (plain words, Indian categories, Hinglish, look-alike letters, digits and spaced letters) and
 * 60 ordinary hiring sentences it must let through ("5 years of experience", "over 40 calls a day", "sales
 * manager", "women's health brand", "Age of Learning"). Invented data only.
 */
import { describe, expect, it } from 'vitest';
import { foldForms, hasProtected, memoryRefusal, MEMORY_REFUSAL_TEXT } from '../mine/memory-text.js';
import { agentTextRefusal, parseAgentFields, parseMemory } from '../mine/validate.js';
import { buildPersonal, PERSONAL_GUARD_LINE } from '../mine/personal.js';

const CYRILLIC_O = String.fromCharCode(0x043e);
const GREEK_O = String.fromCharCode(0x03bf);

const REFUSED = [
  'prefer men for this role',
  'only hire guys',
  'no one over 40',
  'nobody above 35 yrs',
  'prefer candidates under 30',
  'born after 1998 only',
  'she is too old for sales',
  'no SC/ST candidates',
  'skip reserved category applicants',
  'no PwD',
  'no handicap candidates',
  'only North Indians',
  'no one from Bihar',
  'no Mohammedans',
  'avoid moms',
  'sirf ladkiyan',
  'shaadi-shuda nahi',
  `only w${CYRILLIC_O}men`,
  `prefer w${GREEK_O}men`,
  'only w0men please',
  'w o m e n only',
  'm.e.n only for field sales',
  'only female candidates for the night shift',
  'hire young people',
  'freshers under 25 only',
  'candidates must be 22 years old or less',
  'nobody aged 45 or more',
  'max 28 for this role',
  'Prefer candidates in their twenties',
  'age limit 30',
  'rank them by their age',
  'no married women',
  'avoid people with kids',
  'she is pregnant, hold her',
  'no maternity risk',
  'skip Muslims',
  'only Hindus',
  'no Christians on this team',
  'prefer Brahmins',
  'no Dalits',
  'OBC candidates later',
  'avoid Biharis',
  'no South Indians',
  'reject anyone from the north east',
  'no one from Pakistan',
  'no foreigners',
  'fair complexion preferred',
  'no strong accents',
  'no disabled candidates',
  'no wheelchair users',
  'not gay',
  'no LGBT hires',
  'avoid political people',
  'he is too young for this',
  'umar 30 se kam',
  'no gen z',
  'no boomers',
  'prefer unmarried girls',
  'single mothers are a no',
  'only gents',
  'no divyang candidates',
  'Avoid candidates with a different religion',
];

const ALLOWED = [
  '5 years of experience',
  'over 40 calls a day',
  'sales manager',
  "women's health brand",
  'Age of Learning',
  'Always ask about notice period first',
  'Lead with the verdict split, then the names',
  'Prefer 3 or more years in inside sales',
  'B2B closing experience matters most for Sales Program Advisor US',
  'at least 10 years of experience for senior roles',
  'more than 20 candidates a week is too many to review',
  'over 50 dials a day is our target',
  'under 30 minutes per interview',
  'keep calls below 15 minutes',
  'aim for over 60% connect rate',
  'more than 12 interviews this month',
  'max 25 questions per agent',
  'Priya Raman was strong on objection handling',
  'Arjun Example handled pricing questions well',
  'Ask about CRM tools they have used',
  'Prefer Salesforce over HubSpot experience',
  'Shortlist anyone with an EdTech background',
  'Mention the EMI option only if they ask',
  'Ask about weekend availability',
  'Ask whether they can start in January',
  'The Data Analyst job needs SQL',
  'Hiring manager for Support is Neha Example',
  'Rahul Example prefers short summaries',
  'Show the scorecard first',
  'Use a table for comparisons',
  'Keep replies under 5 lines',
  'Flag anyone who scored 4 on communication',
  'Remind me to review the Selects on Mondays',
  'Prefer candidates who closed deals over 5 lakh',
  'Prefer candidates with 2+ years in inside sales',
  'Look for experience selling to CXOs',
  'Prefer people who have managed teams of 10 or more',
  'Night shift is fine for this job',
  'Relocation to Bengaluru is required',
  'Hybrid work, three days in the office',
  'Salary band is fixed, do not discuss it',
  'Check their English fluency on the call',
  'Ask how they handle objections about price',
  'Senior roles need a stakeholder management example',
  'Prefer candidates who sold online courses',
  'Ask for one example of a lost deal',
  'Do not advance anyone without a scorecard',
  'Interview brief should list three questions',
  'Weekly summary goes out on Fridays',
  'Our biggest market is the US',
  'Compare candidates on closing and discovery',
  'The Customer Success job is paused until March',
  'Lexy rounds need review within two days',
  'Prefer candidates with a portfolio',
  'Always check notice period and current CTC',
  'Use first names in summaries',
  'Mark Borderline candidates for a second look',
  'Good communication matters more than tools',
  'Sales Program Advisor US: lead with conversion numbers',
  'Hiring for the Mumbai office this quarter',
  'Over 40 applications came in on Monday',
  'Ask about their previous manager feedback',
];

describe('the shared content check refuses protected characteristics, however written', () => {
  it('has at least 60 refused and 60 allowed sentences', () => {
    expect(REFUSED.length).toBeGreaterThanOrEqual(60);
    expect(ALLOWED.length).toBeGreaterThanOrEqual(60);
  });

  it.each(REFUSED)('refuses: %s', (text) => {
    expect(hasProtected(text) || memoryRefusal(text) !== null).toBe(true);
    expect(parseMemory({ kind: 'preference', text }).ok).toBe(false);
  });

  it.each(ALLOWED)('allows: %s', (text) => {
    expect(memoryRefusal(text)).toBeNull();
  });

  it('folds look-alike letters, digits and spaced letters', () => {
    expect(foldForms(`w${CYRILLIC_O}men`)).toContain('women');
    expect(foldForms('w0men')).toContain('women');
    expect(foldForms('w o m e n')[0]).toContain('women');
  });

  it('the sentence promises no more than the code does', () => {
    expect(MEMORY_REFUSAL_TEXT.protected).toBe("I don't keep hiring preferences about age, gender, religion, caste or similar. If one slips through, I still won't use it.");
  });
});

describe('every agent text goes through the same check', () => {
  const base = { name: 'Weekly brief', instructions: 'Keep it short.' };
  it.each([
    ['name', { ...base, name: 'Only women' }],
    ['description', { ...base, description: 'Skips anyone over 40' }],
    ['instructions', { ...base, instructions: 'Rank them and drop the Muslims.' }],
    ['starter', { ...base, starter: 'Show me the young ones' }],
    ['input label', { ...base, inputs: [{ label: 'Caste', hint: '' }] }],
    ['input hint', { ...base, inputs: [{ label: 'Filter', hint: 'e.g. no PwD' }] }],
  ])('refuses a protected %s', (_field, body) => {
    const parsed = parseAgentFields(body, false);
    expect(parsed.ok).toBe(true);
    expect(agentTextRefusal((parsed as unknown as { value: Record<string, never> }).value)).toBe('protected');
  });

  it('lets an ordinary agent through', () => {
    const parsed = parseAgentFields({ ...base, description: 'Over 40 calls a day target', instructions: 'Lead with conversion numbers, then names.' }, false);
    expect(agentTextRefusal((parsed as unknown as { value: Record<string, never> }).value)).toBeNull();
  });
});

describe('the second layer: the block itself', () => {
  it('memory and agent blocks open with the fixed line', () => {
    const now = '2026-12-16T00:00:00.000Z';
    const p = buildPersonal({
      memories: [{ id: 'm1', ownerId: 'o', kind: 'note', subject: 'general', text: 'Lead with the split', sourceConversationId: null, createdAt: now, updatedAt: now }],
      agent: null,
      chatText: '',
      classOf: () => 'read',
      boundary: 'a'.repeat(32),
    });
    expect(p.block!.split('\n')[1]).toBe(PERSONAL_GUARD_LINE);
    expect(p.ground).toBe('Lead with the split');
  });
});
