/** M066 release C, "Hinglish replies" (N8, N47, N50): Try it shows the words a candidate would get. All data is invented. */
import { describe, expect, it } from 'vitest';
import { runKnowledgeTry, type KnowledgeTryDeps } from '../integrations/whatsapp/knowledge-try.js';
import { chatVoiceOf } from '../integrations/whatsapp/natural-manners.js';
import { HINGLISH_TEXT_CODES } from '../integrations/whatsapp/texts-natural-draft.js';
import { NATURAL_FALLBACK } from '../integrations/whatsapp/texts-natural.js';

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
