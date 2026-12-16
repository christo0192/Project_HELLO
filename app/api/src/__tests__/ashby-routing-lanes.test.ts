/**
 * 0208 routing, the TypeScript side (routing-lanes.ts and its callers): the
 * COLD lane (New Lead) is ADDED beside today's Hello Christy intake, and the
 * New Lead <-> Hello Christy conflict rule marks links "Not called".
 *
 * What is proven here:
 *   - parsing the lane rows strictly, one lane per job, test pass beats the switch;
 *   - the history rules (newly added fence, no fence for a test, the conflict rule);
 *   - the signal worker admits New Lead only through an open lane (or a test
 *     pass), and is byte-identical without the seam (parity);
 *   - reconciliation admits cold rows through their own fence, and with no lane
 *     (seam absent, read null) the verdicts and the receipts are today's;
 *   - the import writes `call_lane` / `routing_block` only when set, blocks a
 *     reused link on a conflict, and never re-lanes an existing link;
 *   - the shell role, the profile-job lane rule and the stage pre-filter.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ashbyRoutingLanesEnabled,
  parseColdLaneRows,
  buildColdLaneIndex,
  matchColdLane,
  laneAdmissionFromHistory,
  stageConflictFromHistory,
  readStageHistory,
  resolveShellRole,
  createColdLaneSource,
  parseRoutingControl,
  leastInstant,
  type ColdLane,
  type HistoryRow,
  type LinkRoutingStore,
  createRoutingControlReader,
  createLinkRoutingStore,
} from '../integrations/ashby/routing-lanes.js';
import { processAshbySignal, type SignalWorkerDeps } from '../integrations/ashby/signal-worker.js';
import {
  admitApplication,
  admitApplicationWithLanes,
  buildEnabledStageIndex,
  runReconciliation,
  type ApplicationLister,
} from '../integrations/ashby/reconciliation.js';
import { runImport, type ImportDeps, type ImportRouting, type WorkflowStores } from '../integrations/ashby/orchestration.js';
import { profileLaneAllows, withColdStages } from '../integrations/ashby/runtime-workers.js';
import { CANDIDATE_STAGE_CHANGE_ACTION, stageDedupId } from '../integrations/ashby/extractors.js';
import type { CheckpointStore, ReceiptStore, ReceiptOutcome, SyncCheckpoint } from '../integrations/ashby/ports.js';
import type { AshbyResult, OpaqueRecord } from '../integrations/ashby/types.js';

const JOB = 'job_live';
const MAPPING = '11111111-1111-4111-8111-111111111111';
const CHRISTY = 'stage_christy';
const NEW_LEAD = 'stage_new_lead';
const OTHER = 'stage_other';
const CAND = 'cand_test';
const ACT = '2026-01-01T00:00:00.000Z';
const COLD_ON = '2026-12-10T00:00:00.000Z';

function lane(over: Partial<ColdLane> = {}): ColdLane {
  return {
    mappingId: MAPPING, externalJobId: JOB, stageIds: [NEW_LEAD], fenceAt: COLD_ON, open: true,
    testCandidateIds: [], configVersion: 3, activationEpoch: 2, conflictSince: COLD_ON, ...over,
  };
}

const ms = (iso: string) => Date.parse(iso);

// ── Kill switch, parsing, matching ──────────────────────────────────────────

describe('kill switch ASHBY_ROUTING_LANES', () => {
  it.each([
    [undefined, true], ['', true], ['on', true], ['true', true], ['ON', true],
    ['off', false], ['false', false], [' Off ', false],
  ])('%s -> %s', (v, want) => {
    expect(ashbyRoutingLanesEnabled(v === undefined ? {} : { ASHBY_ROUTING_LANES: v })).toBe(want);
  });
});

describe('parseColdLaneRows', () => {
  it('maps a row and drops malformed ones', () => {
    const rows = parseColdLaneRows([
      { mapping_id: MAPPING, external_job_id: JOB, stage_ids: [NEW_LEAD, NEW_LEAD, 'bad id'], fence_at: COLD_ON, open: true,
        test_candidate_ids: [CAND], config_version: 3, activation_epoch: '2', conflict_since: null },
      { mapping_id: MAPPING, external_job_id: JOB, stage_ids: [] },
      { external_job_id: JOB, stage_ids: [NEW_LEAD] },
      null,
      'x',
    ]);
    expect(rows).toEqual([{
      mappingId: MAPPING, externalJobId: JOB, stageIds: [NEW_LEAD], fenceAt: COLD_ON, open: true,
      testCandidateIds: [CAND], configVersion: 3, activationEpoch: 2, conflictSince: null,
    }]);
    expect(parseColdLaneRows(null)).toEqual([]);
  });

  it('two lanes for one job are ambiguous: the job has none', () => {
    const index = buildColdLaneIndex([lane(), lane({ mappingId: 'other' }), lane({ externalJobId: 'job_b' })]);
    expect(index.has(JOB)).toBe(false);
    expect(index.has('job_b')).toBe(true);
  });

  it('matchColdLane: stage must match; a test pass wins; else the lane must be open', () => {
    expect(matchColdLane(lane(), NEW_LEAD, 'anyone')).toEqual({ viaTest: false });
    expect(matchColdLane(lane(), CHRISTY, 'anyone')).toBeNull();
    expect(matchColdLane(lane({ open: false }), NEW_LEAD, 'anyone')).toBeNull();
    expect(matchColdLane(lane({ open: false, testCandidateIds: [CAND] }), NEW_LEAD, CAND)).toEqual({ viaTest: true });
    expect(matchColdLane(lane({ testCandidateIds: [CAND] }), NEW_LEAD, CAND)).toEqual({ viaTest: true });
    expect(matchColdLane(null, NEW_LEAD, CAND)).toBeNull();
    expect(matchColdLane(lane(), undefined, CAND)).toBeNull();
  });

  it('control row: go-live is the earlier first-on time; none = no conflict check', () => {
    expect(parseRoutingControl({ new_lead_stage_ids: [NEW_LEAD], cold_first_on_at: '2026-12-12T00:00:00Z', warm_first_on_at: '2026-12-11T00:00:00Z' }))
      .toEqual({ newLeadStageIds: [NEW_LEAD], goLiveAt: '2026-12-11T00:00:00Z' });
    expect(parseRoutingControl({ new_lead_stage_ids: [], cold_first_on_at: null, warm_first_on_at: null }))
      .toEqual({ newLeadStageIds: [], goLiveAt: null });
    expect(parseRoutingControl(null)).toBeNull();
    expect(leastInstant(null, null)).toBeNull();
  });

  it('phone_routing_state(): the RPC answer (stored ids united with the catalogue, go_live_at)', () => {
    expect(parseRoutingControl({ status: 'ok', new_lead_stage_ids: [NEW_LEAD], go_live_at: '2026-12-11T00:00:00Z' }))
      .toEqual({ newLeadStageIds: [NEW_LEAD], goLiveAt: '2026-12-11T00:00:00Z' });
    expect(parseRoutingControl({ status: 'ok', new_lead_stage_ids: [], go_live_at: null }))
      .toEqual({ newLeadStageIds: [], goLiveAt: null });
    expect(parseRoutingControl({ status: 'missing' })).toBeNull();
  });
});

// ── History rules ───────────────────────────────────────────────────────────

describe('laneAdmissionFromHistory', () => {
  const open = (stageId: string, entered: string): HistoryRow => ({ stageId, enteredMs: ms(entered), leftMs: null });
  const closed = (stageId: string, entered: string, left: string): HistoryRow => ({ stageId, enteredMs: ms(entered), leftMs: ms(left) });

  it('admits only a New Lead interval opened at or after the fence', () => {
    expect(laneAdmissionFromHistory([open(NEW_LEAD, '2026-12-11T00:00:00Z')], NEW_LEAD, COLD_ON)).toBe('admit');
    expect(laneAdmissionFromHistory([open(NEW_LEAD, COLD_ON)], NEW_LEAD, COLD_ON)).toBe('admit');
    expect(laneAdmissionFromHistory([open(NEW_LEAD, '2026-12-09T00:00:00Z')], NEW_LEAD, COLD_ON)).toBe('not_after_activation');
  });

  it('a test pass (null fence) skips the time check but keeps the one-open-interval rule', () => {
    expect(laneAdmissionFromHistory([open(NEW_LEAD, '2020-01-01T00:00:00Z')], NEW_LEAD, null)).toBe('admit');
    expect(() => laneAdmissionFromHistory([open(NEW_LEAD, '2020-01-01T00:00:00Z'), open(OTHER, '2020-01-01T00:00:00Z')], NEW_LEAD, null))
      .toThrow('ashby_history_ambiguous');
    expect(() => laneAdmissionFromHistory([closed(NEW_LEAD, '2026-12-11T00:00:00Z', '2026-12-12T00:00:00Z')], NEW_LEAD, null))
      .toThrow('ashby_history_ambiguous');
  });
});

describe('stageConflictFromHistory (challenge M7)', () => {
  const at = (stageId: string, entered: string): HistoryRow => ({ stageId, enteredMs: ms(entered), leftMs: null });
  const base = { helloChristyStageId: CHRISTY, newLeadStageIds: [NEW_LEAD], goLiveAt: COLD_ON };

  it('both stages, the later entry after go-live: conflict (either direction, stages between)', () => {
    expect(stageConflictFromHistory([at(NEW_LEAD, '2026-12-11T00:00:00Z'), at(OTHER, '2026-12-11T01:00:00Z'), at(CHRISTY, '2026-12-11T02:00:00Z')], base)).toBe(true);
    expect(stageConflictFromHistory([at(CHRISTY, '2026-12-11T00:00:00Z'), at(NEW_LEAD, '2026-12-11T02:00:00Z')], base)).toBe(true);
  });

  it('in New Lead since BEFORE go-live, moved to Hello Christy after it: conflict', () => {
    expect(stageConflictFromHistory([at(NEW_LEAD, '2026-11-01T00:00:00Z'), at(CHRISTY, '2026-12-11T00:00:00Z')], base)).toBe(true);
  });

  it('both entries before go-live: no conflict (historic paths are called normally)', () => {
    expect(stageConflictFromHistory([at(NEW_LEAD, '2026-11-01T00:00:00Z'), at(CHRISTY, '2026-11-02T00:00:00Z')], base)).toBe(false);
  });

  it('only one of the two stages: no conflict', () => {
    expect(stageConflictFromHistory([at(CHRISTY, '2026-12-11T00:00:00Z'), at(OTHER, '2026-12-12T00:00:00Z')], base)).toBe(false);
    expect(stageConflictFromHistory([at(NEW_LEAD, '2026-12-11T00:00:00Z')], base)).toBe(false);
  });

  it('no go-live (switches never on): no check at all', () => {
    expect(stageConflictFromHistory([at(NEW_LEAD, '2026-12-11T00:00:00Z'), at(CHRISTY, '2026-12-12T00:00:00Z')], { ...base, goLiveAt: null })).toBe(false);
    expect(stageConflictFromHistory([at(NEW_LEAD, '2026-12-11T00:00:00Z'), at(CHRISTY, '2026-12-12T00:00:00Z')], { ...base, newLeadStageIds: [] })).toBe(false);
  });
});

describe('readStageHistory', () => {
  const NOW = ms('2026-12-16T00:00:00Z');
  function lister(pages: Array<{ results: unknown; more: boolean; next?: string }>) {
    let i = 0;
    return {
      applicationListHistory: vi.fn(async () => {
        const p = pages[Math.min(i, pages.length - 1)];
        i += 1;
        return { results: p.results, moreDataAvailable: p.more, nextCursor: p.next } as never;
      }),
    };
  }

  it('reads every page; an absent leftStageAt is open', async () => {
    const c = lister([
      { results: [{ stageId: CHRISTY, enteredStageAt: '2026-12-01T00:00:00Z', leftStageAt: '2026-12-02T00:00:00Z' }], more: true, next: 'c1' },
      { results: [{ stageId: NEW_LEAD, enteredStageAt: '2026-12-02T00:00:00Z' }], more: false },
    ]);
    const rows = await readStageHistory(c, { applicationId: 'a', nowMs: () => NOW, deadlineAt: NOW + 1000 });
    expect(rows).toEqual([
      { stageId: CHRISTY, enteredMs: ms('2026-12-01T00:00:00Z'), leftMs: ms('2026-12-02T00:00:00Z') },
      { stageId: NEW_LEAD, enteredMs: ms('2026-12-02T00:00:00Z'), leftMs: null },
    ]);
  });

  it('a repeated cursor and a future entry throw (the caller retries)', async () => {
    await expect(readStageHistory(lister([{ results: [], more: true, next: 'c1' }]), { applicationId: 'a', nowMs: () => NOW, deadlineAt: NOW + 1000 }))
      .rejects.toThrow('ashby_history_cursor_invalid');
    await expect(readStageHistory(lister([{ results: [{ stageId: NEW_LEAD, enteredStageAt: '2027-01-01T00:00:00Z' }], more: false }]),
      { applicationId: 'a', nowMs: () => NOW, deadlineAt: NOW + 1000 })).rejects.toThrow('ashby_history_entry_time_invalid');
  });
});

// ── Shell role and the lane source ──────────────────────────────────────────

describe('resolveShellRole (challenge M6)', () => {
  const MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const COLD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  function store(over: Partial<LinkRoutingStore>): LinkRoutingStore {
    return {
      read: async () => ({ callLane: null, routingBlock: null }),
      block: async () => 'ok',
      roleForLink: async () => COLD,
      ...over,
    };
  }
  it('the routing answer wins', async () => {
    expect(await resolveShellRole(store({}), 'l', MAIN)).toBe(COLD);
  });
  it('RPC error on a Hello Christy link (or a database before 0208): the mapping role, as today', async () => {
    expect(await resolveShellRole(store({ roleForLink: async () => { throw new Error('x'); }, read: async () => null }), 'l', MAIN)).toBe(MAIN);
    expect(await resolveShellRole(store({ roleForLink: async () => { throw new Error('x'); } }), 'l', MAIN)).toBe(MAIN);
  });
  it('RPC error or no answer on a COLD link: throws, so the import job retries', async () => {
    const cold = { read: async () => ({ callLane: 'cold' as const, routingBlock: null }) };
    await expect(resolveShellRole(store({ ...cold, roleForLink: async () => { throw new Error('x'); } }), 'l', MAIN)).rejects.toThrow('ashby_routing_role_unavailable');
    await expect(resolveShellRole(store({ ...cold, roleForLink: async () => null }), 'l', MAIN)).rejects.toThrow('ashby_routing_role_unavailable');
  });
});

describe('resolveShellRole when the lane cannot be read (review, 0208)', () => {
  const MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const failing = (over: Partial<LinkRoutingStore>): LinkRoutingStore => ({
    read: async () => null,
    block: async () => 'ok',
    roleForLink: async () => { throw new Error('x'); },
    ...over,
  });
  it('RPC AND link read fail (transient): throws, so the job retries; never the main role', async () => {
    await expect(resolveShellRole(failing({ readStrict: async () => { throw new Error('boom'); } }), 'l', MAIN))
      .rejects.toThrow('ashby_routing_role_unavailable');
  });
  it('a database before 0208 (no routing columns): the main role, as today', async () => {
    expect(await resolveShellRole(failing({ readStrict: async () => null }), 'l', MAIN)).toBe(MAIN);
  });
  it('the real store: a missing column is "before 0208", any other error throws', async () => {
    const client = (error: unknown) => ({
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error }) }) }) }),
    });
    expect(await createLinkRoutingStore(client({ code: '42703' }) as never).readStrict!('l')).toBeNull();
    await expect(createLinkRoutingStore(client({ code: '57014' }) as never).readStrict!('l')).rejects.toThrow('ashby_routing_link_unreadable');
    const cold = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { call_lane: 'cold', routing_block: null }, error: null }) }) }) }) };
    expect(await createLinkRoutingStore(cold as never).readStrict!('l')).toEqual({ callLane: 'cold', routingBlock: null });
  });
});

describe('createRoutingControlReader (phone_routing_state)', () => {
  it('reads the RPC, not the table', async () => {
    const client = { rpc: vi.fn(async () => ({ data: { status: 'ok', new_lead_stage_ids: [NEW_LEAD], go_live_at: null }, error: null })) };
    const read = createRoutingControlReader(client as never, { enabled: true, nowMs: () => 0 });
    expect(await read()).toEqual({ newLeadStageIds: [NEW_LEAD], goLiveAt: null });
    expect(client.rpc).toHaveBeenCalledWith('phone_routing_state');
  });
  it('RPC missing: null (no conflict check), ONE warning per window', async () => {
    const warn = vi.fn();
    let now = 0;
    const client = { rpc: vi.fn(async () => ({ data: null, error: { code: 'PGRST202' } })) };
    const read = createRoutingControlReader(client as never, { enabled: true, logger: { warn }, nowMs: () => now, cacheMs: 0 });
    expect(await read()).toBeNull();
    now += 1;
    expect(await read()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('unknown_event', { error_category: 'ashby_routing_state_unavailable', error_type: 'rpc_error' });
  });
});

describe('createColdLaneSource', () => {
  it('RPC missing: no lane, ONE warning per window, never a throw', async () => {
    const warn = vi.fn();
    let now = 0;
    const client = { rpc: vi.fn(async () => ({ data: null, error: { code: 'PGRST202' } })) };
    const source = createColdLaneSource(client as never, { enabled: true, logger: { warn }, nowMs: () => now, cacheMs: 0 });
    expect(await source.list()).toBeNull();
    now += 1;
    expect(await source.forJob(JOB)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('unknown_event', { error_category: 'ashby_routing_lanes_unavailable', error_type: 'rpc_error' });
  });
  it('switched off: no read at all', async () => {
    const client = { rpc: vi.fn() };
    const source = createColdLaneSource(client as never, { enabled: false });
    expect(await source.list()).toBeNull();
    expect(client.rpc).not.toHaveBeenCalled();
  });
  it('caches one read for its window', async () => {
    const client = { rpc: vi.fn(async () => ({ data: [{ mapping_id: MAPPING, external_job_id: JOB, stage_ids: [NEW_LEAD], open: true, fence_at: COLD_ON }], error: null })) };
    const source = createColdLaneSource(client as never, { enabled: true, nowMs: () => 0 });
    expect((await source.forJob(JOB))?.stageIds).toEqual([NEW_LEAD]);
    await source.list();
    expect(client.rpc).toHaveBeenCalledTimes(1);
    expect(client.rpc).toHaveBeenCalledWith('ashby_cold_lanes');
  });
});

// ── Signal worker ───────────────────────────────────────────────────────────

function appInfo(stageId: string, candidateId = 'cand_any') {
  return { results: { application: { id: 'app_1', job: { id: JOB }, currentInterviewStage: { id: stageId }, candidate: { id: candidateId } } } };
}

function signalDeps(stageId: string, over: Partial<SignalWorkerDeps> = {}, candidateId?: string) {
  const onImportEligible = vi.fn(async () => undefined);
  const admitColdByHistory = vi.fn(async () => 'admit' as const);
  const deps: SignalWorkerDeps = {
    client: { applicationInfo: vi.fn(async () => appInfo(stageId, candidateId)) as never },
    mappings: { resolveByJobId: async () => ({ status: 'enabled', aiScreeningStageId: CHRISTY, activationAt: ACT }) },
    enforceActivationFence: true,
    history: { applicationListHistory: vi.fn() as never },
    isSnapshotApplicationAuthorized: async () => true,
    onImportEligible,
    admitColdByHistory,
    ...over,
  };
  return { deps, onImportEligible, admitColdByHistory };
}

const SIGNAL = { provider: 'ashby' as const, webhookActionId: 'stage:app_1:x', action: CANDIDATE_STAGE_CHANGE_ACTION, externalApplicationId: 'app_1' };

describe('signal worker: the cold lane is added, never subtracted', () => {
  it('New Lead + open lane + fence passed: import_eligible, fenced by the cold switch time', async () => {
    const { deps, onImportEligible, admitColdByHistory } = signalDeps(NEW_LEAD, { coldLane: async () => lane() });
    const r = await processAshbySignal(SIGNAL, deps);
    expect(r.decision).toBe('import_eligible');
    expect(admitColdByHistory).toHaveBeenCalledWith({ applicationId: 'app_1', stageId: NEW_LEAD, fenceAt: COLD_ON, deadlineAt: undefined });
    expect(onImportEligible).toHaveBeenCalledWith({ applicationId: 'app_1', jobId: JOB, stageId: NEW_LEAD });
  });

  it('closed lane: stage_not_ai (conditional, no history read)', async () => {
    const { deps, onImportEligible, admitColdByHistory } = signalDeps(NEW_LEAD, { coldLane: async () => lane({ open: false }) });
    expect((await processAshbySignal(SIGNAL, deps)).decision).toBe('stage_not_ai');
    expect(admitColdByHistory).not.toHaveBeenCalled();
    expect(onImportEligible).not.toHaveBeenCalled();
  });

  it('test pass for this candidate: admitted with NO fence even while the lane is closed', async () => {
    const { deps, admitColdByHistory } = signalDeps(NEW_LEAD, { coldLane: async () => lane({ open: false, testCandidateIds: [CAND] }) }, CAND);
    expect((await processAshbySignal(SIGNAL, deps)).decision).toBe('import_eligible');
    expect(admitColdByHistory).toHaveBeenCalledWith(expect.objectContaining({ fenceAt: null }));
  });

  it('added to New Lead before cold went on: not admitted', async () => {
    const { deps, onImportEligible } = signalDeps(NEW_LEAD, {
      coldLane: async () => lane(),
      admitColdByHistory: vi.fn(async () => 'not_after_activation' as const),
    });
    expect((await processAshbySignal(SIGNAL, deps)).decision).toBe('stage_not_ai');
    expect(onImportEligible).not.toHaveBeenCalled();
  });

  it('a lane that throws is no lane', async () => {
    const { deps } = signalDeps(NEW_LEAD, { coldLane: async () => { throw new Error('x'); } });
    expect((await processAshbySignal(SIGNAL, deps)).decision).toBe('stage_not_ai');
  });

  it('PARITY: Hello Christy with and without the seam answers the same', async () => {
    for (const stageId of [CHRISTY, NEW_LEAD, OTHER]) {
      const a = signalDeps(stageId, { coldLane: undefined, admitColdByHistory: undefined });
      const b = signalDeps(stageId, { coldLane: async () => null });
      expect(await processAshbySignal(SIGNAL, b.deps)).toEqual(await processAshbySignal(SIGNAL, a.deps));
    }
    const c = signalDeps(CHRISTY, { coldLane: async () => lane() });
    expect((await processAshbySignal(SIGNAL, c.deps)).decision).toBe('import_eligible');
    expect(c.admitColdByHistory).not.toHaveBeenCalled();
  });

  it('a paused mapping is mapping_inactive even with a lane', async () => {
    const { deps } = signalDeps(NEW_LEAD, {
      coldLane: async () => lane(),
      mappings: { resolveByJobId: async () => ({ status: 'paused', aiScreeningStageId: CHRISTY }) },
    });
    expect((await processAshbySignal(SIGNAL, deps)).decision).toBe('mapping_inactive');
  });
});

describe('stage pre-filter keeps New Lead stages', () => {
  it('a cold lane stage is of interest; anything else asks the legacy filter; a failing read adds nothing', async () => {
    const legacy = vi.fn(async (s: string) => s === CHRISTY);
    const routing = { coldLanes: { list: async () => [lane()], forJob: async () => lane() }, control: async () => null, links: {} as never };
    const f = withColdStages(legacy, routing);
    expect(await f(NEW_LEAD)).toBe(true);
    expect(await f(CHRISTY)).toBe(true);
    expect(await f(OTHER)).toBe(false);
    const broken = withColdStages(legacy, { ...routing, coldLanes: { list: async () => { throw new Error('x'); }, forJob: async () => null } });
    expect(await broken(OTHER)).toBe(false);
    expect(withColdStages(legacy, undefined)).toBe(legacy);
  });
});

// ── Reconciliation ──────────────────────────────────────────────────────────

class Receipts implements ReceiptStore {
  ids: string[] = [];
  async record(input: { webhookActionId: string }): Promise<ReceiptOutcome> {
    this.ids.push(input.webhookActionId);
    return { status: 'inserted', id: input.webhookActionId, enqueued: true, workPending: true };
  }
}
class Checkpoints implements CheckpointStore {
  async get(): Promise<SyncCheckpoint | null> { return null; }
  async advance(): Promise<void> {}
  async requireFullResync(): Promise<void> {}
}
function listRow(id: string, stageId: string, candidateId?: string): OpaqueRecord {
  return { application: { id, job: { id: JOB }, currentInterviewStage: { id: stageId }, ...(candidateId ? { candidate: { id: candidateId } } : {}) } };
}
function lister(rows: OpaqueRecord[]): ApplicationLister {
  return {
    async applicationList<T = OpaqueRecord[]>(): Promise<AshbyResult<T>> {
      return { results: rows as unknown as T, moreDataAvailable: false, syncToken: 'tok' };
    },
  };
}
const MAPPINGS = { listEnabled: async () => ({ rows: [{ externalJobId: JOB, aiScreeningStageId: CHRISTY, activationAt: ACT }], truncated: false }) };

describe('reconciliation: cold rows admitted through their own fence', () => {
  it('admitApplicationWithLanes equals admitApplication with no lane (parity table)', () => {
    const index = buildEnabledStageIndex([{ externalJobId: JOB, aiScreeningStageId: CHRISTY }]);
    const views = [
      {}, { applicationId: 'a' }, { applicationId: 'a', jobId: JOB }, { applicationId: 'a', jobId: JOB, currentStageId: CHRISTY },
      { applicationId: 'a', jobId: JOB, currentStageId: NEW_LEAD }, { applicationId: 'a', jobId: 'job_x', currentStageId: NEW_LEAD },
    ];
    for (const v of views) expect(admitApplicationWithLanes(v, index, new Map())).toEqual(admitApplication(v, index));
  });

  it('New Lead rows: admitted with the lane fence, Hello Christy rows keep the activation fence', async () => {
    const receipts = new Receipts();
    const admitByHistory = vi.fn(async () => 'admit' as const);
    const admitColdByHistory = vi.fn(async () => 'admit' as const);
    const res = await runReconciliation({
      client: lister([listRow('app_c', CHRISTY), listRow('app_n', NEW_LEAD), listRow('app_o', OTHER)]),
      checkpoints: new Checkpoints(), receipts, mappings: MAPPINGS,
      admitByHistory, admitColdByHistory,
      coldLanes: { list: async () => [lane()] },
    });
    expect(res.admitted).toBe(2);
    expect(receipts.ids.sort()).toEqual([stageDedupId('app_c', CHRISTY), stageDedupId('app_n', NEW_LEAD)].sort());
    expect(admitByHistory).toHaveBeenCalledTimes(1);
    expect(admitByHistory).toHaveBeenCalledWith(expect.objectContaining({ applicationId: 'app_c', activationAt: ACT }));
    expect(admitColdByHistory).toHaveBeenCalledWith(expect.objectContaining({ applicationId: 'app_n', stageId: NEW_LEAD, fenceAt: COLD_ON }));
  });

  it('a lead added before cold went on is not admitted (pre-activation)', async () => {
    const receipts = new Receipts();
    const res = await runReconciliation({
      client: lister([listRow('app_n', NEW_LEAD)]),
      checkpoints: new Checkpoints(), receipts, mappings: MAPPINGS,
      admitByHistory: async () => 'admit', admitColdByHistory: async () => 'not_after_activation',
      coldLanes: { list: async () => [lane()] },
    });
    expect(res.admitted).toBe(0);
    expect(res.skipped.preActivation).toBe(1);
    expect(receipts.ids).toEqual([]);
  });

  it('a test-only lane admits only its candidate (when the list row names it), with no fence', async () => {
    const receipts = new Receipts();
    const admitColdByHistory = vi.fn(async () => 'admit' as const);
    await runReconciliation({
      client: lister([listRow('app_t', NEW_LEAD, CAND), listRow('app_x', NEW_LEAD, 'someone_else')]),
      checkpoints: new Checkpoints(), receipts, mappings: MAPPINGS,
      admitByHistory: async () => 'admit', admitColdByHistory,
      coldLanes: { list: async () => [lane({ open: false, testCandidateIds: [CAND], fenceAt: null })] },
    });
    expect(receipts.ids).toEqual([stageDedupId('app_t', NEW_LEAD)]);
    expect(admitColdByHistory).toHaveBeenCalledWith(expect.objectContaining({ fenceAt: null }));
  });

  it('PARITY: no seam, a null read, and a throwing read all give today\'s pass', async () => {
    const rows = [listRow('app_c', CHRISTY), listRow('app_n', NEW_LEAD)];
    const run = async (extra: object) => {
      const receipts = new Receipts();
      const r = await runReconciliation({
        client: lister(rows), checkpoints: new Checkpoints(), receipts, mappings: MAPPINGS,
        admitByHistory: async () => 'admit', ...extra,
      });
      return { admitted: r.admitted, skipped: r.skipped, ids: receipts.ids };
    };
    const today = await run({});
    expect(await run({ coldLanes: { list: async () => null }, admitColdByHistory: async () => 'admit' })).toEqual(today);
    expect(await run({ coldLanes: { list: async () => { throw new Error('x'); } }, admitColdByHistory: async () => 'admit' })).toEqual(today);
    // A lane without its history seam admits nothing either.
    expect(await run({ coldLanes: { list: async () => [lane()] } })).toEqual(today);
    expect(today.ids).toEqual([stageDedupId('app_c', CHRISTY)]);
  });
});

// ── Import ──────────────────────────────────────────────────────────────────

function importStores(existing: Awaited<ReturnType<WorkflowStores['findLinkByApplicationId']>> = null) {
  const createLink = vi.fn(async (_input: Record<string, unknown>) => ({ id: 'link_new' }));
  const stores = {
    findLinkByApplicationId: vi.fn(async () => existing),
    createLink,
    advanceIngestion: vi.fn(async () => ({ status: 'ok' })),
    enqueueOperation: vi.fn(async () => ({ status: 'inserted' })),
  } as unknown as WorkflowStores;
  return { stores, createLink };
}

function routing(over: Partial<ImportRouting> = {}): ImportRouting & { blockLink: ReturnType<typeof vi.fn> } {
  return {
    coldLane: async () => lane(),
    control: async () => ({ newLeadStageIds: [NEW_LEAD], goLiveAt: COLD_ON }),
    admitCold: vi.fn(async () => 'admit' as const),
    detectConflict: vi.fn(async () => false),
    readLinkRouting: async () => ({ callLane: null, routingBlock: null }),
    blockLink: vi.fn(async () => 'ok'),
    ...over,
  } as never;
}

function importDeps(stageId: string, stores: WorkflowStores, extra: Partial<ImportDeps> = {}, candidateId = 'cand_any'): ImportDeps {
  return {
    gates: { enabled: true, email: { providerApproved: false, domainVerified: false } },
    client: { applicationInfo: async () => appInfo(stageId, candidateId) } as never,
    stores,
    resolveMapping: async () => ({ id: MAPPING, status: 'enabled', aiScreeningStageId: CHRISTY, deliveryMode: 'manual', screeningMode: 'phone_primary' }),
    admitIntake: async () => true,
    ...extra,
  };
}

describe('runImport: routing writes only when set', () => {
  it('Hello Christy import with NO routing: createLink gets neither key (works before 0208)', async () => {
    const { stores, createLink } = importStores();
    const r = await runImport('app_1', importDeps(CHRISTY, stores));
    expect(r.status).toBe('imported');
    expect(r).not.toHaveProperty('routingBlocked');
    const input = createLink.mock.calls[0][0] as Record<string, unknown>;
    expect('callLane' in input).toBe(false);
    expect('routingBlock' in input).toBe(false);
  });

  it('Hello Christy import with routing and no conflict: still neither key, no history read before go-live', async () => {
    const { stores, createLink } = importStores();
    const rt = routing({ control: async () => ({ newLeadStageIds: [NEW_LEAD], goLiveAt: null }) });
    await runImport('app_1', importDeps(CHRISTY, stores, { routing: rt }));
    const input = createLink.mock.calls[0][0] as Record<string, unknown>;
    expect('callLane' in input).toBe(false);
    expect('routingBlock' in input).toBe(false);
    expect(rt.detectConflict).not.toHaveBeenCalled();
  });

  it('New Lead + open lane: a COLD link, fenced by the cold time', async () => {
    const { stores, createLink } = importStores();
    const rt = routing();
    const r = await runImport('app_1', importDeps(NEW_LEAD, stores, { routing: rt }));
    expect(r.status).toBe('imported');
    expect(createLink).toHaveBeenCalledWith(expect.objectContaining({ callLane: 'cold', externalStageId: NEW_LEAD, jobMappingId: MAPPING }));
    expect(rt.admitCold).toHaveBeenCalledWith({ applicationId: 'app_1', stageId: NEW_LEAD, fenceAt: COLD_ON });
  });

  it('New Lead without routing, or with a closed lane: skipped as today (stage_not_ai)', async () => {
    const a = importStores();
    expect(await runImport('app_1', importDeps(NEW_LEAD, a.stores))).toEqual({ status: 'skipped', reason: 'stage_not_ai' });
    const b = importStores();
    expect(await runImport('app_1', importDeps(NEW_LEAD, b.stores, { routing: routing({ coldLane: async () => lane({ open: false }) }) })))
      .toEqual({ status: 'skipped', reason: 'stage_not_ai' });
    expect(b.createLink).not.toHaveBeenCalled();
  });

  it('a lead added before cold went on is not imported', async () => {
    const { stores, createLink } = importStores();
    const r = await runImport('app_1', importDeps(NEW_LEAD, stores, { routing: routing({ admitCold: async () => 'not_after_activation' }) }));
    expect(r).toEqual({ status: 'skipped', reason: 'mapping_inactive' });
    expect(createLink).not.toHaveBeenCalled();
  });

  it('a conflict found on a Hello Christy import creates the link already blocked', async () => {
    const { stores, createLink } = importStores();
    const rt = routing({ detectConflict: vi.fn(async () => true) });
    const r = await runImport('app_1', importDeps(CHRISTY, stores, { routing: rt }));
    expect(r).toMatchObject({ status: 'imported', routingBlocked: true });
    expect(createLink).toHaveBeenCalledWith(expect.objectContaining({ routingBlock: 'stage_conflict' }));
    expect((createLink.mock.calls[0][0] as Record<string, unknown>).callLane).toBeUndefined();
    expect(rt.detectConflict).toHaveBeenCalledWith({ applicationId: 'app_1', helloChristyStageId: CHRISTY, newLeadStageIds: [NEW_LEAD], goLiveAt: COLD_ON });
  });

  it('re-import of an existing link with a conflict: block_ashby_link_routing, once', async () => {
    const existing = { id: 'link_old', externalApplicationId: 'app_1' };
    const a = importStores(existing);
    const rt = routing({ detectConflict: vi.fn(async () => true) });
    const r = await runImport('app_1', importDeps(NEW_LEAD, a.stores, { routing: rt }));
    expect(r.status).toBe('imported');
    expect(rt.blockLink).toHaveBeenCalledWith('link_old');
    const b = importStores(existing);
    const rt2 = routing({ detectConflict: vi.fn(async () => true), readLinkRouting: async () => ({ callLane: null, routingBlock: 'stage_conflict' }) });
    await runImport('app_1', importDeps(CHRISTY, b.stores, { routing: rt2 }));
    expect(rt2.blockLink).not.toHaveBeenCalled();
  });

  it('an existing link in the other lane with no conflict keeps its lane and is not re-imported', async () => {
    const { stores } = importStores({ id: 'link_old', externalApplicationId: 'app_1' });
    const r = await runImport('app_1', importDeps(NEW_LEAD, stores, { routing: routing({ control: async () => ({ newLeadStageIds: [NEW_LEAD], goLiveAt: null }) }) }));
    expect(r).toEqual({ status: 'skipped', reason: 'lane_mismatch' });
  });

  it('a test pass imports the test candidate from New Lead with no fence', async () => {
    const { stores, createLink } = importStores();
    const rt = routing({ coldLane: async () => lane({ open: false, testCandidateIds: [CAND] }) });
    await runImport('app_1', importDeps(NEW_LEAD, stores, { routing: rt }, CAND));
    expect(rt.admitCold).toHaveBeenCalledWith(expect.objectContaining({ fenceAt: null }));
    expect(createLink).toHaveBeenCalledWith(expect.objectContaining({ callLane: 'cold' }));
  });
});

describe('profile job lane rule', () => {
  const base = { linkLane: null as 'cold' | null, blocked: false, currentStageId: NEW_LEAD as string | null, newLeadStageIds: [NEW_LEAD], routingKnown: true };
  it.each([
    [{ ...base, routingKnown: false }, null],
    [{ ...base }, null],
    [{ ...base, blocked: true, currentStageId: OTHER }, true],
    [{ ...base, linkLane: 'cold' as const }, true],
    [{ ...base, linkLane: 'cold' as const, currentStageId: CHRISTY }, false],
    [{ ...base, linkLane: 'cold' as const, currentStageId: null }, false],
  ])('%j -> %s', (input, want) => {
    expect(profileLaneAllows(input)).toBe(want);
  });
});
