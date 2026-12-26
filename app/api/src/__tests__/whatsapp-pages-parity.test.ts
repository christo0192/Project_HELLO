/**
 * M067, ruling S28: with either switch off, no live source, or a read that failed, the prompts, the model's input and
 * the replies of BOTH bots are byte for byte what they were before pages existed. The expected turns were recorded
 * with the code of commit d32e9c1ae (the merge before this slice) by the same scenarios, so this is a comparison
 * with the old code, not of the new code with itself.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { knowledgeWithPagesReader } from '../integrations/whatsapp/knowledge.js';
import { recordParity, type ParityRecord, type ReadKnowledge } from './support/whatsapp-pages-parity.js';

const before = JSON.parse(readFileSync(new URL('./fixtures/whatsapp-pages-parity.json', import.meta.url), 'utf8')) as ParityRecord;
const now = async (read: ReadKnowledge): Promise<ParityRecord> => (
  JSON.parse(JSON.stringify(await recordParity({ runChatTick, runLexyChatTick }, read))) as ParityRecord);
/** The runtime's reader with Sources armed, over what the database answered. */
const withPages = (answer: () => Promise<Record<string, unknown>>, unread = vi.fn()): ReadKnowledge => (
  (notes) => knowledgeWithPagesReader(async () => notes, answer, unread)('id'));

const PAGE = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'About us', text: 'We started in 2014.', one_job: false, source_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };

describe('S28: without pages every turn is byte for byte the turn before M067', () => {
  it('the recorded turns are many and of every kind', () => {
    expect(before.turns.length).toBeGreaterThan(120);
    const text = JSON.stringify(before.turns);
    for (const kind of ['"reply"', '"handoff"', '"confirm"', '"send_link"', '"unknown"', 'filter_money', 'filter_time', 'filter_promise']) expect(text).toContain(kind);
    expect(before.prompts.some((p) => p.includes('"knowledge"'))).toBe(true);
    expect(before.prompts.every((p) => !p.includes('"pages'))).toBe(true);
  });

  it('server switch off: the notes reader alone', async () => {
    expect(await now(async (notes) => notes)).toEqual(before);
  });

  it('database switch off: enabled is false, even if pages came with it', async () => {
    expect(await now(withPages(async () => ({ status: 'ok', enabled: false, pages: [PAGE] })))).toEqual(before);
  });

  it('no live source', async () => {
    expect(await now(withPages(async () => ({ status: 'ok', enabled: true, pages: [] })))).toEqual(before);
  });

  it('S3: the read failed, was refused, or gave rows nobody can read', async () => {
    expect(await now(withPages(async () => { throw new Error('x'); }))).toEqual(before);
    expect(await now(withPages(async () => ({ status: 'not_deployed' })))).toEqual(before);
    expect(await now(withPages(async () => ({ status: 'ok', enabled: true, pages: [{ id: 'no-uuid', title: 'x', text: 'y' }, null] })))).toEqual(before);
  });

  it('the comparison sees a change: with one live page the turns differ', async () => {
    const after = await now(withPages(async () => ({ status: 'ok', enabled: true, pages: [PAGE] })));
    expect(after.prompts.every((p) => p.includes('"pages":[{"id":"p1"'))).toBe(true);
    // The system prompts never change, with pages either.
    expect(after.systems).toEqual(before.systems);
    expect(after.turns).not.toEqual(before.turns);
  });
});
