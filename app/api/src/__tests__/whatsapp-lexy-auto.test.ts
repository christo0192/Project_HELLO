/**
 * Lexy on WhatsApp, the automatic trigger (M052): integrations/whatsapp/lexy-auto.ts and the signal
 * worker's Lexy nudge. All ids are invented. The SQL side (baseline, burst hold, one invite per
 * application, the local checks) is proven by app/supabase/tests/whatsapp_lexy_assert.sql (L9).
 */
import { describe, expect, it } from 'vitest';
import { processAshbySignal, type SignalWorkerDeps } from '../integrations/ashby/signal-worker.js';
import { stageDedupId, CANDIDATE_STAGE_CHANGE_ACTION } from '../integrations/ashby/extractors.js';
import type { AshbySignalPayload } from '../integrations/ashby/ports.js';
import type { AshbyResult, OpaqueRecord } from '../integrations/ashby/types.js';
import { AshbyError } from '../integrations/ashby/errors.js';
import {
  createLexyAutoTick,
  createLexyStageNudge,
  createLexySwitchReader,
  runLexyAutoPass,
  runLexySweep,
  type LexyAutoLog,
  type LexyAutoStore,
  type LexyImporter,
} from '../integrations/whatsapp/lexy-auto.js';

const APP = '11111111-1111-4111-8111-111111111111';
const APP2 = '22222222-2222-4222-8222-222222222222';
const CAND = '33333333-3333-4333-8333-333333333333';
const INVITE = '44444444-4444-4444-8444-444444444444';
const LINK = '55555555-5555-4555-8555-555555555555';
const R1 = 'stage_r1';
const OTHER = 'stage_other';
const NOW = Date.parse('2026-12-18T06:00:00.000Z');
const ON_AT = '2026-12-18T05:00:00.000Z';

type Call = [string, ...unknown[]];

function fakeStore(over: Partial<LexyAutoStore> & { on?: boolean; held?: boolean; link?: string | null } = {}) {
  const calls: Call[] = [];
  let link = over.link === undefined ? LINK : over.link;
  const store: LexyAutoStore = {
    async readSwitch() { calls.push(['readSwitch']); return { on: over.on ?? true, held: over.held ?? false }; },
    async nudge(a, st, at) { calls.push(['nudge', a, st, at]); return 'queued'; },
    async claim() { calls.push(['claim']); return [{ inviteId: INVITE, applicationId: APP, baselineAt: ON_AT }]; },
    async settle(id, outcome, l, code) { calls.push(['settle', id, outcome, l, code]); return outcome === 'linked' ? 'queued' : outcome === 'retry' ? 'retry' : 'refused'; },
    async findLink(a) { calls.push(['findLink', a]); return link; },
    async sweepTargets() { calls.push(['sweepTargets']); return { on: over.on ?? true, held: over.held ?? false, onAt: ON_AT, jobIds: ['job_1'], r1StageIds: new Set([R1]) }; },
    async noteJobPlans() { calls.push(['noteJobPlans']); },
    async knownInvites(ids) { calls.push(['knownInvites', ids.length]); return new Set<string>(); },
    ...over,
  };
  return { store, calls, setLink: (l: string | null) => { link = l; } };
}

function info(stageId: string, status = 'Active', app = APP) {
  return { results: { id: app, status, job: { id: 'job_1' }, candidate: { id: CAND }, currentInterviewStage: { id: stageId } },
    moreDataAvailable: false } as unknown as AshbyResult<OpaqueRecord>;
}

function recLog() {
  const lines: Array<Record<string, unknown>> = [];
  const log: LexyAutoLog = {
    info: (_e, meta) => { lines.push({ level: 'info', ...meta }); },
    warn: (_e, meta) => { lines.push({ level: 'warn', ...meta }); },
  };
  return { log, lines };
}

const noImport: LexyImporter = async () => { throw new Error('should not import'); };

describe('the switch reader', () => {
  it('reads at most once per 30 seconds and treats an unreadable row as off', async () => {
    let t = NOW;
    const { store, calls } = fakeStore();
    const read = createLexySwitchReader({ store, nowMs: () => t });
    expect(await read()).toEqual({ on: true, held: false });
    t += 29_000;
    await read();
    expect(calls.filter((c) => c[0] === 'readSwitch')).toHaveLength(1);
    t += 2_000;
    await read();
    expect(calls.filter((c) => c[0] === 'readSwitch')).toHaveLength(2);
    const broken = createLexySwitchReader({ store: { readSwitch: async () => { throw new Error('db'); } } });
    expect(await broken()).toEqual({ on: false, held: false });
    const missing = createLexySwitchReader({ store: { readSwitch: async () => null } });
    expect(await missing()).toEqual({ on: false, held: false });
  });
});

describe('the stage nudge', () => {
  it('off: no call but the cached switch read', async () => {
    const { store, calls } = fakeStore({ on: false });
    const nudge = createLexyStageNudge({ store, readSwitch: createLexySwitchReader({ store, nowMs: () => NOW }), nowMs: () => NOW });
    await nudge({ applicationId: APP, hintedStageId: R1 });
    await nudge({ applicationId: APP2, hintedStageId: R1 });
    expect(calls).toEqual([['readSwitch']]);
  });

  it('on: one call with the lower-cased application, the stage hint and the receive time', async () => {
    const { store, calls } = fakeStore();
    const nudge = createLexyStageNudge({ store, readSwitch: createLexySwitchReader({ store, nowMs: () => NOW }), nowMs: () => NOW });
    await nudge({ applicationId: APP.toUpperCase(), hintedStageId: R1, receivedAt: '2026-12-18T05:59:00.000Z' });
    expect(calls).toEqual([['readSwitch'], ['nudge', APP, R1, '2026-12-18T05:59:00.000Z']]);
    // A receive time in the future is not trusted: now.
    await nudge({ applicationId: APP, hintedStageId: R1, receivedAt: '2027-01-01T00:00:00.000Z' });
    expect(calls.at(-1)).toEqual(['nudge', APP, R1, new Date(NOW).toISOString()]);
  });

  it('a burst hold stops the next nudges on this machine; held: no call', async () => {
    const { store, calls } = fakeStore({ nudge: async () => 'held_now' });
    const { log, lines } = recLog();
    const nudge = createLexyStageNudge({ store, readSwitch: createLexySwitchReader({ store, nowMs: () => NOW }), nowMs: () => NOW, log });
    await nudge({ applicationId: APP, hintedStageId: R1 });
    await nudge({ applicationId: APP2, hintedStageId: R1 });
    expect(calls.filter((c) => c[0] === 'readSwitch')).toHaveLength(1);
    expect(lines).toEqual([{ level: 'warn', error_category: 'whatsapp_lexy_auto', error_type: 'burst_hold' }]);
  });

  it('never throws; a bad input makes no call', async () => {
    const { store, calls } = fakeStore({ nudge: async () => { throw new Error('db'); } });
    const nudge = createLexyStageNudge({ store, readSwitch: createLexySwitchReader({ store }) });
    await expect(nudge({ applicationId: APP, hintedStageId: R1 })).resolves.toBeUndefined();
    await nudge({ applicationId: 'not-a-uuid', hintedStageId: R1 });
    await nudge({ applicationId: APP, hintedStageId: '' });
    expect(calls.filter((c) => c[0] === 'nudge')).toHaveLength(0);
  });
});

describe('the signal worker calls the Lexy nudge like the progress nudge', () => {
  const payload = (stageId: string, source?: AshbySignalPayload['source']): AshbySignalPayload => ({
    provider: 'ashby', action: CANDIDATE_STAGE_CHANGE_ACTION, webhookActionId: stageDedupId(APP, stageId),
    externalApplicationId: APP, ...(source ? { source } : {}),
  });
  const deps = (extra: Partial<SignalWorkerDeps>): SignalWorkerDeps => ({
    client: { async applicationInfo() { return info('stage_ai'); } } as never,
    mappings: { resolveByJobId: async () => ({ status: 'enabled', aiScreeningStageId: 'stage_ai' }) } as never,
    ...extra,
  });

  it('passes the stage hint and the queue time, and the decision is unchanged', async () => {
    const seen: unknown[] = [];
    const without = await processAshbySignal(payload('stage_ai'), deps({}));
    const withNudge = await processAshbySignal(payload('stage_ai'), deps({
      lexyStageNudge: async (input) => { seen.push(input); } }), { createdAt: '2026-12-18T05:58:00.000Z' });
    expect(withNudge).toEqual(without);
    expect(seen).toEqual([{ applicationId: APP, hintedStageId: 'stage_ai', receivedAt: '2026-12-18T05:58:00.000Z' }]);
  });

  it('a throw is swallowed; an explicit backlog import and a signal without a stage are not nudged', async () => {
    const seen: unknown[] = [];
    const without = await processAshbySignal(payload('stage_ai'), deps({}));
    const thrown = await processAshbySignal(payload('stage_ai'), deps({ lexyStageNudge: () => { throw new Error('down'); } }));
    expect(thrown).toEqual(without);
    await processAshbySignal(payload('stage_ai', 'explicit_backlog'), deps({ lexyStageNudge: (i) => { seen.push(i); } }));
    await processAshbySignal({ ...payload('stage_ai'), webhookActionId: 'not-a-stage-identity' },
      deps({ lexyStageNudge: (i) => { seen.push(i); } }));
    expect(seen).toEqual([]);
  });
});

/** Ashby's stage history of one application: the current R1 interval opened at `entered`. */
function historyOf(entered: string | Error) {
  return async <T,>(): Promise<AshbyResult<T>> => {
    if (entered instanceof Error) throw entered;
    return { results: [{ stageId: R1, enteredStageAt: entered }] as unknown as T, moreDataAvailable: false,
      moreDataAvailablePresent: true };
  };
}

describe('the worker pass', () => {
  const ashby = (r: AshbyResult<OpaqueRecord> | Error, entered: string | Error = '2026-12-18T05:30:00.000Z') => ({
    calls: 0,
    async applicationInfo<T>() { this.calls += 1; if (r instanceof Error) throw r; return r as unknown as AshbyResult<T>; },
    applicationListHistory: historyOf(entered),
  });

  it('off: no claim', async () => {
    const { store, calls } = fakeStore({ on: false });
    const r = await runLexyAutoPass({ store, ashby: ashby(info(R1)), importer: noImport, nowMs: () => NOW });
    expect(r.claimed).toBe(0);
    expect(calls.map((c) => c[0])).toEqual(['sweepTargets']);
  });

  it('Active in an R1 stage with a HIKU link: linked', async () => {
    const { store, calls } = fakeStore();
    const r = await runLexyAutoPass({ store, ashby: ashby(info(R1)), importer: noImport, nowMs: () => NOW });
    expect(r).toMatchObject({ claimed: 1, queued: 1 });
    expect(calls.at(-1)).toEqual(['settle', INVITE, 'linked', LINK, null]);
  });

  it('not Active, not in R1, unreadable: refused with a code', async () => {
    for (const [res, code] of [[info(R1, 'Archived'), 'not_active'], [info(OTHER), 'stage_not_r1'],
      [info(R1, 'Active', APP2), 'ashby_unreadable']] as const) {
      const { store, calls } = fakeStore();
      await runLexyAutoPass({ store, ashby: ashby(res), importer: noImport, nowMs: () => NOW });
      expect(calls.at(-1)).toEqual(['settle', INVITE, 'refused', null, code]);
    }
  });

  it('an application Ashby no longer has (404 or application_not_found) is refused at once (F10)', async () => {
    for (const err of [new AshbyError('http_client_error', { httpStatus: 404 }),
      new AshbyError('logical_failure', { httpStatus: 200, endpointCodes: ['application_not_found'] })]) {
      const { store, calls } = fakeStore();
      const r = await runLexyAutoPass({ store, ashby: ashby(err), importer: noImport, nowMs: () => NOW });
      expect(r.refused).toBe(1);
      expect(calls.at(-1)).toEqual(['settle', INVITE, 'refused', null, 'application_not_found']);
    }
    // Any other Ashby failure (a 403, a 5xx) still retries.
    const { store, calls } = fakeStore();
    await runLexyAutoPass({ store, ashby: ashby(new AshbyError('http_client_error', { httpStatus: 403 })), importer: noImport, nowMs: () => NOW });
    expect(calls.at(-1)).toEqual(['settle', INVITE, 'retry', null, null]);
  });

  it('the real R1 entry is fenced by the baseline of the request, not by when the webhook came (F15)', async () => {
    // Entered R1 before the baseline (a late or re-driven webhook): refused, nothing imported.
    const early = fakeStore({ link: null });
    await runLexyAutoPass({ store: early.store, ashby: ashby(info(R1), '2026-12-18T04:59:00.000Z'), importer: noImport, nowMs: () => NOW });
    expect(early.calls.at(-1)).toEqual(['settle', INVITE, 'refused', null, 'before_baseline']);
    expect(early.calls.some((c) => c[0] === 'findLink')).toBe(false);
    // The request's own baseline wins over a later one (auto switched on again after a hold).
    const later = fakeStore({ sweepTargets: async () => ({ on: true, held: false, onAt: '2026-12-18T05:45:00.000Z', jobIds: [],
      r1StageIds: new Set([R1]) }) });
    await runLexyAutoPass({ store: later.store, ashby: ashby(info(R1), '2026-12-18T05:30:00.000Z'), importer: noImport, nowMs: () => NOW });
    expect(later.calls.at(-1)).toEqual(['settle', INVITE, 'linked', LINK, null]);
    // The history cannot be read: retry.
    const down = fakeStore();
    await runLexyAutoPass({ store: down.store, ashby: ashby(info(R1), new Error('timeout')), importer: noImport, nowMs: () => NOW });
    expect(down.calls.at(-1)).toEqual(['settle', INVITE, 'retry', null, null]);
  });

  it('Ashby down: retry, never a guess', async () => {
    const { store, calls } = fakeStore();
    const r = await runLexyAutoPass({ store, ashby: ashby(new Error('timeout')), importer: noImport, nowMs: () => NOW });
    expect(r.retried).toBe(1);
    expect(calls.at(-1)).toEqual(['settle', INVITE, 'retry', null, null]);
  });

  it('not in HIKU: imported the way the public booking page does, then linked', async () => {
    const { store, calls, setLink } = fakeStore({ link: null });
    const asked: unknown[] = [];
    const importer: LexyImporter = async (input) => { asked.push(input); setLink(LINK); return { status: 'imported' }; };
    await runLexyAutoPass({ store, ashby: ashby(info(R1)), importer, nowMs: () => NOW });
    expect(asked).toEqual([{ applicationId: APP, ashbyCandidateId: CAND }]);
    expect(calls.at(-1)).toEqual(['settle', INVITE, 'linked', LINK, null]);
  });

  it('the import refuses: its code (mapped), or retry when Ashby is down', async () => {
    for (const [reason, last] of [['mapping_unavailable', ['settle', INVITE, 'refused', null, 'job_not_mapped']],
      ['candidate_flagged', ['settle', INVITE, 'refused', null, 'candidate_flagged']],
      ['r1_completed', ['settle', INVITE, 'refused', null, 'r1_completed']],
      ['ashby_unavailable', ['settle', INVITE, 'retry', null, null]]] as const) {
      const { store, calls } = fakeStore({ link: null });
      await runLexyAutoPass({ store, ashby: ashby(info(R1)), importer: async () => ({ status: 'refused', reason }), nowMs: () => NOW });
      expect(calls.at(-1)).toEqual(last);
    }
  });
});

describe('the sweep', () => {
  function lister(rows: OpaqueRecord[], history: Record<string, { enteredStageAt: string }>) {
    const asked: string[] = [];
    return {
      asked,
      async applicationInfo<T>(): Promise<AshbyResult<T>> { throw new Error('unused'); },
      async applicationList<T>(p?: { jobId?: string; status?: string }): Promise<AshbyResult<T>> {
        asked.push(`list:${p?.jobId}:${p?.status}`);
        return { results: rows as unknown as T, moreDataAvailable: false };
      },
      async applicationListHistory<T>(p: { applicationId: string }): Promise<AshbyResult<T>> {
        asked.push(`history:${p.applicationId}`);
        const h = history[p.applicationId]!;
        return { results: [{ stageId: R1, enteredStageAt: h.enteredStageAt }] as unknown as T, moreDataAvailable: false,
          moreDataAvailablePresent: true };
      },
    };
  }
  const row = (id: string, stage: string, status = 'Active') => ({ id, status, currentInterviewStage: { id: stage } });

  it('nudges only Active R1 applications that entered R1 after the baseline', async () => {
    const { store, calls } = fakeStore();
    const ashby = lister([row(APP, R1), row(APP2, R1), row('66666666-6666-4666-8666-666666666666', OTHER),
      row('77777777-7777-4777-8777-777777777777', R1, 'Archived')],
    { [APP]: { enteredStageAt: '2026-12-18T05:30:00.000Z' }, [APP2]: { enteredStageAt: '2026-12-17T05:30:00.000Z' } });
    const { log, lines } = recLog();
    const r = await runLexySweep({ store, ashby, nowMs: () => NOW, log });
    expect(r).toEqual({ jobs: 1, seen: 4, nudged: 1, errors: 0 });
    expect(calls.filter((c) => c[0] === 'nudge')).toEqual([['nudge', APP, R1, new Date(NOW).toISOString()]]);
    expect(ashby.asked).toEqual(['list:job_1:Active', `history:${APP}`, `history:${APP2}`]);
    expect(lines).toEqual([{ level: 'info', error_category: 'whatsapp_lexy_auto', error_type: 'sweep',
      schema: 'jobs_1_seen_4_nudged_1_errors_0' }]);
  });

  it('skips applications that already have an invite before reading their history (minor 11)', async () => {
    const { store, calls } = fakeStore({ knownInvites: async (ids) => { calls.push(['knownInvites', ids.length]); return new Set([APP2]); } });
    const ashby = lister([row(APP, R1), row(APP2.toUpperCase(), R1), row('66666666-6666-4666-8666-666666666666', OTHER)],
      { [APP]: { enteredStageAt: '2026-12-18T05:30:00.000Z' } });
    const r = await runLexySweep({ store, ashby, nowMs: () => NOW });
    expect(r).toEqual({ jobs: 1, seen: 3, nudged: 1, errors: 0 });
    // One read per page, for the R1 rows only; APP2 has an invite, so no history read for it.
    expect(calls.filter((c) => c[0] === 'knownInvites')).toEqual([['knownInvites', 2]]);
    expect(ashby.asked).toEqual(['list:job_1:Active', `history:${APP}`]);
    // The read failing (before 0222, a database error) skips nothing: as before.
    const broken = fakeStore({ knownInvites: async () => { throw new Error('lexy_auto_db_error'); } });
    const ashby2 = lister([row(APP, R1)], { [APP]: { enteredStageAt: '2026-12-18T05:30:00.000Z' } });
    expect((await runLexySweep({ store: broken.store, ashby: ashby2, nowMs: () => NOW })).nudged).toBe(1);
  });

  it('off or held: no Ashby call', async () => {
    for (const over of [{ on: false }, { held: true }]) {
      const { store } = fakeStore(over);
      const ashby = lister([row(APP, R1)], { [APP]: { enteredStageAt: '2026-12-18T05:30:00.000Z' } });
      await runLexySweep({ store, ashby, nowMs: () => NOW });
      expect(ashby.asked).toEqual([]);
    }
  });
});

describe('the tick', () => {
  it('off: one cached read, nothing else; on: a pass, and the sweep at most every 30 minutes', async () => {
    let t = NOW;
    const off = fakeStore({ on: false });
    const tickOff = createLexyAutoTick({ store: off.store, ashby: {} as never, importer: noImport,
      readSwitch: createLexySwitchReader({ store: off.store, nowMs: () => t }), nowMs: () => t });
    expect(await tickOff()).toBe(false);
    expect(off.calls).toEqual([['readSwitch']]);

    const on = fakeStore({ claim: async () => [] });
    const ashby = { async applicationInfo() { throw new Error('unused'); },
      async applicationList() { return { results: [], moreDataAvailable: false }; },
      async applicationListHistory() { throw new Error('unused'); } };
    const tick = createLexyAutoTick({ store: on.store, ashby: ashby as never, importer: noImport,
      readSwitch: createLexySwitchReader({ store: on.store, nowMs: () => t }), nowMs: () => t });
    await tick();
    t += 60_000;
    await tick();
    const sweeps = () => on.calls.filter((c) => c[0] === 'sweepTargets').length;
    expect(sweeps()).toBe(3); // two passes and one sweep
    t += 30 * 60_000;
    await tick();
    expect(sweeps()).toBe(5);
  });
});

describe('logs carry codes and counts only', () => {
  it('no id, number, name, email or Meta id in any line', async () => {
    const { log, lines } = recLog();
    const { store } = fakeStore({ link: null, nudge: async () => 'held_now' });
    await runLexyAutoPass({ store, ashby: { async applicationInfo() { return info(R1) as never; },
      applicationListHistory: historyOf('2026-12-18T05:30:00.000Z') }, log,
      importer: async () => ({ status: 'refused', reason: 'candidate_flagged' }), nowMs: () => NOW });
    const nudge = createLexyStageNudge({ store, readSwitch: createLexySwitchReader({ store }), log });
    await nudge({ applicationId: APP, hintedStageId: R1 });
    const text = JSON.stringify(lines);
    expect(lines.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(text).not.toMatch(/\+?\d{10}|@|wamid|stage_r1|job_1/);
  });
});
