/**
 * M064 independent tests (WP-T1): the call-back store,
 * `createPlivoCallbackStore` (`integrations/plivo-callback/stores.ts`).
 *
 * Written blind from design-v4 §5.3 (the three RPCs and their answers), §5.7
 * ("stores.ts") and §7 (the WP-B store contract):
 *   - answer maps {"status":"ok",...} to { greeting, replay } and
 *     {"status":"invalid"} to null;
 *   - digits maps {"status":"ok","say":S,"outcome":O} to { say, outcome: O } (O may be
 *     null; a missing outcome key is a store error, amendment S1)
 *     and {"status":"stale"} to 'stale';
 *   - hangup ignores the answer;
 *   - any RPC error, or an answer of another shape, rejects with
 *     Error('plivo_callback_store_error');
 *   - argument names exactly p_call_uuid, p_from, p_to, p_digits,
 *     p_bill_seconds, p_now (ISO string).
 */

import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPlivoCallbackStore } from '../integrations/plivo-callback/stores.js';

const CALL_UUID = '5f2b3c4d-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const FROM = '+91' + '9' + '000000017';
const TO = '+91' + '8' + '000000099';
const NOW = new Date('2026-12-26T06:30:15.250Z');

type Rpc = { name: string; args: Record<string, unknown> };

function fakeClient(result: { data?: unknown; error?: unknown } | Error) {
  const calls: Rpc[] = [];
  const rpc = vi.fn((name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    const p: Promise<unknown> & { abortSignal?: unknown } =
      result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve({ data: result.data ?? null, error: result.error ?? null });
    // A builder-like thenable, in case the store bounds the call.
    p.abortSignal = () => p;
    return p;
  });
  return { client: { rpc } as unknown as SupabaseClient, calls, rpc };
}

const STORE_ERROR = /^plivo_callback_store_error$/;

describe('M064 store: answer', () => {
  it('calls phone_callback_answer with exactly the SQL parameter names and an ISO p_now', async () => {
    const f = fakeClient({ data: { status: 'ok', greeting: 'open', replay: false } });
    const store = createPlivoCallbackStore(f.client);
    const out = await store.answer({ callUuid: CALL_UUID, from: FROM, to: TO, now: NOW });
    expect(out).toEqual({ greeting: 'open', replay: false });
    expect(f.calls).toEqual([
      {
        name: 'phone_callback_answer',
        args: { p_call_uuid: CALL_UUID, p_from: FROM, p_to: TO, p_now: NOW.toISOString() },
      },
    ]);
  });

  it('passes null From and To as null (not dropped, not "null")', async () => {
    const f = fakeClient({ data: { status: 'ok', greeting: 'closed', replay: false } });
    const store = createPlivoCallbackStore(f.client);
    await store.answer({ callUuid: CALL_UUID, from: null, to: null, now: NOW });
    expect(f.calls[0].args).toEqual({ p_call_uuid: CALL_UUID, p_from: null, p_to: null, p_now: NOW.toISOString() });
  });

  it('maps every greeting and the replay flag', async () => {
    for (const greeting of ['open', 'closed', 'limited'] as const) {
      for (const replay of [true, false]) {
        const f = fakeClient({ data: { status: 'ok', greeting, replay } });
        const out = await createPlivoCallbackStore(f.client).answer({ callUuid: CALL_UUID, from: FROM, to: TO, now: NOW });
        expect(out, `${greeting}/${replay}`).toEqual({ greeting, replay });
      }
    }
  });

  it('{"status":"invalid"} maps to null', async () => {
    const f = fakeClient({ data: { status: 'invalid' } });
    expect(await createPlivoCallbackStore(f.client).answer({ callUuid: CALL_UUID, from: FROM, to: TO, now: NOW })).toBeNull();
  });

  it('an RPC error rejects with the fixed code and never the error text', async () => {
    const f = fakeClient({ error: { message: `boom ${FROM} ${CALL_UUID}`, code: 'XX000' } });
    const p = createPlivoCallbackStore(f.client).answer({ callUuid: CALL_UUID, from: FROM, to: TO, now: NOW });
    await expect(p).rejects.toThrow(STORE_ERROR);
  });

  it('answers of another shape reject: unknown greeting, unknown status, non-object, empty', async () => {
    for (const data of [
      { status: 'ok', greeting: 'welcome', replay: false },
      { status: 'ok' },
      { status: 'weird', greeting: 'open', replay: false },
      'ok',
      42,
      null,
      [],
    ]) {
      const f = fakeClient({ data });
      await expect(
        createPlivoCallbackStore(f.client).answer({ callUuid: CALL_UUID, from: FROM, to: TO, now: NOW }),
        JSON.stringify(data),
      ).rejects.toThrow(STORE_ERROR);
    }
  });
});

describe('M064 store: digits', () => {
  it('calls phone_callback_digits with exactly the SQL parameter names', async () => {
    const f = fakeClient({ data: { status: 'ok', say: 'press1', outcome: 'stamped' } });
    const out = await createPlivoCallbackStore(f.client).digits({ callUuid: CALL_UUID, digits: '1', from: FROM, now: NOW });
    expect(out).toEqual({ say: 'press1', outcome: 'stamped' });
    expect(f.calls).toEqual([
      {
        name: 'phone_callback_digits',
        args: { p_call_uuid: CALL_UUID, p_digits: '1', p_from: FROM, p_now: NOW.toISOString() },
      },
    ]);
  });

  it('passes the digits string through untouched (several digits, symbols) and a null From as null', async () => {
    for (const digits of ['9', '12', '*', '#', '']) {
      const f = fakeClient({ data: { status: 'ok', say: 'goodbye', outcome: 'no_key' } });
      await createPlivoCallbackStore(f.client).digits({ callUuid: CALL_UUID, digits, from: null, now: NOW });
      expect(f.calls[0].args, JSON.stringify(digits)).toEqual({
        p_call_uuid: CALL_UUID,
        p_digits: digits,
        p_from: null,
        p_now: NOW.toISOString(),
      });
    }
  });

  it('maps every say; outcome null stays null, a missing outcome key rejects with the fixed code (S1)', async () => {
    for (const say of ['press1', 'confirm9', 'optout_done', 'goodbye'] as const) {
      const f1 = fakeClient({ data: { status: 'ok', say, outcome: null } });
      expect(
        await createPlivoCallbackStore(f1.client).digits({ callUuid: CALL_UUID, digits: '9', from: FROM, now: NOW }),
        say,
      ).toEqual({ say, outcome: null });
      const f2 = fakeClient({ data: { status: 'ok', say } });
      await expect(
        createPlivoCallbackStore(f2.client).digits({ callUuid: CALL_UUID, digits: '9', from: FROM, now: NOW }),
        say,
      ).rejects.toThrow(/^plivo_callback_store_error$/);
    }
  });

  it('carries every closed outcome code through', async () => {
    for (const outcome of [
      'stamped', 'again', 'in_call', 'closed', 'booked', 'soon', 'out_of_hours', 'tomorrow',
      'unmatched', 'opted_out', 'opt_out_no_candidate', 'opt_out_failed', 'opt_out_cancelled',
      'no_key', 'rate_limited',
    ]) {
      const f = fakeClient({ data: { status: 'ok', say: 'goodbye', outcome } });
      expect(
        await createPlivoCallbackStore(f.client).digits({ callUuid: CALL_UUID, digits: '1', from: FROM, now: NOW }),
        outcome,
      ).toEqual({ say: 'goodbye', outcome });
    }
  });

  it('{"status":"stale"} maps to the string stale', async () => {
    const f = fakeClient({ data: { status: 'stale' } });
    expect(
      await createPlivoCallbackStore(f.client).digits({ callUuid: CALL_UUID, digits: '1', from: FROM, now: NOW }),
    ).toBe('stale');
  });

  it('an RPC error rejects with the fixed code and never the error text', async () => {
    const f = fakeClient({ error: { message: `x ${FROM}` } });
    await expect(
      createPlivoCallbackStore(f.client).digits({ callUuid: CALL_UUID, digits: '9', from: FROM, now: NOW }),
    ).rejects.toThrow(STORE_ERROR);
  });

  it('answers of another shape reject (unknown say, missing say, non-object)', async () => {
    for (const data of [
      { status: 'ok', say: 'sing', outcome: null },
      { status: 'ok', outcome: 'stamped' },
      { status: 'invalid' },
      'stale',
      null,
      [{ status: 'stale' }],
    ]) {
      const f = fakeClient({ data });
      await expect(
        createPlivoCallbackStore(f.client).digits({ callUuid: CALL_UUID, digits: '9', from: FROM, now: NOW }),
        JSON.stringify(data),
      ).rejects.toThrow(STORE_ERROR);
    }
  });
});

describe('M064 store: hangup', () => {
  it('calls phone_callback_hangup with exactly the SQL parameter names', async () => {
    const f = fakeClient({ data: 'ok' });
    await expect(
      createPlivoCallbackStore(f.client).hangup({ callUuid: CALL_UUID, billSeconds: 37, now: NOW }),
    ).resolves.toBeUndefined();
    expect(f.calls).toEqual([
      {
        name: 'phone_callback_hangup',
        args: { p_call_uuid: CALL_UUID, p_bill_seconds: 37, p_now: NOW.toISOString() },
      },
    ]);
  });

  it('a null bill duration is passed as null', async () => {
    const f = fakeClient({ data: 'unknown' });
    await createPlivoCallbackStore(f.client).hangup({ callUuid: CALL_UUID, billSeconds: null, now: NOW });
    expect(f.calls[0].args).toEqual({ p_call_uuid: CALL_UUID, p_bill_seconds: null, p_now: NOW.toISOString() });
  });

  it('ignores the answer: ok, unknown or anything else resolves', async () => {
    for (const data of ['ok', 'unknown', null, { odd: true }]) {
      const f = fakeClient({ data });
      await expect(
        createPlivoCallbackStore(f.client).hangup({ callUuid: CALL_UUID, billSeconds: 1, now: NOW }),
        JSON.stringify(data),
      ).resolves.toBeUndefined();
    }
  });

  it('an RPC error still rejects with the fixed code', async () => {
    const f = fakeClient({ error: { message: 'down' } });
    await expect(
      createPlivoCallbackStore(f.client).hangup({ callUuid: CALL_UUID, billSeconds: 1, now: NOW }),
    ).rejects.toThrow(STORE_ERROR);
  });
});
