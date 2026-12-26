/**
 * M066 release C, "Hinglish replies" (N8, N47, N50): the draft SQL against the API's own lists and against 0260, and
 * Try it. The draft stays outside the migrations folder until release B's 0261 takes its lines over; the behaviour on
 * rows is in app/supabase/drafts/0261b_DRAFT_assert.sql. All data is invented.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runKnowledgeTry, type KnowledgeTryDeps } from '../integrations/whatsapp/knowledge-try.js';
import { chatVoiceOf, LANGUAGE_NEUTRAL, LANGUAGE_WEAK } from '../integrations/whatsapp/natural-manners.js';
import { HINGLISH_TEXT_CODES } from '../integrations/whatsapp/texts-natural-draft.js';
import { NATURAL_FALLBACK } from '../integrations/whatsapp/texts-natural.js';
import { HINGLISH_WORD_LIST } from '../integrations/whatsapp/texts.js';

const SUPABASE = new URL('../../../supabase/', import.meta.url);
const read = (f: string): string => readFileSync(new URL(f, SUPABASE), 'utf8').replace(/\r\n/g, '\n');
/** The draft, or the 0261 that took its lines over. */
const TAKEN = readdirSync(new URL('migrations/', SUPABASE)).find((f) => f.startsWith('0261_') && read(`migrations/${f}`).includes('whatsapp_natural_text_voice('));
const SQL = read(TAKEN === undefined ? 'drafts/0261b_DRAFT_whatsapp_natural_hinglish.sql' : `migrations/${TAKEN}`);

describe('N8: one rule for the language, in the database and in Try it', () => {
  it('the same Hinglish words and the same words that say nothing', () => {
    const words = /string_to_array\(\s*'([a-z|]+)', '\|'\)/.exec(SQL)![1]!.split('|');
    expect(words.sort()).toEqual([...HINGLISH_WORD_LIST].sort());
    const neutral = [.../not in \(([^)]+)\)/.exec(SQL)![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    expect(neutral.sort()).toEqual([...LANGUAGE_NEUTRAL].sort());
    const weak = [.../v_weak from unnest\(v_words\) w where w in \(([^)]+)\)/.exec(SQL)![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    expect(weak.sort()).toEqual([...LANGUAGE_WEAK].sort());
  });
});

describe('N47: the switch', () => {
  it('ships off, and counts only together with natural chat', () => {
    expect(SQL).toContain('add column if not exists natural_hinglish_on boolean not null default false');
    expect(SQL).toContain('select c.natural_on and c.natural_hinglish_on');
    expect(SQL).not.toMatch(/set\s+natural_(?:hinglish_)?on\s*=\s*true/);
  });
  it.runIf(TAKEN === undefined)('every line the draft replaces stands in 0260, once in its function', () => {
    const base = read('migrations/0260_whatsapp_natural_chat.sql');
    const block = SQL.slice(SQL.indexOf('select * from (values'), SQL.indexOf('as h(fn, times'));
    const rows = [...block.matchAll(/\('(\w+)\([^']*\)', (\d),\s+'((?:[^']|'')+)',\s+'((?:[^']|'')+)'\)/g)];
    expect(rows).toHaveLength(7);
    for (const [, fn, times, old] of rows) {
      const start = base.indexOf(`create or replace function screening_v2.${fn}(`);
      const body = base.slice(start, base.indexOf('\n$$;\n', start));
      expect([fn, start > 0, body.split(old!.replace(/''/g, "'")).length - 1]).toEqual([fn, true, Number(times)]);
    }
  });
});

describe('N8, N47: Try it shows the words a candidate would get', () => {
  const deps = (more: Partial<KnowledgeTryDeps>, answer: string): KnowledgeTryDeps => ({
    store: { tryItems: async () => ({ status: 'ok', enabled: false, items: [] }) },
    runner: { runDeepseek: async () => answer }, ...more,
  } as unknown as KnowledgeTryDeps);
  const ask = (bot: 'christy' | 'lexy', texts: string[]) => ({ bot, job_mapping_id: null, use_drafts: false, chat: texts.map((text) => ({ from: 'candidate' as const, text })) }) as never;
  const said = async (bot: 'christy' | 'lexy', texts: string[], more: Partial<KnowledgeTryDeps>, answer = 'not json') => {
    const r = await runKnowledgeTry(ask(bot, texts), deps(more, answer));
    return 'error' in r ? r.error : r.messages.map((m) => m.text).join(' ');
  };
  it('off, natural alone and both, in both bots', async () => {
    for (const bot of ['christy', 'lexy'] as const) {
      const hindi = ['kya kaam hai ye?'];
      expect(await said(bot, hindi, {})).not.toContain(NATURAL_FALLBACK);
      expect(await said(bot, hindi, { natural: true })).toContain(NATURAL_FALLBACK);
      expect(await said(bot, hindi, { hinglish: true })).not.toContain(HINGLISH_TEXT_CODES.fallback);
      expect(await said(bot, hindi, { natural: true, hinglish: true })).toContain(HINGLISH_TEXT_CODES.fallback);
      expect(await said(bot, [...hindi, 'Where is the office located?'], { natural: true, hinglish: true })).toContain(NATURAL_FALLBACK);
    }
    expect(chatVoiceOf(['kya kaam hai ye?'])).toBe('hi');
  });
  it('N48: a reply without the AI line, as on WhatsApp', async () => {
    const answer = JSON.stringify({ action: 'reply', reply: "I'm an AI assistant. The role is in sales." });
    expect(await said('christy', ['What is the role?'], { natural: true }, answer)).toBe('The role is in sales.');
    expect(await said('christy', ['What is the role?'], {}, answer)).toContain('AI assistant');
  });
});
