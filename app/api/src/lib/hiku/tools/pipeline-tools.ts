/**
 * Ask Hiku, calibration slice 1 (item 3): `job.pipeline`, "where is everyone in this job and why".
 *
 * One read tool, job-scoped:
 *   - the eight groups the Candidates page shows, over the WHOLE job (POST /api/candidates/facets with the
 *     job filter, the user's own token: exactly what their list shows them), the Disconnected sub-statuses, and the scored people's verdict by what the talent
 *     team did in Ashby (the facets' TA group);
 *   - for the "In process" group, one plain reason per person and per reason the count, the next call time
 *     and whether HIKU will call them without anyone acting (pipeline-store.ts: the latest phone screening
 *     row, callbacks, the do-not-call register, Ashby's archive; the same scope, read with the service role);
 *   - optionally the names of one group (POST /api/candidates/page with the job and the group: the list's
 *     own rows, at most 50).
 * Whether calling is halted comes from GET /api/phone/halt-state; the job's name from the jobs list.
 *
 * What none of these reads says is listed in `not_derived`, so the model says it does not know rather than
 * inventing a cause (why Ashby archived someone; whether the fleet's daily cap or the calls running will move a
 * due call). Calibration slice 3: each In process person's last dial (time and outcome), their dials this cycle
 * and today (IST), and the next try worked out from the dialler's own rules (pipeline-store.ts nextTryOf: the
 * calling hours, two tries a day, the 5-hour same-day gap, the three-dial limit), never a time in the past
 * shown as "next". Nothing here writes anything. The stored summary holds counts and codes only (R68: no name).
 */

import { z } from 'zod';
import { CANDIDATE_GROUP_LABEL, CANDIDATE_GROUP_ORDER, disconnectedSubLabel, type CandidateGroup } from '../../candidate-facts/candidate-group.js';
import { isOwnerLimited, ownerFilterOf } from '../../rbac.js';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { HIKU_READ_ROUTES, UUID_PARAM_RE } from '../route-client.js';
import {
  classifyInProcess,
  NEXT_TRY_RULES,
  NEXT_TRY_WORDS,
  PIPELINE_IN_PROCESS_MAX,
  PIPELINE_REASON_WORDS,
  PIPELINE_REASONS,
  type HikuPipelineFacts,
  type HikuPipelineReader,
  type HikuNextTryRule,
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

/** A job named in words (slice 1 review): matched on the user's own jobs list, case and spacing ignored. */
export const JOB_NAME_MAX = 120;

const input = z
  .object({
    job_id: uuid.optional(),
    job_name: z.string().trim().min(2).max(JOB_NAME_MAX).refine((v) => !v.includes('\u0000'), 'no NUL').optional(),
    group: z.enum(CANDIDATE_GROUP_ORDER).optional(),
  })
  .strict()
  .refine((v) => (v.job_id === undefined) !== (v.job_name === undefined), { message: 'exactly one of job_id and job_name' });

type PipelineArgs = z.infer<typeof input>;

/**
 * What these reads can never tell. Slice 1 review: said only when the question turns on it (a cause, a
 * time), never as a standing caveat.
 */
export const PIPELINE_CANNOT_TELL = Object.freeze({
  archive_reason: 'why Ashby archived anyone (db.query reads the written archive reason)',
  call_time_shifts: 'whether something these reads cannot see holds a call or makes it later than next_call_ist: the fleet\'s daily dial cap, the calls already running, the routing lane switches (cold / warm), the WhatsApp step before a cold call, consent missing or expired, a resume not yet ready, another application of the same person dialled today (the calling hours, two tries a day, the 5-hour gap after the last try, the three-dial limit, the no-answer budget and a New Lead / Hello Christy move are applied in next_try)',
});

/** Calibration slice 3: the outcome of a dial in plain words (the code itself when it has none). */
export const DIAL_OUTCOME_WORDS: Readonly<Record<string, string>> = Object.freeze({
  no_answer: 'no answer',
  busy: 'busy',
  voicemail: 'voicemail',
  abandoned_pre_disclosure: 'hung up early',
  disconnected: 'call dropped',
  declined: 'not interested',
  completed: 'screening finished',
  consent_failed: 'consent step failed on our side',
  callback_deferred: 'asked to be called later',
  window_closed: 'the calling hours closed first',
  provider_error: 'the call did not go through (provider)',
  cancelled: 'cancelled',
  opt_out: 'opted out',
  wrong_number: 'wrong number',
});

function dialOutcomeWords(outcome: string | null, answered: boolean): string {
  if (outcome === null) return answered ? 'answered' : 'not yet classified';
  return DIAL_OUTCOME_WORDS[outcome] ?? outcome.slice(0, 40);
}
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
  /** Slice 1 review: a name that did not point at exactly one job: the matches (none, or several). */
  matches?: HikuJobMatch[];
  job_name_asked?: string;
  job_id: string;
  group: CandidateGroup | null;
  role: string;
  facets: unknown;
  halt: unknown | null;
  jobs: unknown | null;
  list: unknown | null;
  facts: HikuPipelineFacts | null;
  /** Calibration slice 3: the instant the answer was read (the next tries are worked out from it). */
  now_ms?: number;
}

function jobName(jobs: unknown, jobId: string): string | null {
  for (const item of mArr(mObj(jobs)?.jobs, 2_000)) {
    const j = mObj(item);
    if (j && mUuid(j.id) === jobId) return cleanText(j.name, 120);
  }
  return null;
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Words a person adds around a job's name that are not part of it (slice 1 review: the owner's wording). */
const JOB_FILLER: ReadonlySet<string> = new Set(['role', 'job', 'position', 'opening', 'vacancy', 'the', 'for', 'a', 'an', 'of', 'and', 'in', 'on', 'my', 'our']);

/** A word's stem for matching: a plural s (and -ies) dropped; short words (US, AI) kept as they are. */
export function wordStem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** The distinct stems of a name, filler left out. */
export function jobWords(text: string, dropFiller = true): Set<string> {
  return new Set(fold(text).split(' ').filter((w) => w !== '' && !(dropFiller && JOB_FILLER.has(w))).map(wordStem));
}

export interface HikuJobMatch {
  job_id: string;
  name: string;
  status: string | null;
  /** Not every word asked for is in this job's name: one of the closest, offered as a choice. */
  near?: true;
}

/**
 * The user's jobs a name points at (slice 1 review, the owner's own wording: "us program advisors ai
 * programs role" for "Program Advisor - US (AI Programs)"). Words compared by stem, in any order, filler
 * ("role", "job", "the" ...) ignored:
 *   1. a name equal to a job's (case, spacing and punctuation ignored) wins alone;
 *   2. else every job holding ALL the remaining words. Exactly one resolves; two or more (siblings that
 *      differ by one word, US / India, AI / Non-AI) are all returned, never one picked silently;
 *   3. else the closest jobs by shared words, marked `near`, so Hiku offers them instead of saying the job
 *      does not exist. None share a word: no match.
 * At most 10.
 */
export function matchJobs(jobs: unknown, name: string): HikuJobMatch[] {
  const want = fold(name);
  const words = jobWords(name);
  const all: Array<HikuJobMatch & { key: string; words: Set<string> }> = [];
  for (const item of mArr(mObj(jobs)?.jobs, 2_000)) {
    const j = mObj(item);
    const id = mUuid(j?.id);
    const n = cleanText(j?.name, JOB_NAME_MAX);
    if (!j || !id || !n) continue;
    all.push({ job_id: id, name: n, status: typeof j.status === 'string' ? j.status.slice(0, 20) : null, key: fold(n), words: jobWords(n, false) });
  }
  const strip = ({ key: _key, words: _words, ...m }: HikuJobMatch & { key: string; words: Set<string> }): HikuJobMatch => m;
  const exact = all.filter((j) => j.key === want);
  if (exact.length > 0) return exact.slice(0, 10).map(strip);
  if (words.size === 0) return [];
  const full = all.filter((j) => [...words].every((w) => j.words.has(w)));
  if (full.length > 0) return full.slice(0, 10).map(strip);
  const scored = all
    .map((j) => ({ j, shared: [...words].filter((w) => j.words.has(w)).length }))
    .filter((x) => x.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.j.name.localeCompare(b.j.name));
  return scored.slice(0, 5).map((x) => ({ ...strip(x.j), near: true as const }));
}

/** The shaped answer (pure; exported for the tests). */
export function shapeJobPipeline(raw: unknown): HikuShapedResult {
  const r = (mObj(raw) ?? {}) as Partial<PipelineRaw>;
  if (Array.isArray(r.matches)) {
    const matches = r.matches;
    return {
      data: {
        job_resolved: false,
        job_name_asked: typeof r.job_name_asked === 'string' ? r.job_name_asked : null,
        matches,
        next: matches.length === 0
          ? 'no job you can see shares a word with that name: say so, and ask which job they mean'
          : matches.some((m) => m.near)
            ? 'no job holds every word asked for; these are the closest: offer them as choices (never say the job does not exist), or call again with the job_id of the one the user clearly meant'
            : 'several jobs match: offer them as choices, or call again with the job_id of the one the user clearly meant',
      },
      summary: { job_resolved: false, matches: matches.length },
    };
  }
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

  const notDerived: string[] = [];
  if (halted === null) notDerived.push(NOT_DERIVED_HALT);

  // The In process reasons.
  const verdicts = new Map<string, ReturnType<typeof classifyInProcess>>();
  let inProcess: Obj | null = null;
  const nowMs = typeof r.now_ms === 'number' && Number.isFinite(r.now_ms) ? r.now_ms : undefined;
  if (facts && mapping) {
    type Bucket = {
      count: number; will: number; unsure: number; paused: number; haltedN: number; first: string | null; last: string | null; codes: Set<string>;
      lastDialFirst: string | null; lastDialLast: string | null; triedToday: number; tries: Map<HikuNextTryRule, number>;
    };
    const buckets = new Map<HikuPipelineReason, Bucket>();
    for (const p of facts.inProcess) {
      const v = classifyInProcess(p, { live, halted, retrySlotOn: facts.retrySlotOn === true, ...(nowMs !== undefined ? { now: nowMs } : {}) });
      verdicts.set(p.candidateId, v);
      const b = buckets.get(v.reason) ?? { count: 0, will: 0, unsure: 0, paused: 0, haltedN: 0, first: null, last: null, codes: new Set<string>(), lastDialFirst: null, lastDialLast: null, triedToday: 0, tries: new Map() };
      const dialAt = v.lastDial?.at ?? null;
      if (dialAt) {
        if (!b.lastDialFirst || dialAt < b.lastDialFirst) b.lastDialFirst = dialAt;
        if (!b.lastDialLast || dialAt > b.lastDialLast) b.lastDialLast = dialAt;
      }
      if ((v.dialsTodayIst ?? 0) > 0) b.triedToday += 1;
      if (v.nextTry) b.tries.set(v.nextTry, (b.tries.get(v.nextTry) ?? 0) + 1);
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
    // Slice 1 review: the data API may cap a read at 1,000 rows, so the list's own count decides.
    const truncated = facts.inProcess.length >= PIPELINE_IN_PROCESS_MAX && listTotal > facts.inProcess.length;
    inProcess = {
      total_on_the_list: listTotal,
      examined: facts.inProcess.length,
      ...(truncated ? { truncated: true } : {}),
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
          ...(b.lastDialLast ? { last_dial_ist_earliest: istStamp(b.lastDialFirst), last_dial_ist_latest: istStamp(b.lastDialLast) } : {}),
          ...(nowMs !== undefined && b.lastDialLast ? { dialled_today_ist: b.triedToday } : {}),
          ...(b.tries.size > 0 ? { next_try: NEXT_TRY_RULES.filter((k) => b.tries.has(k)).map((k) => ({ rule: k, words: NEXT_TRY_WORDS[k], count: b.tries.get(k) })) } : {}),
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
        // Calibration slice 3: when they were last tried, how, how often, and what the dialler allows next.
        ...(v && v.lastDial ? { last_dial_ist: istStamp(v.lastDial.at), last_dial_outcome: dialOutcomeWords(v.lastDial.outcome, v.lastDial.answered) } : {}),
        ...(v && typeof v.dialsThisCycle === 'number' ? { dials_this_cycle: v.dialsThisCycle } : {}),
        ...(v && typeof v.dialsTodayIst === 'number' ? { dials_today_ist: v.dialsTodayIst } : {}),
        ...(v && v.nextTry ? { next_try: NEXT_TRY_WORDS[v.nextTry] } : {}),
      });
    }
    const total = mCount(page?.total);
    people = page
      ? { group: CANDIDATE_GROUP_LABEL[r.group], total, shown: list.length, more_not_shown: total !== null && total > list.length, people: list }
      : { group: CANDIDATE_GROUP_LABEL[r.group], could_not_read: true };
  }

  // Slice 1 review (q18): the scope is in the total's own name, so it cannot be dropped: a person limited to
  // their own records (lib/rbac.ts; none of today's roles) never hears their counts called "the whole job".
  const wholeJob = !isOwnerLimited(r.role);
  const scope = wholeJob ? 'everyone in this job' : 'ONLY your own candidates in this job, as your Candidates list shows them (never call these the whole job)';
  const totalKey = wholeJob ? 'everyone_in_this_job' : 'your_candidates_in_this_job';
  const data = {
    job: jobName(r.jobs, jobId),
    // Slice 1 review: a job found from the user's words is named in the reply, so they can see which.
    ...(typeof r.job_name_asked === 'string' ? { job_found_from_your_words: r.job_name_asked, say_which_job: 'name this job (job) in the reply' } : {}),
    job_status: jobStatus,
    scope,
    counted_over: wholeJob
      ? 'the whole job: every candidate the Candidates list holds for it, whatever day they came in (not a page, not a date range)'
      : 'all of your own candidates in this job, whatever day they came in (not a page, not a date range; other people\'s candidates are not counted)',
    as_of_ist: istStamp(f.facts_as_of),
    [totalKey]: mCount(f.group_total),
    groups,
    ...(disconnected.length > 0 ? { disconnected_by: disconnected } : {}),
    ...((mCount(f.group_pending) ?? 0) > 0 ? { not_grouped_yet: mCount(f.group_pending) } : {}),
    scored_by_ashby_decision: scored,
    scored_is: "by Christy's verdict, whatever group the page shows now: a Select who has moved on in Ashby (Advanced, Hired) is counted here too",
    ashby_decision_is: 'accepted: moved past Christy or hired in Ashby; rejected: archived in Ashby; pending: still at Christy or earlier; unknown: no tracked Ashby application',
    calling_halted: halted,
    in_process: inProcess,
    ...(inProcess && nowMs !== undefined ? {
      next_call_is: 'next_call_ist is the booked time for a callback; otherwise it is the EARLIEST time the dialler\'s own rules that these reads see allow (calling hours 09:00 to 21:00 IST, at most two tries a day, a same-day second try no sooner than 5 hours after the last, a re-dial on a later day at the person\'s own time between 10:00 and 20:00 IST, three dials a cycle); gates these reads cannot see (cannot_tell) can still hold it. null with next_try "due now" means due already but not dialled: whether it will be called is then not known. last_dial_ist says when they were last tried.',
    } : {}),
    ...(people ? { group_list: people } : {}),
    // Only what could not be read this time; the standing limits are in cannot_tell (say them only when
    // the question turns on them).
    ...(notDerived.length > 0 ? { not_derived: notDerived } : {}),
    cannot_tell: PIPELINE_CANNOT_TELL,
  };
  const summary = {
    job_id: jobId,
    total: mCount(f.group_total),
    scope: wholeJob ? 'job' : 'own',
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
      description: `THE tool for a question about ONE job ("where is everyone in <job>", "why are these people in progress and not dialled", "how is <job> doing"). Name the job either way, exactly one: job_name (the job's name as the user said it; matched on the user's own jobs list; if it matches none or several, the answer lists the matches instead: offer them as choices) or job_id (a job_id from candidates.search or an earlier answer). Counts over the WHOLE job (never a page or a date range), as the Candidates page groups them (In process, Select, Borderline, Reject, No response, Disconnected, Advanced, Hired), with the Disconnected sub-statuses; for In process, one plain reason per person counted by reason (no answer and retry due, hung up early and retry due, missed callback and new call due, callback booked, waiting for the first call, call attempts used up, no usable number, duplicate, do not call, archived, other) with the last dial (time and outcome), the dials today, the next call time (IST, the earliest the dialler's own rules allow, with next_try saying which rule) and how many HIKU will call without anyone acting (none while the job is paused or calling is halted); scored people's verdicts split by what the talent team did in Ashby; whether calling is halted. cannot_tell lists what these reads never show: mention it only when the question turns on it, and never guess a cause. Optional group (in_process, select, borderline, reject, no_response, disconnected, advanced, hired) lists up to ${PIPELINE_NAMES_MAX} names of that group. A job found from a name is named in the reply (job), and a near match is offered as a choice, never taken as the job or as proof that it does not exist.`,
      input,
      label: 'Reading where everyone in the job is',
      handler: async (args: PipelineArgs, ctx) => {
        // Slice 1 review: a job by name is resolved on the user's own jobs list (one read, reused below).
        let jobsFirst: { raw: unknown | null; stop: HikuHandlerResult | null } | null = null;
        let jobId = args.job_id?.toLowerCase() ?? '';
        let askedName: string | null = null;
        if (args.job_name !== undefined) {
          const jobs = await call(R.ashbyJobs, undefined, ctx);
          if (jobs.status !== 'ok') return jobs.status === 'failed' && jobs.code === 'not_found' ? { status: 'failed', code: 'list_unavailable' } : jobs;
          const matches = matchJobs(jobs.raw, args.job_name);
          // Only one job holding every word resolves; a single near match is still offered as a choice.
          if (matches.length !== 1 || matches[0].near) {
            return { status: 'ok', httpStatus: jobs.httpStatus, raw: { matches, job_name_asked: args.job_name.slice(0, JOB_NAME_MAX), job_id: '' } };
          }
          jobId = matches[0].job_id;
          jobsFirst = { raw: jobs.raw, stop: null };
          askedName = args.job_name.slice(0, JOB_NAME_MAX);
        }
        // The user's own list first: while it is off or not ready the tool says so and reads nothing else.
        const facets = await call(R.facets, { job: jobId, rubric_group: '0' }, ctx);
        if (facets.status !== 'ok') {
          return facets.status === 'failed' && facets.code === 'not_found' ? { status: 'failed', code: 'list_unavailable' } : facets;
        }
        const ownerId = ownerFilterOf({ id: ctx.userId, appRole: ctx.role });
        const [halt, jobs, list, facts] = await Promise.all([
          optional(call(R.haltState, undefined, ctx)),
          jobsFirst ? Promise.resolve(jobsFirst) : optional(call(R.ashbyJobs, undefined, ctx)),
          args.group ? optional(call(R.listPage, { job: jobId, group: args.group, page: '1', size: '50' }, ctx)) : Promise.resolve({ raw: null, stop: null }),
          deps.facts({ jobId, ownerId }).catch(() => null),
        ]);
        for (const r of [halt, jobs, list]) if (r.stop) return r.stop;
        if (facts && facts.mapping === null) return { status: 'failed', code: 'job_not_found' };
        const raw: PipelineRaw = { job_id: jobId, ...(askedName ? { job_name_asked: askedName } : {}), group: args.group ?? null, role: ctx.role, facets: facets.raw, halt: halt.raw, jobs: jobs.raw, list: list.raw, facts, now_ms: deps.clock() };
        return { status: 'ok', httpStatus: facets.httpStatus, raw };
      },
      shaper: (raw) => shapeJobPipeline(raw),
    },
  ];
}
