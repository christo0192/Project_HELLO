/**
 * resume-model-degradation.test.ts — what happens when the MODEL tier fails,
 * and whether anyone can tell.
 *
 * RCA 2026-09-07: three IDENTICAL résumés were ingested and one silently fell
 * back to the deterministic regex extractor — the DeepSeek call failed
 * mid-batch, the row landed `ready` with the non-dialable
 * `deterministic-fallback-1` tag, and NOTHING recorded why. Three properties
 * repair that, and each is pinned here:
 *
 *   1. OBSERVABILITY. `structureResumeWithModelDetailed` reports a sanitized
 *      failure CATEGORY (timeout / protocol:<status> / parse_error /
 *      shape_rejected / circuit_open / slot_timeout), and the Ashby parse
 *      port emits ONE structured log line carrying it — category only, never
 *      résumé content.
 *
 *   2. BOUNDED IN-TIER RETRY. A TRANSIENT provider failure (timeout / 429 /
 *      5xx) is retried exactly ONCE before surrendering to the fallback. A
 *      non-transient failure is not retried at all, and a JSON-parse failure
 *      is not retried HERE because the shared runner already re-asks once —
 *      retrying it again would quietly square the provider load.
 *
 *   3. CONTRACT PRESERVED. The classic `structureResumeWithModel` still
 *      returns `null` on surrender and never throws, so no existing caller
 *      changes behaviour.
 *
 * No provider is ever contacted: every test injects its own runner. Every
 * phone value is synthetic.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  structureResumeWithModel,
  structureResumeWithModelDetailed,
  __setModelRetryBackoffForTest,
  __setModelConcurrencyForTest,
  MODEL_MAX_CIRCUIT_OPEN_ATTEMPTS,
  INGESTION_MODEL_RETRY_POLICY,
  INTERACTIVE_MODEL_RETRY_POLICY,
  type ResumeModelRunner,
} from '../lib/resume-structurer.js';
import { DeepseekError } from '../lib/deepseek.js';
import { BusinessError, ProviderError } from '../lib/provider-resilience.js';
import {
  createAshbyRuntime,
  emitResumeModelFallback,
  ASHBY_STRUCTURER_VERSION,
} from '../integrations/ashby/runtime.js';
import { loadAshbyConfig, loadAshbyRuntimeConfig } from '../integrations/ashby/config.js';

const GOOD_SHAPE = {
  name: 'Rohan Mehta',
  email: 'rohan@example.invalid',
  phone: '98765 43210',
  skills: ['TypeScript'],
};

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()!();
});

/** Zero the retry backoff so no test waits a real 2 seconds. */
function fastRetry(): void {
  restores.push(__setModelRetryBackoffForTest(0));
}

describe('structureResumeWithModelDetailed — bounded transient retry', () => {
  it('retries ONCE on a timeout and succeeds on the second attempt', async () => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(new DeepseekError('timeout'))
      .mockResolvedValueOnce(GOOD_SHAPE);
    const out = await structureResumeWithModelDetailed('résumé text 98765 43210', runner);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(out.failure).toBeNull();
    expect(out.structured?.phone).toBe('98765 43210');
  });

  it.each([[429], [500], [503]])('retries ONCE on protocol %i and succeeds', async (status) => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(new DeepseekError('protocol', status))
      .mockResolvedValueOnce(GOOD_SHAPE);
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(out.structured).not.toBeNull();
  });

  it('retries a TRANSIENT failure at most once: a second one surrenders with ITS category', async () => {
    // Every transient attempt reaches the provider and counts toward the
    // SHARED breaker (threshold 5). Two concurrent ingestions × 2 attempts = 4
    // can never open it alone; any longer transient ladder would, and take the
    // scorer down with it.
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(new DeepseekError('timeout'))
      .mockRejectedValueOnce(new DeepseekError('protocol', 502));
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(out).toEqual({ structured: null, failure: 'protocol:502' });
  });

  it('a transient failure followed by a NON-transient one stops at the non-transient category', async () => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(new DeepseekError('timeout'))
      .mockRejectedValueOnce(new DeepseekError('protocol', 400));
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(out).toEqual({ structured: null, failure: 'protocol:400' });
  });

  it.each([
    ['connection', new DeepseekError('connection')],
    ['empty_content (JSON mode blank answer)', new DeepseekError('empty_content')],
  ])('retries %s once and succeeds when the provider answers', async (_label, err) => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(GOOD_SHAPE);
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(out.failure).toBeNull();
    expect(out.structured?.name).toBe('Rohan Mehta');
  });

  it('an OPEN BREAKER is retried on its own longer ladder (4 attempts) — those attempts never reach the provider', async () => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(new ProviderError('circuit_open'))
      .mockRejectedValueOnce(new ProviderError('circuit_open'))
      .mockRejectedValueOnce(new ProviderError('circuit_open'))
      .mockResolvedValueOnce(GOOD_SHAPE);
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(MODEL_MAX_CIRCUIT_OPEN_ATTEMPTS);
    expect(MODEL_MAX_CIRCUIT_OPEN_ATTEMPTS).toBe(4);
    expect(out.structured?.name).toBe('Rohan Mehta');
    // The ingestion ladder is sized to outlast one default breaker cooldown.
    const ladderMs = INGESTION_MODEL_RETRY_POLICY.circuitOpenLadderMs.reduce((a, b) => a + b, 0);
    expect(ladderMs).toBeGreaterThan(30_000);
  });

  it('an open breaker that never closes surrenders with circuit_open after the ladder', async () => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>().mockRejectedValue(new ProviderError('circuit_open'));
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(MODEL_MAX_CIRCUIT_OPEN_ATTEMPTS);
    expect(out).toEqual({ structured: null, failure: 'circuit_open' });
  });

  it('the two ladders are independent: a breaker wait does not spend the transient retry', async () => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(new ProviderError('circuit_open'))
      .mockRejectedValueOnce(new DeepseekError('timeout'))
      .mockResolvedValueOnce(GOOD_SHAPE);
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(3);
    expect(out.failure).toBeNull();
  });

  it('the INTERACTIVE policy (recruiter upload) does not wait on an open breaker and keeps one transient retry', async () => {
    fastRetry();
    const open = vi.fn<ResumeModelRunner>().mockRejectedValue(new ProviderError('circuit_open'));
    const a = await structureResumeWithModelDetailed('résumé text', open, INTERACTIVE_MODEL_RETRY_POLICY);
    expect(open).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ structured: null, failure: 'circuit_open' });

    const flaky = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(new DeepseekError('timeout'))
      .mockResolvedValueOnce(GOOD_SHAPE);
    const b = await structureResumeWithModelDetailed('résumé text', flaky, INTERACTIVE_MODEL_RETRY_POLICY);
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(b.structured?.name).toBe('Rohan Mehta');
    expect(INTERACTIVE_MODEL_RETRY_POLICY.circuitOpenLadderMs).toEqual([]);
  });

  it('does NOT retry a non-transient protocol failure (4xx that is not 429)', async () => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>()
      .mockRejectedValue(new DeepseekError('protocol', 400));
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ structured: null, failure: 'protocol:400' });
  });

  it('does NOT re-retry a JSON-parse failure — the shared runner already re-asked once', async () => {
    fastRetry();
    // `runDeepseekJSON` performs its own bounded second ask and then throws
    // BusinessError. Seeing BusinessError HERE means two provider calls were
    // already spent; a third would be a hidden retry-of-a-retry.
    const runner = vi.fn<ResumeModelRunner>().mockRejectedValue(new BusinessError());
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ structured: null, failure: 'parse_error' });
  });

  it.each([
    ['missing_api_key', new DeepseekError('missing_api_key'), 'missing_api_key'],
    ['output_limit', new DeepseekError('output_limit'), 'output_limit'],
    ['statusless protocol', new DeepseekError('protocol'), 'protocol'],
    ['unclassifiable error', new Error('SENTINEL: never surfaces'), 'unknown'],
  ])('does NOT retry %s and reports its sanitized category', async (_label, err, category) => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>().mockRejectedValue(err);
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ structured: null, failure: category });
  });

  it('a rejected SHAPE is shape_rejected, not a retry', async () => {
    fastRetry();
    const runner = vi.fn<ResumeModelRunner>().mockResolvedValue(42);
    const out = await structureResumeWithModelDetailed('résumé text', runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ structured: null, failure: 'shape_rejected' });
  });

  it('a semaphore-slot timeout is slot_timeout and never reaches the runner', async () => {
    // One slot, held by a hanging call; a 5ms acquire budget for the second.
    restores.push(__setModelConcurrencyForTest(1, 5));
    let release!: () => void;
    const hang = new Promise<unknown>((resolve) => { release = () => resolve(GOOD_SHAPE); });
    const holder = structureResumeWithModelDetailed('résumé one', () => hang);
    const runner = vi.fn<ResumeModelRunner>().mockResolvedValue(GOOD_SHAPE);
    const starved = await structureResumeWithModelDetailed('résumé two', runner);
    expect(starved).toEqual({ structured: null, failure: 'slot_timeout' });
    expect(runner).not.toHaveBeenCalled();
    release();
    await holder;
  });

  it('the retry holds the slot: a saturated semaphore still bounds total fan-out', async () => {
    fastRetry();
    restores.push(__setModelConcurrencyForTest(1, 5));
    // The retrying call keeps the ONE slot across its backoff; a concurrent
    // call must starve rather than sneak a second provider call in.
    const retrying = vi.fn<ResumeModelRunner>()
      .mockRejectedValueOnce(new DeepseekError('timeout'))
      .mockImplementationOnce(async () => {
        // While the first call is on its retry, the competitor must be refused.
        const competitor = await structureResumeWithModelDetailed('résumé two', async () => GOOD_SHAPE);
        expect(competitor.failure).toBe('slot_timeout');
        return GOOD_SHAPE;
      });
    const out = await structureResumeWithModelDetailed('résumé one', retrying);
    expect(out.structured).not.toBeNull();
  });

  it('the classic wrapper still answers plain null on surrender and never throws', async () => {
    fastRetry();
    const runner: ResumeModelRunner = async () => { throw new DeepseekError('protocol', 400); };
    await expect(structureResumeWithModel('résumé text', runner)).resolves.toBeNull();
  });
});

// ── The parse port emits the fallback line ──────────────────────────────────

const APIKEY = 'SENTINEL_APIKEY_aaaaaaaaaaaaaaaaaaaa';
const SECRET = 'SENTINEL_SECRET_bbbbbbbbbbbbbbbbbbbb';

const RESUME_TEXT = [
  'Rohan Mehta',
  'rohan@example.invalid',
  'Mobile: 98765 43210',
].join('\n');

function fakeSupabase() {
  const row = { external_resume_file_handle: 'handle_1' };
  return {
    from() {
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ['insert', 'update', 'delete', 'select', 'eq', 'is', 'in', 'order', 'limit']) b[m] = chain;
      b.single = async () => ({ data: row, error: null });
      b.maybeSingle = b.single;
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: row, error: null }).then(ok);
      return b;
    },
  } as never;
}

const fileInfoTransport = async () => ({
  status: 200,
  ok: true,
  headers: { get: () => null },
  text: async () => JSON.stringify({
    success: true,
    results: { url: 'https://files.ashby.example/resume.pdf' },
  }),
});

/** The REAL runtime's REAL parse port, with only the pool and runner faked. */
async function realParsePort(modelRunner: ResumeModelRunner) {
  const e = {
    ASHBY_INTEGRATION_ENABLED: 'true',
    ASHBY_WEBHOOK_SECRET: SECRET,
    ASHBY_RUNTIME_ENABLED: 'true',
    ASHBY_API_KEY: APIKEY,
    ASHBY_RESUME_HOSTS: 'files.ashby.example',
  } as NodeJS.ProcessEnv;
  const runtime = createAshbyRuntime({
    supabase: fakeSupabase(),
    config: loadAshbyConfig(e),
    runtimeConfig: loadAshbyRuntimeConfig(e),
    transport: fileInfoTransport,
    parserPool: {
      submit: async () => ({ text: RESUME_TEXT, totalLength: RESUME_TEXT.length, truncated: false }),
      stats: () => ({}) as never,
      drain: async () => {},
    },
    modelRunner,
  })!;
  const built = await runtime.buildIngestionPorts({
    applicationLinkId: 'link_1',
    onState: async () => {},
  });
  if (built.status !== 'ok') throw new Error(`ports not built: ${built.status}`);
  return { ports: built.ports, shutdown: () => runtime.shutdown() };
}

describe('emitResumeModelFallback — the one sanitized line', () => {
  it('emits exactly one warn with the category and nothing content-shaped', () => {
    const warn = vi.fn();
    emitResumeModelFallback('protocol:502', { warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('unknown_event', {
      error_category: 'resume_model_fallback',
      error_type: 'protocol:502',
    });
  });

  it('a throwing logger never escapes into the ingestion', () => {
    expect(() => emitResumeModelFallback('timeout', {
      warn: () => { throw new Error('sink failure'); },
    })).not.toThrow();
  });
});

describe('the Ashby parse port logs the degradation category', () => {
  it('emits ONE structured warn line with the category when the model tier surrenders', async () => {
    restores.push(__setModelRetryBackoffForTest(0));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Non-transient, so exactly one provider call and one fallback line.
      const runner = vi.fn<ResumeModelRunner>()
        .mockRejectedValue(new DeepseekError('protocol', 400));
      const { ports, shutdown } = await realParsePort(runner);
      try {
        const out = await ports.parse(Buffer.from('%PDF-1.4 inert'), 'application/pdf');
        // The degraded result is unchanged: deterministic fields, fallback tag.
        expect(out.structurerVersion).toBe(ASHBY_STRUCTURER_VERSION);
        expect(out.structured.email).toBe('rohan@example.invalid');
      } finally {
        await shutdown();
      }
      const lines = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('resume_model_fallback'));
      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0]) as Record<string, unknown>;
      expect(entry.component).toBe('ashby-resume-structurer');
      expect(entry.error_category).toBe('resume_model_fallback');
      expect(entry.error_type).toBe('protocol:400');
      // Category only — never the résumé.
      expect(lines[0]).not.toContain('Rohan');
      expect(lines[0]).not.toContain('98765');
      expect(lines[0]).not.toContain('rohan@example.invalid');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('emits NO fallback line when the model answers', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { ports, shutdown } = await realParsePort(async () => GOOD_SHAPE);
      try {
        await ports.parse(Buffer.from('%PDF-1.4 inert'), 'application/pdf');
      } finally {
        await shutdown();
      }
      const lines = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('resume_model_fallback'));
      expect(lines).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
// The persist CAS and the 0084 unbind (F1)
// ═══════════════════════════════════════════════════════════════════════
//
// The re-drive migration (0084) exists because re-queuing ALONE repaired
// nothing: the degraded first run already bound `candidates.resume_id`, and
// the persist path is CAS-guarded on `resume_id IS NULL`. These tests pin the
// TS half of that story against a CAS-FAITHFUL store — one that actually
// refuses the update when a resume is bound, unlike a permissive fake that
// would hide exactly this defect class.
//
// The DB half — the RPC atomically clearing `resume_id`, deleting the
// superseded resumes row, and staying open after a second failure — is pinned
// in policy_tests.sql (ashby 0084 F1 section).

import { populateExistingCandidate } from '../integrations/ashby/materialize.js';
import type { MaterializationStore } from '../integrations/ashby/materialize.js';
import type { StructuredResume } from '../integrations/ashby/resume-ingestion.js';
import { deriveCandidatePhone, MODEL_STRUCTURER_VERSION } from '../lib/candidate-phone.js';

const REPARSE: StructuredResume = {
  name: 'Rohan Mehta', email: 'rohan@example.invalid', phone: '+91 90000 00000',
  skills: ['TypeScript'], experience_years: 7, current_role: 'Engineer', summary: 'Synthetic.',
};

interface CandidateRow {
  resumeId: string | null;
  name: string | null;
  phoneE164: string | null;
  phoneValid: boolean;
}

/** A store whose `updateCandidateFromParse` honours the REAL CAS semantics. */
function casStore(candidate: CandidateRow) {
  let resumes = 0;
  const deleted: Array<{ table: string; id: string }> = [];
  const store: MaterializationStore = {
    async insertResume() { resumes += 1; return { id: `resume_fresh_${resumes}` }; },
    async insertCandidate() { throw new Error('not_under_test'); },
    async updateCandidateFromParse(input) {
      // The production store's `.is('resume_id', null)` guard, faithfully:
      // a bound candidate matches zero rows and reports updated: false.
      if (candidate.resumeId !== null) return { updated: false };
      candidate.resumeId = input.resumeId;
      candidate.name = input.parsed.name;
      candidate.phoneE164 = input.phone?.valid ? input.phone.e164 : null;
      candidate.phoneValid = input.phone?.valid ?? false;
      return { updated: true };
    },
    async bindLinkColumn(input) { return { bound: input.value, wonRace: true }; },
    async deleteOrphan(table, id) { deleted.push({ table, id }); },
    async createSession() { return { id: 'sess_1' }; },
    async findActiveInvite() { return null; },
    async insertInvite() { return { id: 'inv_1' }; },
  };
  return { store, deleted };
}

describe('the persist CAS versus the 0084 unbind (F1)', () => {
  const dialable = deriveCandidatePhone(REPARSE.phone, MODEL_STRUCTURER_VERSION);

  it('WITHOUT the unbind, a re-parse of a degraded-bound candidate is thrown away (the defect)', async () => {
    // The degraded first run's shape: resume bound, phone non-dialable.
    const candidate: CandidateRow = {
      resumeId: 'resume_degraded_1', name: 'Rohan Mehta', phoneE164: null, phoneValid: false,
    };
    const { store, deleted } = casStore(candidate);
    const out = await populateExistingCandidate('cand_1', REPARSE, { store, phone: dialable });
    // The CAS matches zero rows, the fresh resume is dropped as an orphan,
    // and the candidate keeps the degraded parse — a "success" that repaired
    // nothing. This is precisely why recover_ashby_model_degraded unbinds.
    expect(out).toEqual({ status: 'reused', candidateId: 'cand_1' });
    expect(deleted).toEqual([{ table: 'resumes', id: 'resume_fresh_1' }]);
    expect(candidate.resumeId).toBe('resume_degraded_1');
    expect(candidate.phoneValid).toBe(false);
  });

  it('AFTER the unbind (resume_id NULL), the SAME re-parse lands: resume rebound, phone dialable', async () => {
    // The post-RPC shape: resume_id cleared, every other field left in place.
    const candidate: CandidateRow = {
      resumeId: null, name: 'Rohan Mehta', phoneE164: null, phoneValid: false,
    };
    const { store, deleted } = casStore(candidate);
    const out = await populateExistingCandidate('cand_1', REPARSE, { store, phone: dialable });
    expect(out).toEqual({ status: 'updated', candidateId: 'cand_1' });
    expect(deleted).toEqual([]);            // nothing orphaned — the parse LANDED
    expect(candidate.resumeId).toBe('resume_fresh_1');
    expect(candidate.phoneE164).toBe('+919000000000');
    expect(candidate.phoneValid).toBe(true); // provenance updated: now dialable
  });

  it('a SECOND model failure re-persists the fallback through the re-armed CAS, staying non-dialable', async () => {
    // Model fails again on the re-run: no phone decision reaches the persist
    // (fallback provenance). The write still lands — which is what keeps the
    // ingestion tag deterministic-fallback% and the 0084 door OPEN for
    // another bounded attempt (DB half asserted in policy_tests.sql).
    const candidate: CandidateRow = {
      resumeId: null, name: 'Rohan Mehta', phoneE164: null, phoneValid: false,
    };
    const { store } = casStore(candidate);
    const out = await populateExistingCandidate('cand_1', REPARSE, { store });
    expect(out).toEqual({ status: 'updated', candidateId: 'cand_1' });
    expect(candidate.resumeId).toBe('resume_fresh_1');
    expect(candidate.phoneValid).toBe(false); // fail-closed: nobody decided
  });
});

// ── The completeness signal is WIRED, not just defined ──────────────────────

describe('the Ashby parse port wires the completeness observation', () => {
  it('emits ONE category-only warn line when the orchestrator reports a role-less structured result', async () => {
    // `runResumeIngestion` defined `onCompleteness` for exactly this degrade
    // ("the document parsed, the ingestion succeeded, every role was lost"),
    // but `buildIngestionPorts` never supplied a sink — so the signal was a
    // no-op in production and the degrade invisible. The sink must exist, log
    // the category, and carry nothing content-shaped.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { ports, shutdown } = await realParsePort(async () => ({ name: 'Rohan Mehta' }));
      try {
        expect(ports.onCompleteness).toBeTypeOf('function');
        await ports.onCompleteness!({
          category: 'resume_structured_empty_text_present',
          textLength: 4_321,
          structurerVersion: 'model-extraction-1+fallback',
        });
      } finally {
        await shutdown();
      }
      const lines = warnSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('resume_structured_empty_text_present'));
      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0]) as Record<string, unknown>;
      expect(entry.error_category).toBe('resume_structured_empty_text_present');
      // The tag is sanitised into the logger's identifier alphabet, not dropped.
      expect(entry.error_type).toBe('model-extraction-1_fallback');
      expect(lines[0]).not.toContain('4321');
      expect(lines[0]).not.toContain('Rohan');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
