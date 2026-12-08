/**
 * M042 part B, S2: the mail worker's narrow reads (store.ts, PartnerMailStore) against a fake
 * Supabase query builder. Every read of a partner row other than the outbox row (whose id is the
 * worker's own job) is scoped by the connection id; errors become one fixed message (no database
 * text); the suppression read sends only well-formed HMACs. Invented data only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { createSupabasePartnerMailStore } from '../integrations/ashby-partner/store.js';

interface Query { table: string; ops: Array<[string, unknown[]]> }

function fakeClient(answers: Record<string, { data?: unknown; error?: unknown; count?: number }>) {
  const queries: Query[] = [];
  const client = {
    from(table: string) {
      const q: Query = { table, ops: [] };
      queries.push(q);
      const answer = () => Promise.resolve({ data: null, error: null, ...answers[table] });
      const builder: Record<string, unknown> = {};
      for (const op of ['select', 'eq', 'in', 'gte', 'limit']) {
        builder[op] = (...args: unknown[]) => { q.ops.push([op, args]); return builder; };
      }
      builder.maybeSingle = () => { q.ops.push(['maybeSingle', []]); return answer(); };
      builder.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) => answer().then(ok, ko);
      return builder;
    },
  } as unknown as SupabaseClient;
  return { queries, store: createSupabasePartnerMailStore(client) };
}

const CONN = '6d000000-0000-4000-8000-000000000001';
const ASSESS = '6d000000-0000-4000-8000-000000000002';
const CAND = '6d000000-0000-4000-8000-000000000003';
const OUTBOX = '6d000000-0000-4000-8000-000000000004';

describe('PartnerMailStore', () => {
  it('readRenderFacts: assessment and connection scoped by the connection id; candidate by the row\'s own id', async () => {
    const { queries, store } = fakeClient({
      partner_assessments: { data: {
        origin: 'partner', channel: 'book', invite_id: OUTBOX, invite_generation: 2, invite_expires_at: '2026-12-15T06:00:00Z',
        invite_email: 'meera.invented@example.org', job_name: 'Inside Sales', candidate_id: CAND,
      } },
      partner_connections: { data: { company_display_name: 'Example Company', invite_ttl_hours: 168 } },
      candidates: { data: { name: 'Meera Inventedname' } },
    });
    const facts = await store.readRenderFacts(CONN, ASSESS);
    expect(facts).toEqual({
      origin: 'partner', channel: 'book', inviteId: OUTBOX, inviteGeneration: 2, inviteExpiresAt: '2026-12-15T06:00:00Z',
      inviteEmail: 'meera.invented@example.org', jobName: 'Inside Sales', candidateName: 'Meera Inventedname',
      companyName: 'Example Company', inviteTtlHours: 168,
    });
    const a = queries.find((q) => q.table === 'partner_assessments')!;
    expect(a.ops).toContainEqual(['eq', ['connection_id', CONN]]);
    expect(a.ops).toContainEqual(['eq', ['id', ASSESS]]);
    expect(queries.find((q) => q.table === 'partner_connections')!.ops).toContainEqual(['eq', ['id', CONN]]);
    expect(queries.find((q) => q.table === 'candidates')!.ops).toContainEqual(['eq', ['id', CAND]]);
    // Never the secret columns of the connection.
    expect(JSON.stringify(queries)).not.toMatch(/ashby_key|secret/);
  });

  it('readRenderFacts: no row -> null; a database error -> one fixed message', async () => {
    expect(await fakeClient({}).store.readRenderFacts(CONN, ASSESS)).toBeNull();
    const err = fakeClient({ partner_assessments: { error: { message: 'relation leaked meera.invented@example.org' } } });
    await expect(err.store.readRenderFacts(CONN, ASSESS)).rejects.toThrow(/^ashby_partner_mail_facts_read_error$/);
  });

  it('readOutbox answers ids, status and time only', async () => {
    const { store } = fakeClient({ partner_mail_outbox: { data: {
      id: OUTBOX, connection_id: CONN, assessment_id: ASSESS, status: 'pending', created_at: '2026-12-08T06:00:00Z',
    } } });
    expect(await store.readOutbox(OUTBOX)).toEqual({ outboxId: OUTBOX, connectionId: CONN, assessmentId: ASSESS, status: 'pending', createdAt: '2026-12-08T06:00:00Z' });
    const odd = fakeClient({ partner_mail_outbox: { data: { id: OUTBOX, connection_id: CONN, assessment_id: ASSESS, status: 'weird', created_at: 'x' } } });
    expect(await odd.store.readOutbox(OUTBOX)).toBeNull();
  });

  it('countSentSince counts sent_at >= the instant', async () => {
    const { queries, store } = fakeClient({ partner_mail_outbox: { count: 12 } });
    expect(await store.countSentSince('2026-12-07T18:30:00.000Z')).toBe(12);
    expect(queries[0]!.ops).toContainEqual(['gte', ['sent_at', '2026-12-07T18:30:00.000Z']]);
    await expect(fakeClient({ partner_mail_outbox: { error: { message: 'x' } } }).store.countSentSince('x')).rejects.toThrow('ashby_partner_mail_count_error');
  });

  it('isSuppressed sends only well-formed HMACs, and none at all means no query', async () => {
    const good = 'a'.repeat(64);
    const { queries, store } = fakeClient({ partner_mail_suppressions: { data: [{ email_hmac: good }] } });
    expect(await store.isSuppressed([good, 'not-hex', 'meera.invented@example.org'])).toBe(true);
    expect(queries[0]!.ops).toContainEqual(['in', ['email_hmac', [good]]]);
    const none = fakeClient({});
    expect(await none.store.isSuppressed(['bad'])).toBe(false);
    expect(none.queries).toHaveLength(0);
  });
});
