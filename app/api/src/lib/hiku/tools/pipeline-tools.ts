/**
 * Ask Hiku, calibration slice 1 (item 3): `job.pipeline`, "where is everyone in this job and why".
 *
 * One read tool, job-scoped:
 *   - the eight groups the Candidates page shows, over the WHOLE job (POST /api/candidates/facets with the
 *     job filter, the user's own token: an interviewer's counts are their own candidates, exactly as their
 *     list shows them), the Disconnected sub-statuses, and the scored people's verdict by what the talent
 *     team did in Ashby (the facets' TA group);
 *   - for the "In process" group, one plain reason per person and per reason the count, the next call time
 *     and whether HIKU will call them without anyone acting (pipeline-store.ts: the latest phone screening
 *     row, callbacks, the do-not-call register, Ashby's archive; the same scope, read with the service role);
 *   - optionally the names of one group (POST /api/candidates/page with the job and the group: the list's
 *     own rows, at most 50).
 * Whether calling is halted comes from GET /api/phone/halt-state; the job's name from the jobs list.
 *
 * What none of these reads says is listed in `not_derived`, so the model says it does not know rather than
 * inventing a cause (why Ashby archived someone; whether a daily cap or the calling hours will move a due
 * call). Nothing here writes anything. The stored summary holds counts and codes only (R68: no name).
 */

import { z } from 'zod';
import { CANDIDATE_GROUP_LABEL, CANDIDATE_GROUP_ORDER, disconnectedSubLabel, type CandidateGroup } from '../../candidate-facts/candidate-group.js';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { HIKU_READ_ROUTES, UUID_PARAM_RE } from '../route-client.js';
import {
  classifyInProcess,
  PIPELINE_REASON_WORDS,
  PIPELINE_REASONS,
  type HikuPipelineFacts,
  type HikuPipelineReader,
  type HikuPipelineReason,
} from '../pipeline-store.js';
import type { HikuHandlerResult, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import { ashbyDecisionOf, VERDICT_WORDS } from './candidate-shapers.js';
import { candRef, mArr, mCount, mObj, mUuid } from './monitor-shapers.js';
import { istStamp, personName } from './person-text.js';
import { cleanText } from './shapers.js';

export const HIKU_PIPELINE_ROUTES = Object.freeze({
  facets: { method: 'POST', template: '/api/candidates/facets', params: {} },
  listPage: { method: 'POST', template: '/api/candidates/page', params: {} },
  haltState: HIKU_READ_ROUTES.phoneHaltState,
  ashbyJobs: { method: 'GET', template: '/api/candidates/ashby-jobs', params: {} },
} as const satisfies Record<string, HikuRouteSpec>);

export interface HikuPipelineToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  /** The phone facts of the job's "In process" people (pipeline-store.ts; a fixture in the evaluation). */
  facts: HikuPipelineReader;
  clock: () => number;
}

export const PIPELINE_NAMES_MAX = 50;
const R = HIKU_PIPELINE_ROUTES;
const uuid = z.string().length(36).regex(UUID_PARAM_RE);

const input = z
  .object({
    job_id: uuid,
    group: z.enum(CANDIDATE_GROUP_ORDER).optional(),
  })
  .strict();

type PipelineArgs = z.infer<typeof input>;

/** What the reads cannot tell (said, never guessed). */
export const PIPELINE_NOT_DERIVED = Object.freeze([
  'why Ashby archived anyone (the archive reason is not on these reads)',
  'whether the daily dial cap or the calling hours (09:00 to 21:00 IST) will push a due call later than its time',
]);
const NOT_DERIVED_REASONS = 'the reason each person is still in process (the phone records could not be read just now)';
const NOT_DERIVED_HALT = 'whether all calling is halted (the halt state could not be read), so whether due calls will go out';

type Obj = Record<string, unknown>;

async function optional(read: Promise<HikuHandlerResult>): Promise<{ raw: unknown | null; stop: HikuHandlerResult | null }> {
  const result = await read;
  if (result.status === 'ok') return { raw: result.raw, stop: null };
  if (result.status === 'rate_limited' || (result.status === 'failed' && result.code === 'loopback_limit')) return { raw: null, stop: result };
  return { raw: null, stop: null };
}

export interface PipelineRaw {
  job_id: string;
  group: CandidateGroup | null;
  role: string;
  facets: unknown;
  halt: unknown | null;
  jobs: unknown | null;
  list: unknown | null;
  facts: HikuPipelineFacts | null;
}

function jobName(jobs: unknown, jobId: string): string | null {
  for (const item of mArr(mObj(jobs)?.jobs, 2_000)) {
    const j = mObj(item);
    if (j && mUuid(j.id) === jobId) return cleanText(j.name, 120);
  }
  return null;
}

/** The shaped answer (pure; exported for the tests). */
export function shapeJobPipeline(raw: unknown): HikuShapedResult {
  const r = (mObj(raw) ?? {}) as Partial<PipelineRaw>;
  const jobId = typeof r.job_id === 'string' ? r.job_id : '';
  const f = mObj(r.facets) ?? {};
  const groupsRaw = mObj(f.group) ?? {};
  const groups = CANDIDATE_GROUP_ORDER.map((g) => ({ group: CANDIDATE_GROUP_LABEL[g], count: mCount(groupsRaw[g]) ?? 0 }));
  const disconnected = Object.entries(mObj(f.group_sub) ?? {})
    .map(([sub, n]) => ({ as: disconnectedSubLabel(sub), count: mCount(n) ?? 0 }))
    .filter((d) => d.count > 0);
  const rec = mObj(f.recommendation) ?? {};
  const ta = mObj(f.ta_decision);
  const scored = (['advance', 'hold', 'reject'] as const).map((k) => {
    const total = mCount(rec[k]) ?? 0;
    const t = ta ? mObj(ta[k]) : null;
    return t
      ? { verdict: VERDICT_WORDS[k], total, accepted: mCount(t.accepted) ?? 0, rejected: mCount(t.rejected) ?? 0, pending: mCount(t.pending) ?? 0, unknown: mCount(t.untracked) ?? 0 }
      : { verdict: VERDICT_WORDS[k], total, accepted: null, rejected: null, pending: null, unknown: total };
  });
  const admission = mObj(mObj(r.halt)?.admission);
  const halted = admission && typeof admission.halted === 'boolean' ? admission.halted : null;
  const facts = r.facts ?? null;
  const mapping = facts?.mapping ?? null;
  const live = mapping !== null && !mapping.archived && mapping.status === 'enabled';
  const jobStatus = !mapping ? null : mapping.archived ? 'archived' : mapping.status === 'enabled' ? 'live' : mapping.status === 'paused' ? 'paused' : 'not live';

  const notDerived: string[] = [...PIPELINE_NOT_DERIVED];
  if (halted === null) notDerived.push(NOT_DERIVED_HALT);

  // The In process reasons.
  const verdicts = new Map<string, ReturnType<typeof classifyInProcess>>();
  let inProcess: Obj | null = null;
  if (facts && mapping) {
    const buckets = new Map<HikuPipelineReason, { count: number; will: number; unsure: number; paused: number; haltedN: number; first: string | null; last: string | null; codes: Set<string> }>();
    for (const p of facts.inProcess) {
      const v = classifyInProcess(p, { live, halted });
      verdicts.set(p.candidateId, v);
      const b = buckets.get(v.reason) ?? { count: 0, will: 0, unsure: 0, paused: 0, haltedN: 0, first: null, last: null, codes: new Set<string>() };
      b.count += 1;
      if (v.willBeCalled === true) b.will += 1;
      if (v.willBeCalled === null) b.unsure += 1;
      if (v.heldBy === 'job_paused') b.paused += 1;
      if (v.heldBy === 'calling_halted') b.haltedN += 1;
      if (v.nextCallAt) {
        if (!b.first || v.nextCallAt < b.first) b.first = v.nextCallAt;
        if (!b.last || v.nextCallAt > b.last) b.last = v.nextCallAt;
      }
      if (v.codes && b.codes.size < 5) b.codes.add(v.codes);
      buckets.set(v.reason, b);
    }
    const listTotal = groups[0].count;
    inProcess = {
      total_on_the_list: listTotal,
      examined: facts.inProcess.length,
      ...(facts.truncated ? { truncated: true } : {}),
      ...(facts.inProcess.length !== listTotal ? { note: 'the reasons cover the people read just now; the list count above is the Candidates page count (they can differ by a few while the list catches up)' } : {}),
      by_reason: PIPELINE_REASONS.filter((k) => buckets.has(k)).map((k) => {
        const b = buckets.get(k)!;
        return {
          reason: k,
          words: PIPELINE_REASON_WORDS[k],
          count: b.count,
          will_be_called_without_anyone_acting: b.will,
          ...(b.unsure > 0 ? { not_known_if_called: b.unsure } : {}),
          ...(b.paused > 0 ? { held_because_job_paused: b.paused } : {}),
          ...(b.haltedN > 0 ? { held_because_calling_halted: b.haltedN } : {}),
          next_call_ist_earliest: istStamp(b.first),
          next_call_ist_latest: istStamp(b.last),
          ...(b.codes.size > 0 ? { codes: [...b.codes] } : {}),
        };
      }),
    };
  } else {
    notDerived.push(NOT_DERIVED_REASONS);
  }

  // The names of one group, as the list shows them.
  const untrusted: Array<{ source: string; text: string }> = [];
  let people: Obj | null = null;
  if (r.group) {
    const page = mObj(r.list);
    const list: Obj[] = [];
    for (const item of mArr(page?.rows, PIPELINE_NAMES_MAX + 10)) {
      if (list.length >= PIPELINE_NAMES_MAX) break;
      const row = mObj(item);
      const ref = candRef(row?.id);
      if (!row || !ref) continue;
      const who = personName(row.name);
      if (who.unusual && who.text) untrusted.push({ source: 'candidate_name', text: `${ref}: ${who.text}` });
      const v = verdicts.get(mUuid(row.id) ?? '');
      const verdict = typeof row.latest_recommendation === 'string' ? VERDICT_WORDS[row.latest_recommendation] ?? null : null;
      list.push({
        ref,
        name: who.name,
        ...(who.unusual ? { name_unusual: true } : {}),
        verdict,
        ashby_decision: ashbyDecisionOf(row.ta_decision),
        ...(v ? { reason: PIPELINE_REASON_WORDS[v.reason], next_call_ist: istStamp(v.nextCallAt), will_be_called_without_anyone_acting: v.willBeCalled } : {}),
      });
    }
    const total = mCount(page?.total);
    people = page
      ? { group: CANDIDATE_GROUP_LABEL[r.group], total, shown: list.length, more_not_shown: total !== null && total > list.length, people: list }
      : { group: CANDIDATE_GROUP_LABEL[r.group], could_not_read: true };
  }

  const scope = r.role === 'admin' ? 'everyone in this job' : 'your own candidates in this job, as your Candidates list shows them';
  const data = {
    job: jobName(r.jobs, jobId),
    job_status: jobStatus,
    scope,
    counted_over: 'the whole job: every candidate the Candidates list holds for it, whatever day they came in (not a page, not a date range)',
    as_of_ist: istStamp(f.facts_as_of),
    total: mCount(f.group_total),
    groups,
    ...(disconnected.length > 0 ? { disconnected_by: disconnected } : {}),
    ...((mCount(f.group_pending) ?? 0) > 0 ? { not_grouped_yet: mCount(f.group_pending) } : {}),
    scored_by_ashby_decision: scored,
    scored_is: "by Christy's verdict, whatever group the page shows now: a Select who has moved on in Ashby (Advanced, Hired) is counted here too",
    ashby_decision_is: 'accepted: moved past Christy or hired in Ashby; rejected: archived in Ashby; pending: still at Christy or earlier; unknown: no tracked Ashby application',
    calling_halted: halted,
    in_process: inProcess,
    ...(people ? { group_list: people } : {}),
    not_derived: notDerived,
  };
  const summary = {
    job_id: jobId,
    total: data.total,
    groups: Object.fromEntries(groups.map((g) => [g.group, g.count])),
    in_process_reasons: inProcess ? Object.fromEntries((inProcess.by_reason as Obj[]).map((b) => [b.reason, b.count])) : null,
    calling_halted: halted,
    job_status: jobStatus,
  };
  return { data, ...(untrusted.length > 0 ? { untrusted } : {}), summary };
}

export function createPipelineTools(deps: HikuPipelineToolDeps): HikuToolDefinition[] {
  const call = (route: HikuRouteSpec, body: unknown, ctx: HikuToolContext) => deps.routes.call(route.method, route.template, {}, body, ctx);
  return [
    {
      name: 'job.pipeline',
      class: 'read',
      roles: ['admin', 'interviewer'],
      capability: 'reads',
      description: `THE tool for a question about ONE job ("where is everyone in <job>", "why are these people in progress and not dialled", "how is <job> doing"): job_id is the job's mapping id (job_id on candidates.search rows, id on ashby.list_mappings). Counts over the WHOLE job (never a page or a date range), as the Candidates page groups them (In process, Select, Borderline, Reject, No response, Disconnected, Advanced, Hired), with the Disconnected sub-statuses; for In process, one plain reason per person counted by reason (no answer and retry due, hung up early and retry due, callback booked, waiting for the first call, no usable number, duplicate, do not call, archived, other) with the next call time (IST) and how many HIKU will call without anyone acting (none while the job is paused or calling is halted); scored people's verdicts split by what the talent team did in Ashby; whether calling is halted; and not_derived: what these reads cannot tell (say you do not know those, never guess a cause). Optional group (in_process, select, borderline, reject, no_response, disconnected, advanced, hired) lists up to ${PIPELINE_NAMES_MAX} names of that group. An interviewer sees their own candidates only, as on their list.`,
      input,
      label: 'Reading where everyone in the job is',
      handler: async (args: PipelineArgs, ctx) => {
        const jobId = args.job_id.toLowerCase();
        // The user's own list first: while it is off or not ready the tool says so and reads nothing else.
        const facets = await call(R.facets, { job: jobId, rubric_group: '0' }, ctx);
        if (facets.status !== 'ok') {
          return facets.status === 'failed' && facets.code === 'not_found' ? { status: 'failed', code: 'list_unavailable' } : facets;
        }
        const ownerId = ctx.role === 'admin' ? null : ctx.userId;
        const [halt, jobs, list, facts] = await Promise.all([
          optional(call(R.haltState, undefined, ctx)),
          optional(call(R.ashbyJobs, undefined, ctx)),
          args.group ? optional(call(R.listPage, { job: jobId, group: args.group, page: '1', size: '50' }, ctx)) : Promise.resolve({ raw: null, stop: null }),
          deps.facts({ jobId, ownerId }).catch(() => null),
        ]);
        for (const r of [halt, jobs, list]) if (r.stop) return r.stop;
        if (facts && facts.mapping === null) return { status: 'failed', code: 'job_not_found' };
        const raw: PipelineRaw = { job_id: jobId, group: args.group ?? null, role: ctx.role, facets: facets.raw, halt: halt.raw, jobs: jobs.raw, list: list.raw, facts };
        return { status: 'ok', httpStatus: facets.httpStatus, raw };
      },
      shaper: (raw) => shapeJobPipeline(raw),
    },
  ];
}
