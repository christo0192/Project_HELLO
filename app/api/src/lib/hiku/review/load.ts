/**
 * Ask Hiku's own review (M047 S5): loading what `buildPacket` needs for one candidate, and the facts that
 * REFUSE a review, with the service role client. Read only.
 *
 *  - The call reviewed is the candidate's latest non-R1 assessment by the Candidates list's own rule
 *    (created_at newest first, then the lowest id, among sessions without an interview round).
 *  - Refusals, in this order: the candidate is gone (`not_found`), an open appeal (`decision_blocked`), a pending,
 *    in-progress or done restriction or deletion request (`restricted`), no usable screening (`no_screening`: no
 *    assessment, an old-format one without metrics, or one on the retired 5-level scale), and a screening that
 *    was not a phone call (`not_phone`).
 *  - Every `.in(` here goes through `chunkIds`, so a list of 100 candidates never builds an oversized URL.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds } from '../../id-batches.js';
import type { ReviewPacketInput } from './packet.js';

export type ReviewRefusal = 'not_found' | 'decision_blocked' | 'restricted' | 'no_screening' | 'not_phone';

export interface LoadedCandidate {
  ok: true;
  candidateId: string;
  sessionId: string;
  assessmentId: string;
  assessmentRevision: number;
  scorecardVersionId: string | null;
  roleId: string | null;
  /** Everything the packet needs but the criteria. */
  input: Omit<ReviewPacketInput, 'criteria'>;
  /** The newest non-R1 assessment's id, for the staleness rule (the same row as `assessmentId`). */
  latestAssessmentId: string;
}

export interface ReviewPrecheck {
  code: ReviewRefusal | null;
  latestAssessmentId: string | null;
  /**
   * The separate facts behind `code`, which names only the first refusal (an appeal before a restriction). The
   * candidate page needs them apart: a restriction or erasure request outranks an appeal. Absent in a scripted loader.
   */
  facts?: { exists: boolean; blocked: boolean; restricted: boolean };
}

export type LoadResult = LoadedCandidate | { ok: false; code: ReviewRefusal };

/** What the review job and the tools need from the database (a fake in tests). */
export interface ReviewLoader {
  /** For each candidate id: the refusal (null when a review may go ahead) and the newest non-R1 assessment's id. */
  precheck(candidateIds: readonly string[]): Promise<Map<string, ReviewPrecheck>>;
  load(candidateId: string): Promise<LoadResult>;
}

export class ReviewLoadError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ReviewLoadError';
  }
}

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const obj = (v: unknown): Row | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strs = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === 'string');

/** How many candidates one read covers (assessments are many per candidate; keep each answer well under the 1,000-row cap). */
const READ_CHUNK = 20;
const TURN_PAGE = 1_000;
const TURN_PAGES_MAX = 6;

function msOf(v: unknown): number | null {
  const n = typeof v === 'string' && /^\d{1,16}$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
}

/** Seconds into the recording, as the screening route derives it (null when either anchor is missing). */
export function startOffsetSec(turnMs: unknown, egressMs: unknown): number | null {
  const t = msOf(turnMs);
  const e = msOf(egressMs);
  return t === null || e === null ? null : Math.round(Math.max(0, t - e)) / 1000;
}

interface Base {
  exists: boolean;
  blocked: boolean;
  restricted: boolean;
  /** The newest non-R1 assessment's light facts, or null. */
  latest: { id: string; sessionId: string; schemaVersion: unknown; scale: unknown } | null;
  /** The `source` of that assessment: `phone` for a phone screening. (A session's `mode` is `live` for a phone call, never `phone`.) */
  source: string | null;
}

export function createSupabaseReviewLoader(client: SupabaseClient): ReviewLoader {
  const read = async <T>(q: PromiseLike<{ data: T | null; error: unknown }>): Promise<T> => {
    const { data, error } = await q;
    if (error) throw new ReviewLoadError('review_load_read');
    return (data ?? ([] as unknown)) as T;
  };

  async function readBase(ids: readonly string[]): Promise<Map<string, Base>> {
    const out = new Map<string, Base>(ids.map((id) => [id, { exists: false, blocked: false, restricted: false, latest: null, source: null }]));
    for (const chunk of chunkIds([...new Set(ids)], READ_CHUNK)) {
      // The newest non-R1 assessment is told from the assessment's own `source` (`r1` for Lexy's interviews,
      // `phone` for a phone screening). Sessions are not read here: one candidate can have hundreds of unscored
      // dial sessions, more than one read returns.
      const [candidates, requests, assessments] = await Promise.all([
        read<Row[]>(client.from('candidates').select('id,decision_use_blocked_at').in('id', chunk)),
        read<Row[]>(client.from('data_subject_requests').select('candidate_id').in('candidate_id', chunk).in('request_type', ['restrict', 'delete']).in('request_status', ['pending', 'in_progress', 'fulfilled'])),
        read<Row[]>(client.from('assessments').select('id,session_id,candidate_id,created_at,source,schema_version,score_scale_max').in('candidate_id', chunk).order('created_at', { ascending: false }).order('id', { ascending: true }).limit(1_000)),
      ]);
      for (const c of candidates) {
        const b = out.get(String(c.id));
        if (b) {
          b.exists = true;
          b.blocked = c.decision_use_blocked_at !== null && c.decision_use_blocked_at !== undefined;
        }
      }
      for (const r of requests) {
        const b = out.get(String(r.candidate_id));
        if (b) b.restricted = true;
      }
      for (const a of assessments) {
        const b = out.get(String(a.candidate_id));
        const sid = str(a.session_id);
        if (!b || b.latest || !sid || a.source === 'r1') continue;
        b.latest = { id: String(a.id), sessionId: sid, schemaVersion: a.schema_version, scale: a.score_scale_max };
        b.source = str(a.source);
      }
    }
    return out;
  }

  const refusalOf = (b: Base): ReviewRefusal | null => {
    if (!b.exists) return 'not_found';
    if (b.blocked) return 'decision_blocked';
    if (b.restricted) return 'restricted';
    if (!b.latest || Number(b.latest.schemaVersion) !== 2 || Number(b.latest.scale) !== 4) return 'no_screening';
    if (b.source !== 'phone') return 'not_phone';
    return null;
  };

  async function readTurns(sessionId: string): Promise<Row[]> {
    const rows: Row[] = [];
    for (let page = 0; page < TURN_PAGES_MAX; page += 1) {
      const got = await read<Row[]>(client.from('transcript_turns').select('speaker,text,turn_started_at_ms,is_gate').eq('session_id', sessionId).order('turn_index', { ascending: true }).range(page * TURN_PAGE, page * TURN_PAGE + TURN_PAGE - 1));
      rows.push(...got);
      if (got.length < TURN_PAGE) return rows;
    }
    return rows;
  }

  return {
    async precheck(candidateIds) {
      const base = await readBase(candidateIds);
      return new Map(candidateIds.map((id) => {
        const b = base.get(id)!;
        return [id, { code: refusalOf(b), latestAssessmentId: b.latest?.id ?? null, facts: { exists: b.exists, blocked: b.blocked, restricted: b.restricted } }];
      }));
    },

    async load(candidateId) {
      const base = (await readBase([candidateId])).get(candidateId)!;
      const refusal = refusalOf(base);
      if (refusal || !base.latest) return { ok: false, code: refusal ?? 'no_screening' };
      const latest = base.latest;
      const [assessmentRows, sessionRows, candidateRows] = await Promise.all([
        read<Row[]>(client.from('assessments').select('id,revision,scorecard_version_id,metric_results,recommendation,overall_score,scoring_status,evidence_answered,evidence_planned').eq('id', latest.id).limit(1)),
        read<Row[]>(client.from('call_sessions').select('id,status,mode,recording_egress_started_at_ms').eq('id', latest.sessionId).limit(1)),
        read<Row[]>(client.from('candidates').select('id,role_id,parsed').eq('id', candidateId).limit(1)),
      ]);
      const a = assessmentRows[0];
      const s = sessionRows[0];
      const c = candidateRows[0];
      if (!a || !s || !c) throw new ReviewLoadError('review_load_missing');
      const results = arr(a.metric_results).map(obj).filter((r): r is Row => r !== null);
      const metrics = results.flatMap((r) => {
        const m = obj(r.metric);
        const configMetricId = str(r.configMetricId) ?? str(m?.id);
        if (!m || !configMetricId) return [];
        const score = typeof r.score === 'number' && r.score >= 1 && r.score <= 4 ? r.score : null;
        return [{
          configMetricId,
          ...(str(m.libraryMetricId) ? { libraryMetricId: str(m.libraryMetricId)! } : {}),
          key: String(m.key ?? ''),
          name: String(m.name ?? ''),
          instruction: String(m.instruction ?? ''),
          rubric: { 1: String(obj(m.rubric)?.['1'] ?? ''), 2: String(obj(m.rubric)?.['2'] ?? ''), 3: String(obj(m.rubric)?.['3'] ?? ''), 4: String(obj(m.rubric)?.['4'] ?? '') },
          weightBps: Number(m.weightBps),
          displayOrder: Number(m.displayOrder),
          level: score,
          evidenceStatus: score === null ? ('insufficient_evidence' as const) : ('scored' as const),
          rationale: String(r.rationale ?? ''),
          evidenceRefs: strs(r.evidenceRefs).slice(0, 50),
        }];
      });
      if (metrics.length === 0) throw new ReviewLoadError('review_load_no_metrics');

      let template: Row[] = [];
      const roleId = str(c.role_id);
      if (roleId) {
        const roles = await read<Row[]>(client.from('roles').select('id,screening_template').eq('id', roleId).limit(1));
        template = arr(roles[0]?.screening_template).map(obj).filter((q): q is Row => q !== null);
      }
      const parsed = obj(c.parsed) ?? {};
      const roleOf = (v: unknown) => {
        const r = obj(v);
        return r ? { title: str(r.title), employer: str(r.employer), period: str(r.period), highlights: strs(r.highlights).slice(0, 20) } : null;
      };
      const turns = (await readTurns(latest.sessionId)).map((t) => ({
        speaker: t.speaker === 'candidate' ? ('candidate' as const) : ('bot' as const),
        text: typeof t.text === 'string' ? t.text : '',
        startOffsetSec: startOffsetSec(t.turn_started_at_ms, s.recording_egress_started_at_ms),
        isConsent: t.is_gate === true,
      }));
      const answered = typeof a.evidence_answered === 'number' ? a.evidence_answered : null;
      const planned = typeof a.evidence_planned === 'number' ? a.evidence_planned : null;
      const recommendation = a.recommendation === 'advance' || a.recommendation === 'hold' || a.recommendation === 'reject' ? a.recommendation : null;

      return {
        ok: true,
        candidateId,
        sessionId: latest.sessionId,
        assessmentId: latest.id,
        latestAssessmentId: latest.id,
        assessmentRevision: typeof a.revision === 'number' && a.revision >= 1 ? a.revision : 1,
        scorecardVersionId: str(a.scorecard_version_id),
        roleId,
        input: {
          assessment: {
            recommendation,
            overall: typeof a.overall_score === 'number' ? Math.min(100, Math.max(0, a.overall_score)) : null,
            scoringStatus: a.scoring_status === 'complete' || a.scoring_status === 'incomplete_evidence' ? a.scoring_status : null,
            // "Partial": the scorer left at least one metric without a level (too little evidence).
            partial: metrics.some((m) => m.level === null),
            evidenceAnswered: answered,
            evidencePlanned: planned,
            scoreScaleMax: 4,
            metrics,
          },
          resume: Object.keys(parsed).length === 0 ? null : {
            summary: str(parsed.summary),
            currentRole: str(parsed.current_role),
            experienceYears: typeof parsed.experience_years === 'number' && parsed.experience_years >= 0 && parsed.experience_years <= 80 ? parsed.experience_years : null,
            skills: strs(parsed.skills).slice(0, 200),
            roles: [roleOf(parsed.recent_role), ...arr(parsed.prior_roles).map(roleOf)].filter((r): r is NonNullable<typeof r> => r !== null).slice(0, 20),
            careerHighlights: strs(parsed.career_highlights).slice(0, 30),
            education: strs(parsed.education).slice(0, 20),
            certifications: strs(parsed.certifications).slice(0, 30),
          },
          questions: template.flatMap((q) => (str(q.question) ? [{ question: String(q.question), ...(q.mandatory === true ? { mandatory: true } : {}) }] : [])).slice(0, 100),
          session: { status: str(s.status) ?? 'unknown', channel: 'phone', legs: null },
          turns,
        },
      };
    },
  };
}
