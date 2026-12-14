/**
 * The S6 setup store and progress (design 3.7, 3.8): the Supabase store against migration 0196 with
 * no database (every Hiku table and column it touches exists; it never deletes; attachments are
 * inserted `clean` only; reads over role lists are batched), the agent facts (JD presence as a filter,
 * the default scorecard not counted), the memory store, and the pure progress / sub-line functions.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { MemoryHikuChatStore } from '../chat-store.js';
import { MemoryHikuStore } from '../memory-store.js';
import { computeProgress, progressForModel, statusLineFor } from '../progress.js';
import { createSupabaseHikuSetupStore, MemoryHikuSetupStore } from '../setup-store.js';
import { HIKU_MIGRATION_URL, USER_ID, OTHER_USER_ID } from './helpers.js';

const MIGRATION = readFileSync(HIKU_MIGRATION_URL, 'utf8');
const NOW = '2026-12-14T08:00:00.000Z';

function hikuTables(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const m of MIGRATION.matchAll(/create table if not exists screening_v2\.(\w+) \(\n([\s\S]*?)\n\);/g)) {
    const cols = new Set<string>();
    for (const line of m[2].split('\n')) {
      const c = /^\s{2}([a-z_][a-z0-9_]*)\s+[a-z]/.exec(line);
      if (c && c[1] !== 'constraint') cols.add(c[1]);
    }
    out.set(m[1], cols);
  }
  return out;
}

interface Op { table: string; kind: string; columns: string[]; values: Record<string, unknown> | null; filters: Array<[string, string, unknown]> }

/** A recording fake client; `rows` answers each table's reads. */
function fakeClient(rows: Record<string, Array<Record<string, unknown>>> = {}) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const op: Op = { table, kind: 'select', columns: [], values: null, filters: [] };
      ops.push(op);
      const chain: Record<string, unknown> = {};
      const cols = (s: string) => s.split(',').map((c) => c.trim()).filter(Boolean);
      chain.select = (s = '*', opts?: { head?: boolean }) => { op.columns.push(...cols(s)); if (opts?.head) op.kind = op.kind === 'select' ? 'count' : op.kind; return chain; };
      chain.insert = (v: Record<string, unknown>) => { op.kind = 'insert'; op.values = v; return chain; };
      chain.update = (v: Record<string, unknown>) => { op.kind = 'update'; op.values = v; return chain; };
      chain.delete = () => { op.kind = 'delete'; return chain; };
      for (const f of ['eq', 'neq', 'in', 'is', 'not', 'gt', 'order', 'limit']) {
        chain[f] = (...a: unknown[]) => { op.filters.push([f, String(a[0]), f === 'not' ? a[2] : a[1]]); return chain; };
      }
      const result = () => {
        let data: unknown = rows[table] ?? [];
        const inFilter = op.filters.find((f) => f[0] === 'in');
        if (inFilter && Array.isArray(data)) data = (data as Array<Record<string, unknown>>).filter((r) => (inFilter[2] as unknown[]).includes(r[inFilter[1]]));
        if (op.filters.some((f) => f[0] === 'not' && f[1] === 'jd') && Array.isArray(data)) data = (data as Array<Record<string, unknown>>).filter((r) => typeof r.jd === 'string' && r.jd !== '');
        if (op.kind === 'insert') data = { id: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', created_at: NOW };
        if (op.kind === 'update') data = [{ id: 'c' }];
        return { data, error: null, count: 2 };
      };
      chain.single = async () => result();
      chain.maybeSingle = async () => { const r = result(); return { ...r, data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data }; };
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve);
      return chain;
    },
  };
  return { client: client as unknown as SupabaseClient, ops };
}

const ROLE_A = '44444444-4444-4444-8444-444444444444';
const ROLE_B = '55555555-5555-4555-8555-555555555555';
const V_CHOSEN = '66666666-6666-4666-8666-666666666666';
const V_DEFAULT = '77777777-7777-4777-8777-777777777777';

describe('the Supabase setup store', () => {
  it('touches only real Hiku columns, inserts attachments clean, links by owner, never deletes', async () => {
    const tables = hikuTables();
    const { client, ops } = fakeClient({ hiku_attachments: [{ id: 'a', conversation_id: 'c', owner_id: USER_ID, filename: 'jd.pdf', mime: 'application/pdf', bytes: 5, text_chars: 3, text: 'abc', created_at: NOW }] });
    const store = createSupabaseHikuSetupStore(client);
    expect(await store.countAttachments('c')).toBe(2);
    await store.insertAttachment({ conversationId: 'c', ownerId: USER_ID, filename: 'jd.pdf', mime: 'application/pdf', bytes: 5, sha256: 'a'.repeat(64), textChars: 3, text: 'abc' });
    expect(await store.getAttachment('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', USER_ID, 'c')).toMatchObject({ ownerId: USER_ID, conversationId: 'c', text: 'abc', textChars: 3 });
    expect(await store.getAttachment('not-a-uuid', USER_ID, 'c')).toBeNull();
    // The owner and the chat are filters of the read itself, not only a check after it.
    const read = ops.filter((o) => o.table === 'hiku_attachments' && o.kind === 'select').at(-1)!;
    expect(read.filters).toEqual(expect.arrayContaining([['eq', 'id', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'], ['eq', 'owner_id', USER_ID], ['eq', 'conversation_id', 'c']]));
    expect(await store.linkConversationRole('c', USER_ID, ROLE_A)).toBe(true);
    for (const op of ops) {
      expect(op.kind).not.toBe('delete');
      const cols = tables.get(op.table);
      expect(cols, op.table).toBeDefined();
      for (const c of op.columns) expect(cols!.has(c), `${op.table}.${c}`).toBe(true);
      for (const k of Object.keys(op.values ?? {})) expect(cols!.has(k), `${op.table}.${k}`).toBe(true);
      for (const f of op.filters) expect(cols!.has(f[1]), `${op.table}.${f[1]}`).toBe(true);
    }
    const insert = ops.find((o) => o.kind === 'insert')!;
    expect(insert.values).toMatchObject({ scan_status: 'clean', text_chars: 3 });
    const link = ops.find((o) => o.kind === 'update')!;
    expect(link.values).toEqual({ role_id: ROLE_A });
    expect(link.filters).toEqual(expect.arrayContaining([['eq', 'id', 'c'], ['eq', 'owner_id', USER_ID]]));
  });

  it('agent facts: counts and states only, JD as a filter, the default scorecard not counted, reads batched', async () => {
    const { client, ops } = fakeClient({
      roles: [
        { id: ROLE_A, jd: 'Sell.', screening_template: [{}, {}, {}], active_scorecard_version_id: V_CHOSEN },
        { id: ROLE_B, jd: '', screening_template: [], active_scorecard_version_id: V_DEFAULT },
      ],
      role_scorecard_versions: [{ id: V_CHOSEN, created_by: USER_ID }, { id: V_DEFAULT, created_by: null }],
      role_scorecard_version_metrics: [{ scorecard_version_id: V_CHOSEN }, { scorecard_version_id: V_CHOSEN }],
    });
    const facts = await createSupabaseHikuSetupStore(client).agentFacts([ROLE_A, ROLE_B, ROLE_A, 'junk'], { questions: true });
    expect(facts.get(ROLE_A)).toEqual({ exists: true, hasJd: true, questionCount: 3, scorecardMetricCount: 2 });
    expect(facts.get(ROLE_B)).toEqual({ exists: true, hasJd: false, questionCount: 0, scorecardMetricCount: null });
    const roleReads = ops.filter((o) => o.table === 'roles');
    for (const o of roleReads) expect(o.columns).not.toContain('jd');
    // S-8: without questions (the chat list) no question list is read at all.
    const list = fakeClient({ roles: [{ id: ROLE_A, jd: 'x', screening_template: [{}], active_scorecard_version_id: null }] });
    const listFacts = await createSupabaseHikuSetupStore(list.client).agentFacts([ROLE_A]);
    expect(listFacts.get(ROLE_A)).toMatchObject({ exists: true, questionCount: null });
    for (const o of list.ops) expect(o.columns).not.toContain('screening_template');
    expect(roleReads.some((o) => o.filters.some((f) => f[0] === 'not' && f[1] === 'jd'))).toBe(true);
    for (const o of ops) for (const f of o.filters) if (f[0] === 'in') expect((f[2] as unknown[]).length).toBeLessThanOrEqual(100);
    expect(await createSupabaseHikuSetupStore(fakeClient().client).agentFacts([])).toEqual(new Map());
  });

  it('the R50 count and the live check are role-scoped reads that fail closed', async () => {
    const { client, ops } = fakeClient({ ashby_job_mappings: [{ status: 'paused' }, { status: 'enabled' }] });
    const store = createSupabaseHikuSetupStore(client);
    expect(await store.countCandidateQuestions(ROLE_A)).toBe(2);
    expect(await store.mappingStatuses(ROLE_A)).toEqual(['paused', 'enabled']);
    const count = ops.find((o) => o.table === 'candidate_screening_questions')!;
    expect(count).toMatchObject({ kind: 'count', filters: [['eq', 'role_id', ROLE_A]] });
    // The table's key is engagement_id (migration 0103): a count on a column it does not have would fail
    // on the real database and refuse every question change.
    expect(count.columns).toEqual(['engagement_id']);
    const questionsTable = readFileSync(new URL('./0103_candidate_screening_questions.sql', HIKU_MIGRATION_URL), 'utf8');
    expect(questionsTable).toMatch(/engagement_id\s+uuid primary key/);
    expect(questionsTable).toMatch(/role_id\s+uuid references screening_v2\.roles/);
    const live = ops.find((o) => o.table === 'ashby_job_mappings')!;
    expect(live.columns).toEqual(['status']);
    expect(live.filters).toEqual(expect.arrayContaining([['eq', 'role_id', ROLE_A], ['is', 'archived_at', null]]));
    await expect(store.countCandidateQuestions('nope')).rejects.toThrow();
    const broken = { from: () => ({ select: () => ({ eq: () => ({ is: () => ({ limit: async () => ({ data: null, error: { message: 'x' } }) }), then: (r: (v: unknown) => unknown) => Promise.resolve({ count: null, error: { message: 'x' } }).then(r) }) }) }) } as unknown as SupabaseClient;
    await expect(createSupabaseHikuSetupStore(broken).countCandidateQuestions(ROLE_A)).rejects.toThrow();
    await expect(createSupabaseHikuSetupStore(broken).mappingStatuses(ROLE_A)).rejects.toThrow();
  });
});

describe('the memory setup store', () => {
  it('stores attachments, links only the owner\'s chat, and the chat store sees the link', async () => {
    const mem = new MemoryHikuStore();
    const setup = new MemoryHikuSetupStore(mem);
    const chats = new MemoryHikuChatStore(mem);
    const c = await chats.createConversation({ ownerId: USER_ID, kind: 'setup_christy', title: 'x' });
    const a = await setup.insertAttachment({ conversationId: c.id, ownerId: USER_ID, filename: 'jd.txt', mime: 'text/plain', bytes: 3, sha256: 'b'.repeat(64), textChars: 3, text: 'abc' });
    expect(await setup.countAttachments(c.id)).toBe(1);
    expect(await setup.getAttachment(a.id, USER_ID, c.id)).toMatchObject({ text: 'abc', ownerId: USER_ID });
    expect(await setup.getAttachment(a.id, OTHER_USER_ID, c.id)).toBeNull();
    expect(await setup.getAttachment(a.id, USER_ID, 'another-chat')).toBeNull();
    await expect(setup.insertAttachment({ conversationId: c.id, ownerId: USER_ID, filename: 'x', mime: 'text/plain', bytes: 1, sha256: 'b'.repeat(64), textChars: 1, text: 'x'.repeat(100_001) })).rejects.toThrow();
    expect(await setup.linkConversationRole(c.id, OTHER_USER_ID, ROLE_A)).toBe(false);
    expect(await setup.linkConversationRole(c.id, USER_ID, ROLE_A)).toBe(true);
    expect((await chats.getConversation(c.id))?.roleId).toBe(ROLE_A);
  });
});

describe('progress and the sub-line', () => {
  it('no agent: three steps not started, no sub-line', () => {
    const p = computeProgress(null, null);
    expect(p.progress).toEqual({ role_and_jd: 'not_started', questions: 'not_started', scorecard: 'not_started', test_call: 'unknown', go_live: 'unknown' });
    expect(statusLineFor(null, null)).toBeNull();
  });

  it('an agent with a JD, 7 questions and a chosen 4-metric scorecard', () => {
    const facts = { exists: true, hasJd: true, questionCount: 7, scorecardMetricCount: 4 };
    const p = computeProgress(ROLE_A, facts);
    expect(p.progress).toMatchObject({ role_and_jd: 'done', questions: 'done', scorecard: 'done' });
    expect(p.detail).toMatchObject({ role_and_jd: null, questions: '7 saved', scorecard: '4 metrics' });
    expect(progressForModel(p)).toEqual({ role_and_jd: 'done', questions: '7 saved', scorecard: '4 metrics', test_call: 'unknown', go_live: 'unknown' });
    expect(statusLineFor(ROLE_A, facts)).toBe('Agent saved · scorecard set');
  });

  it('only the default scorecard, no JD, no questions; a missing agent; unreadable facts', () => {
    const p = computeProgress(ROLE_A, { exists: true, hasJd: false, questionCount: 0, scorecardMetricCount: null });
    expect(p.progress).toMatchObject({ role_and_jd: 'not_started', questions: 'not_started', scorecard: 'not_started' });
    expect(p.detail).toMatchObject({ role_and_jd: 'Saved without a job description', scorecard: 'Default scorecard' });
    expect(statusLineFor(ROLE_A, { exists: true, hasJd: false, questionCount: null, scorecardMetricCount: null })).toBe('Agent saved · default scorecard');
    expect(computeProgress(ROLE_A, { exists: true, hasJd: true, questionCount: null, scorecardMetricCount: null }).progress.questions).toBe('unknown');
    expect(computeProgress(ROLE_A, null).detail.role_and_jd).toBe('Agent not found');
    expect(statusLineFor(ROLE_A, null)).toBe('Agent not found');
    expect(computeProgress(ROLE_A, undefined).progress).toMatchObject({ role_and_jd: 'unknown', questions: 'unknown', scorecard: 'unknown' });
    expect(statusLineFor(ROLE_A, undefined)).toBeNull();
  });
});
