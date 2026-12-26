/**
 * 0169: the phone worker context carries the agent's bot type.
 *
 * - phone rooms only; sent only when chosen (absent key = today's call);
 * - its own fail-soft read: an error, a missing column or an unknown value
 *   answers "not chosen", never a failed context;
 * - `interest_callback_leg` is computed for every bot type that opens;
 * - a browser (R1 / screening) room never receives it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SID = '7c2a2b21-5826-4d81-b1e0-24a5f3ce3f11';
const PHONE_ROOM = `phone-${SID}`;
const BROWSER_ROOM = `screening-${SID}`;
const state = {
  room: PHONE_ROOM,
  interest: false,
  botType: null as unknown,
  botTypeError: null as unknown,
  callback: true as unknown,
};
const selects: string[] = [];
const rpcCalls: string[] = [];

function query(table: string): Record<string, unknown> {
  let columns = '';
  const q: Record<string, unknown> = {};
  q.select = (c: string) => { columns = c; if (table === 'roles') selects.push(c); return q; };
  q.eq = () => q;
  q.maybeSingle = async () => {
    if (table === 'call_sessions') {
      return { data: { id: SID, candidate_id: 'candidate-1', role_id: 'role-1', status: 'waiting', external_call_id: state.room }, error: null };
    }
    if (columns === 'interest_check') return { data: { interest_check: state.interest }, error: null };
    if (columns === 'bot_type') {
      if (state.botTypeError) return { data: null, error: state.botTypeError };
      return { data: { bot_type: state.botType }, error: null };
    }
    return { data: { title: 'Phone role', jd: '', required_skills: [], screening_template: [], interviewer_instructions: '' }, error: null };
  };
  q.single = async () => ({ data: { name: 'Phone Candidate', parsed: null }, error: null });
  return q;
}

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => query(table),
    rpc: async (fn: string) => {
      // Every phone call asks this one (0256, m065-inbound-api.test.ts); this file is about the callback read.
      if (fn === 'phone_session_inbound_context') return { data: {}, error: null };
      rpcCalls.push(fn);
      return { data: state.callback, error: null };
    },
  },
}));

import { resolveWorkerContext } from '../lib/worker-context.js';

beforeEach(() => {
  selects.length = 0;
  rpcCalls.length = 0;
  Object.assign(state, { room: PHONE_ROOM, interest: false, botType: null, botTypeError: null, callback: true });
});

describe('0169 worker context: bot_type', () => {
  it.each(['warm', 'reactivation'])('a %s agent: bot_type sent, callback leg computed', async (type) => {
    state.botType = type;
    const r = await resolveWorkerContext(SID, PHONE_ROOM);
    expect(r).toMatchObject({ ok: true, context: { interest_check: false, bot_type: type, interest_callback_leg: true } });
    expect(rpcCalls).toEqual(['phone_session_callback_leg']);
  });

  it('a cold agent: bot_type cold beside interest_check true (the trigger mirror)', async () => {
    state.botType = 'cold';
    state.interest = true;
    const r = await resolveWorkerContext(SID, PHONE_ROOM);
    expect(r).toMatchObject({ ok: true, context: { interest_check: true, bot_type: 'cold', interest_callback_leg: true } });
  });

  it('not chosen: no bot_type key and no callback read (today)', async () => {
    const r = await resolveWorkerContext(SID, PHONE_ROOM);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect('bot_type' in r.context).toBe(false);
    expect('interest_callback_leg' in r.context).toBe(false);
    expect(rpcCalls).toEqual([]);
  });

  it('an old database (unknown column) answers not chosen, never a failed context', async () => {
    state.botTypeError = { code: 'PGRST204', message: "Could not find the 'bot_type' column" };
    state.interest = true;
    const r = await resolveWorkerContext(SID, PHONE_ROOM);
    expect(r).toMatchObject({ ok: true, context: { interest_check: true, interest_callback_leg: true } });
    expect(r.ok && 'bot_type' in r.context).toBe(false);
  });

  it('an unknown value is ignored', async () => {
    state.botType = 'hot';
    const r = await resolveWorkerContext(SID, PHONE_ROOM);
    expect(r.ok && 'bot_type' in r.context).toBe(false);
  });

  it('a browser room never reads or receives it, even for a typed role', async () => {
    state.room = BROWSER_ROOM;
    state.botType = 'warm';
    const r = await resolveWorkerContext(SID, BROWSER_ROOM);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect('bot_type' in r.context).toBe(false);
    expect('interest_check' in r.context).toBe(false);
    expect('interest_callback_leg' in r.context).toBe(false);
    expect(selects).not.toContain('bot_type');
  });
});
