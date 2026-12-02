/**
 * M035 person first (migration 0154): the public page's person-wide gate reader
 * (lib/r1/meet/public/person-state-store.ts).
 *
 * One POST to `r1_meet_public_person_state` with exactly the two keys (the pool and the clock); a
 * strict reader of the three closed answers; every failure is the one bare `r1_meet_db_error`; and
 * the store's vocabulary equals the migration's. The SQL behaviour runs in supabase-ci
 * (app/supabase/tests/r1_meet_public_rehearsal_assert.sql, sections C and E). Synthetic ids only.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import type { supabase } from '../lib/supabase.js';
import { R1MeetJobError, R1_MEET_DB_ERROR } from '../lib/r1/meet/jobs.js';
import {
  R1_PUBLIC_PERSON_STATE_INVALID_FIELDS,
  R1_PUBLIC_PERSON_STATE_REFUSAL_CODES,
  R1_PUBLIC_PERSON_STATE_RPC,
  readR1PublicPersonState,
} from '../lib/r1/meet/public/person-state-store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = readFileSync(path.resolve(here, '../../../supabase/migrations/0154_r1_meet_public_person_first.sql'), 'utf8')
  .replace(/\r\n/g, '\n');

const PERSON_A = '7f154000-0000-4000-8000-002600000001';
const PERSON_B = '7f154000-0000-4000-8000-002600000002';
const NOW = '2026-12-02T08:20:00.000Z';
const INPUT = { ashbyCandidateIds: [PERSON_A, PERSON_B], nowIso: NOW };

type Answer = { data: unknown; error: unknown };

function fakeDb(responder: Answer | Error, options: { throwOnCall?: boolean } = {}) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const db = {
    from() { throw new Error('the person gate reads no table'); },
    rpc(name: string, args: Record<string, unknown>) {
      if (options.throwOnCall) throw new Error(`driver detail ${PERSON_A}`);
      calls.push({ name, args });
      return {
        then: (resolve: (value: Answer) => unknown, reject: (reason: unknown) => unknown) =>
          (responder instanceof Error ? Promise.reject(responder) : Promise.resolve(responder)).then(resolve, reject),
      };
    },
  };
  return { db: db as unknown as typeof supabase, calls };
}
const ok = (data: unknown): Answer => ({ data, error: null });

async function expectDbError(promise: Promise<unknown>, label: string): Promise<void> {
  let caught: unknown = null;
  try { await promise; } catch (error) { caught = error; }
  expect(caught, label).toBeInstanceOf(R1MeetJobError);
  expect((caught as Error).message, label).toBe(R1_MEET_DB_ERROR);
  expect((caught as Error).message, label).not.toContain(PERSON_A);
}

describe('person-state-store: the call', () => {
  it('makes ONE rpc call to 0154 §3 with exactly the two keys, and reads no table', async () => {
    const { db, calls } = fakeDb(ok({ status: 'eligible' }));
    await readR1PublicPersonState(db, { ...INPUT, email: 'x@example.invalid' } as never);
    expect(calls).toEqual([{ name: 'r1_meet_public_person_state', args: { p_ashby_candidate_ids: [PERSON_A, PERSON_B], p_now: NOW } }]);
    expect(R1_PUBLIC_PERSON_STATE_RPC).toBe('r1_meet_public_person_state');
  });

  it('the real Supabase client sends one POST to the RPC, the ids in the body only', async () => {
    const seen: { method: string; url: string; body: unknown }[] = [];
    const client = createClient('https://db.example.invalid', 'fake-' + 's'.repeat(24), { auth: { persistSession: false },
      db: { schema: 'screening_v2' }, global: { fetch: async (input, init) => {
        seen.push({ method: init?.method ?? 'GET', url: String(input), body: JSON.parse(String(init?.body ?? 'null')) });
        return new Response(JSON.stringify({ status: 'refused', code: 'r1_completed' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } } });
    const answer = await readR1PublicPersonState(client as unknown as typeof supabase, INPUT);
    expect(answer).toEqual({ status: 'refused', code: 'r1_completed' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('POST');
    expect(new URL(seen[0]!.url).pathname).toBe('/rest/v1/rpc/r1_meet_public_person_state');
    expect(new URL(seen[0]!.url).search).toBe('');
    expect(seen[0]!.url).not.toContain(PERSON_A);
    expect(seen[0]!.body).toEqual({ p_ashby_candidate_ids: [PERSON_A, PERSON_B], p_now: NOW });
  });
});

describe('person-state-store: the answers', () => {
  it('eligible', async () => {
    const answer = await readR1PublicPersonState(fakeDb(ok({ status: 'eligible' })).db, INPUT);
    expect(answer).toEqual({ status: 'eligible' });
    expect(Object.isFrozen(answer)).toBe(true);
  });
  it.each(R1_PUBLIC_PERSON_STATE_REFUSAL_CODES.map((code) => [code]))('refused %s', async (code) => {
    expect(await readR1PublicPersonState(fakeDb(ok({ status: 'refused', code })).db, INPUT)).toEqual({ status: 'refused', code });
  });
  it.each(R1_PUBLIC_PERSON_STATE_INVALID_FIELDS.map((field) => [field]))('invalid_request %s', async (field) => {
    expect(await readR1PublicPersonState(fakeDb(ok({ status: 'invalid_request', field })).db, INPUT)).toEqual({ status: 'invalid_request', field });
  });
  it.each<[string, Answer | Error, { throwOnCall?: boolean }?]>([
    ['a database error', { data: null, error: { message: `boom ${PERSON_A}` } }],
    ['a rejected call', new Error(`network ${PERSON_A}`)],
    ['a throwing builder', ok({ status: 'eligible' }), { throwOnCall: true }],
    ['null data', ok(null)],
    ['an array', ok([{ status: 'eligible' }])],
    ['an unknown status', ok({ status: 'ok' })],
    ['eligible with an extra key', ok({ status: 'eligible', candidate_id: PERSON_A })],
    ['an unknown refusal code', ok({ status: 'refused', code: 'application_unknown' })],
    ['a refusal without a code', ok({ status: 'refused' })],
    ['a refusal with an extra key', ok({ status: 'refused', code: 'r1_completed', round_id: PERSON_A })],
    ['an unknown field', ok({ status: 'invalid_request', field: 'candidate_id' })],
    ['a non-string code', ok({ status: 'refused', code: 7 })],
  ])('%s fails closed as r1_meet_db_error', async (label, responder, options) => {
    await expectDbError(readR1PublicPersonState(fakeDb(responder, options).db, INPUT), label);
  });
});

describe('person-state-store: parity with migration 0154', () => {
  const start = MIGRATION.indexOf('create or replace function screening_v2.r1_meet_public_person_state(');
  const end = MIGRATION.indexOf('\n$$;\n', start);
  const text = MIGRATION.slice(start, end).replace(/--[^\n]*/g, '');

  it('declares the two parameters the store sends', () => {
    expect(start).toBeGreaterThan(0);
    expect(text).toMatch(/r1_meet_public_person_state\(\s*p_ashby_candidate_ids text\[\],\s*p_now timestamptz default now\(\)\s*\)/);
  });
  it('the refusal codes and the invalid fields are the function\'s, in its order', () => {
    const codes = [...new Set([...text.matchAll(/'code', '([a-z0-9_]+)'/g)].map((m) => m[1]!))];
    const fields = [...new Set([...text.matchAll(/'field', '([a-z0-9_]+)'/g)].map((m) => m[1]!))];
    expect([...R1_PUBLIC_PERSON_STATE_REFUSAL_CODES]).toEqual(codes);
    expect([...R1_PUBLIC_PERSON_STATE_INVALID_FIELDS]).toEqual(fields);
    expect(new Set([...text.matchAll(/'status', '([a-z_]+)'/g)].map((m) => m[1]!))).toEqual(new Set(['invalid_request', 'refused', 'eligible']));
  });
  it('is stable, security definer, pinned, and service-role only', () => {
    expect(text).toMatch(/returns jsonb\s+language plpgsql\s+stable\s+security definer\s+set search_path = pg_catalog, screening_v2/);
    expect(MIGRATION).toContain('revoke all on function screening_v2.r1_meet_public_person_state(text[], timestamptz)\n  from public, anon, authenticated;');
    expect(MIGRATION).toContain('grant execute on function screening_v2.r1_meet_public_person_state(text[], timestamptz)\n  to service_role;');
    expect(MIGRATION).toContain('comment on function screening_v2.r1_meet_public_person_state(text[], timestamptz) is');
  });
  it('the lists are frozen', () => {
    expect(Object.isFrozen(R1_PUBLIC_PERSON_STATE_REFUSAL_CODES)).toBe(true);
    expect(Object.isFrozen(R1_PUBLIC_PERSON_STATE_INVALID_FIELDS)).toBe(true);
  });
});
