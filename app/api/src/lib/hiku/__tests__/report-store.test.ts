/**
 * The Supabase report store (S7) against a recording stand-in for the client: the digest's
 * once-a-day claim is ONE conditional UPDATE (owner, active, opted in, not yet today), the opt-in
 * changes only the owner's active chat, the daily report count reads by owner and time, and an
 * export writes exactly the `export_completed` row the export paths write. (Postgres itself, and so
 * the cross-machine row locking, is not run here.)
 */

import { describe, expect, it } from 'vitest';
import { createSupabaseHikuReportStore } from '../report-store.js';

type Call = [string, ...unknown[]];

function fakeClient(answer: { data?: unknown; error?: unknown; count?: number } = {}) {
  const calls: Call[] = [];
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'insert', 'update', 'eq', 'or', 'gte', 'single', 'maybeSingle']) {
    chain[m] = (...args: unknown[]) => {
      calls.push([m, ...args]);
      return chain;
    };
  }
  chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: answer.data ?? null, error: answer.error ?? null, count: answer.count ?? null }).then(resolve);
  const client = { from: (table: string) => { calls.push(['from', table]); return chain; } };
  return { client: client as never, calls };
}

const CONV = '33333333-3333-4333-8333-333333333333';
const USER = '11111111-1111-4111-8111-111111111111';

describe('the Supabase report store', () => {
  it('claimDigest: one conditional update, true only when exactly one row changed', async () => {
    const f = fakeClient({ data: [{ id: CONV }] });
    expect(await createSupabaseHikuReportStore(f.client).claimDigest({ conversationId: CONV, ownerId: USER, todayIst: '2026-12-15' })).toBe(true);
    expect(f.calls).toEqual([
      ['from', 'hiku_conversations'],
      ['update', { digest_last_posted_on: '2026-12-15' }],
      ['eq', 'id', CONV],
      ['eq', 'owner_id', USER],
      ['eq', 'status', 'active'],
      ['eq', 'digest_opt_in', true],
      ['or', 'digest_last_posted_on.is.null,digest_last_posted_on.lt.2026-12-15'],
      ['select', 'id'],
    ]);
    expect(await createSupabaseHikuReportStore(fakeClient({ data: [] }).client).claimDigest({ conversationId: CONV, ownerId: USER, todayIst: '2026-12-15' })).toBe(false);
    await expect(createSupabaseHikuReportStore(fakeClient({ error: { message: 'x' } }).client).claimDigest({ conversationId: CONV, ownerId: USER, todayIst: '2026-12-15' })).rejects.toThrow();
    await expect(createSupabaseHikuReportStore(fakeClient().client).claimDigest({ conversationId: CONV, ownerId: USER, todayIst: '2026-12-15,id.neq.x' })).rejects.toThrow();
  });

  it('setDigestOptIn: only the owner\'s active chat', async () => {
    const f = fakeClient({ data: [{ id: CONV }] });
    expect(await createSupabaseHikuReportStore(f.client).setDigestOptIn({ conversationId: CONV, ownerId: USER, optIn: true })).toBe(true);
    expect(f.calls).toEqual([
      ['from', 'hiku_conversations'], ['update', { digest_opt_in: true }], ['eq', 'id', CONV], ['eq', 'owner_id', USER], ['eq', 'status', 'active'], ['select', 'id'],
    ]);
  });

  it('countReportsSince: by owner and time; recordExport: the export_completed row', async () => {
    const c = fakeClient({ count: 7 });
    expect(await createSupabaseHikuReportStore(c.client).countReportsSince(USER, '2026-12-14T18:30:00.000Z')).toBe(7);
    expect(c.calls).toEqual([['from', 'hiku_reports'], ['select', 'id', { count: 'exact', head: true }], ['eq', 'owner_id', USER], ['gte', 'generated_at', '2026-12-14T18:30:00.000Z']]);
    const a = fakeClient();
    await createSupabaseHikuReportStore(a.client).recordExport({ actorId: USER, reportId: CONV, format: 'csv', kind: 'funnel', correlationId: null });
    expect(a.calls[1]).toEqual(['insert', {
      actor_id: USER, actor_type: 'recruiter', action: 'export_completed', target_type: 'hiku_report', target_id: CONV, result: 'success', correlation_id: null,
      metadata: { format: 'csv', report_kind: 'funnel', record_types: ['hiku_report'] },
    }]);
  });
});
