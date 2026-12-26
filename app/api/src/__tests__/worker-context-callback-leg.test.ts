/**
 * 0168 (decision 5): the phone worker context says whether this leg is a
 * callback the candidate asked for, only for an agent with the opener.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SID = '7c2a2b21-5826-4d81-b1e0-24a5f3ce3f11';
const ROOM = `phone-${SID}`;
const state = { interest: true, callback: true as unknown, rpcError: null as unknown };
const rpcCalls: Array<{ fn: string; args: unknown }> = [];

function query(table: string): Record<string, unknown> {
  let columns = '';
  const q: Record<string, unknown> = {};
  q.select = (c: string) => { columns = c; return q; };
  q.eq = () => q;
  q.maybeSingle = async () => {
    if (table === 'call_sessions') {
      return { data: { id: SID, candidate_id: 'candidate-1', role_id: 'role-1', status: 'waiting', external_call_id: ROOM }, error: null };
    }
    if (columns === 'interest_check') return { data: { interest_check: state.interest }, error: null };
    return { data: { title: 'Phone role', jd: '', required_skills: [], screening_template: [], interviewer_instructions: '' }, error: null };
  };
  q.single = async () => ({ data: { name: 'Phone Candidate', parsed: null }, error: null });
  return q;
}

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => query(table),
    rpc: async (fn: string, args: unknown) => {
      // Every phone call asks this one (0256, m065-inbound-api.test.ts); this file is about the callback read.
      if (fn === 'phone_session_inbound_context') return { data: {}, error: null };
      rpcCalls.push({ fn, args });
      return { data: state.callback, error: state.rpcError };
    },
  },
}));

import { resolveWorkerContext } from '../lib/worker-context.js';

beforeEach(() => {
  rpcCalls.length = 0;
  Object.assign(state, { interest: true, callback: true, rpcError: null });
});

describe('0168 worker context: the callback leg', () => {
  it('an opener agent on a candidate-asked callback leg gets interest_callback_leg true', async () => {
    const r = await resolveWorkerContext(SID, ROOM);
    expect(r).toMatchObject({ ok: true, context: { interest_check: true, interest_callback_leg: true } });
    expect(rpcCalls).toEqual([{ fn: 'phone_session_callback_leg', args: { p_session_id: SID } }]);
  });

  it('an ordinary leg is false', async () => {
    state.callback = false;
    const r = await resolveWorkerContext(SID, ROOM);
    expect(r).toMatchObject({ ok: true, context: { interest_callback_leg: false } });
  });

  it('a failed read is false, never an error', async () => {
    state.rpcError = { message: 'x' };
    const r = await resolveWorkerContext(SID, ROOM);
    expect(r).toMatchObject({ ok: true, context: { interest_callback_leg: false } });
  });

  it('an agent without the opener: no read and no key (the call is unchanged)', async () => {
    state.interest = false;
    const r = await resolveWorkerContext(SID, ROOM);
    expect(r.ok && 'interest_callback_leg' in r.context).toBe(false);
    expect(rpcCalls).toEqual([]);
  });
});
