/** Bounded, ID-only facts and deadline-bound service-role port for the public matcher. */
import { z } from 'zod';
import type { supabase } from '../../../supabase.js';
import { R1MeetJobError, R1_MEET_DB_ERROR } from '../jobs.js';
import { R1_PUBLIC_MAX_POOL_APPLICATIONS, type R1PublicApplicationFacts } from './match.js';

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
const mappingSchema = z.object({ id: uuid, external_job_id: id, status: z.string(), archived_at: z.string().nullable(),
  label: z.string().nullable() }).strict();
// The by-job read asks for live rows only (archived_at is null); an archived row in its answer is drift.
const liveMappingSchema = mappingSchema.extend({ archived_at: z.null() }).strict();
const stageSchema = z.object({ stage_id: id, milestone: z.string().nullable() }).strict();
const MAPPING_COLUMNS = 'id, external_job_id, status, archived_at, label';
/** At most this many applications (the pool bound of match.ts, 200 since 0153) and rows per read. */
const MAX = R1_PUBLIC_MAX_POOL_APPLICATIONS;
/**
 * At most this many ids go into one `.in()` filter (0153). The filter rides in the GET URL; 200
 * application ids (or 400 job ids) in one URL is 7-15 KB, past what a proxy in front of PostgREST
 * may accept, so the ids are read in chunks of 50 (about 2 KB of ids per URL) and the rows joined.
 */
export const R1_PUBLIC_IN_CHUNK = 50;
/** The ids in chunks of {@link R1_PUBLIC_IN_CHUNK}, in order. */
export function chunkR1PublicIds<T>(ids: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let at = 0; at < ids.length; at += R1_PUBLIC_IN_CHUNK) chunks.push(ids.slice(at, at + R1_PUBLIC_IN_CHUNK));
  return chunks;
}
export interface R1PublicApplicationView {
  readonly applicationId: string; readonly candidateId: string; readonly jobId: string | null;
  readonly stageId: string | null; readonly status: string | null;
  /** The Ashby job title, bounded and sanitised, when application.info carries one. */
  readonly title?: string | null;
}
/** The facts of one application plus the title the choice step may show (never logged). */
export type R1PublicApplicationFactsWithTitle = R1PublicApplicationFacts & { readonly title: string | null };

/**
 * The facts of up to 200 applications of one person (the pool's union), each from its FRESH
 * application.info view and our rows:
 *   - link: the `ashby_application_links` row of the application (provider ashby). The link's Ashby
 *     candidate id is NOT compared with the view's: Ashby is the truth for which person an
 *     application belongs to, so a merge of two Ashby records is never a refusal;
 *   - mappingEnabled: for a linked application, the link's own mapping is enabled and live, OR the
 *     live mapping of the same job is enabled (a job deleted and added again in Mission Control:
 *     0109 never re-points links; the 0151 refusal reads the same rule); for an unlinked one, the
 *     job's ONE live mapping is enabled. Archived rows of a job never make it ambiguous (production
 *     2026-12-01) and are never the row the 0144 import RPC binds to;
 *   - stageMilestone (only when the R1-stage rule is on);
 *   - title: the view's Ashby job title, else the live mapping's label (an admin-set job name).
 * Two links of one application, two LIVE mappings of one job (impossible under 0109) or a row the
 * read did not ask for -> R1PublicFactsAmbiguous (drift).
 */
export function createR1PublicMatchFactsStore(db: Db) {
  const rows = async <T>(query: PromiseLike<{ data: unknown; error: unknown }>, schema: z.ZodType<T>, max: number): Promise<T[]> => {
    try {
      const answer = await query;
      if (answer.error || !Array.isArray(answer.data)) throw failure();
      if (answer.data.length > max) throw new R1PublicFactsAmbiguous();
      return answer.data.map((r) => schema.parse(r));
    } catch (error) { if (error instanceof R1PublicFactsAmbiguous) throw error; throw failure(); }
  };
  // One read per chunk of ids, one after another; the rows of all chunks together stay under `max`.
  const chunked = async <T>(ids: readonly string[], read: (chunk: string[]) => PromiseLike<{ data: unknown; error: unknown }>,
    schema: z.ZodType<T>, max: number): Promise<T[]> => {
    const all: T[] = [];
    for (const chunk of chunkR1PublicIds(ids)) {
      all.push(...await rows(read(chunk), schema, max));
      if (all.length > max) throw new R1PublicFactsAmbiguous();
    }
    return all;
  };
  return Object.freeze({
    async facts(views: readonly R1PublicApplicationView[], requireR1Stage: boolean): Promise<readonly R1PublicApplicationFactsWithTitle[]> {
      if (views.length > MAX || new Set(views.map((v) => v.applicationId.toLowerCase())).size !== views.length) throw new R1PublicFactsAmbiguous();
      if (!views.length) return Object.freeze([]);
      const links = await chunked(views.map((v) => v.applicationId), (chunk) => db.from('ashby_application_links')
        .select('external_application_id, external_candidate_id, candidate_id, job_mapping_id, terminal_state')
        .eq('provider', 'ashby').in('external_application_id', chunk).limit(MAX + 1), linkSchema, MAX);
      const byApplication = new Map<string, z.infer<typeof linkSchema>>();
      for (const link of links) {
        const view = views.find((v) => v.applicationId === link.external_application_id);
        if (!view || byApplication.has(view.applicationId.toLowerCase())) throw new R1PublicFactsAmbiguous();
        byApplication.set(view.applicationId.toLowerCase(), link);
      }
      const mappingIds = [...new Set(links.flatMap((l) => l.job_mapping_id === null ? [] : [l.job_mapping_id]))];
      const linkedMappings = mappingIds.length ? await chunked(mappingIds, (chunk) => db.from('ashby_job_mappings')
        .select(MAPPING_COLUMNS).eq('provider', 'ashby').in('id', chunk).limit(MAX + 1), mappingSchema, MAX) : [];
      if (linkedMappings.some((m) => !mappingIds.includes(m.id))
        || new Set(linkedMappings.map((m) => m.id)).size !== linkedMappings.length) throw new R1PublicFactsAmbiguous();
      // Every job in play: the views' jobs and the jobs of the links' own mappings.
      const jobs = [...new Set([...views.flatMap((v) => v.jobId === null ? [] : [v.jobId]),
        ...linkedMappings.map((m) => m.external_job_id)])];
      const jobMappings = jobs.length ? await chunked(jobs, (chunk) => db.from('ashby_job_mappings')
        .select(MAPPING_COLUMNS).eq('provider', 'ashby').in('external_job_id', chunk)
        .is('archived_at', null).limit(MAX * 2 + 1), liveMappingSchema, MAX * 2) : [];
      const stageIds = [...new Set(views.flatMap((v) => v.stageId === null ? [] : [v.stageId]))];
      const stages = requireR1Stage && stageIds.length ? await chunked(stageIds, (chunk) => db.from('ashby_stage_catalog')
        .select('stage_id, milestone').in('stage_id', chunk).limit(MAX + 1), stageSchema, MAX) : [];
      if (jobMappings.some((m) => !jobs.includes(m.external_job_id))
        || stages.some((s) => !stageIds.includes(s.stage_id))
        || new Set(jobMappings.map((m) => m.id)).size !== jobMappings.length) throw new R1PublicFactsAmbiguous();
      const unique = <T>(list: readonly T[]): T | undefined => { if (list.length > 1) throw new R1PublicFactsAmbiguous(); return list[0]; };
      const live = (m: z.infer<typeof mappingSchema> | undefined) => m?.status === 'enabled' && m.archived_at === null;
      const liveOf = (job: string | null) => (job === null ? undefined : unique(jobMappings.filter((m) => m.external_job_id === job)));
      return Object.freeze(views.map((view) => {
        const link = byApplication.get(view.applicationId.toLowerCase());
        const own = link ? unique(linkedMappings.filter((m) => m.id === link.job_mapping_id)) : undefined;
        // A linked application: its own mapping, or the live row of that mapping's job (as 0151 SQL).
        // An unlinked one: the live row of its job. No link mapping at all is never mapped.
        const jobRow = link ? (own === undefined ? undefined : liveOf(own.external_job_id)) : liveOf(view.jobId);
        const mappingEnabled = link ? own !== undefined && (live(own) || live(jobRow)) : live(jobRow);
        const stage = unique(stages.filter((s) => s.stage_id === view.stageId));
        const title = sanitizeR1PublicTitle(view.title) ?? sanitizeR1PublicTitle(liveOf(view.jobId)?.label)
          ?? sanitizeR1PublicTitle(jobRow?.label) ?? sanitizeR1PublicTitle(own?.label);
        return Object.freeze({ applicationId: view.applicationId, status: view.status, jobId: view.jobId,
          stageId: view.stageId, stageMilestone: stage?.milestone ?? null, mappingEnabled,
          link: link ? Object.freeze({ candidateId: link.candidate_id, terminal: link.terminal_state !== null }) : null,
          title });
      }));
    },
  });
}

/** A title for the choice step: control and invisible characters dropped, spaces collapsed, at most 120 characters. */
export function sanitizeR1PublicTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  return [...text].slice(0, 120).join('');
}
