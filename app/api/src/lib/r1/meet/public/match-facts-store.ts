/** Bounded, ID-only facts and deadline-bound service-role port for the public matcher. */
import { z } from 'zod';
import type { supabase } from '../../../supabase.js';
import { R1MeetJobError, R1_MEET_DB_ERROR } from '../jobs.js';
import type { R1PublicApplicationFacts } from './match.js';

type Db = typeof supabase;
const failure = () => new R1MeetJobError(R1_MEET_DB_ERROR);
export class R1PublicFactsAmbiguous extends Error {
  constructor() { super('r1_public_facts_ambiguous'); }
}

/**
 * Apply the same admission check to helpers that own their own builders/RPCs. Started calls are
 * awaited, never raced against an abandoned timeout. Abort is best effort and is NOT rollback.
 * The caller must treat any failed create as uncertain, even when this port aborted its HTTP.
 */
export function bindR1PublicDbDeadline(db: Db, input: {
  readonly monotonicNow: () => number; readonly deadlineAt: number; readonly active?: () => boolean;
}) {
  const controller = new AbortController();
  const check = () => {
    const remaining = input.deadlineAt - input.monotonicNow();
    if (!Number.isFinite(remaining) || remaining <= 0 || controller.signal.aborted || input.active?.() === false) throw failure();
  };
  check();
  const timer = setTimeout(() => controller.abort(), Math.max(1, input.deadlineAt - input.monotonicNow()));
  timer.unref?.();
  // Preserve builder receivers; Supabase builders are mutable and many methods return themselves.
  const wrap = (value: any): any => {
    if (value === null || typeof value !== 'object') return value;
    // Native promises (including eager fake/adapter RPCs) have already started. Even if the
    // gate closes before assimilation, await their settlement before returning uncertainty.
    const started = value instanceof Promise;
    return new Proxy(value, { get(target, property) {
      if (property === 'then' && typeof target.then === 'function') return (resolve: any, reject: any) => {
        const run = async () => {
          if (!started) check();
          const query = typeof target.abortSignal === 'function' ? target.abortSignal(controller.signal) : target;
          const result = await query;
          check();
          return result;
        };
        return run().then(resolve, reject);
      };
      const member = Reflect.get(target, property, target);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => { check(); return wrap(member.apply(target, args)); };
    } });
  };
  return Object.freeze({ db: wrap(db) as Db, check, signal: controller.signal,
    dispose() { clearTimeout(timer); } });
}

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
const uuid = z.string().uuid();
const linkSchema = z.object({ external_application_id: id, external_candidate_id: id.nullable(),
  candidate_id: uuid.nullable(), job_mapping_id: uuid.nullable(), terminal_state: z.string().nullable() }).strict();
const mappingSchema = z.object({ id: uuid, external_job_id: id, status: z.string(), archived_at: z.string().nullable() }).strict();
// The by-job read asks for live rows only (archived_at is null); an archived row in its answer is drift.
const liveMappingSchema = mappingSchema.extend({ archived_at: z.null() }).strict();
const stageSchema = z.object({ stage_id: id, milestone: z.string().nullable() }).strict();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export interface R1PublicApplicationView {
  readonly applicationId: string; readonly candidateId: string; readonly jobId: string | null;
  readonly stageId: string | null; readonly status: string | null;
}

export function createR1PublicMatchFactsStore(db: Db) {
  const rows = async <T>(query: PromiseLike<{ data: unknown; error: unknown }>, schema: z.ZodType<T>, max: number): Promise<T[]> => {
    try {
      const answer = await query;
      if (answer.error || !Array.isArray(answer.data)) throw failure();
      if (answer.data.length > max) throw new R1PublicFactsAmbiguous();
      return answer.data.map((r) => schema.parse(r));
    } catch (error) { if (error instanceof R1PublicFactsAmbiguous) throw error; throw failure(); }
  };
  return Object.freeze({
    async facts(views: readonly R1PublicApplicationView[], requireR1Stage: boolean): Promise<readonly R1PublicApplicationFacts[]> {
      if (views.length > 10 || new Set(views.map((v) => v.applicationId.toLowerCase())).size !== views.length) throw new R1PublicFactsAmbiguous();
      if (!views.length) return Object.freeze([]);
      const links = await rows(db.from('ashby_application_links')
        .select('external_application_id, external_candidate_id, candidate_id, job_mapping_id, terminal_state')
        .eq('provider', 'ashby').in('external_application_id', views.map((v) => v.applicationId)).limit(11), linkSchema, 10);
      const byApplication = new Map<string, z.infer<typeof linkSchema>>();
      for (const link of links) {
        const view = views.find((v) => v.applicationId === link.external_application_id);
        if (!view || byApplication.has(view.applicationId.toLowerCase())
          || (link.external_candidate_id !== null && !same(link.external_candidate_id, view.candidateId))) throw new R1PublicFactsAmbiguous();
        byApplication.set(view.applicationId.toLowerCase(), link);
      }
      const mappingIds = [...new Set(links.flatMap((l) => l.job_mapping_id === null ? [] : [l.job_mapping_id]))];
      const jobs = [...new Set(views.filter((v) => !byApplication.has(v.applicationId.toLowerCase())).flatMap((v) => v.jobId === null ? [] : [v.jobId]))];
      const linkedMappings = mappingIds.length ? await rows(db.from('ashby_job_mappings')
        .select('id, external_job_id, status, archived_at').eq('provider', 'ashby').in('id', mappingIds).limit(11), mappingSchema, 10) : [];
      // An unlinked application's mapping is the ONE live row of its job. A job may also keep any
      // number of archived rows (0109's uq_ashby_job_mappings_live_job is partial: archived_at is
      // null), so they are left out here, or they would make the job ambiguous (production
      // 2026-12-01). This is the same row the 0144 import RPC binds the new link to (enabled and
      // archived_at is null). Only archived rows -> no row -> not mapped. Two live rows of one job (impossible
      // under the index) still answer ambiguous below. A LINKED application keeps its link's mapping
      // by id (linkedMappings above), archived or not; mappingEnabled then requires archived_at null.
      const jobMappings = jobs.length ? await rows(db.from('ashby_job_mappings')
        .select('id, external_job_id, status, archived_at').eq('provider', 'ashby').in('external_job_id', jobs)
        .is('archived_at', null).limit(11), liveMappingSchema, 10) : [];
      const stageIds = [...new Set(views.flatMap((v) => v.stageId === null ? [] : [v.stageId]))];
      const stages = requireR1Stage && stageIds.length ? await rows(db.from('ashby_stage_catalog')
        .select('stage_id, milestone').in('stage_id', stageIds).limit(11), stageSchema, 10) : [];
      if (linkedMappings.some((m) => !mappingIds.includes(m.id))
        || jobMappings.some((m) => !jobs.includes(m.external_job_id))
        || stages.some((s) => !stageIds.includes(s.stage_id))
        || new Set(linkedMappings.map((m) => m.id)).size !== linkedMappings.length
        || new Set(jobMappings.map((m) => m.id)).size !== jobMappings.length) throw new R1PublicFactsAmbiguous();
      const unique = <T>(list: readonly T[]): T | undefined => { if (list.length > 1) throw new R1PublicFactsAmbiguous(); return list[0]; };
      return Object.freeze(views.map((view) => {
        const link = byApplication.get(view.applicationId.toLowerCase());
        const mapping = unique(link ? linkedMappings.filter((m) => m.id === link.job_mapping_id)
          : jobMappings.filter((m) => m.external_job_id === view.jobId));
        const stage = unique(stages.filter((s) => s.stage_id === view.stageId));
        return Object.freeze({ applicationId: view.applicationId, status: view.status, jobId: view.jobId,
          stageId: view.stageId, stageMilestone: stage?.milestone ?? null,
          mappingEnabled: mapping?.status === 'enabled' && mapping.archived_at === null,
          link: link ? Object.freeze({ candidateId: link.candidate_id, terminal: link.terminal_state !== null }) : null });
      }));
    },
  });
}
