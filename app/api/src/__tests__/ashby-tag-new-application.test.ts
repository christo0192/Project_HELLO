/**
 * 0212 — clear the old Christy tag while a person waits on a newer application.
 *
 *   - the lane: `superseded_by_new_application` is "no target": every Christy
 *     title (Select, Borderline, Reject, Not interested) comes off, nothing goes
 *     on, and it completes with its own anchor;
 *   - the store: the verdict's superseded answer is read as no tag with the
 *     switch on, and as TODAY's answer with it off; an unknown status is still
 *     unreadable (the lane waits);
 *   - the enqueue seam: both switches gate it without a call; the RPC gets the
 *     link, the actor, the paused flag and the dry run;
 *   - the live trigger: the real ingestion handler, driven to `ready`, asks for
 *     one new-application tag operation only for an application admitted to
 *     calling, never fails the ingestion when the enqueue throws.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHRISTY_VERDICT_TAG_TITLES,
  createChristyTagResolver,
  executeRecommendationTag,
  tagClearOnNewApplicationEnabled,
  type RecommendationTagClient,
  type RecommendationTagDeps,
} from '../integrations/ashby/recommendation-tags.js';
import type { OperationClaimRow, RecommendationTagSource } from '../integrations/ashby/orchestration.js';
import { createWorkflowStores } from '../integrations/ashby/workflow-stores.js';
import { buildAshbyHandlers, ASHBY_INGESTION_QUEUE } from '../integrations/ashby/runtime-workers.js';
import type { MaterializationStore } from '../integrations/ashby/materialize.js';

afterEach(() => vi.unstubAllEnvs());

const CAND = 'cand-1';
const NOW = Date.parse('2026-12-16T00:00:00.000Z');
const TAGS = [
  { id: 'tag-select', title: CHRISTY_VERDICT_TAG_TITLES.select, isArchived: false },
  { id: 'tag-borderline', title: CHRISTY_VERDICT_TAG_TITLES.borderline, isArchived: false },
  { id: 'tag-reject', title: CHRISTY_VERDICT_TAG_TITLES.reject, isArchived: false },
  { id: 'tag-ni', title: CHRISTY_VERDICT_TAG_TITLES.not_interested, isArchived: false },
];
const VIP = { id: 'tag-vip', title: 'VIP', isArchived: false };

const claim: OperationClaimRow = {
  id: 'op-1',
  operationType: 'recommendation_tag',
  operationKey: 'ashby:recommendation_tag:link-2:new_application',
  applicationLinkId: 'link-2',
  leaseToken: 'lease-1',
  attempts: 1,
  maxAttempts: 5,
  marker: null,
  sourceSessionId: null,
  createdAt: new Date(NOW - 60_000).toISOString(),
};

function lane(src: RecommendationTagSource, initial = [...TAGS, VIP]) {
  let tags = [...initial];
  const calls: string[] = [];
  const answer = () => ({ results: { id: CAND, tags: [...tags] }, moreDataAvailable: false });
  const client: RecommendationTagClient = {
    applicationInfo: vi.fn(async () => ({ results: {}, moreDataAvailable: false })),
    candidateInfo: vi.fn(async () => answer()),
    candidateAddTag: vi.fn(async (_c: string, tagId: string) => {
      calls.push(`add:${tagId}`);
      const known = [...TAGS, VIP].find((t) => t.id === tagId);
      if (known && !tags.some((t) => t.id === tagId)) tags.push(known);
      return answer();
    }),
    candidateRemoveTag: vi.fn(async (_c: string, tagId: string) => {
      calls.push(`remove:${tagId}`);
      tags = tags.filter((t) => t.id !== tagId);
      return answer();
    }),
  };
  const candidateTagList = vi.fn(async () => ({ results: [...TAGS, VIP], moreDataAvailable: false }));
  const stores = {
    completeOperation: vi.fn(async () => 'ok' as const),
    failOperation: vi.fn(async () => ({ outcome: 'retry' as const })),
    deferOperation: vi.fn(async () => 'ok' as const),
    readRecommendationTagLink: vi.fn(async () => ({ externalCandidateId: CAND, externalApplicationId: 'app-2' })),
    readRecommendationTagSource: vi.fn(async () => src),
    bindLinkExternalCandidateId: vi.fn(async () => {}),
  };
  const run = () => executeRecommendationTag(claim, {
    stores: stores as unknown as RecommendationTagDeps['stores'],
    adapter: { client, resolver: createChristyTagResolver({ candidateTagList: candidateTagList as never }, () => NOW) },
    nowMs: () => NOW,
  });
  return { run, calls, stores, candidateTagList, tags: () => tags };
}

describe('the lane: superseded_by_new_application is no target', () => {
  const SUPERSEDED: RecommendationTagSource = { status: 'superseded_by_new_application', recommendation: null, evidenceGrade: null };

  it('removes all four Christy titles, adds nothing, leaves other tags, completes with its anchor', async () => {
    const h = lane(SUPERSEDED);
    const r = await h.run();
    expect(h.calls.filter((c) => c.startsWith('add:'))).toEqual([]);
    expect(h.calls.sort()).toEqual(['remove:tag-borderline', 'remove:tag-ni', 'remove:tag-reject', 'remove:tag-select']);
    expect(h.tags()).toEqual([VIP]);
    expect(h.candidateTagList).not.toHaveBeenCalled();
    expect(h.stores.completeOperation).toHaveBeenCalledWith('op-1', 'lease-1', 'christy_tag_none_new_application', null);
    expect(r).toMatchObject({ committed: true, code: 'christy_tag_none_new_application' });
  });

  it('a repeat with no Christy tag left writes nothing and completes', async () => {
    const h = lane(SUPERSEDED, [VIP]);
    expect(await h.run()).toMatchObject({ committed: true, code: 'christy_tag_none_new_application' });
    expect(h.calls).toEqual([]);
  });

  it('CONTROL: an ordinary verdict on the same person still adds its tag', async () => {
    const h = lane({ status: 'ok', recommendation: 'reject', evidenceGrade: 'decision' }, [VIP]);
    expect(await h.run()).toMatchObject({ committed: true, code: 'christy_tag_reject' });
    expect(h.calls).toEqual(['add:tag-reject']);
  });
});

// ── The store: the verdict's answer, switch on and off ─────────────────────

function rpcClient(answers: Record<string, { data: unknown; error?: unknown }>) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      const a = answers[name] ?? { data: null };
      return { data: a.data, error: a.error ?? null };
    }),
  };
  return { client, calls };
}

const SUPERSEDED_OK = {
  status: 'superseded_by_new_application',
  superseded_status: 'ok',
  assessment_id: 'a-1',
  recommendation: 'reject',
  evidence_grade: 'decision',
  assessment_created_at: '2026-11-05T10:00:00Z',
  link_count: 2,
  session_count: 2,
};

describe('the store reads the superseded answer', () => {
  it('switch on: no tag', async () => {
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', 'true');
    const { client } = rpcClient({ ashby_candidate_tag_verdict: { data: SUPERSEDED_OK } });
    const stores = createWorkflowStores(client as never);
    expect(await stores.readRecommendationTagSource!('link-2', CAND)).toEqual({
      status: 'superseded_by_new_application', recommendation: null, evidenceGrade: null,
    });
  });

  it.each(['', 'false', 'TRUE', '1'])('switch off (%j): exactly today\'s ok answer', async (value) => {
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', value);
    expect(tagClearOnNewApplicationEnabled()).toBe(false);
    const { client } = rpcClient({ ashby_candidate_tag_verdict: { data: SUPERSEDED_OK } });
    const stores = createWorkflowStores(client as never);
    expect(await stores.readRecommendationTagSource!('link-2', CAND)).toEqual({
      status: 'ok', recommendation: 'reject', evidenceGrade: 'decision',
    });
  });

  it('switch off: today\'s not_interested answer', async () => {
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', 'false');
    const { client } = rpcClient({ ashby_candidate_tag_verdict: {
      data: { status: 'superseded_by_new_application', superseded_status: 'not_interested', link_count: 2, session_count: 1 },
    } });
    const stores = createWorkflowStores(client as never);
    expect(await stores.readRecommendationTagSource!('link-2', CAND)).toEqual({
      status: 'not_interested', recommendation: null, evidenceGrade: null,
    });
  });

  it('switch off with a superseded status it does not know: unreadable (the lane waits)', async () => {
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', 'false');
    const { client } = rpcClient({ ashby_candidate_tag_verdict: {
      data: { status: 'superseded_by_new_application', superseded_status: 'something_new' },
    } });
    expect(await createWorkflowStores(client as never).readRecommendationTagSource!('link-2', CAND)).toBeNull();
  });

  it('a status the API does not know is still unreadable, never a removal', async () => {
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', 'true');
    const { client } = rpcClient({ ashby_candidate_tag_verdict: { data: { status: 'some_future_status' } } });
    expect(await createWorkflowStores(client as never).readRecommendationTagSource!('link-2', CAND)).toBeNull();
  });
});

// ── The enqueue seam ───────────────────────────────────────────────────────

describe('enqueueNewApplicationTag', () => {
  const ACTOR = '55555555-5555-4555-8555-555555555555';

  it('the tags kill switch off: disabled, no call', async () => {
    vi.stubEnv('ASHBY_RECOMMENDATION_TAGS_ENABLED', 'false');
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', 'true');
    const { client, calls } = rpcClient({});
    expect(await createWorkflowStores(client as never, ACTOR).enqueueNewApplicationTag!('link-2')).toEqual({ status: 'disabled' });
    expect(calls).toEqual([]);
  });

  it('the clear switch off: switch_off, no call (today\'s behaviour)', async () => {
    vi.stubEnv('ASHBY_RECOMMENDATION_TAGS_ENABLED', 'true');
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', 'false');
    const { client, calls } = rpcClient({});
    expect(await createWorkflowStores(client as never, ACTOR).enqueueNewApplicationTag!('link-2')).toEqual({ status: 'switch_off' });
    expect(calls).toEqual([]);
  });

  it('live: the RPC with the link and actor, no paused mapping, no dry run', async () => {
    vi.stubEnv('ASHBY_RECOMMENDATION_TAGS_ENABLED', 'true');
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', 'true');
    const { client, calls } = rpcClient({ enqueue_ashby_new_application_tag: { data: { status: 'inserted', id: 'op-9' } } });
    expect(await createWorkflowStores(client as never, ACTOR).enqueueNewApplicationTag!('link-2')).toEqual({ status: 'inserted' });
    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe('enqueue_ashby_new_application_tag');
    expect(calls[0].args).toMatchObject({
      p_application_link_id: 'link-2', p_actor_id: ACTOR, p_include_paused: false, p_dry_run: false,
    });
  });

  it('the backfill: paused and dry run pass through; an RPC error throws a fixed code', async () => {
    vi.stubEnv('ASHBY_RECOMMENDATION_TAGS_ENABLED', 'true');
    vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', 'true');
    const ok = rpcClient({ enqueue_ashby_new_application_tag: { data: { status: 'would_enqueue' } } });
    expect(await createWorkflowStores(ok.client as never, ACTOR)
      .enqueueNewApplicationTag!('link-2', { dryRun: true, allowPausedMapping: true })).toEqual({ status: 'would_enqueue' });
    expect(ok.calls[0].args).toMatchObject({ p_include_paused: true, p_dry_run: true });
    const bad = rpcClient({ enqueue_ashby_new_application_tag: { data: null, error: { message: 'secret detail' } } });
    await expect(createWorkflowStores(bad.client as never, ACTOR).enqueueNewApplicationTag!('link-2'))
      .rejects.toThrow('ashby_new_application_tag_enqueue_error');
  });
});

// ── The live trigger: the real ingestion handler at `ready` ─────────────────

let engagementStatus: string;
let tagCalls: string[];
let tagThrows: boolean;

function runtime(withSeam = true) {
  let ingestion: { state: string; attempts: number } | null = { state: 'queued', attempts: 0 };
  const parsed = {
    name: 'Made Up Person', email: 'made.up@example.test', phone: '+919990000000',
    skills: ['Outbound calling'], experience_years: 5,
    current_role: 'Inside Sales Lead', summary: 'Five years in B2B sales.',
  };
  return {
    runtimeConfig: {},
    queue: { enqueue: async () => ({ id: 'job_x' }) },
    stores: {
      readLink: async () => ({
        id: 'link_1', externalApplicationId: 'app_1', externalJobId: 'job_1',
        externalResumeFileHandle: 'handle_1', jobMappingId: 'map_1',
        candidateId: null, sessionId: null, inviteId: null,
        lifecycle: 'imported', terminalState: null,
      }),
      readIngestion: async () => ingestion,
      advanceIngestion: async (_id: string, state: string) => {
        ingestion = { state, attempts: 0 };
        return { status: 'ok' };
      },
      ensurePhoneEngagement: async () => ({ status: engagementStatus, engagementId: 'eng-1' }),
      deferPhoneDialForQuestions: async () => ({ status: 'deferred' }),
      ...(withSeam ? {
        enqueueNewApplicationTag: async (linkId: string) => {
          if (tagThrows) throw new Error('rpc down');
          tagCalls.push(linkId);
          return { status: 'inserted' };
        },
      } : {}),
    },
    buildIngestionPorts: async (input: { onState: (s: string, p?: unknown) => Promise<void> }) => ({
      status: 'ok' as const,
      ports: {
        presignedUrl: 'https://host.example/r.pdf',
        policy: { allowlistEnabled: true, allowedHosts: ['host.example'], allowedPorts: [443] },
        fetch: async () => ({
          ok: true as const, bytes: Buffer.from('resume'), sha256: 'a'.repeat(64),
          contentType: 'application/pdf', finalHost: 'host.example', hops: 0,
        }),
        scan: async () => ({ safe: true, status: 'clean' }),
        guard: () => ({ ok: true as const, mime: 'application/pdf' }),
        parse: async () => ({ text: 'resume text', structurerVersion: 'v1', structured: parsed }),
        fallbackFromText: () => parsed,
        persist: async () => ({ status: 'ok' as const }),
        onState: input.onState,
        extractorVersion: 'x1',
        classifyScan: () => 'verdict',
      },
    }),
    resolveMappingForLink: async () => null,
    materialization: {} as MaterializationStore,
  } as never;
}

async function runIngestion(withSeam = true) {
  const handlers = buildAshbyHandlers(runtime(withSeam), {
    scannerGate: async () => ({ action: 'proceed', mode: 'clamav' }),
  });
  return handlers[ASHBY_INGESTION_QUEUE]({
    id: 'job_1', name: ASHBY_INGESTION_QUEUE, payload: { applicationLinkId: 'link_1' },
    attempts: 1, maxAttempts: 5, createdAt: new Date().toISOString(),
  } as never);
}

describe('the live trigger at admission', () => {
  beforeEach(() => {
    engagementStatus = 'eligible';
    tagCalls = [];
    tagThrows = false;
  });

  it.each(['eligible', 'scheduled_next_window', 'engagement_active'])('asks once for an application admitted (%s)', async (status) => {
    engagementStatus = status;
    await runIngestion();
    expect(tagCalls).toEqual(['link_1']);
  });

  it.each(['duplicate_application', 'phone_invalid', 'consent_evidence_missing', 'mapping_not_enabled', 'stage_conflict'])(
    'does not ask for an application that is not admitted (%s)', async (status) => {
      engagementStatus = status;
      await runIngestion();
      expect(tagCalls).toEqual([]);
    });

  it('asks whatever the candidate-questions switch says', async () => {
    vi.stubEnv('CANDIDATE_QUESTIONS_ENABLED', 'false');
    await runIngestion();
    expect(tagCalls).toEqual(['link_1']);
  });

  it('a failing enqueue never fails the ingestion', async () => {
    tagThrows = true;
    await runIngestion(); // a throw here fails the test
    expect(tagCalls).toEqual([]);
  });

  it('a store without the seam (older fakes) is fine', async () => {
    await runIngestion(false);
    expect(tagCalls).toEqual([]);
  });

  it('the import asks for a first import and for a routing block, not for a re-import of a known link', () => {
    const src = readFileSync(fileURLToPath(new URL('../integrations/ashby/runtime-workers.ts', import.meta.url)), 'utf8');
    expect(src).toMatch(
      /if \(result\.routingBlocked \|\| !result\.reused\) \{\n\s+await enqueueNewApplicationTag\(runtime, logger, result\.applicationLinkId,\n\s+result\.routingBlocked \? 'routing_blocked' : 'import'\);\n\s+\}/,
    );
    // After the import result is known to be `imported`, and after the routing block's ensure.
    expect(src.indexOf('if (result.routingBlocked || !result.reused)'))
      .toBeGreaterThan(src.indexOf("if (result.status !== 'imported') return;"));
    expect(src.indexOf('if (result.routingBlocked || !result.reused)'))
      .toBeGreaterThan(src.indexOf('await runtime.stores.ensurePhoneEngagement(result.applicationLinkId);'));
  });
});
