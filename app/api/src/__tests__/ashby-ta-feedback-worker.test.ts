/**
 * The TA feedback worker (0205): integrations/ashby/ta-feedback-worker.ts and its config.
 *
 * Pins: read-only by construction (the allowlist and its assert); the switch off makes no call and no
 * query; busy imports or a rate-limited progress worker skip the pass, capped; the canary cap is passed
 * to the claim as a total; its own pacing (one call per minCallIntervalMs); paging with a repeated or
 * missing cursor or the page cap is `list_unreadable` and never a complete list; notes are read once per
 * Ashby candidate per pass; a refused permission is `missing_endpoint_permission` with a day's backoff; a
 * merged-away candidate keeps its notes (`candidate_not_found`); a 429 records `rate_limited` on its row,
 * hands the rest back for 5 minutes and ends the pass; the pass deadline hands rows back; the seen progress
 * values go back on every outcome (M3); a refused record backs off; idle passes write no run row; the
 * private-notes switch clears stored text once; cadence and backoff; nothing is logged.
 *
 * Synthetic data only; no network, no database.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AshbyError } from '../integrations/ashby/errors.js';
import { ASHBY_OPERATIONS } from '../integrations/ashby/types.js';
import { currentAshbyLane } from '../integrations/ashby/request-lane.js';
import { ASHBY_BULK_QUEUES } from '../integrations/ashby/runtime-workers.js';
import { TA_FEEDBACK_BOUNDS, loadAshbyRuntimeConfig, loadAshbyTaFeedbackConfig, type AshbyTaFeedbackConfig } from '../integrations/ashby/config.js';
import { readR1MeetAshbyIds } from '../lib/r1/meet/config.js';
import {
  CADENCE,
  MAX_BUSY_SKIPS,
  MAX_PAGES,
  RATE_LIMIT_HOLD_MS,
  TA_BUSY_QUEUES,
  TA_FEEDBACK_READ_OPERATIONS,
  assertTaFeedbackReadOnly,
  createTaFeedbackStore,
  errorBackoffMs,
  nextCheckDelayMs,
  parseHealth,
  runTaFeedbackPass,
  type ClaimedTaLink,
  type TaFeedbackReader,
  type TaFeedbackRecord,
  type TaFeedbackStore,
} from '../integrations/ashby/ta-feedback-worker.js';

const T0 = Date.parse('2026-12-15T10:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function config(over: Partial<AshbyTaFeedbackConfig> = {}): AshbyTaFeedbackConfig {
  return { ...loadAshbyTaFeedbackConfig({ ASHBY_TA_FEEDBACK_ENABLED: 'true' }), ...over };
}

function link(n: number, over: Partial<ClaimedTaLink> = {}): ClaimedTaLink {
  return {
    linkId: `link-${n}`,
    leaseToken: `lease-${n}`,
    attempts: 1,
    applicationId: `app-${n}`,
    externalCandidateId: `person-${n}`,
    candidateId: `cand-${n}`,
    seen: { status: 'Active', stageId: 'stage-1', ashbyUpdatedAt: '2026-12-01T00:00:00.000Z' },
    stageEnteredAt: '2026-12-01T00:00:00.000Z',
    archivedAt: null,
    ...over,
  };
}

/** A made-up feedback entry Ashby would answer. */
function fb(id: string) {
  return {
    id, feedbackFormDefinitionId: 'form-ta', submittedAt: '2026-12-02T00:00:00Z',
    submittedByUser: { id: 'user-ta', firstName: 'Made', lastName: 'Up' },
    formDefinition: { sections: [{ fields: [{ field: { id: 'f1', path: 'why', title: 'Why', type: 'String' } }] }] },
    submittedValues: { why: 'Made up reason' },
  };
}
function note(id: string, over: Record<string, unknown> = {}) {
  return { id, createdAt: '2026-12-03T00:00:00Z', isPrivate: false, content: 'Made up note', author: { id: 'user-ta', firstName: 'Made', lastName: 'Up' }, ...over };
}

type Page = { results: unknown; moreDataAvailable: boolean; nextCursor?: string } | Error;

function world(opts: {
  claimed?: ClaimedTaLink[];
  feedback?: Record<string, Page[]>;
  notes?: Record<string, Page[]>;
  busy?: Awaited<ReturnType<TaFeedbackStore['busy']>>;
  recordAnswer?: (linkId: string, rec: TaFeedbackRecord) => Awaited<ReturnType<TaFeedbackStore['record']>>;
  seeded?: number;
} = {}) {
  let clock = T0;
  const calls: Array<{ op: string; id: string; cursor?: string; at: number; lane: string }> = [];
  const pageIndex = new Map<string, number>();
  const take = (key: string, pages: Page[] | undefined) => {
    const i = pageIndex.get(key) ?? 0;
    pageIndex.set(key, i + 1);
    const p = (pages ?? [{ results: [], moreDataAvailable: false }])[Math.min(i, (pages?.length ?? 1) - 1)];
    if (p instanceof Error) throw p;
    return p;
  };
  const reader: TaFeedbackReader = {
    applicationFeedbackListPage: vi.fn(async (params) => {
      calls.push({ op: 'applicationFeedback.list', id: params.applicationId, cursor: params.cursor, at: clock, lane: currentAshbyLane() });
      clock += 50;
      return take(`fb:${params.applicationId}`, opts.feedback?.[params.applicationId]) as never;
    }),
    candidateListNotes: vi.fn(async (params) => {
      calls.push({ op: 'candidate.listNotes', id: params.candidateId, cursor: params.cursor, at: clock, lane: currentAshbyLane() });
      clock += 50;
      return take(`n:${params.candidateId}`, opts.notes?.[params.candidateId]) as never;
    }),
  };
  const records: Array<{ linkId: string; lease: string; rec: TaFeedbackRecord }> = [];
  const store = {
    busy: vi.fn(async () => opts.busy ?? null),
    mappingFormIds: vi.fn(async () => ['form-christy-mapping']),
    claimDue: vi.fn(async (input: { limit: number; maxLinks: number }) => ({
      seeded: opts.seeded ?? 0, syncRows: 10, claimed: (opts.claimed ?? []).slice(0, input.limit),
    })),
    record: vi.fn(async (linkId: string, lease: string, _now: string, rec: TaFeedbackRecord) => {
      records.push({ linkId, lease, rec });
      return opts.recordAnswer ? opts.recordAnswer(linkId, rec) : { status: 'ok' as const, changed: 1 };
    }),
    recordRun: vi.fn(async () => undefined),
    clearPrivateText: vi.fn(async () => 0),
    health: vi.fn(async () => parseHealth({})),
  } satisfies TaFeedbackStore;
  const sleeps: number[] = [];
  const deps = {
    reader,
    store,
    now: () => clock,
    sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
  };
  return { deps, calls, records, store, reader, sleeps, advance: (ms: number) => { clock += ms; } };
}

const forbidden = () => new AshbyError('http_client_error', { httpStatus: 403, code: 'forbidden', operation: 'candidate.listNotes', endpointCodes: ['missing_endpoint_permission'] });
const rateLimited = () => new AshbyError('retry_exhausted', { httpStatus: 429, code: 'rate_limited', operation: 'applicationFeedback.list' });
const notFound = () => new AshbyError('http_client_error', { httpStatus: 404, code: 'not_found', operation: 'candidate.listNotes' });

afterEach(() => vi.restoreAllMocks());

describe('read-only by construction', () => {
  it('the allowlist is the two reads, both mutation false in the registry', () => {
    expect([...TA_FEEDBACK_READ_OPERATIONS]).toEqual(['applicationFeedback.list', 'candidate.listNotes']);
    for (const op of TA_FEEDBACK_READ_OPERATIONS) {
      expect(ASHBY_OPERATIONS[op].mutation).toBe(false);
      expect(() => assertTaFeedbackReadOnly(op)).not.toThrow();
    }
  });
  it.each(['applicationFeedback.submit', 'candidate.addTag', 'candidate.removeTag', 'application.changeStage', 'application.info'])(
    'refuses %s', (op) => {
      expect(() => assertTaFeedbackReadOnly(op)).toThrow('ashby_ta_feedback_operation_not_allowed');
    });
  it('the worker source names no write operation and no client write method', () => {
    const src = readFileSync(fileURLToPath(new URL('../integrations/ashby/ta-feedback-worker.ts', import.meta.url)), 'utf8');
    expect(src).not.toMatch(/applicationFeedbackSubmit|applicationFeedbackRequestCreate|addTag|removeTag|changeStage/);
  });
});

describe('config', () => {
  it('off by default, only the literal true turns it on', () => {
    expect(loadAshbyTaFeedbackConfig({}).enabled).toBe(false);
    expect(loadAshbyTaFeedbackConfig({ ASHBY_TA_FEEDBACK_ENABLED: 'TRUE' }).enabled).toBe(false);
    expect(loadAshbyTaFeedbackConfig({ ASHBY_TA_FEEDBACK_ENABLED: 'true' }).enabled).toBe(true);
  });
  it('defaults: one call every 2 s per machine (one a second for two machines), no cap, notes on, private text stored (D1)', () => {
    const c = loadAshbyTaFeedbackConfig({});
    expect(c).toMatchObject({ minCallIntervalMs: 2_000, maxLinks: 0, notes: true, privateNotes: 'store', batchSize: 8, dexUserId: null, r1FormId: null });
  });
  it('a default pass of about 2 calls a link fits its deadline (S4)', () => {
    const c = loadAshbyTaFeedbackConfig({});
    expect(c.batchSize * 2 * c.minCallIntervalMs).toBeLessThan(c.passDeadlineMs - 5_000);
  });
  it('fly.toml can start more than one API machine, so the default gap is the two-machine one (S4)', () => {
    const toml = readFileSync(fileURLToPath(new URL('../../fly.toml', import.meta.url)), 'utf8');
    expect(toml).toMatch(/auto_start_machines = true/);
    expect(loadAshbyTaFeedbackConfig({}).minCallIntervalMs).toBeGreaterThanOrEqual(2_000);
  });
  it('clamps and parses', () => {
    const c = loadAshbyTaFeedbackConfig({
      ASHBY_TA_FEEDBACK_MIN_CALL_INTERVAL_MS: '5', ASHBY_TA_FEEDBACK_BATCH_SIZE: '999', ASHBY_TA_FEEDBACK_MAX_LINKS: '5',
      ASHBY_TA_FEEDBACK_NOTES: 'off', ASHBY_TA_FEEDBACK_PRIVATE_NOTES: ' Skip ',
    }, readR1MeetAshbyIds({
      R1_MEET_ASHBY_DEX_USER_ID: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', R1_MEET_ASHBY_FEEDBACK_FORM_ID: 'not-a-uuid',
    }));
    expect(c.minCallIntervalMs).toBe(TA_FEEDBACK_BOUNDS.minCallIntervalMs.min);
    expect(c.batchSize).toBe(50);
    expect(c.maxLinks).toBe(5);
    expect(c.notes).toBe(false);
    expect(c.privateNotes).toBe('skip');
    expect(c.dexUserId).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    expect(c.r1FormId).toBeNull();
  });
  it('the Meet ids come only from the caller (the Meet config module reads them): the env map alone gives none', () => {
    const ids = { R1_MEET_ASHBY_DEX_USER_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', R1_MEET_ASHBY_FEEDBACK_FORM_ID: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
    expect(loadAshbyTaFeedbackConfig(ids)).toMatchObject({ dexUserId: null, r1FormId: null });
    expect(loadAshbyTaFeedbackConfig({}, readR1MeetAshbyIds(ids))).toMatchObject({
      dexUserId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', r1FormId: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    });
    expect(loadAshbyRuntimeConfig({}, readR1MeetAshbyIds(ids)).taFeedback?.dexUserId).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    expect(loadAshbyRuntimeConfig(ids).taFeedback?.dexUserId).toBeNull();
  });
});

describe('a pass', () => {
  it('switched off: no query and no Ashby call', async () => {
    const w = world({ claimed: [link(1)] });
    const r = await runTaFeedbackPass({ ...w.deps, config: config({ enabled: false }) });
    expect(r.skipped).toBe('disabled');
    expect(w.calls).toHaveLength(0);
    expect(w.store.busy).not.toHaveBeenCalled();
    expect(w.store.claimDue).not.toHaveBeenCalled();
  });

  it('waits while imports are busy, then a pass of one link after the cap', async () => {
    const w = world({ claimed: [link(1), link(2)], busy: 'ingestion_busy' });
    const skipped = await runTaFeedbackPass({ ...w.deps, config: config(), busySkips: 0 });
    expect(skipped.skipped).toBe('ingestion_busy');
    expect(w.store.claimDue).not.toHaveBeenCalled();
    const trickle = await runTaFeedbackPass({ ...w.deps, config: config(), busySkips: MAX_BUSY_SKIPS });
    expect(trickle).toMatchObject({ skipped: null, trickle: true, claimed: 1, drain: false });
    expect(w.store.claimDue.mock.calls[0][0]).toMatchObject({ limit: 1 });
  });

  it('passes the canary cap to the claim as given (a total, enforced in SQL)', async () => {
    const w = world();
    await runTaFeedbackPass({ ...w.deps, config: config({ maxLinks: 5 }) });
    expect(w.store.claimDue.mock.calls[0][0]).toMatchObject({ maxLinks: 5, limit: 8 });
  });

  it('reads feedback then notes, records ok with the seen values and the cadence', async () => {
    const w = world({
      claimed: [link(1)],
      feedback: { 'app-1': [{ results: [fb('fb-1'), fb('fb-2')], moreDataAvailable: false }] },
      notes: { 'person-1': [{ results: [note('n-1'), note('n-2', { author: null })], moreDataAvailable: false }] },
    });
    const r = await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(r).toMatchObject({ claimed: 1, checked: 1, changed: 1, calls: 2, errors: {} });
    expect(w.calls.map((c) => c.op)).toEqual(['applicationFeedback.list', 'candidate.listNotes']);
    const rec = w.records[0].rec;
    expect(w.records[0]).toMatchObject({ linkId: 'link-1', lease: 'lease-1' });
    if (rec.outcome !== 'ok') throw new Error('expected ok');
    expect(rec.feedback!.map((f) => f.ashby_feedback_id)).toEqual(['fb-1', 'fb-2']);
    expect(rec.notes!.map((n) => [n.ashby_note_id, n.author_kind])).toEqual([['n-1', 'ta'], ['n-2', 'system']]);
    expect(rec.seen).toEqual({ status: 'Active', stage_id: 'stage-1', ashby_updated_at: '2026-12-01T00:00:00.000Z' });
    expect(rec.error_code).toBeNull();
    expect(rec.private_notes).toBe('store');
    expect(Date.parse(rec.next_check_at) - T0).toBeGreaterThanOrEqual(CADENCE.active);
    expect(w.store.recordRun).toHaveBeenCalledTimes(1);
  });

  it('paces itself: at least minCallIntervalMs between two calls', async () => {
    const w = world({ claimed: [link(1), link(2)] });
    await runTaFeedbackPass({ ...w.deps, config: config({ minCallIntervalMs: 1_000 }) });
    expect(w.calls).toHaveLength(4);
    for (let i = 1; i < w.calls.length; i += 1) expect(w.calls[i].at - w.calls[i - 1].at).toBeGreaterThanOrEqual(1_000);
  });

  it('reads one Ashby person\'s notes once for two links (two HIKU candidates)', async () => {
    const w = world({
      claimed: [link(1, { externalCandidateId: 'person-shared' }), link(2, { externalCandidateId: 'person-shared' })],
      notes: { 'person-shared': [{ results: [note('n-1')], moreDataAvailable: false }] },
    });
    await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(w.calls.filter((c) => c.op === 'candidate.listNotes')).toHaveLength(1);
    expect(w.records.map((r) => (r.rec.outcome === 'ok' ? r.rec.notes?.length : -1))).toEqual([1, 1]);
  });

  it('follows cursors to the end', async () => {
    const c1 = ['made', 'up', '1'].join('-');
    const w = world({
      claimed: [link(1)],
      feedback: { 'app-1': [{ results: [fb('fb-1')], moreDataAvailable: true, nextCursor: c1 }, { results: [fb('fb-2')], moreDataAvailable: false }] },
    });
    await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(w.calls.filter((c) => c.op === 'applicationFeedback.list').map((c) => c.cursor)).toEqual([undefined, c1]);
    const rec = w.records[0].rec;
    expect(rec.outcome === 'ok' && rec.feedback!.length).toBe(2);
  });

  it.each([
    ['a repeated cursor', (c: string) => [{ results: [fb('a')], moreDataAvailable: true, nextCursor: c }, { results: [fb('b')], moreDataAvailable: true, nextCursor: c }]],
    ['a missing cursor', () => [{ results: [fb('a')], moreDataAvailable: true }]],
    ['the page cap', (c: string) => Array.from({ length: MAX_PAGES + 1 }, (_, i) => ({ results: [fb(`x${i}`)], moreDataAvailable: true, nextCursor: `${c}-${i}` }))],
    ['a results field that is not a list', () => [{ results: { not: 'a list' }, moreDataAvailable: false }]],
    ['an entry with no usable id', () => [{ results: [fb('ok'), { id: 'has space' }], moreDataAvailable: false }]],
  ])('%s is list_unreadable: never a complete list, nothing marked gone', async (_label, pages) => {
    const w = world({ claimed: [link(1)], feedback: { 'app-1': pages(['made', 'up'].join('-')) as Page[] } });
    await runTaFeedbackPass({ ...w.deps, config: config() });
    const rec = w.records[0].rec;
    if (rec.outcome !== 'ok') throw new Error(`expected ok with notes, got ${rec.outcome}`);
    expect(rec.feedback).toBeNull();
    expect(rec.notes).toEqual([]);
    expect(rec.error_code).toBe('list_unreadable');
  });

  it('a refused permission on both reads is an error with a day\'s backoff and the seen values', async () => {
    const err = new AshbyError('http_client_error', { httpStatus: 403, code: 'forbidden', operation: 'applicationFeedback.list', endpointCodes: ['missing_endpoint_permission'] });
    const w = world({ claimed: [link(1)], feedback: { 'app-1': [err] }, notes: { 'person-1': [forbidden()] } });
    const r = await runTaFeedbackPass({ ...w.deps, config: config() });
    const rec = w.records[0].rec;
    expect(rec).toMatchObject({ outcome: 'error', error_code: 'missing_endpoint_permission' });
    expect(rec.seen.stage_id).toBe('stage-1');
    expect(Date.parse(rec.next_check_at) - T0).toBeGreaterThanOrEqual(DAY);
    expect(r.errors).toEqual({ missing_endpoint_permission: 1 });
  });

  it('notes refused: feedback still stored, the code kept on the row', async () => {
    const w = world({ claimed: [link(1)], feedback: { 'app-1': [{ results: [fb('fb-1')], moreDataAvailable: false }] }, notes: { 'person-1': [forbidden()] } });
    await runTaFeedbackPass({ ...w.deps, config: config() });
    const rec = w.records[0].rec;
    expect(rec).toMatchObject({ outcome: 'ok', notes: null, error_code: 'missing_endpoint_permission' });
    expect(rec.outcome === 'ok' && rec.feedback!.length).toBe(1);
  });

  it('a merged-away candidate keeps its stored notes: candidate_not_found, notes null (S13)', async () => {
    const w = world({ claimed: [link(1)], notes: { 'person-1': [notFound()] } });
    await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(w.records[0].rec).toMatchObject({ outcome: 'ok', notes: null, error_code: 'candidate_not_found' });
  });

  it('a 429 records rate_limited, hands the rest back for 5 minutes and ends the pass', async () => {
    const w = world({ claimed: [link(1), link(2), link(3)], feedback: { 'app-2': [rateLimited()] } });
    const r = await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(r.rateLimited).toBe(true);
    expect(r.drain).toBe(false);
    expect(w.records.map((x) => [x.linkId, x.rec.outcome])).toEqual([['link-1', 'ok'], ['link-2', 'error'], ['link-3', 'deferred']]);
    expect(w.records[1].rec).toMatchObject({ error_code: 'rate_limited' });
    const deferred = w.records[2].rec;
    expect(Date.parse(deferred.next_check_at) - w.calls[w.calls.length - 1].at).toBeGreaterThanOrEqual(RATE_LIMIT_HOLD_MS - 100);
    expect(deferred.seen.stage_id).toBe('stage-1');
    expect(w.calls.some((c) => c.id === 'app-3')).toBe(false);
  });

  it('the pass deadline hands the remaining rows back unread', async () => {
    const w = world({ claimed: [link(1), link(2)] });
    w.reader.applicationFeedbackListPage = vi.fn(async () => { w.advance(60_000); return { results: [], moreDataAvailable: false } as never; });
    const r = await runTaFeedbackPass({ ...w.deps, config: config({ passDeadlineMs: 45_000 }) });
    expect(r.deadlineHit).toBe(true);
    expect(w.records.at(-1)!.rec.outcome).toBe('deferred');
  });

  it('a refused record backs off with record_refused; not_covered and lease_lost are counted', async () => {
    const w = world({
      claimed: [link(1), link(2), link(3)],
      recordAnswer: (id, rec) => (id === 'link-1' && rec.outcome === 'ok' ? { status: 'refused', code: 'invalid_feedback' }
        : id === 'link-2' ? { status: 'not_covered' } : id === 'link-3' ? { status: 'lease_lost' } : { status: 'ok', changed: 0 }),
    });
    const r = await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(r.errors).toEqual({ record_refused: 1, not_covered: 1, lease_lost: 1 });
    expect(w.records.filter((x) => x.linkId === 'link-1').map((x) => x.rec.outcome)).toEqual(['ok', 'error']);
  });

  it('an idle pass writes no run row', async () => {
    const w = world();
    await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(w.store.recordRun).not.toHaveBeenCalled();
  });

  it('a seed alone writes a run row', async () => {
    const w = world({ seeded: 3 });
    await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(w.store.recordRun).toHaveBeenCalledTimes(1);
  });

  it('notes off: no notes call', async () => {
    const w = world({ claimed: [link(1)] });
    await runTaFeedbackPass({ ...w.deps, config: config({ notes: false }) });
    expect(w.calls.map((c) => c.op)).toEqual(['applicationFeedback.list']);
  });

  it('private notes skip: the stored text is cleared once per process, and each record says skip', async () => {
    const w = world({ claimed: [link(1)] });
    const state = { privateTextCleared: false };
    await runTaFeedbackPass({ ...w.deps, config: config({ privateNotes: 'skip' }), state });
    await runTaFeedbackPass({ ...w.deps, config: config({ privateNotes: 'skip' }), state });
    expect(w.store.clearPrivateText).toHaveBeenCalledTimes(1);
    expect(w.records.every((r) => r.rec.outcome !== 'ok' || r.rec.private_notes === 'skip')).toBe(true);
  });

  it('the Christy forms are the binding constant plus the mappings\' forms', async () => {
    const card = { ...fb('fb-bot'), feedbackFormDefinitionId: 'form-christy-mapping' };
    const w = world({ claimed: [link(1)], feedback: { 'app-1': [{ results: [card], moreDataAvailable: false }] } });
    await runTaFeedbackPass({ ...w.deps, config: config() });
    const rec = w.records[0].rec;
    expect(rec.outcome === 'ok' && rec.feedback![0].author_kind).toBe('bot_christy');
  });

  it('logs nothing: no id and no text reaches a log line', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const w = world({ claimed: [link(1)], feedback: { 'app-1': [{ results: [fb('fb-1')], moreDataAvailable: false }] }, notes: { 'person-1': [forbidden()] } });
    await runTaFeedbackPass({ ...w.deps, config: config() });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('cadence and backoff', () => {
  it('moved in the last 3 days: 6 h; Active: 24 h; archived within 30 days: 72 h; older: 30 days', () => {
    const base = { status: 'Active', stageEnteredAt: null, ashbyUpdatedAt: null, archivedAt: null };
    expect(nextCheckDelayMs({ ...base, ashbyUpdatedAt: new Date(T0 - DAY).toISOString() }, T0)).toBe(CADENCE.recentMove);
    expect(nextCheckDelayMs({ ...base, ashbyUpdatedAt: new Date(T0 - 10 * DAY).toISOString() }, T0)).toBe(CADENCE.active);
    expect(nextCheckDelayMs({ ...base, status: 'Archived', archivedAt: new Date(T0 - 10 * DAY).toISOString() }, T0)).toBe(CADENCE.recentFinish);
    expect(nextCheckDelayMs({ ...base, status: 'Archived', archivedAt: new Date(T0 - 60 * DAY).toISOString() }, T0)).toBe(CADENCE.old);
    expect(nextCheckDelayMs({ ...base, status: null }, T0)).toBe(CADENCE.active);
  });
  it('a refusal waits a day; a rate limit 5 minutes; anything else doubles from an hour to a day', () => {
    expect(errorBackoffMs('missing_endpoint_permission', 1)).toBe(DAY);
    expect(errorBackoffMs('rate_limited', 9)).toBe(RATE_LIMIT_HOLD_MS);
    expect(errorBackoffMs('timeout', 1)).toBe(HOUR);
    expect(errorBackoffMs('timeout', 3)).toBe(4 * HOUR);
    expect(errorBackoffMs('timeout', 20)).toBe(DAY);
  });
});

describe('parseHealth', () => {
  it('keeps counts and safe codes only', () => {
    const h = parseHealth({
      covered_links: 7, sync_rows: 5, errors_by_code: { missing_endpoint_permission: 2, 'Bad Code': 4 },
      feedback_by_kind: [{ author_kind: 'ta', form_kind: 'christy', count: 1 }, { author_kind: 'boss', form_kind: 'other', count: 9 }],
      notes_by_kind: { ta: 3 }, christy_form_cards_beyond_bot_writes: 1, last_run: { started_at: '2026-12-15T00:00:00Z', errors_by_code: {} },
    });
    expect(h).toMatchObject({ coveredLinks: 7, syncRows: 5, christyFormCardsBeyondBotWrites: 1, notesByKind: { ta: 3, system: 0, bot: 0 } });
    expect(h.errorsByCode).toEqual([{ code: 'missing_endpoint_permission', count: 2 }]);
    expect(h.feedbackByKind).toEqual([{ authorKind: 'ta', formKind: 'christy', count: 1 }]);
    expect(h.lastRun?.startedAt).toBe('2026-12-15T00:00:00.000Z');
  });
});

describe('the loop wiring', () => {
  const src = readFileSync(fileURLToPath(new URL('../integrations/ashby/runtime-workers.ts', import.meta.url)), 'utf8');
  it('is its own loop, gated on the switch and the store, logging counts only', () => {
    expect(src).toContain("export const ASHBY_TA_FEEDBACK_LOOP = 'ashby-ta-feedback';");
    expect(src).toMatch(/if \(!taFeedbackConfig\.enabled \|\| !taFeedbackStore\) return false;/);
    const block = src.slice(src.indexOf("error_category: 'ashby_ta_feedback_pass'"), src.indexOf("error_category: 'ashby_ta_feedback_pass'") + 400);
    expect(block).toMatch(/schema: `checked_\$\{r\.checked\}_changed_\$\{r\.changed\}_deferred_\$\{r\.deferred\}_errors_/);
    expect(block).not.toMatch(/linkId|applicationId|candidateId|content|text/);
  });
  it('every Ashby call runs in the bulk lane, behind interactive work under drain mode (M5, S2)', async () => {
    const w = world({
      claimed: [link(1), link(2)],
      feedback: { 'app-1': [{ results: [fb('fb-1')], moreDataAvailable: true, nextCursor: 'c-1' }, { results: [], moreDataAvailable: false }] },
    });
    expect(currentAshbyLane()).toBe('interactive');
    await runTaFeedbackPass({ ...w.deps, config: config() });
    expect(w.calls.length).toBeGreaterThanOrEqual(4);
    expect(new Set(w.calls.map((c) => c.lane))).toEqual(new Set(['bulk']));
    expect(currentAshbyLane()).toBe('interactive');
  });
});

describe('the busy check (S3)', () => {
  it('names the same queues as the runner\'s bulk lane', () => {
    expect([...TA_BUSY_QUEUES].sort()).toEqual([...ASHBY_BULK_QUEUES].sort());
  });

  /** A made-up PostgREST client: records each query's filters and answers by table. */
  function fakeClient(answers: { waiting: number; pressure: number; runs: unknown[] }) {
    const queries: Array<{ table: string; ops: Array<[string, unknown[]]> }> = [];
    const client = {
      from(table: string) {
        const q = { table, ops: [] as Array<[string, unknown[]]> };
        queries.push(q);
        const builder: Record<string, unknown> = {};
        for (const op of ['select', 'eq', 'in', 'gte', 'order', 'limit', 'not']) {
          builder[op] = (...args: unknown[]) => { q.ops.push([op, args]); return builder; };
        }
        builder.then = (resolve: (v: unknown) => void) => {
          const status = q.ops.find(([op, args]) => op === 'eq' && args[0] === 'status');
          if (table === 'job_queue') resolve({ count: status ? answers.pressure : answers.waiting, error: null });
          else resolve({ data: answers.runs, error: null });
        };
        return builder;
      },
    };
    return { client, queries };
  }

  it('a job waiting or running on any bulk upload queue makes the pass wait', async () => {
    const f = fakeClient({ waiting: 1, pressure: 0, runs: [] });
    const store = createTaFeedbackStore(f.client as never);
    expect(await store.busy(new Date(T0).toISOString())).toBe('ingestion_busy');
    const names = f.queries[0].ops.find(([op, args]) => op === 'in' && args[0] === 'name');
    expect(names?.[1][1]).toEqual(['ashby.import', 'ashby.ingestion', 'ashby.profile']);
    expect(f.queries[0].ops).toContainEqual(['in', ['status', ['pending', 'active']]]);
  });

  it('idle queues, no scanner pressure and no rate limit: not busy', async () => {
    const f = fakeClient({ waiting: 0, pressure: 0, runs: [] });
    expect(await createTaFeedbackStore(f.client as never).busy(new Date(T0).toISOString())).toBeNull();
  });
});
