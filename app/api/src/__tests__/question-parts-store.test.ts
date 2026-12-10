/**
 * The question_parts store against a recording fake client: the table name,
 * the version filter, first-write-wins, and the default plan read through the
 * database's own function.
 */
import { describe, it, expect } from 'vitest';
import { createQuestionPartsStore } from '../lib/question-parts-store.js';

interface Call { table: string; ops: Array<[string, ...unknown[]]> }

function fakeClient(result: { data: unknown; error: unknown }, rpcResult?: { data: unknown; error: unknown }) {
  const calls: Call[] = [];
  const rpcCalls: string[] = [];
  const client = {
    from(table: string) {
      const call: Call = { table, ops: [] };
      calls.push(call);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (resolve: (r: unknown) => void) => resolve(result);
          if (prop === 'maybeSingle') return () => Promise.resolve(result);
          return (...args: unknown[]) => { call.ops.push([prop, ...args]); return api; };
        },
      });
      return api;
    },
    rpc(name: string) {
      rpcCalls.push(name);
      return Promise.resolve(rpcResult ?? { data: null, error: null });
    },
  };
  return { client: client as never, calls, rpcCalls };
}

describe('question_parts store', () => {
  it('reads the current deriver version (and older ones for K8), for the given hashes', async () => {
    const { client, calls } = fakeClient({
      data: [
        { text_hash: 'sha256:a', deriver_version: 'qp3', status: 'ready', parts: [{ label: 'x y', kind: 'open' }, { label: 'y z', kind: 'open' }] },
        { text_hash: 'sha256:b', deriver_version: 'qp3', status: 'weird', parts: null },
      ],
      error: null,
    });
    const rows = await createQuestionPartsStore(client).readRows(['sha256:a', 'sha256:a', 'sha256:b']);
    expect(calls[0].table).toBe('question_parts');
    expect(calls[0].ops).toContainEqual(['in', 'deriver_version', ['qp3', 'qp2']]);
    expect(calls[0].ops).toContainEqual(['in', 'text_hash', ['sha256:a', 'sha256:b']]);
    expect([...rows.keys()]).toEqual(['sha256:a']);
    expect(rows.get('sha256:a')?.version).toBeUndefined();
  });

  it('K8: an older READY row is kept only while the current version has no row', async () => {
    const two = [{ label: 'x y', kind: 'open' }, { label: 'y z', kind: 'open' }];
    const { client } = fakeClient({
      data: [
        { text_hash: 'sha256:a', deriver_version: 'qp2', status: 'ready', parts: two },
        { text_hash: 'sha256:b', deriver_version: 'qp2', status: 'ready', parts: two },
        { text_hash: 'sha256:b', deriver_version: 'qp3', status: 'single', parts: null },
        { text_hash: 'sha256:c', deriver_version: 'qp3', status: 'failed', parts: null },
        { text_hash: 'sha256:c', deriver_version: 'qp2', status: 'ready', parts: two },
        { text_hash: 'sha256:d', deriver_version: 'qp2', status: 'single', parts: null },
      ],
      error: null,
    });
    const rows = await createQuestionPartsStore(client).readRows(['sha256:a', 'sha256:b', 'sha256:c', 'sha256:d']);
    expect(rows.get('sha256:a')).toMatchObject({ status: 'ready', version: 'qp2' });
    expect(rows.get('sha256:b')).toMatchObject({ status: 'single' });
    expect(rows.get('sha256:b')?.version).toBeUndefined();
    expect(rows.get('sha256:c')).toMatchObject({ status: 'failed' });
    expect(rows.get('sha256:c')?.version).toBeUndefined();
    expect(rows.has('sha256:d')).toBe(false);
  });

  it('a read error throws a content-free code', async () => {
    const { client } = fakeClient({ data: null, error: { message: 'boom' } });
    await expect(createQuestionPartsStore(client).readRows(['sha256:a'])).rejects.toThrow('question_parts_read_error');
  });

  it('writes with first-write-wins (rows are immutable per hash and version)', async () => {
    const { client, calls } = fakeClient({ data: null, error: null });
    await createQuestionPartsStore(client).writeRows([
      { textHash: 'sha256:a', status: 'single', parts: null, errorReason: null, model: 'm' },
    ]);
    const upsert = calls[0].ops.find((op) => op[0] === 'upsert');
    expect(upsert?.[1]).toEqual([{ text_hash: 'sha256:a', deriver_version: 'qp3', status: 'single', parts: null, error_reason: null, model: 'm' }]);
    expect(upsert?.[2]).toEqual({ onConflict: 'text_hash,deriver_version', ignoreDuplicates: true });
  });

  it('a retried row updates an existing FAILED row only, and refreshes its time (review V1)', async () => {
    const { client, calls } = fakeClient({ data: null, error: null });
    await createQuestionPartsStore(client).writeRows([
      { textHash: 'sha256:a', status: 'single', parts: null, errorReason: null, model: 'm', retry: true },
    ]);
    expect(calls).toHaveLength(1);
    const update = calls[0].ops.find((op) => op[0] === 'update');
    expect(update?.[1]).toMatchObject({ status: 'single', parts: null, error_reason: null, model: 'm' });
    expect(typeof (update?.[1] as Record<string, unknown>).created_at).toBe('string');
    expect(calls[0].ops).toContainEqual(['eq', 'status', 'failed']);
    expect(calls[0].ops.some((op) => op[0] === 'upsert')).toBe(false);
  });

  it('reads the default plan through phone_default_question_plan', async () => {
    const { client, rpcCalls } = fakeClient({ data: null, error: null }, {
      data: [{ key: 'default_intro', text: 'To get us started, could you tell me about yourself?' }, { key: 'x', text: '' }],
      error: null,
    });
    expect(await createQuestionPartsStore(client).defaultPlanTexts()).toEqual(['To get us started, could you tell me about yourself?']);
    expect(rpcCalls).toEqual(['phone_default_question_plan']);
  });

  it('a role that does not resolve is null; its template texts are read in order', async () => {
    const none = fakeClient({ data: null, error: null });
    expect(await createQuestionPartsStore(none.client).roleQuestionTexts('r')).toBeNull();
    const some = fakeClient({ data: { screening_template: [{ id: 'q1', question: 'A?' }, { id: 'q2', question: 'B?' }] }, error: null });
    expect(await createQuestionPartsStore(some.client).roleQuestionTexts('r')).toEqual(['A?', 'B?']);
  });
});
