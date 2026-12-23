/**
 * lib/ta-pending-agent/data.ts — the real dependencies of the TA-pending assistant's engine.
 *
 * - The list: the Candidates list's own reader (lib/candidate-list-read.ts `page`, database function
 *   candidate_list_page) with the page's filters and the principal, so "TA pending" and the caller's scope mean
 *   exactly what the Candidates page shows.
 * - The jobs: the page's job dropdown read (`GET /api/candidates/ashby-jobs`): every non-archived Ashby job mapping,
 *   for each staff role (lib/rbac.ts `ownerFilterOf`).
 * - The call: the candidate's newest non-R1 assessment with a session (the scored screening the AI recommendation
 *   came from), its per-criterion scores and rationales (`metric_results`, the same row), and that session's
 *   `transcript_turns` (speaker, text). A candidate whose decision use is blocked or who has an open restrict /
 *   delete request is not read (counted as having no transcript).
 * - The accent listening results (M060, audio mode only): lib/accent-audio/reader.ts `readAccentScores`, one
 *   batched read of `candidate_accent_scores` for the current model version, through the same service-role client.
 * - The model: DeepSeek (env.deepseekScoringModel) through its own runner and circuit breaker.
 * - Buckets: candidate_bucket_create / candidate_bucket_archive (0225/0228), the acting user from the login.
 */
import { supabase } from '../supabase.js';
import { createLogger } from '../logger.js';
import { ownerFilterOf } from '../rbac.js';
import { env } from '../env.js';
import { createDeepseekRunner } from '../deepseek.js';
import { CircuitBreaker, DefaultTimerSet, MonotonicClock } from '../provider-resilience.js';
import { createCandidateListReader } from '../candidate-list-read.js';
import { serverCandidateListServing } from '../../routes/candidate-list.js';
import { readAccentScores } from '../accent-audio/reader.js';
import { TA_AGENT_LIMITS } from './config.js';
import type { EngineDeps, PendingRow } from './engine.js';
import type { AgentJobOption } from './filters.js';
import type { CandidateCall, CriterionScore, TranscriptTurn } from './prompts.js';

const logger = createLogger('ta-pending-agent');

type Row = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

const breaker = new CircuitBreaker({
  failureThreshold: env.breakerFailureThreshold,
  cooldownMs: env.breakerCooldownMs,
  clock: MonotonicClock,
  timers: DefaultTimerSet,
});
const runner = createDeepseekRunner({ breaker });

class ReadFailed extends Error {
  constructor() {
    super('ta_agent_read_failed');
    this.name = 'ReadFailed';
  }
}

async function read<T>(q: PromiseLike<{ data: T | null; error: unknown }>): Promise<T> {
  const { data, error } = await q;
  if (error) throw new ReadFailed();
  return (data ?? ([] as unknown)) as T;
}

const TURN_PAGE = 1_000;
const TURN_PAGES_MAX = 3;

export function createRealEngineDeps(): EngineDeps {
  const reader = createCandidateListReader({ client: supabase });
  return {
    async readListPage(principal, filters, view) {
      if (!(await serverCandidateListServing())) throw new ReadFailed();
      const r = await reader.page(principal, filters, view);
      if (r.kind !== 'ok') throw new ReadFailed();
      return {
        total: r.body.total ?? 0,
        has_more: r.body.has_more,
        rows: r.body.rows.map((row): PendingRow => ({
          id: String(row.id),
          name: typeof row.name === 'string' ? row.name : null,
          latest_recommendation: typeof row.latest_recommendation === 'string' ? row.latest_recommendation : null,
          latest_score: typeof row.latest_score === 'number' ? row.latest_score : row.latest_score == null ? null : Number(row.latest_score),
          scorecard_at: typeof row.scorecard_at === 'string' ? row.scorecard_at : null,
        })),
      };
    },

    async readJobs(principal) {
      let q = supabase.from('ashby_job_mappings').select('id, label, status').is('archived_at', null)
        .order('created_at', { ascending: true }).order('id', { ascending: true }).limit(500);
      const ownerId = ownerFilterOf(principal);
      if (ownerId !== null) q = q.eq('owner_id', ownerId);
      const rows = await read<Row[]>(q);
      return rows.flatMap((r): AgentJobOption[] => (typeof r.id === 'string' && ['enabled', 'paused', 'drift'].includes(String(r.status))
        ? [{ id: r.id, name: str(r.label)?.trim() ?? null }]
        : []));
    },

    async readCall(candidateId): Promise<CandidateCall | null> {
      const [candidates, requests, assessments] = await Promise.all([
        read<Row[]>(supabase.from('candidates').select('id,decision_use_blocked_at').eq('id', candidateId).limit(1)),
        read<Row[]>(supabase.from('data_subject_requests').select('candidate_id').eq('candidate_id', candidateId)
          .in('request_type', ['restrict', 'delete']).in('request_status', ['pending', 'in_progress', 'fulfilled']).limit(1)),
        read<Row[]>(supabase.from('assessments').select('id,session_id,source,metric_results,created_at')
          .eq('candidate_id', candidateId).order('created_at', { ascending: false }).order('id', { ascending: true }).limit(20)),
      ]);
      const c = candidates[0];
      if (!c || (c.decision_use_blocked_at !== null && c.decision_use_blocked_at !== undefined) || requests.length > 0) return null;
      const latest = assessments.find((a) => a.source !== 'r1' && str(a.session_id));
      if (!latest) return null;
      const turns: TranscriptTurn[] = [];
      for (let page = 0; page < TURN_PAGES_MAX; page += 1) {
        const got = await read<Row[]>(supabase.from('transcript_turns').select('speaker,text')
          .eq('session_id', String(latest.session_id)).order('turn_index', { ascending: true })
          .range(page * TURN_PAGE, page * TURN_PAGE + TURN_PAGE - 1));
        for (const t of got) {
          if (typeof t.text === 'string' && t.text.trim() !== '') turns.push({ speaker: t.speaker === 'candidate' ? 'candidate' : 'bot', text: t.text });
        }
        if (got.length < TURN_PAGE) break;
      }
      const criteria: CriterionScore[] = (Array.isArray(latest.metric_results) ? latest.metric_results : []).flatMap((r: unknown) => {
        if (typeof r !== 'object' || r === null) return [];
        const m = (r as Row).metric as Row | undefined;
        const name = str(m?.name);
        if (!name) return [];
        const score = (r as Row).score;
        return [{ name, score: typeof score === 'number' ? score : null, rationale: str((r as Row).rationale) ?? '' }];
      });
      return { turns, criteria };
    },

    async readAccentScores(candidateIds) {
      // The house client is bound to the v2 schema (a string schema name), the reader's parameter to the default one.
      return readAccentScores(supabase as unknown as Parameters<typeof readAccentScores>[0], candidateIds);
    },

    async callModel(prompt, opts) {
      return runner.runDeepseekJSON<unknown>(prompt, {
        model: env.deepseekScoringModel,
        system: opts.system,
        responseFormat: 'json_object',
        timeoutMs: TA_AGENT_LIMITS.callTimeoutMs,
        maxTokens: opts.kind === 'interpret' ? 2_000 : 1_500,
        reasoningEffort: 'none',
      });
    },

    modelAvailable() {
      const key = process.env.DEEPSEEK_API_KEY ?? env.deepseekApiKey;
      return Boolean(key) && breaker.getState() !== 'OPEN';
    },

    async createBucket({ user, name, colour, ids, scopeOwner }) {
      const { data, error } = await supabase.rpc('candidate_bucket_create', {
        p_user: user, p_name: name, p_colour: colour, p_ids: ids, p_scope_owner: scopeOwner,
      });
      const answer = data as Row | null;
      if (error || !answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') return { ok: false, code: 'db_error' };
      if (!answer.ok) return { ok: false, code: String(answer.code ?? 'unknown') };
      const bucket = answer.bucket as Row | undefined;
      return typeof bucket?.id === 'string' ? { ok: true, bucketId: bucket.id } : { ok: false, code: 'unknown' };
    },

    async archiveBucket({ user, bucketId }) {
      const { data, error } = await supabase.rpc('candidate_bucket_archive', { p_user: user, p_bucket: bucketId });
      if (error) throw new ReadFailed();
      // A refusal comes back as { ok: false } without an error: treat it as a failed roll-back, not a silent success.
      if (data && typeof data === 'object' && (data as { ok?: unknown }).ok === false) throw new ReadFailed();
    },

    now: () => Date.now(),
    logger,
  };
}
