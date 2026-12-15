/**
 * Ask Hiku reads (owner ruling R69): READ calls to Ashby for the `ashby.read` tool. The Ashby pause is
 * lifted for exactly this: no Ashby write of any kind is reachable from here.
 *
 * A CLOSED list of operations (HIKU_ASHBY_READ_OPS), each with a fixed argument set and a fixed sequence
 * of client READ methods; there is no pass-through operation name and the generic `request()` is never
 * called. The client is HIKU's own (integrations/ashby/client.ts): its key handling (the key never
 * leaves it), fixed origin, timeouts, metadata-only logging and the process rate limiter, here always in
 * the low-priority `bulk` lane so live syncing goes first. Small pages, at most a few Ashby calls per
 * operation, a per-process daily cap, a short deadline, at most two attempts per call.
 *
 * Every answer is copied field by field from an allowlist (never a provider object's own keys): no file
 * handle, resume link, profile URL, meeting or feedback link, custom field, hiring-team e-mail or
 * compensation reaches the model. Confidential jobs stay hidden exactly as the Live Jobs directory hides
 * them (only a job Ashby marks literally `confidential: false` is shown, probe.ts): a job, its interview
 * plan, its applications, and any application whose job is not in that directory read as not available.
 * A 403 for a missing permission becomes `ashby_permission` naming the permission.
 */

import { z } from 'zod';
import type { AshbyClient } from '../../../integrations/ashby/client.js';
import { AshbyError } from '../../../integrations/ashby/errors.js';
import { probeJobDirectory, probeJobStages, sanitizeTitle } from '../../../integrations/ashby/probe.js';
import { runInAshbyLane } from '../../../integrations/ashby/request-lane.js';
import type { AshbyOperation } from '../../../integrations/ashby/types.js';

export const HIKU_ASHBY_READ_OPS = [
  'find_candidates', 'candidate', 'candidate_notes', 'candidate_applications', 'application', 'application_history',
  'application_feedback', 'interview_schedules', 'job_applications', 'jobs', 'job', 'interview_plan', 'tags',
] as const;
export type HikuAshbyReadOp = (typeof HIKU_ASHBY_READ_OPS)[number];

/** The only Ashby endpoints this module may reach (all `mutation: false` in the operation registry). */
export const HIKU_ASHBY_READ_ENDPOINTS: readonly AshbyOperation[] = Object.freeze([
  'candidate.search', 'candidate.info', 'candidate.listNotes', 'application.info', 'application.listHistory',
  'applicationFeedback.list', 'interviewSchedule.list', 'application.list', 'job.list', 'job.info',
  'jobInterviewPlan.info', 'candidateTag.list',
] as AshbyOperation[]);

/** The Ashby API key permission each endpoint needs (developers.ashbyhq.com). */
export const HIKU_ASHBY_PERMISSIONS: Readonly<Record<string, string>> = Object.freeze({
  'candidate.search': 'candidatesRead',
  'candidate.info': 'candidatesRead',
  'candidate.listNotes': 'candidatesRead',
  'application.info': 'candidatesRead',
  'application.listHistory': 'candidatesRead',
  'applicationFeedback.list': 'candidatesRead',
  'application.list': 'candidatesRead',
  'interviewSchedule.list': 'interviewsRead',
  'job.list': 'jobsRead',
  'job.info': 'jobsRead',
  'jobInterviewPlan.info': 'jobsRead',
  'candidateTag.list': 'hiringProcessMetadataRead',
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ashbyId = z.string().regex(UUID_RE);
const APPLICATION_STATUSES = ['Active', 'Hired', 'Archived', 'Lead'] as const;
const JOB_STATUSES = ['Open', 'Closed', 'Draft', 'Archived'] as const;

/** The tool's and the route's argument object: strict; which fields an op takes is checked below. */
export const hikuAshbyReadArgs = z.object({
  op: z.enum(HIKU_ASHBY_READ_OPS),
  candidate_id: ashbyId.optional(),
  application_id: ashbyId.optional(),
  job_id: ashbyId.optional(),
  name: z.string().trim().min(2).max(100).optional(),
  email: z.string().trim().min(3).max(254).optional(),
  status: z.enum(APPLICATION_STATUSES).optional(),
  job_status: z.enum(JOB_STATUSES).optional(),
}).strict();
export type HikuAshbyReadArgs = z.infer<typeof hikuAshbyReadArgs>;

type Field = Exclude<keyof HikuAshbyReadArgs, 'op'>;
const OP_FIELDS: Readonly<Record<HikuAshbyReadOp, { required: readonly Field[]; optional: readonly Field[]; oneOf?: readonly Field[] }>> = Object.freeze({
  find_candidates: { required: [], optional: ['name', 'email'], oneOf: ['name', 'email'] },
  candidate: { required: ['candidate_id'], optional: [] },
  candidate_notes: { required: ['candidate_id'], optional: [] },
  candidate_applications: { required: ['candidate_id'], optional: [] },
  application: { required: ['application_id'], optional: [] },
  application_history: { required: ['application_id'], optional: [] },
  application_feedback: { required: ['application_id'], optional: [] },
  interview_schedules: { required: ['application_id'], optional: [] },
  job_applications: { required: ['job_id'], optional: ['status'] },
  jobs: { required: [], optional: ['job_status'] },
  job: { required: ['job_id'], optional: [] },
  interview_plan: { required: ['job_id'], optional: [] },
  tags: { required: [], optional: [] },
});

/** Null when the args fit the op exactly; else a stable reason. */
export function hikuAshbyArgsProblem(args: HikuAshbyReadArgs): string | null {
  const spec = OP_FIELDS[args.op];
  const given = (Object.keys(args) as Array<keyof HikuAshbyReadArgs>).filter((k) => k !== 'op' && args[k] !== undefined) as Field[];
  for (const f of spec.required) if (!given.includes(f)) return `missing_${f}`;
  for (const f of given) if (!spec.required.includes(f) && !spec.optional.includes(f)) return `not_for_op_${f}`;
  if (spec.oneOf && !spec.oneOf.some((f) => given.includes(f))) return `missing_${spec.oneOf.join('_or_')}`;
  if (args.email !== undefined && !/^[^\s@]+@[^\s@]+$/.test(args.email)) return 'invalid_email';
  return null;
}

/** Bounds (design: live sync first). */
export const HIKU_ASHBY_LIMITS = Object.freeze({
  /** Ashby calls one operation may make (the job directory walk included). */
  callsPerOperation: 8,
  /** Ashby calls this process may make for Hiku per IST day. */
  callsPerProcessDay: 1_000,
  /** The whole operation, every call and retry included. */
  deadlineMs: 12_000,
  /** The visible-job directory is re-read at most this often. */
  directoryTtlMs: 10 * 60_000,
  directoryPages: 5,
  searchLimit: 20,
  notesLimit: 20,
  applicationsLimit: 25,
  historyLimit: 50,
  schedulesLimit: 20,
  candidateApplications: 5,
  feedbackItems: 20,
  /** Characters of one free-text value (a note, a feedback answer). */
  textMax: 4_000,
});

export type HikuAshbyReadOutcome =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; code: string; permission?: string; reason?: string };

/** The client methods this module uses: READ methods only (a test holds this list closed). */
export type HikuAshbyReadClient = Pick<AshbyClient,
  'candidateSearchByNameOrEmail' | 'candidateInfo' | 'candidateListNotes' | 'applicationInfo' | 'applicationListHistory'
  | 'applicationFeedbackList' | 'interviewScheduleList' | 'applicationList' | 'jobList' | 'jobInfo'
  | 'jobInterviewPlanInfo' | 'candidateTagList'>;

/** Exactly the method names above, for the structural test. */
export const HIKU_ASHBY_CLIENT_METHODS: readonly string[] = Object.freeze([
  'candidateSearchByNameOrEmail', 'candidateInfo', 'candidateListNotes', 'applicationInfo', 'applicationListHistory',
  'applicationFeedbackList', 'interviewScheduleList', 'applicationList', 'jobList', 'jobInfo',
  'jobInterviewPlanInfo', 'candidateTagList',
]);

// ── field-by-field copies ──

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const idOf = (v: unknown): string | null => (typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : null);
const title = (v: unknown): string | null => sanitizeTitle(v);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
function when(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 64) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
/** Free text written by people (a note, an answer): bounded, kept as text (the tool marks it untrusted). */
function text(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\u0000/g, '').trim();
  if (t === '') return null;
  return t.length > HIKU_ASHBY_LIMITS.textMax ? `${t.slice(0, HIKU_ASHBY_LIMITS.textMax)} [cut]` : t;
}
const personName = (u: unknown): string | null => {
  const r = rec(u);
  if (!r) return null;
  const n = [title(r.firstName), title(r.lastName)].filter(Boolean).join(' ');
  return n === '' ? null : n;
};
const contactValues = (list: unknown, primary: unknown): string[] => {
  const out: string[] = [];
  for (const v of [primary, ...arr(list)]) {
    const value = rec(v)?.value;
    if (typeof value === 'string' && value.length <= 254 && !out.includes(value)) out.push(value);
  }
  return out.slice(0, 5);
};

/** A tag HIKU writes with its verdict (recommendation-tags.ts): "Christy: Select" and the like. */
export function isHikuVerdictTag(tag: string): boolean {
  return /^\s*christy\s*:/i.test(tag);
}

/** The application ids of a raw candidate (never shown: the visibility check reads them). */
function applicationIdsOf(raw: unknown): string[] {
  return arr(rec(raw)?.applicationIds).map(idOf).filter((x): x is string => x !== null);
}

function shapeCandidate(raw: unknown): Rec | null {
  const c = rec(raw);
  const id = idOf(c?.id);
  if (!c || !id) return null;
  return {
    id,
    name: title(c.name),
    emails: contactValues(c.emailAddresses, c.primaryEmailAddress),
    phones: contactValues(c.phoneNumbers, c.primaryPhoneNumber),
    position: title(c.position),
    company: title(c.company),
    school: title(c.school),
    location: title(rec(c.location)?.locationSummary),
    timezone: title(c.timezone),
    source: title(rec(c.source)?.title),
    // HIKU's own verdict tags ("Christy: ...") never: Hiku has the verdict from HIKU, with the block applied.
    tags: arr(c.tags).map((t) => title(rec(t)?.title)).filter((t): t is string => t !== null && !isHikuVerdictTag(t)).slice(0, 30),
    created_at: when(c.createdAt),
    updated_at: when(c.updatedAt),
  };
}

function shapeApplication(raw: unknown): Rec | null {
  const a = rec(raw);
  const id = idOf(a?.id);
  if (!a || !id) return null;
  const stage = rec(a.currentInterviewStage);
  const cand = rec(a.candidate);
  const job = rec(a.job);
  const archive = rec(a.archiveReason);
  return {
    id,
    status: title(a.status),
    candidate: cand ? { id: idOf(cand.id), name: title(cand.name) } : null,
    job: job ? { id: idOf(job.id), title: title(job.title) } : null,
    current_stage: stage ? { id: idOf(stage.id), title: title(stage.title), type: title(stage.type), order: num(stage.orderInInterviewPlan) } : null,
    source: title(rec(a.source)?.title),
    archive_reason: archive ? { text: title(archive.text), type: title(archive.reasonType) } : null,
    archived_at: when(a.archivedAt),
    created_at: when(a.createdAt),
    updated_at: when(a.updatedAt),
  };
}

function shapeHistory(raw: unknown): Rec | null {
  const h = rec(raw);
  if (!h) return null;
  return {
    stage_id: idOf(h.stageId),
    stage: title(h.title),
    stage_number: num(h.stageNumber),
    entered_at: when(h.enteredStageAt),
    left_at: when(h.leftStageAt),
  };
}

function shapeNote(raw: unknown): Rec | null {
  const n = rec(raw);
  if (!n) return null;
  // A private note's text is never read out (review S2): only that it exists.
  const isPrivate = n.isPrivate === true;
  return { id: idOf(n.id), created_at: when(n.createdAt), private: isPrivate, author: personName(n.author), content: isPrivate ? null : text(n.content) };
}

function feedbackValues(raw: unknown): Rec | null {
  const values = rec(raw);
  if (!values) return null;
  const out: Rec = {};
  for (const [k, v] of Object.entries(values).slice(0, 40)) {
    const key = title(k);
    if (!key) continue;
    if (typeof v === 'string') out[key] = text(v);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[key] = v;
    else {
      const r = rec(v);
      if (r && typeof r.value === 'string') out[key] = text(r.value);
      else if (r && (typeof r.value === 'number' || typeof r.value === 'boolean')) out[key] = r.value;
      else if (Array.isArray(v)) out[key] = v.filter((x) => typeof x === 'string' || typeof x === 'number').slice(0, 20).map((x) => (typeof x === 'string' ? text(x) : x));
    }
  }
  return out;
}

function shapeFeedback(raw: unknown): Rec | null {
  const f = rec(raw);
  if (!f) return null;
  return {
    id: idOf(f.id),
    submitted_at: when(f.submittedAt),
    interviewer: personName(f.submittedByUser),
    interview_id: idOf(f.interviewId),
    form: title(rec(f.formDefinition)?.title),
    answers: feedbackValues(f.submittedValues),
    // Internal (the block check drops HIKU's own scorecard form under a block); removed before answering.
    _form_id: idOf(rec(f.formDefinition)?.id) ?? idOf(f.formDefinitionId),
  };
}

function shapeSchedule(raw: unknown): Rec | null {
  const s = rec(raw);
  if (!s) return null;
  return {
    id: idOf(s.id),
    status: title(s.status),
    interview_stage_id: idOf(s.interviewStageId),
    created_at: when(s.createdAt),
    events: arr(s.interviewEvents).slice(0, 20).map((e) => {
      const r = rec(e) ?? {};
      return {
        start: when(r.startTime),
        end: when(r.endTime),
        // "Google Meet" and the like: a place name, never the meeting link (meetingLink is not read).
        location: typeof r.location === 'string' && !/[/:]/.test(r.location) ? title(r.location) : null,
        interviewers: arr(r.interviewers).length || arr(r.interviewerUserIds).length,
      };
    }),
  };
}

function shapeJob(raw: unknown): Rec | null {
  const j = rec(raw);
  const id = idOf(j?.id);
  if (!j || !id) return null;
  return {
    id,
    title: title(j.title),
    status: title(j.status),
    employment_type: title(j.employmentType),
    opened_at: when(j.openedAt),
    closed_at: when(j.closedAt),
    created_at: when(j.createdAt),
    updated_at: when(j.updatedAt),
  };
}

// ── the reader ──

class StopRead extends Error {
  constructor(readonly code: string, readonly permission?: string) {
    super(code);
  }
}

/** Decision-use blocks (open appeals) by Ashby candidate id and Ashby application id. */
export interface HikuAshbyBlocks {
  candidates: ReadonlySet<string>;
  applications: ReadonlySet<string>;
}

export interface HikuAshbyReaderOptions {
  client: HikuAshbyReadClient;
  now?: () => number;
  /**
   * Security review M2: which of these Ashby candidates / applications are under a decision-use block, from
   * HIKU's own records (one service-role read). Null, a throw or no function = unknown = every one blocked.
   */
  blocks?: (q: { candidateIds: string[]; applicationIds: string[] }) => Promise<HikuAshbyBlocks | null>;
  /** The Ashby job of applications HIKU imported (saves Ashby calls in the visibility check). */
  localApplicationJobs?: (applicationIds: string[]) => Promise<Map<string, string>>;
  /** The feedback forms HIKU writes its scorecard to (mapping feedback_form_id); null = unknown. */
  hikuFeedbackFormIds?: () => Promise<ReadonlySet<string> | null>;
}

type Ctx = { deadlineAt: number; budget: { left: number } };

/** Under a block: the stage, status and archive fields of an application are withheld (review M2). */
function withheld(app: Rec): Rec {
  return { ...app, status: null, current_stage: null, archive_reason: null, archived_at: null, withheld_for_appeal: true };
}

function istDay(ms: number): string {
  return new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
}

export class HikuAshbyReader {
  readonly #client: HikuAshbyReadClient;
  readonly #now: () => number;
  readonly #options: HikuAshbyReaderOptions;
  #day = '';
  #callsToday = 0;
  #directory: { at: number; visible: Set<string>; jobs: Rec[] } | null = null;

  constructor(options: HikuAshbyReaderOptions) {
    this.#client = options.client;
    this.#now = options.now ?? Date.now;
    this.#options = options;
  }

  /** The blocks for these ids; unknown (no lookup, a failure) is fail closed: every id blocked. */
  async #blocks(candidateIds: string[], applicationIds: string[]): Promise<HikuAshbyBlocks> {
    const all = { candidates: new Set(candidateIds), applications: new Set(applicationIds) };
    if (!this.#options.blocks) return all;
    try {
      const found = await this.#options.blocks({ candidateIds, applicationIds });
      return found ?? all;
    } catch {
      return all;
    }
  }

  /** Whether a candidate has at least one application on a visible job (review S1). */
  async #candidateVisible(applicationIds: string[], ctx: Ctx): Promise<boolean> {
    if (applicationIds.length === 0) return false;
    const { visible } = await this.#visibleJobs(ctx);
    let local = new Map<string, string>();
    try {
      local = (await this.#options.localApplicationJobs?.(applicationIds)) ?? new Map();
    } catch {
      local = new Map();
    }
    for (const id of applicationIds) if (visible.has((local.get(id) ?? '').toLowerCase())) return true;
    for (const id of applicationIds.filter((a) => !local.has(a))) {
      if (ctx.budget.left <= 1) return false;
      const res = await this.#call(() => this.#client.applicationInfo(id, undefined, { deadlineAt: ctx.deadlineAt }), ctx.budget);
      const job = (shapeApplication(res.results)?.job as Rec | null)?.id;
      if (typeof job === 'string' && visible.has(job)) return true;
    }
    return false;
  }

  /** Candidates (raw) shown only when they have a visible application; whether any was hidden. */
  async #visibleCandidates(raws: unknown[], ctx: Ctx): Promise<{ items: Rec[]; hidden: boolean }> {
    const items: Rec[] = [];
    let hidden = false;
    for (const raw of raws) {
      const item = shapeCandidate(raw);
      if (!item) continue;
      if (await this.#candidateVisible(applicationIdsOf(raw), ctx)) items.push(item);
      else hidden = true;
    }
    return { items, hidden };
  }

  /** Ashby calls this process made for Hiku today (IST). */
  callsToday(): number {
    return this.#day === istDay(this.#now()) ? this.#callsToday : 0;
  }

  async read(args: HikuAshbyReadArgs): Promise<HikuAshbyReadOutcome> {
    const parsed = hikuAshbyReadArgs.safeParse(args);
    if (!parsed.success) return { ok: false, code: 'invalid_args' };
    const problem = hikuAshbyArgsProblem(parsed.data);
    if (problem) return { ok: false, code: 'invalid_args', reason: problem };
    const deadlineAt = this.#now() + HIKU_ASHBY_LIMITS.deadlineMs;
    const budget = { left: HIKU_ASHBY_LIMITS.callsPerOperation };
    try {
      const result = await runInAshbyLane('bulk', () => this.#run(parsed.data, { deadlineAt, budget }));
      return { ok: true, result };
    } catch (err) {
      if (err instanceof StopRead) return err.permission ? { ok: false, code: err.code, permission: err.permission } : { ok: false, code: err.code };
      return mapAshbyError(err);
    }
  }

  /** One Ashby call: spends the operation's and the day's budget first. */
  async #call<T>(fn: () => Promise<T>, budget: { left: number }): Promise<T> {
    const today = istDay(this.#now());
    if (this.#day !== today) {
      this.#day = today;
      this.#callsToday = 0;
    }
    if (this.#callsToday >= HIKU_ASHBY_LIMITS.callsPerProcessDay) throw new StopRead('ashby_daily_budget');
    if (budget.left <= 0) throw new StopRead('ashby_call_budget');
    budget.left -= 1;
    this.#callsToday += 1;
    return fn();
  }

  /** The visible (explicitly non-confidential) jobs, cached; fail closed when it cannot be read. */
  async #visibleJobs(ctx: { deadlineAt: number; budget: { left: number } }): Promise<{ visible: Set<string>; jobs: Rec[] }> {
    if (this.#directory && this.#now() - this.#directory.at < HIKU_ASHBY_LIMITS.directoryTtlMs) return this.#directory;
    const pages = Math.min(HIKU_ASHBY_LIMITS.directoryPages, ctx.budget.left);
    if (pages <= 0) throw new StopRead('ashby_call_budget');
    const reader = {
      jobList: <T>(params?: Parameters<HikuAshbyReadClient['jobList']>[0]) => this.#call(() => this.#client.jobList<T>(params), ctx.budget),
    };
    const dir = await probeJobDirectory(reader, { maxPages: pages, deadlineAt: ctx.deadlineAt });
    const visible = new Set(dir.jobs.map((j) => j.id.toLowerCase()));
    const jobs = dir.jobs.map((j) => ({ id: j.id.toLowerCase(), title: j.title, status: j.status, opened_at: j.openedAt }));
    // A walk cut short by time is not cached (it would hide jobs for the whole window).
    const entry = { at: this.#now(), visible, jobs };
    if (!dir.timedOut) this.#directory = entry;
    return entry;
  }

  async #requireVisibleJob(jobId: string | null, ctx: { deadlineAt: number; budget: { left: number } }): Promise<void> {
    if (!jobId) throw new StopRead('not_available');
    const { visible } = await this.#visibleJobs(ctx);
    if (!visible.has(jobId.toLowerCase())) throw new StopRead('not_available');
  }

  /** Whether an application (or its candidate) is under a decision-use block; unknown = blocked. */
  async #appBlocked(app: Rec): Promise<boolean> {
    const candidateId = String((app.candidate as Rec | null)?.id ?? '');
    const blocks = await this.#blocks(candidateId ? [candidateId] : [], [String(app.id)]);
    return blocks.applications.has(String(app.id)) || (candidateId !== '' && blocks.candidates.has(candidateId));
  }

  /** application.info, shown only when its job is a visible one. */
  async #visibleApplication(applicationId: string, ctx: { deadlineAt: number; budget: { left: number } }): Promise<Rec> {
    const res = await this.#call(() => this.#client.applicationInfo(applicationId, undefined, { deadlineAt: ctx.deadlineAt }), ctx.budget);
    const app = shapeApplication(res.results);
    const jobId = (app?.job as Rec | null)?.id as string | null | undefined;
    if (!app) throw new StopRead('not_found');
    await this.#requireVisibleJob(jobId ?? null, ctx);
    return app;
  }

  async #run(args: HikuAshbyReadArgs, ctx: { deadlineAt: number; budget: { left: number } }): Promise<Rec> {
    const timing = { deadlineAt: ctx.deadlineAt };
    const c = this.#client;
    switch (args.op) {
      case 'find_candidates': {
        const res = await this.#call(() => c.candidateSearchByNameOrEmail({ name: args.name, email: args.email, limit: HIKU_ASHBY_LIMITS.searchLimit }, timing), ctx.budget);
        const raws = arr(res.results);
        const { items, hidden } = await this.#visibleCandidates(raws, ctx);
        return { op: args.op, items, more: res.moreDataAvailable === true || raws.length >= HIKU_ASHBY_LIMITS.searchLimit, ...(hidden ? { some_records_hidden: true } : {}) };
      }
      case 'candidate': {
        const res = await this.#call(() => c.candidateInfo(args.candidate_id as string, undefined, timing), ctx.budget);
        const item = shapeCandidate(res.results);
        if (!item) throw new StopRead('not_found');
        // Review S1: a candidate with no visible application is not shown at all.
        if (!(await this.#candidateVisible(applicationIdsOf(res.results), ctx))) throw new StopRead('not_available');
        return { op: args.op, item };
      }
      case 'candidate_notes': {
        const cand = await this.#call(() => c.candidateInfo(args.candidate_id as string, undefined, timing), ctx.budget);
        if (!(await this.#candidateVisible(applicationIdsOf(cand.results), ctx))) throw new StopRead('not_available');
        const res = await this.#call(() => c.candidateListNotes({ candidateId: args.candidate_id as string, limit: HIKU_ASHBY_LIMITS.notesLimit }, timing), ctx.budget);
        const all = arr(res.results).map(shapeNote).filter((x): x is Rec => x !== null);
        const privateCount = all.filter((n) => n.private === true).length;
        // Review S2: a private note's text never; only that private notes exist (open Ashby to read them).
        const items = all.filter((n) => n.private !== true);
        return { op: args.op, items, more: res.moreDataAvailable === true, ...(privateCount > 0 ? { private_notes: true } : {}) };
      }
      case 'candidate_applications': {
        const res = await this.#call(() => c.candidateInfo(args.candidate_id as string, undefined, timing), ctx.budget);
        const ids = arr(rec(res.results)?.applicationIds).map(idOf).filter((x): x is string => x !== null);
        const items: Rec[] = [];
        let hidden = false;
        for (const id of ids.slice(0, HIKU_ASHBY_LIMITS.candidateApplications)) {
          try {
            items.push(await this.#visibleApplication(id, ctx));
          } catch (err) {
            // An application on a job Hiku may not show is left out (its job stays hidden); no count is given.
            if (err instanceof StopRead && err.code === 'not_available') { hidden = true; continue; }
            throw err;
          }
        }
        if (items.length === 0) throw new StopRead('not_available');
        const blocks = await this.#blocks([args.candidate_id as string], items.map((a) => String(a.id)));
        const blockedCandidate = blocks.candidates.has(args.candidate_id as string);
        const shown = items.map((a) => (blockedCandidate || blocks.applications.has(String(a.id)) ? withheld(a) : a));
        return { op: args.op, items: shown, more: ids.length > HIKU_ASHBY_LIMITS.candidateApplications, ...(hidden ? { some_records_hidden: true } : {}), ...(shown.some((a) => a.withheld_for_appeal) ? { withheld_for_appeal: true } : {}) };
      }
      case 'application': {
        const app = await this.#visibleApplication(args.application_id as string, ctx);
        return { op: args.op, item: (await this.#appBlocked(app)) ? withheld(app) : app };
      }
      case 'application_history': {
        const app = await this.#visibleApplication(args.application_id as string, ctx);
        // Review M2: under a block the stage history is withheld (it shows the TA decision).
        if (await this.#appBlocked(app)) return { op: args.op, items: [], more: false, withheld_for_appeal: true };
        const res = await this.#call(() => c.applicationListHistory({ applicationId: args.application_id as string, limit: HIKU_ASHBY_LIMITS.historyLimit, deadlineAt: ctx.deadlineAt }), ctx.budget);
        const items = arr(res.results).map(shapeHistory).filter((x): x is Rec => x !== null);
        return { op: args.op, items, more: res.moreDataAvailable === true };
      }
      case 'application_feedback': {
        const app = await this.#visibleApplication(args.application_id as string, ctx);
        const blocked = await this.#appBlocked(app);
        const res = await this.#call(() => c.applicationFeedbackList(args.application_id as string, undefined, timing), ctx.budget);
        const all = arr(res.results);
        let items = all.slice(0, HIKU_ASHBY_LIMITS.feedbackItems).map(shapeFeedback).filter((x): x is Rec => x !== null);
        if (blocked) {
          // Review M2: HIKU's own scorecard feedback is dropped under a block; an unknown form counts as HIKU's.
          let forms: ReadonlySet<string> | null = null;
          try {
            forms = (await this.#options.hikuFeedbackFormIds?.()) ?? null;
          } catch {
            forms = null;
          }
          const known = forms;
          items = items.filter((f) => known !== null && typeof f._form_id === 'string' && !known.has(f._form_id));
        }
        const shown = items.map(({ _form_id: _f, ...rest }) => rest);
        return { op: args.op, items: shown, more: res.moreDataAvailable === true || all.length > HIKU_ASHBY_LIMITS.feedbackItems, ...(blocked ? { withheld_for_appeal: true } : {}) };
      }
      case 'interview_schedules': {
        const app = await this.#visibleApplication(args.application_id as string, ctx);
        const blocked = await this.#appBlocked(app);
        const res = await this.#call(() => c.interviewScheduleList({ applicationId: args.application_id as string, limit: HIKU_ASHBY_LIMITS.schedulesLimit }, timing), ctx.budget);
        const listed = arr(res.results).map(shapeSchedule).filter((x): x is Rec => x !== null);
        // Under a block the stage each schedule belongs to is withheld (it shows where the TA put them).
        const items = blocked ? listed.map((x) => ({ ...x, interview_stage_id: null })) : listed;
        return { op: args.op, items, more: res.moreDataAvailable === true, ...(blocked ? { withheld_for_appeal: true } : {}) };
      }
      case 'job_applications': {
        await this.#requireVisibleJob(args.job_id as string, ctx);
        const res = await this.#call(() => c.applicationList({ jobId: args.job_id as string, status: args.status, limit: HIKU_ASHBY_LIMITS.applicationsLimit, deadlineAt: ctx.deadlineAt } as Parameters<HikuAshbyReadClient['applicationList']>[0]), ctx.budget);
        const want = (args.job_id as string).toLowerCase();
        // Each row's own job is checked too: a filter the endpoint ignored must not list other jobs.
        const listed = arr(res.results).map(shapeApplication).filter((x): x is Rec => x !== null && ((x.job as Rec | null)?.id ?? null) === want);
        const blocks = await this.#blocks(listed.map((a) => String((a.candidate as Rec | null)?.id ?? '')).filter((x) => x !== ''), listed.map((a) => String(a.id)));
        const items = listed.map((a) => (blocks.applications.has(String(a.id)) || blocks.candidates.has(String((a.candidate as Rec | null)?.id ?? '')) ? withheld(a) : a));
        return { op: args.op, items, more: res.moreDataAvailable === true, ...(items.some((a) => a.withheld_for_appeal) ? { withheld_for_appeal: true } : {}) };
      }
      case 'jobs': {
        const { jobs } = await this.#visibleJobs(ctx);
        const items = args.job_status ? jobs.filter((j) => j.status === args.job_status) : jobs;
        return { op: args.op, items: items.slice(0, 100), more: items.length > 100 };
      }
      case 'job': {
        await this.#requireVisibleJob(args.job_id as string, ctx);
        const res = await this.#call(() => c.jobInfo(args.job_id as string, timing), ctx.budget);
        const raw = rec(res.results);
        // job.info carries the flag itself: anything but a literal false is withheld (as the directory).
        if (!raw || raw.confidential !== false) throw new StopRead('not_available');
        const item = shapeJob(raw);
        if (!item) throw new StopRead('not_found');
        return { op: args.op, item };
      }
      case 'interview_plan': {
        await this.#requireVisibleJob(args.job_id as string, ctx);
        const reader = {
          jobInterviewPlanInfo: <T>(jobId: string) => this.#call(() => c.jobInterviewPlanInfo<T>(jobId, undefined, timing), ctx.budget),
        };
        const { stages } = await probeJobStages(args.job_id as string, reader);
        return {
          op: args.op,
          items: stages.map((s) => ({ id: s.id, title: s.title, type: s.type, order: s.orderInInterviewPlan })),
        };
      }
      case 'tags': {
        const res = await this.#call(() => c.candidateTagList({ limit: 100, deadlineAt: ctx.deadlineAt }), ctx.budget);
        const items = arr(res.results).map((t) => ({ id: idOf(rec(t)?.id), title: title(rec(t)?.title) })).filter((t) => t.title !== null && !isHikuVerdictTag(t.title));
        return { op: args.op, items, more: res.moreDataAvailable === true };
      }
    }
  }
}

/** An Ashby failure as a stable code (never the provider's message). */
export function mapAshbyError(err: unknown): HikuAshbyReadOutcome {
  if (!(err instanceof AshbyError)) return { ok: false, code: 'ashby_error' };
  if (err.category === 'http_client_error' && err.httpStatus === 403) {
    const permission = HIKU_ASHBY_PERMISSIONS[err.operation];
    if (err.endpointCodes.includes('missing_endpoint_permission') && permission) return { ok: false, code: 'ashby_permission', permission };
    return { ok: false, code: 'ashby_key_refused' };
  }
  if (err.category === 'http_client_error' && err.httpStatus === 404) return { ok: false, code: 'not_found' };
  if (err.category === 'http_client_error' && err.httpStatus === 401) return { ok: false, code: 'ashby_key_refused' };
  if (err.category === 'rate_limited' || (err.category === 'retry_exhausted' && err.httpStatus === 429)) return { ok: false, code: 'ashby_busy' };
  if (err.category === 'timeout' || err.code === 'deadline_exceeded') return { ok: false, code: 'ashby_timeout' };
  if (err.category === 'logical_failure') return { ok: false, code: 'ashby_refused' };
  if (err.category === 'invalid_request') return { ok: false, code: 'invalid_args' };
  return { ok: false, code: 'ashby_unavailable' };
}
