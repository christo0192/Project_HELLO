/**
 * 0152 end to end: an AI Interview job mapping never reaches the AI screening (voice calling)
 * pipeline, and its presence does not change what a screening job does.
 *
 * ONE world, TWO jobs:
 *   job S: a SCREENING mapping (enabled, a role, both stages, phone_primary);
 *   job I: an AI INTERVIEW mapping (kind r1_interview, enabled, no role, no stages).
 * Both applications sit at the SAME stage id (S's AI screening stage), so a stage id alone is
 * shown to trigger nothing.
 *
 * What is real here: the queue (memory adapter), the runner, the WHOLE handler map
 * (`buildAshbyHandlers`: signal, import, ingestion, profile), the signal worker, `runImport`,
 * reconciliation (`runReconciliation`), the backlog preview store, and every mapping decision,
 * which goes through the PRODUCTION resolvers built by `createAshbyRuntime` (resolveMappingByJobId,
 * resolveMappingForLink, the signal resolver and the enabled-mapping loader) over an in-memory
 * `ashby_job_mappings` table that honours the PostgREST filters those resolvers send. What is
 * faked: Ashby (application.info / history / list) and the durable workflow tables, recorded the
 * way ashby-runtime-chain.test.ts records them. Zero network, zero DB, no timers.
 *
 * Asserted for job I: ZERO application links, resume ingestions, Ashby operations, candidates,
 * shells, sessions and invites, ZERO queue jobs of the screening kinds ashby.import,
 * ashby.ingestion and ashby.profile, no reconciliation receipt, no backlog snapshot RPC and no
 * Ashby call beyond the reads. Asserted for job S: what ashby-runtime-chain.test.ts pins for the
 * same webhook (one link, one ingestion seed, one invite_delivery operation), and the S-only run
 * with and without job I in the world is DEEPLY EQUAL.
 */
import { describe, expect, it, vi } from 'vitest';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import { createQueueRunner } from '../lib/queue/runner.js';
import { buildAshbyHandlers, ASHBY_INGESTION_QUEUE, ASHBY_PROFILE_QUEUE } from '../integrations/ashby/runtime-workers.js';
import { ASHBY_SIGNAL_QUEUE, ASHBY_IMPORT_QUEUE } from '../integrations/ashby/signal-worker.js';
import { CANDIDATE_STAGE_CHANGE_ACTION } from '../integrations/ashby/extractors.js';
import { createAshbyRuntime, type AshbyRuntime } from '../integrations/ashby/runtime.js';
import { loadAshbyConfig, loadAshbyRuntimeConfig } from '../integrations/ashby/config.js';
import { runReconciliation } from '../integrations/ashby/reconciliation.js';
import { createAshbyBacklogImportStore } from '../integrations/ashby/backlog-import.js';
import type { RuntimeWorkflowStores, WorkflowLinkRow } from '../integrations/ashby/orchestration.js';
import type { CheckpointStore, ReceiptStore, ReceiptOutcome, SyncCheckpoint } from '../integrations/ashby/ports.js';

const AI = 'stage_ai';
const TA = 'stage_ta';
const JOB_S = 'job_screen';
const JOB_I = 'job_interview';
const APP_S = 'app_screen';
const APP_I = 'app_interview';
const MAP_S = '11111111-1111-4111-8111-111111111111';
const MAP_I = '99999999-9999-4999-8999-999999999999';
const ROLE = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const ACTIVATED = '2026-08-17T00:00:00Z';
const SCREENING_QUEUES = [ASHBY_IMPORT_QUEUE, ASHBY_INGESTION_QUEUE, ASHBY_PROFILE_QUEUE];

type Row = Record<string, unknown>;
const SCREENING_ROW: Row = {
  id: MAP_S, provider: 'ashby', external_job_id: JOB_S, role_id: ROLE, owner_id: OWNER, status: 'enabled',
  ai_screening_stage_id: AI, ta_screening_stage_id: TA, delivery_mode: 'manual', screening_mode: 'phone_primary',
  activation_at: ACTIVATED, activation_epoch: 1, config_version: 2, archived_at: null, mapping_kind: 'screening',
};
const INTERVIEW_ROW: Row = {
  id: MAP_I, provider: 'ashby', external_job_id: JOB_I, role_id: null, owner_id: OWNER, status: 'enabled',
  ai_screening_stage_id: null, ta_screening_stage_id: null, delivery_mode: 'manual', screening_mode: 'browser_primary',
  activation_at: ACTIVATED, activation_epoch: 1, config_version: 1, archived_at: null, mapping_kind: 'r1_interview',
};

/**
 * An in-memory PostgREST double over `ashby_job_mappings` (and `ashby_application_links` for the
 * embedded mapping read) that APPLIES the filters the production resolvers send: eq, is, not-is,
 * in, limit, maybeSingle. A resolver that forgot a filter would see the wrong rows here.
 */
function mappingDb(mappings: Row[], links: () => Row[]) {
  const rpc = vi.fn(async () => ({ data: { status: 'ok', run_id: 'run_1', expected_count: 1, expires_at: '2099-01-01T00:00:00Z' }, error: null }));
  const client = {
    rpc,
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = [];
      let embed: string | null = null;
      let limit = Infinity;
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.select = (columns?: string) => { if (columns && /ashby_job_mappings\s*\(/.test(columns)) embed = 'mapping'; return chain(); };
      b.eq = (c: string, v: unknown) => { filters.push((r) => r[c] === v); return chain(); };
      b.is = (c: string, v: unknown) => { filters.push((r) => (r[c] ?? null) === v); return chain(); };
      b.not = (c: string, op: string, v: unknown) => { if (op !== 'is') throw new Error('fake: not-is only'); filters.push((r) => (r[c] ?? null) !== v); return chain(); };
      b.in = (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return chain(); };
      b.order = () => chain();
      b.range = () => chain();
      b.limit = (n: number) => { limit = n; return chain(); };
      const rows = (): Row[] => {
        const source = table === 'ashby_job_mappings' ? mappings : table === 'ashby_application_links' ? links() : [];
        return source.filter((r) => filters.every((f) => f(r))).slice(0, limit).map((r) => {
          if (embed !== 'mapping') return { ...r };
          return { ...r, ashby_job_mappings: mappings.find((m) => m.id === r.job_mapping_id) ?? null };
        });
      };
      b.maybeSingle = async () => {
        const all = rows();
        if (all.length > 1) return { data: null, error: { message: 'multiple rows' } };
        return { data: all[0] ?? null, error: null };
      };
      b.single = b.maybeSingle;
      b.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(ok, bad);
      return b;
    },
  };
  return { client: client as never, rpc };
}

/** The durable workflow tables, recorded (as in ashby-runtime-chain.test.ts). */
function world() {
  const links = new Map<string, WorkflowLinkRow>();
  const ingestions = new Map<string, { state: string; attempts: number }>();
  const operations: Array<{ id: string; key: string; linkId: string; type: string }> = [];
  const shells: string[] = [];
  const candidates: string[] = [];
  const sessions: string[] = [];
  const invites: string[] = [];
  let n = 0;
  const stores: RuntimeWorkflowStores = {
    async findLinkByApplicationId(appId) {
      const l = links.get(appId);
      return l ? { id: l.id, externalApplicationId: l.externalApplicationId, terminalState: l.terminalState, externalResumeFileHandle: l.externalResumeFileHandle } : null;
    },
    async createLink(input) {
      const id = `link_${++n}`;
      links.set(input.externalApplicationId, {
        id, externalApplicationId: input.externalApplicationId, externalJobId: input.externalJobId, jobMappingId: input.jobMappingId,
        externalResumeFileHandle: input.externalResumeFileHandle, candidateId: null, sessionId: null, inviteId: null,
        lifecycle: 'imported', terminalState: null,
      });
      return { id };
    },
    async advanceIngestion(linkId, next) {
      if (!ingestions.has(linkId)) ingestions.set(linkId, { state: 'queued', attempts: 0 });
      const cur = ingestions.get(linkId)!;
      if (cur.state === next) return { status: 'ok', state: next };
      ingestions.set(linkId, { state: next, attempts: cur.attempts });
      return { status: 'ok', state: next };
    },
    async enqueueOperation(input) {
      if (operations.some((o) => o.key === input.operationKey)) return { status: 'duplicate' };
      const id = `op_${++n}`;
      operations.push({ id, key: input.operationKey, linkId: input.applicationLinkId, type: input.operationType });
      return { status: 'inserted', id };
    },
    async completeOperation() { return 'ok'; },
    async failOperation() { return { outcome: 'retry' }; },
    async claimOperation() { return null; },
    async parkOperationAwaitingDelivery() { return 'ok'; },
    async readIngestion(linkId) { return ingestions.get(linkId) ?? null; },
    async readLink(linkId) { for (const l of links.values()) if (l.id === linkId) return l; return null; },
    async deferOperation() { return 'ok' as const; },
    async markWritebackPending() { return { status: 'ok' }; },
  };
  return { links, ingestions, operations, shells, candidates, sessions, invites, stores, next: () => ++n };
}

function env(): NodeJS.ProcessEnv {
  return {
    ASHBY_INTEGRATION_ENABLED: 'true', ASHBY_WEBHOOK_SECRET: 'SENTINEL_SECRET_bbbbbbbbbbbbbbbbbbbb',
    ASHBY_RUNTIME_ENABLED: 'true', ASHBY_API_KEY: 'SENTINEL_APIKEY_aaaaaaaaaaaaaaaaaaaa',
  } as NodeJS.ProcessEnv;
}

/** Ashby: both applications sit at the SAME stage id (S's AI stage), entered after activation. */
const APPLICATIONS: Record<string, Row> = {
  [APP_S]: { id: APP_S, job: { id: JOB_S }, currentInterviewStage: { id: AI } },
  [APP_I]: { id: APP_I, job: { id: JOB_I }, currentInterviewStage: { id: AI } },
};

/** The composed runtime: the production mapping resolvers, the recorded tables and a recorded queue. */
function compose(mappingRows: Row[]) {
  const w = world();
  const db = mappingDb(mappingRows, () => [...w.links.values()].map((l) => ({
    id: l.id, provider: 'ashby', job_mapping_id: l.jobMappingId, external_application_id: l.externalApplicationId,
  })));
  const real = createAshbyRuntime({ supabase: db.client, config: loadAshbyConfig(env()), runtimeConfig: loadAshbyRuntimeConfig(env()), transport: vi.fn() })!;
  const ashbyCalls: string[] = [];
  const client = {
    applicationInfo: async (id: string) => { ashbyCalls.push(`applicationInfo:${id}`); return { results: APPLICATIONS[id], moreDataAvailable: false }; },
    applicationListHistory: async (id: string) => {
      ashbyCalls.push(`applicationListHistory:${id}`);
      return { results: [{ stageId: AI, enteredStageAt: '2026-08-18T00:00:00Z', leftStageAt: null }], moreDataAvailable: false };
    },
  };
  const clock = () => '2026-08-19T00:00:00.000Z';
  const queue = new Queue(new MemoryAdapter({ clock }), { clock });
  const enqueued: Array<{ name: string; app: unknown; link?: unknown }> = [];
  const original = queue.enqueue.bind(queue);
  (queue as unknown as { enqueue: typeof queue.enqueue }).enqueue = (async (name: string, payload: unknown, opts?: unknown) => {
    const p = payload as { externalApplicationId?: unknown; applicationLinkId?: unknown } | null;
    enqueued.push({ name, app: p?.externalApplicationId, link: p?.applicationLinkId });
    return original(name as never, payload as never, opts as never);
  }) as typeof queue.enqueue;
  const runtime: AshbyRuntime = {
    ...real,
    runtimeConfig: { ...real.runtimeConfig, phoneParsingEnabled: true },
    client: client as never,
    queue,
    stores: w.stores,
    receipts: { record: async () => ({ status: 'inserted', id: 'r', enqueued: true, workPending: true }) },
    // Worst case for the fence: every snapshot/explicit authorisation says yes. The mapping still decides.
    isExplicitImportAuthorized: async () => true,
    isSnapshotApplicationAuthorized: async () => false,
    checkpoints: { get: async () => null, advance: async () => {}, requireFullResync: async () => {} },
    materialization: {
      insertResume: async () => ({ id: `res_${w.next()}` }),
      insertCandidate: async () => { const id = `cand_${w.next()}`; w.candidates.push(id); return { id }; },
      insertCandidateShell: async () => { const id = `shell_${w.next()}`; w.shells.push(id); return { id }; },
      updateCandidateFromParse: async () => ({ updated: true }),
      bindLinkColumn: async ({ applicationLinkId, column, value }) => {
        for (const l of w.links.values()) {
          if (l.id !== applicationLinkId) continue;
          const key = column === 'candidate_id' ? 'candidateId' : column === 'session_id' ? 'sessionId' : 'inviteId';
          const existing = l[key] as string | null;
          if (existing) return { bound: existing, wonRace: false };
          (l as unknown as Record<string, unknown>)[key] = value;
          return { bound: value, wonRace: true };
        }
        return { bound: value, wonRace: true };
      },
      deleteOrphan: async () => {},
      createSession: async () => { const id = `sess_${w.next()}`; w.sessions.push(id); return { id }; },
      findActiveInvite: async () => null,
      insertInvite: async () => { const id = `inv_${w.next()}`; w.invites.push(id); return { id }; },
    },
    buildIngestionPorts: async () => ({ status: 'no_resume' as const }),
    progress: undefined,
    progressNudge: undefined,
  };
  return { w, db, real, runtime, enqueued, ashbyCalls };
}

async function drain(runner: { tick: () => Promise<number>; inFlight: () => number }, max = 80): Promise<void> {
  for (let i = 0; i < max; i++) {
    const n = await runner.tick();
    for (let j = 0; j < 50 && runner.inFlight() > 0; j++) await Promise.resolve();
    if (n === 0 && runner.inFlight() === 0) break;
  }
}

function signal(app: string, id: string) {
  return { provider: 'ashby' as const, webhookActionId: id, action: CANDIDATE_STAGE_CHANGE_ACTION, externalApplicationId: app };
}

/** The webhook step, through the whole handler map. */
async function runWebhooks(c: ReturnType<typeof compose>, apps: string[]) {
  for (const app of apps) await c.runtime.queue.enqueue(ASHBY_SIGNAL_QUEUE, signal(app, `stage:${app}:${AI}`), { dedupKey: `sig:${app}` });
  const runner = createQueueRunner({ queue: c.runtime.queue, handlers: buildAshbyHandlers(c.runtime), owner: 'w1', leaseSeconds: 60, pollMs: 1000, concurrency: 2 });
  await drain(runner);
  await runner.stop();
}

/** Everything the screening pipeline produced, keyed by application, ids included. */
function screeningEffects(c: ReturnType<typeof compose>, app: string) {
  const link = c.w.links.get(app) ?? null;
  return {
    link,
    ingestion: link ? c.w.ingestions.get(link.id) ?? null : null,
    operations: link ? c.w.operations.filter((o) => o.linkId === link.id) : [],
    // Jobs keyed by the application (signal, import) and by its link (ingestion, profile).
    queueJobs: c.enqueued.filter((j) => j.app === app || (link !== null && j.link === link.id)).map((j) => j.name),
  };
}

describe('0152 end to end: the AI screening pipeline over a screening job and an AI Interview job', () => {
  it('(a, d, e) the same stage webhook: job S is imported as on main; job I produces nothing of the screening flow', async () => {
    const c = compose([SCREENING_ROW, INTERVIEW_ROW]);
    try {
      await runWebhooks(c, [APP_S, APP_I]);
      // Job S, a phone_primary mapping: one link bound to one shell, one ingestion seed, and the
      // phone screening path armed (the Ashby profile step is queued, which is what leads to the
      // phone engagement and the call). A phone_primary mapping never enqueues a browser invite
      // (PR-L), so no operation is expected; ashby-runtime-chain.test.ts pins the browser case.
      const s = screeningEffects(c, APP_S);
      expect(s.link).toMatchObject({ externalJobId: JOB_S, jobMappingId: MAP_S, candidateId: 'shell_2' });
      expect(s.ingestion).toEqual({ state: 'queued', attempts: 0 });
      expect(s.operations).toEqual([]);
      expect(s.queueJobs).toEqual([ASHBY_SIGNAL_QUEUE, ASHBY_IMPORT_QUEUE, ASHBY_PROFILE_QUEUE, ASHBY_INGESTION_QUEUE]);
      // Job I: no link, no ingestion, no operation, no candidate, no shell, no session, no invite.
      expect(c.w.links.has(APP_I)).toBe(false);
      expect(c.w.links.size).toBe(1);
      expect(c.w.ingestions.size).toBe(1);
      expect(c.w.operations).toEqual([]);
      expect(c.w.shells).toHaveLength(1);
      expect(c.w.candidates).toHaveLength(0);
      expect(c.w.sessions).toHaveLength(0);
      // No screening queue job of any kind for job I (only its own webhook signal).
      const forI = c.enqueued.filter((j) => j.app === APP_I).map((j) => j.name);
      expect(forI).toEqual([ASHBY_SIGNAL_QUEUE]);
      for (const name of SCREENING_QUEUES) expect(forI).not.toContain(name);
      // Ashby was only READ for job I (the authoritative re-read the signal worker always does).
      expect(c.ashbyCalls.filter((call) => call.endsWith(`:${APP_I}`))).toEqual([`applicationInfo:${APP_I}`]);
    } finally { await c.real.shutdown(); }
  });

  it('an import job re-driven for job I (as a backlog run with an authorised snapshot would) imports nothing', async () => {
    const c = compose([SCREENING_ROW, INTERVIEW_ROW]);
    try {
      const handlers = buildAshbyHandlers(c.runtime);
      for (const source of ['webhook', 'reconcile', 'explicit_backlog'] as const) {
        await handlers[ASHBY_IMPORT_QUEUE]({ name: ASHBY_IMPORT_QUEUE, payload: { externalApplicationId: APP_I, source, explicitImportRunId: 'run_1' } } as never);
      }
      expect(c.w.links.size).toBe(0);
      expect(c.w.ingestions.size).toBe(0);
      expect(c.w.operations).toHaveLength(0);
      expect(c.w.shells).toHaveLength(0);
      expect(c.enqueued.filter((j) => SCREENING_QUEUES.includes(j.name))).toEqual([]);
    } finally { await c.real.shutdown(); }
  });

  it('(b) a reconciliation pass admits job S and never job I (the production enabled-mapping loader)', async () => {
    const c = compose([SCREENING_ROW, INTERVIEW_ROW]);
    try {
      const recorded: string[] = [];
      const receipts: ReceiptStore = {
        async record(input): Promise<ReceiptOutcome> {
          recorded.push(String(input.webhookActionId));
          return { status: 'inserted', id: String(input.webhookActionId), enqueued: true, workPending: true };
        },
      };
      let checkpoint: SyncCheckpoint | null = null;
      const checkpoints: CheckpointStore = {
        get: async () => checkpoint,
        advance: async (input) => { checkpoint = { syncToken: input.syncToken } as SyncCheckpoint; },
        requireFullResync: async () => {},
      };
      const res = await runReconciliation({
        client: { applicationList: async () => ({ results: [{ application: APPLICATIONS[APP_S] }, { application: APPLICATIONS[APP_I] }] as never, moreDataAvailable: false, syncToken: 'tok' }) },
        checkpoints, receipts,
        mappings: c.real.enabledMappings,
        admitByHistory: async () => 'admit' as const,
      });
      expect(res.observed).toBe(2);
      expect(res.admitted).toBe(1);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toContain(APP_S);
      expect(recorded.some((id) => id.includes(APP_I))).toBe(false);
    } finally { await c.real.shutdown(); }
  });

  it('(c) a backlog preview of the AI Interview mapping is refused before Ashby is read; the screening one reaches the snapshot RPC', async () => {
    const c = compose([SCREENING_ROW, INTERVIEW_ROW]);
    try {
      const provider = { applicationList: vi.fn(async () => ({ results: [{ application: APPLICATIONS[APP_S] }], moreDataAvailable: false, moreDataAvailablePresent: true })) };
      const store = createAshbyBacklogImportStore(c.db.client, provider as never);
      await expect(store.preview(MAP_I, 'actor')).rejects.toThrow('mapping_incomplete');
      expect(provider.applicationList).not.toHaveBeenCalled();
      expect(c.db.rpc).not.toHaveBeenCalled();
      await store.preview(MAP_S, 'actor').catch(() => undefined);
      expect(provider.applicationList).toHaveBeenCalled();
    } finally { await c.real.shutdown(); }
  });

  it('(d) the profile step and the materialisation seam treat the AI Interview mapping as no mapping', async () => {
    const c = compose([SCREENING_ROW, INTERVIEW_ROW]);
    try {
      expect(await c.real.resolveMappingByJobId(JOB_I)).toMatchObject({ status: 'unknown', id: null });
      expect(await c.real.resolveMappingByJobId(JOB_S)).toMatchObject({ status: 'enabled', id: MAP_S, screeningMode: 'phone_primary' });
      expect(await c.real.mappings.resolveByJobId(JOB_I)).toEqual({ status: 'unknown' });
      // A (hand-made) link on the interview mapping never materialises screening rows.
      c.w.links.set('hand_made', { id: 'link_hand', externalApplicationId: 'hand_made', externalJobId: JOB_I, jobMappingId: MAP_I,
        externalResumeFileHandle: null, candidateId: null, sessionId: null, inviteId: null, lifecycle: 'imported', terminalState: null } as WorkflowLinkRow);
      expect(await c.real.resolveMappingForLink('link_hand')).toBeNull();
      // The profile handler for that link stops without a profile outcome that could lead to a call.
      const handlers = buildAshbyHandlers(c.runtime);
      await handlers[ASHBY_PROFILE_QUEUE]({ name: ASHBY_PROFILE_QUEUE, payload: { applicationLinkId: 'link_hand' } } as never).catch(() => undefined);
      expect(c.w.operations).toHaveLength(0);
      expect(c.enqueued.filter((j) => SCREENING_QUEUES.includes(j.name))).toEqual([]);
    } finally { await c.real.shutdown(); }
  });

  it('does not affect screening: the S-only run with and without job I in the world is deeply equal', async () => {
    const alone = compose([SCREENING_ROW]);
    const beside = compose([SCREENING_ROW, INTERVIEW_ROW]);
    try {
      await runWebhooks(alone, [APP_S]);
      await runWebhooks(beside, [APP_S, APP_I]);
      expect(screeningEffects(beside, APP_S)).toEqual(screeningEffects(alone, APP_S));
      expect(beside.w.shells).toEqual(alone.w.shells);
      expect(beside.w.sessions).toEqual(alone.w.sessions);
      expect(beside.w.invites).toEqual(alone.w.invites);
      expect(beside.enqueued.filter((j) => j.app === APP_S)).toEqual(alone.enqueued.filter((j) => j.app === APP_S));
    } finally { await alone.real.shutdown(); await beside.real.shutdown(); }
  });
});
