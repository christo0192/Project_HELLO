import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { templateFingerprint } from '../lib/candidate-questions.js';
import { asCandidateTemplate } from '../lib/candidate-question-store.js';
import { validateBody, validateParams } from '../lib/validation.js';
import {
  createRoleSchema,
  emptyBodySchema,
  roleDraftSchema,
  rephraseQuestionSchema,
  roleIdParamSchema,
  shortenJdSchema,
  updateRoleSchema,
} from '../schemas/roles.js';
import { requireRole } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import {
  cancelRoleDraft,
  readActiveRoleDraft,
  readRoleDraft,
  RoleDraftBusyError,
  startRoleDraft,
} from '../lib/role-draft-jobs.js';
import { rephraseQuestion, RoleDraftError } from '../lib/role-authoring.js';
import { droppedNumbers, shortenJobDescription } from '../lib/jd-shorten.js';
import { jdCharCount } from '../lib/phone-jd.js';
import { questionPartsEnabled, scheduleRoleQuestionParts, type QuestionPartsStore } from '../lib/question-parts-jobs.js';
import { createQuestionPartsStore } from '../lib/question-parts-store.js';
import { withPartsCache } from '../lib/question-parts-cache.js';
import { questionTextHash, validateQuestionParts } from '../lib/question-parts.js';
import { loadActiveRoleScorecard } from '../lib/scorecards/store.js';
import { copyRoleScorecard } from '../lib/scorecards/copy.js';
import { createLogger } from '../lib/logger.js';

export const rolesRouter = Router();

const rolesLogger = createLogger('roles');

/**
 * 0208: one place an agent is a job's COLD or WARM bot. `explicit` = named in
 * `cold_role_id` / `warm_role_id`; otherwise it is the job's main agent and,
 * by its own type, the job's effective bot for that lane (challenge M4).
 */
export interface LaneAttachment {
  lane: 'cold' | 'warm';
  label: string | null;
  explicit: boolean;
}

/** PostgREST / Postgres codes for "that column does not exist" (a database before 0208). */
const NO_ROUTING_COLUMNS = new Set(['42703', 'PGRST204', 'PGRST100']);

/**
 * Live (not archived) jobs where this agent calls a lane. On a database
 * before 0208 the lane columns do not exist: the answer is then "none", which
 * is exactly today's behaviour. Any other read error throws.
 */
export async function readLaneAttachments(roleId: string, botType: unknown): Promise<LaneAttachment[]> {
  const out: LaneAttachment[] = [];
  const { data, error } = await supabase
    .from('ashby_job_mappings')
    .select('label, role_id, cold_role_id, warm_role_id')
    .is('archived_at', null)
    .or(`role_id.eq.${roleId},cold_role_id.eq.${roleId},warm_role_id.eq.${roleId}`);
  if (error) {
    if (NO_ROUTING_COLUMNS.has(String((error as { code?: unknown }).code ?? ''))) return out;
    throw error;
  }
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const label = typeof row.label === 'string' ? row.label : null;
    if (row.cold_role_id === roleId) out.push({ lane: 'cold', label, explicit: true });
    if (row.warm_role_id === roleId) out.push({ lane: 'warm', label, explicit: true });
    if (row.role_id === roleId) {
      if (botType === 'cold' && row.cold_role_id == null) out.push({ lane: 'cold', label, explicit: false });
      if (botType === 'warm' && row.warm_role_id == null) out.push({ lane: 'warm', label, explicit: false });
    }
  }
  return out;
}

/** Archived jobs that still name the agent in a lane column (FK RESTRICT): history, like an archived mapping. */
async function countArchivedLaneMappings(roleId: string): Promise<number> {
  const { count, error } = await supabase
    .from('ashby_job_mappings')
    .select('id', { count: 'exact', head: true })
    .not('archived_at', 'is', null)
    .or(`cold_role_id.eq.${roleId},warm_role_id.eq.${roleId}`);
  if (error) {
    if (NO_ROUTING_COLUMNS.has(String((error as { code?: unknown }).code ?? ''))) return 0;
    throw error;
  }
  return count ?? 0;
}

/** The consequence, in plain words, of an agent leaving its lane(s). */
export function laneConsequence(attachments: readonly LaneAttachment[], action: 'type' | 'archive'): string {
  const parts = attachments.map((a) => {
    const job = a.label ? `"${a.label}"` : 'an Ashby job';
    return a.lane === 'cold'
      ? `the cold bot of ${job}: nobody in New Lead on that job will be called`
      : `the warm bot of ${job}: nobody in Hello Christy on that job will be called by it`;
  });
  const verb = action === 'type' ? 'If you change its type' : 'If you archive it';
  return `This agent is ${parts.join('; and ')}. ${verb}, those calls stop until another agent of that type is attached in Ashby Live Jobs.`;
}

/** Role ids per `ashby_job_mappings` read on the list route. */
const ROLE_MAPPING_BATCH = 100;

// List roles — viewer and above
// Interviewer sees only own records; admin sees all
//
// Every row carries `has_ashby_mapping` (M008): true iff at least one
// NON-ARCHIVED `ashby_job_mappings` row names the role, as its main, cold or
// warm agent, in any status
// (enabled, paused, drift). The role filters on the Dashboard and Candidates
// list only mapped roles, and they read it HERE rather than from the
// Mission Control mappings list, which is interviewer+ (a viewer got 403 and
// saw every role), capped at 200 newest rows (older mapped roles vanished),
// and audited (every page load wrote a `resource.list` row). One extra read
// for the whole page, never one per role, and no audit write: this is the
// same unaudited viewer read it always was.
//
// It also carries `ashby_mapping_statuses` (the distinct mapping statuses of
// those non-archived rows) so the Candidates page can offer Active / Paused
// without a second request.
rolesRouter.get('/', requireRole('viewer'), async (req, res, next) => {
  let q = supabase
    .from('roles')
    .select('*')
    .order('created_at', { ascending: false });

  // Interviewer: filter by owner_id
  if (req.authUser?.appRole === 'interviewer') {
    q = q.eq('owner_id', req.authUser.id);
  }

  const { data, error } = await q;
  if (error) return next(error);

  const rows = (Array.isArray(data) ? data : []) as Array<Record<string, unknown> & { id: string }>;
  const ids = rows.map((row) => row.id).filter((id): id is string => typeof id === 'string');
  const mapped = new Set<string>();
  const statusesByRole = new Map<string, Set<string>>();
  const note = (roleId: unknown, status: unknown): void => {
    if (typeof roleId !== 'string') return;
    mapped.add(roleId);
    if (status !== 'enabled' && status !== 'paused' && status !== 'drift') return;
    const set = statusesByRole.get(roleId) ?? new Set<string>();
    set.add(status);
    statusesByRole.set(roleId, set);
  };
  try {
    // Batched only so an admin with hundreds of roles never builds an
    // `in.(…)` URL a proxy refuses; a normal page is one read.
    for (let start = 0; start < ids.length; start += ROLE_MAPPING_BATCH) {
      const { data: mappings, error: mappingError } = await supabase
        .from('ashby_job_mappings')
        .select('role_id, status')
        .is('archived_at', null)
        .in('role_id', ids.slice(start, start + ROLE_MAPPING_BATCH));
      if (mappingError) return next(mappingError);
      for (const mapping of (mappings ?? []) as Array<{ role_id?: unknown; status?: unknown }>) {
        note(mapping.role_id, mapping.status);
      }
    }
    // 0208: a job's cold or warm agent is on that job too (few rows: one per job with a bot attached).
    const { data: lanes, error: laneError } = ids.length === 0 ? { data: [], error: null } : await supabase
      .from('ashby_job_mappings')
      .select('cold_role_id, warm_role_id, status')
      .is('archived_at', null)
      .or('cold_role_id.not.is.null,warm_role_id.not.is.null');
    if (laneError && !NO_ROUTING_COLUMNS.has(String((laneError as { code?: unknown }).code ?? ''))) return next(laneError);
    for (const lane of (laneError ? [] : lanes ?? []) as Array<Record<string, unknown>>) {
      note(lane.cold_role_id, lane.status);
      note(lane.warm_role_id, lane.status);
    }
  } catch (err) {
    return next(err);
  }
  res.json(
    rows.map((row) => ({
      ...row,
      has_ashby_mapping: mapped.has(row.id),
      // Sorted, de-duplicated statuses of the role's non-archived mappings.
      // Active = includes 'enabled' (Live), Paused = includes 'paused';
      // 'drift' (Out of sync) is in neither filter.
      ashby_mapping_statuses: [...(statusesByRole.get(row.id) ?? [])].sort(),
    })),
  );
});

// ── Ask Hiku ────────────────────────────────────────────────────────────
//
// DECLARED BEFORE `GET '/:id'`, AND THAT IS LOAD-BEARING.
//
// Express matches in declaration order, and `/:id` matches ANY single
// segment — including the literal `draft`. With the id route first,
// `GET /api/roles/draft` never reached this handler at all: it landed in
// `/:id`, `roleIdParamSchema` rejected `"draft"` as a non-uuid, and the
// caller got a 400. The client swallows that (a failed resume is not worth
// an error banner), so the symptom was a refresh that silently did not
// resume, and a job that kept billing with nobody watching.
//
// An earlier comment here claimed the two could not collide because "Express
// does not match a `:param` across a `/`". That is true of `/draft/:id`,
// which is two segments — and irrelevant to `/draft`, which is one.

/**
 * Ask Hiku — START a drafting job. Answers immediately with its id.
 *
 * NOT a streamed ten-minute response. Drafting runs v4-pro up to three times
 * at 133-206s a call, and tying that to one socket meant nothing survived a
 * refresh, the stream sat silent for a whole model call between phases (so any
 * proxy idle timeout reaped it mid-draft), and Cancel stopped the writes while
 * the generation carried on billing. The work now outlives the request.
 *
 * WRITES NO ROLE. The draft goes to the operator, who reviews it and presses
 * Save — which re-validates everything through the same schema. A generator
 * that wrote directly would be a model authoring a live screening script with
 * no human in between.
 */
rolesRouter.post(
  '/draft',
  requireRole('interviewer'),
  validateBody(roleDraftSchema),
  async (req, res, next) => {
    const { job_role: jobRole } = req.body as { job_role: string };
    try {
      const job = await startRoleDraft(req.authUser!.id, jobRole);
      // AUDITED, but not fail-closed. This writes no role, so a dead audit
      // sink must not block it the way it blocks a mutation — but a
      // privileged, model-invoking action whose output is one Save away from
      // being spoken to a candidate needs a record of who asked for what.
      try {
        await recordAudit(req, 'resource.generate', 202, {
          metadata: { draft_id: job.id, job_role: jobRole },
        });
      } catch {
        /* the draft is not a mutation; an audit sink failure must not lose it */
      }
      res.status(202).json(job);
    } catch (err) {
      // A LIVE DRAFT FOR ANOTHER ROLE IS A CONFLICT, NOT A CRASH. One draft
      // per owner is a real constraint, and the honest answer names the role
      // that is holding it — handing back the other job instead is how a
      // Sales Advisor script ended up in a form headed "Data Engineer".
      if (err instanceof RoleDraftBusyError) {
        return res.status(409).json({
          error: {
            type: 'conflict',
            message: err.message,
            details: { job_role: err.liveJobRole },
          },
        });
      }
      next(err);
    }
  },
);

/**
 * Rewrite ONE question so the phone gate will read it aloud.
 *
 * SYNCHRONOUS, unlike `/draft`. One short sentence comes back in a single
 * short generation, so there is no row, no poll and nothing to cancel — the
 * button sits beside the field it fixes and behaves like it.
 *
 * 422, NOT 500, when the model cannot manage it. "Hiku could not rephrase
 * that" is a true statement about a working system; an Internal Server Error
 * would send the operator to look for an outage that is not there.
 */
rolesRouter.post(
  '/questions/rephrase',
  requireRole('interviewer'),
  validateBody(rephraseQuestionSchema),
  async (req, res, next) => {
    const { question } = req.body as { question: string };
    try {
      const rephrased = await rephraseQuestion(question);
      try {
        await recordAudit(req, 'resource.generate', 200, {
          metadata: { action: 'question_rephrase' },
        });
      } catch {
        /* as with /draft: this writes no role, so a dead sink must not lose it */
      }
      res.json({ question: rephrased });
    } catch (err) {
      if (err instanceof RoleDraftError) {
        // THE OFFENDING WORD TRAVELS. `rephraseQuestion` works out exactly
        // which banned word the text uses, and dropping it here left a TA
        // recruiter who wrote "applicant tracking system" with "Hiku could
        // not rephrase that" and no clue which word `META_RE` refuses — the
        // wording trap this button exists for.
        const detail = err.detail?.[0];
        return res.status(422).json({
          error: {
            type: 'unprocessable_entity',
            message: detail ? `${err.message} It says ${detail}.` : err.message,
            details: { reason: err.reason },
          },
        });
      }
      next(err);
    }
  },
);

/**
 * "Shorten with Ask Hiku": rewrite a job description to at most 1,500 characters
 * (PHONE_JD_MAX_CHARS), the most Christy reads, keeping only facts the text gives.
 *
 * Synchronous like Rephrase, WRITES NO ROLE (the editor shows the result, the person
 * saves it), and 422 with a plain reason when the model cannot do it within its
 * budget. Audited like Rephrase, with character counts only: no job description
 * text goes into the audit row or a log line.
 */
rolesRouter.post(
  '/jd/shorten',
  requireRole('interviewer'),
  validateBody(shortenJdSchema),
  async (req, res, next) => {
    const { jd, title } = req.body as { jd: string; title?: string };
    try {
      const shortened = await shortenJobDescription({ jd, title });
      try {
        await recordAudit(req, 'resource.generate', 200, {
          metadata: { action: 'jd_shorten', input_chars: jdCharCount(jd), output_chars: jdCharCount(shortened) },
        });
      } catch {
        /* as with /questions/rephrase: this writes no role, so a dead sink must not lose it */
      }
      res.json({ jd: shortened, dropped_numbers: droppedNumbers(jd, shortened) });
    } catch (err) {
      if (err instanceof RoleDraftError) {
        return res.status(422).json({
          error: { type: 'unprocessable_entity', message: err.message, details: { reason: err.reason } },
        });
      }
      next(err);
    }
  },
);

/**
 * The caller's LIVE drafting job, if they have one.
 *
 * This is what a reload asks. The browser keeps the job id in component state
 * and nowhere else, so a refresh, a navigation, or switching to another role
 * in the list loses the only handle to a job that keeps running and keeps
 * billing — and the finished draft would land in a row nobody could name.
 * The row is the durable copy, which is the whole reason this stopped being a
 * streamed response; this endpoint is how the client gets back to it.
 *
 * Declared BEFORE `/draft/:id` for readability only — Express does not match
 * a `:param` across a `/`, so the two cannot shadow each other.
 */
rolesRouter.get('/draft', requireRole('interviewer'), async (req, res, next) => {
  try {
    const job = await readActiveRoleDraft(req.authUser!.id);
    // 200 with an explicit null rather than 404: "you have no draft running"
    // is a normal answer to this question, not a missing resource.
    res.json({ active: job });
  } catch (err) {
    next(err);
  }
});

/** Poll a drafting job. A dead one reads as failed, never as still running. */
rolesRouter.get(
  '/draft/:id',
  requireRole('interviewer'),
  validateParams(roleIdParamSchema),
  async (req, res, next) => {
    try {
      const job = await readRoleDraft(req.authUser!.id, req.params.id);
      if (!job) return res.status(404).json({ error: 'Draft not found' });
      res.json(job);
    } catch (err) {
      next(err);
    }
  },
);

/** Stop a running job. The generator reads this between attempts. */
rolesRouter.post(
  '/draft/:id/cancel',
  requireRole('interviewer'),
  validateParams(roleIdParamSchema),
  async (req, res, next) => {
    try {
      const cancelled = await cancelRoleDraft(req.authUser!.id, req.params.id);
      // Idempotent: cancelling a job that already finished is not an error,
      // it is a race the operator cannot be blamed for.
      res.json({ cancelled });
    } catch (err) {
      next(err);
    }
  },
);

// Get one role — viewer and above
// Interviewer sees only own records; admin sees all
rolesRouter.get('/:id', requireRole('viewer'), validateParams(roleIdParamSchema), async (req, res) => {
  let q = supabase
    .from('roles')
    .select('*')
    .eq('id', req.params.id);

  // Interviewer: must own the record
  if (req.authUser?.appRole === 'interviewer') {
    q = q.eq('owner_id', req.authUser.id);
  }

  const { data, error } = await q.single();
  if (error) return res.status(404).json({ error: 'Role not found' });
  res.json(data);
});

/** Test seam: the store the parts read uses. `null` restores the default. */
let questionPartsStoreOverride: QuestionPartsStore | null = null;
export function setRoleQuestionPartsStoreForTests(store: QuestionPartsStore | null): void {
  questionPartsStoreOverride = store;
}

/**
 * The parts the phone bot listens for under each of a role's questions
 * (auto question parts, read-only). Same visibility as `GET /:id`.
 *
 * FAILS SOFT: with QUESTION_PARTS_AUTO off, or when the parts cannot be read,
 * the answer is an empty list and the editor shows nothing. `none` means no
 * row yet (worked out in the background after a save); `failed` means the
 * bot treats the question as one part; `single` means it asks for one thing.
 */
rolesRouter.get('/:id/question-parts', requireRole('viewer'), validateParams(roleIdParamSchema), async (req, res) => {
  if (!questionPartsEnabled()) return res.json({ questions: [] });
  let q = supabase.from('roles').select('screening_template').eq('id', req.params.id);
  if (req.authUser?.appRole === 'interviewer') q = q.eq('owner_id', req.authUser.id);
  const { data, error } = await q.single();
  if (error || !data) return res.status(404).json({ error: 'Role not found' });
  const questions = asCandidateTemplate((data as Record<string, unknown>).screening_template);
  try {
    const hashes = questions.map((item) => questionTextHash(item.question));
    // The read also fills the call-start cache (G1).
    const rows = await withPartsCache(questionPartsStoreOverride ?? createQuestionPartsStore()).readRows(hashes);
    res.json({
      questions: questions.map((item, i) => {
        const row = rows.get(hashes[i]);
        if (!row) return { id: item.id, status: 'none' };
        if (row.status !== 'ready') return { id: item.id, status: row.status };
        const verdict = validateQuestionParts(item.question, row.parts);
        if (!verdict.ok || verdict.parts.length < 2) return { id: item.id, status: 'failed' };
        // K6: hints are the worker's reading aid, never shown or sent anywhere else.
        return { id: item.id, status: 'ready', parts: verdict.parts.map(({ hints: _hints, ...part }) => part) };
      }),
    });
  } catch {
    res.json({ questions: [] });
  }
});

// Create role (with screening template) — interviewer and above
// Stamps owner_id from the authenticated user
rolesRouter.post('/', requireRole('interviewer'), validateBody(createRoleSchema), async (req, res, next) => {
  const { title, agent_name, jd, required_skills, screening_template, interviewer_instructions, interest_check, bot_type } =
    req.body;
  const ownerId = req.authUser!.id;

  const { data, error } = await supabase
    .from('roles')
    .insert({
      title,
      // Blank stores as NULL so "unset" has one representation, matching `jd`
      // and the column's own check constraint — but the KEY IS OMITTED
      // ENTIRELY when the client did not send the field.
      //
      // `agent_name?.trim() ? … : null` put the key in the payload on EVERY
      // create, which defeated the client-side guard completely: if the API
      // ships before `supabase db push` of 0100, PostgREST rejects the unknown
      // column (PGRST204) and every role creation 500s — including for the
      // roles that never wanted an agent name, which is all of them. The PATCH
      // below was already conditional; this was not.
      ...(agent_name === undefined
        ? {}
        : { agent_name: agent_name?.trim() ? agent_name.trim() : null }),
      jd: jd ?? null,
      required_skills: required_skills ?? [],
      screening_template: screening_template ?? [],
      interviewer_instructions: interviewer_instructions ?? '',
      // 0168: only when sent, so a database before the column still accepts a create.
      ...(interest_check === undefined ? {} : { interest_check }),
      // 0169: only when sent, for the same reason. The sync trigger sets
      // interest_check from it (cold = true).
      ...(bot_type === undefined ? {} : { bot_type }),
      owner_id: ownerId,
    })
    .select()
    .single();
  if (error) return next(error);

  // THE PARTS OF EACH QUESTION ARE WORKED OUT IN THE BACKGROUND (dark unless
  // QUESTION_PARTS_AUTO=on). Not awaited and never throws: a queue that is down
  // must not fail, delay or change the save the operator just made.
  void scheduleRoleQuestionParts(data?.id, screening_template);

  // Audit: record resource creation (fail-closed — if audit fails, mutation is aborted)
  try {
    await recordAudit(req, 'resource.create', 201, {
      metadata: { role_id: data.id, title },
    });
  } catch {
    // Audit sink failure with fail-closed policy; abort the mutation
    return res.status(500).json({
      error: { type: 'internal_error', message: 'Internal server error' },
    });
  }

  res.status(201).json(data);
});

// Update role — interviewer and above
// Interviewer can only update own records; admin sees all
rolesRouter.put(
  '/:id',
  requireRole('interviewer'),
  validateParams(roleIdParamSchema),
  validateBody(updateRoleSchema),
  async (req, res, next) => {
    const { title, agent_name, jd, required_skills, screening_template, interviewer_instructions, is_active, interest_check, bot_type, confirm_lane_change } =
      req.body;

    // 0208: an agent that is a job's cold or warm bot is never re-typed or
    // archived silently: the first save answers 409 with the consequence, and
    // the editor saves again with `confirm_lane_change: true`.
    if ((bot_type !== undefined || is_active === false) && confirm_lane_change !== true) {
      let currentQ = supabase.from('roles').select('bot_type, is_active').eq('id', req.params.id);
      if (req.authUser?.appRole === 'interviewer') currentQ = currentQ.eq('owner_id', req.authUser.id);
      const { data: current, error: currentError } = await currentQ.maybeSingle();
      if (currentError) return next(currentError);
      if (current) {
        const retyped = bot_type !== undefined && (bot_type ?? null) !== (current.bot_type ?? null);
        const archived = is_active === false && current.is_active !== false;
        if (retyped || archived) {
          let attachments: LaneAttachment[];
          try {
            attachments = await readLaneAttachments(req.params.id, current.bot_type);
          } catch (err) {
            return next(err);
          }
          if (attachments.length > 0) {
            return res.status(409).json({
              error: {
                type: 'agent_attached_to_lane',
                message: `${laneConsequence(attachments, retyped ? 'type' : 'archive')} Save again to confirm.`,
              },
            });
          }
        }
      }
    }

    // 0169: an R1 role-play agent never carries a phone bot type. The database
    // refuses it too (chk_roles_bot_type_not_r1); answering here gives the
    // reason instead of a 500. Read only when a type is being set.
    if (bot_type !== undefined && bot_type !== null) {
      let kindQ = supabase.from('roles').select('interview_kind').eq('id', req.params.id);
      if (req.authUser?.appRole === 'interviewer') kindQ = kindQ.eq('owner_id', req.authUser.id);
      const { data: kindRow, error: kindError } = await kindQ.maybeSingle();
      if (kindError) return next(kindError);
      if (!kindRow) return res.status(404).json({ error: 'Role not found' });
      if (kindRow.interview_kind != null) {
        return res.status(400).json({
          error: { type: 'validation_error', message: 'R1 role-play agents have no phone bot type.' },
        });
      }
    }

    const patch: Record<string, unknown> = {};
    if (title !== undefined) patch.title = title;
    if (agent_name !== undefined) patch.agent_name = agent_name?.trim() ? agent_name.trim() : null;
    if (jd !== undefined) patch.jd = jd;
    if (required_skills !== undefined) patch.required_skills = required_skills;
    if (screening_template !== undefined) patch.screening_template = screening_template;
    if (interviewer_instructions !== undefined) patch.interviewer_instructions = interviewer_instructions;
    if (interest_check !== undefined) patch.interest_check = interest_check;
    if (bot_type !== undefined) patch.bot_type = bot_type;
    if (is_active !== undefined) patch.is_active = is_active;

    let q = supabase
      .from('roles')
      .update(patch)
      .eq('id', req.params.id);

    // Interviewer: must own the record
    if (req.authUser?.appRole === 'interviewer') {
      q = q.eq('owner_id', req.authUser.id);
    }

    const { data, error } = await q.select().single();
    if (error) return next(error);
    if (!data) return res.status(404).json({ error: 'Role not found' });

    // ── AN EDITED TEMPLATE RETIRES THE QUESTIONS GENERATED AROUND IT ──────
    // A per-candidate set (`0103`) is the recruiter's template with the two
    // résumé-driven compartments rewritten — so it EMBEDS the fixed questions
    // as they stood when it was built. Leaving it in place after an edit would
    // keep calling candidates with the wording the recruiter just changed,
    // invisibly, for everyone already in the queue.
    //
    // DELETED RATHER THAN REGENERATED. An absent row means the call runs the
    // role's own template, which is exactly the new intent, immediately and
    // for every candidate. Regenerating instead would leave a window in which
    // some candidates get the old wording and some the new — the state this
    // is here to prevent — and would spend a provider call per candidate on a
    // recruiter's typo fix.
    //
    // SCOPED TO A REAL CHANGE: only when the patch touched the template AND
    // its fingerprint actually moved, so renaming a role or editing its JD
    // costs nothing. BEST EFFORT: a failure here must not fail the save the
    // operator just made, and its only consequence is a stale set, which the
    // regeneration path then replaces on its own fingerprint check.
    if (screening_template !== undefined) {
      // The parts of any new or reworded question (see POST above): queued,
      // not awaited, never thrown. Unchanged texts cost no provider call.
      void scheduleRoleQuestionParts(req.params.id, screening_template);
      try {
        await supabase
          .from('candidate_screening_questions')
          .delete()
          .eq('role_id', req.params.id)
          // THE SAME PROJECTION THE STORE FINGERPRINTS. The store hashes
          // `asTemplate(row)`; hashing the raw request body here would make
          // the two disagree the moment that projection normalises anything,
          // and the `neq` would then delete every set including the one that
          // already matches. It fails safe — the call falls back to the role
          // template — but silently, and it would cost a provider call per
          // candidate on every save.
          .neq('template_hash', templateFingerprint(asCandidateTemplate(screening_template)));
      } catch {
        /* a stale candidate set is not worth failing a save over */
      }
    }

    // Audit: record resource update (fail-closed)
    try {
      await recordAudit(req, 'resource.update', 200, {
        metadata: { role_id: req.params.id, ...(bot_type === undefined ? {} : { bot_type_changed: true }) },
      });
    } catch {
      return res.status(500).json({
        error: { type: 'internal_error', message: 'Internal server error' },
      });
    }

    res.json(data);
  },
);

/**
 * Remove a role — by ARCHIVING it when anything depends on it, and only
 * deleting outright when nothing does.
 *
 * WHY NOT A PLAIN DELETE. `screening_v2.roles` is referenced six ways, and the
 * foreign keys disagree about what should happen:
 *
 *   candidates.role_id          on delete SET NULL
 *   sessions.role_id            on delete SET NULL
 *   assessments / phone rows    on delete SET NULL
 *   role_scorecards             on delete CASCADE
 *   ashby_job_mappings.role_id  on delete RESTRICT   (and NOT NULL)
 *
 * So a hard delete would silently detach every candidate who ever applied for
 * this job from the job they applied for — the record would still exist and
 * would no longer say what it was for — and it would cascade away the
 * scorecard the historical assessments were scored against. That is not a
 * delete, it is quiet history loss, and "poor product management" is the
 * charge this endpoint is answering rather than earning.
 *
 * The rule, therefore:
 *   - referenced by a LIVE Ashby mapping -> 409, name it, change nothing. The
 *     database would refuse anyway (RESTRICT); answering with the reason is
 *     more useful than surfacing a constraint error.
 *   - referenced by candidates, call sessions, or a DELETED (archived, 0109)
 *     Ashby mapping -> ARCHIVE
 *     (`is_active = false`). It is marked Inactive and stops being offered
 *     anywhere new, and every historical record still says which job it
 *     belonged to. It does NOT leave the roles list — `GET /api/roles` has no
 *     `is_active` filter — so the response names the outcome and the client
 *     is what tells the operator.
 *   - referenced by nothing -> DELETE. A role created by mistake, or an Ask
 *     Hiku draft saved and thought better of, genuinely goes away.
 *
 * The response says which of the three happened, because "gone from the list"
 * looks identical to the operator and the difference matters when they come
 * back looking for it.
 */
rolesRouter.delete(
  '/:id',
  requireRole('interviewer'),
  validateParams(roleIdParamSchema),
  async (req, res, next) => {
    const roleId = req.params.id;
    const isInterviewer = req.authUser?.appRole === 'interviewer';

    // OWNERSHIP FIRST, and as its own read. Every branch below has to be
    // scoped to a role this caller may touch, and doing it once here keeps a
    // later branch from forgetting.
    let owned = supabase.from('roles').select('id').eq('id', roleId);
    if (isInterviewer) owned = owned.eq('owner_id', req.authUser!.id);
    const { data: role, error: roleError } = await owned.maybeSingle();
    if (roleError) return next(roleError);
    if (!role) return res.status(404).json({ error: 'Role not found' });

    // An Ashby mapping is a hard stop in the database, so it is a hard stop
    // here — with the reason spelled out rather than a 500 from a constraint.
    //
    // Only a LIVE mapping, though. One deleted in Ashby Mission Control is
    // archived, not gone (0109): it still holds this role for every candidate
    // that came through it, so RESTRICT still refuses a hard delete. Sending
    // the operator back to Mission Control would point at a mapping that is
    // no longer on that screen, so an archived mapping counts as history
    // below and the role archives like any other referenced role.
    const { count: mappingCount, error: mappingError } = await supabase
      .from('ashby_job_mappings')
      .select('id', { count: 'exact', head: true })
      .eq('role_id', roleId)
      .is('archived_at', null);
    if (mappingError) return next(mappingError);
    if ((mappingCount ?? 0) > 0) {
      return res.status(409).json({
        error: {
          type: 'conflict',
          message:
            'This agent is mapped to an Ashby job. Remove the mapping in Ashby Live Jobs first.',
        },
      });
    }
    // 0208: the cold and warm bot columns count as "in use" too.
    let deleteLanes: LaneAttachment[];
    try {
      deleteLanes = (await readLaneAttachments(roleId, null)).filter((a) => a.explicit);
    } catch (err) {
      return next(err);
    }
    if (deleteLanes.length > 0) {
      return res.status(409).json({
        error: {
          type: 'conflict',
          message: 'This agent is a cold or warm bot of an Ashby job. Pick another bot for that job in Ashby Live Jobs first.',
        },
      });
    }

    const { count: candidateCount, error: candidateError } = await supabase
      .from('candidates')
      .select('id', { count: 'exact', head: true })
      .eq('role_id', roleId);
    if (candidateError) return next(candidateError);

    // `call_sessions`, NOT `sessions`. There is no `screening_v2.sessions`;
    // every other call site in this API says `call_sessions`, and this route
    // was the only `from('sessions')` in it. PostgREST answers PGRST205, the
    // error propagates, and EVERY delete and archive returned 500 — the
    // feature was inert 100% of the time. The unit test pinned the same wrong
    // name in its table map, which is precisely why CI was green.
    const { count: sessionCount, error: sessionError } = await supabase
      .from('call_sessions')
      .select('id', { count: 'exact', head: true })
      .eq('role_id', roleId);
    if (sessionError) return next(sessionError);

    const { count: archivedRoleMappingCount, error: archivedMappingError } = await supabase
      .from('ashby_job_mappings')
      .select('id', { count: 'exact', head: true })
      .eq('role_id', roleId)
      .not('archived_at', 'is', null);
    if (archivedMappingError) return next(archivedMappingError);
    // 0208: an archived job that named the agent as its cold or warm bot
    // still holds it (FK RESTRICT): history, exactly like an archived mapping.
    let archivedLaneCount = 0;
    try {
      archivedLaneCount = await countArchivedLaneMappings(roleId);
    } catch (err) {
      return next(err);
    }
    const archivedMappingCount = (archivedRoleMappingCount ?? 0) + archivedLaneCount;

    const historyOnlyInMappings =
      (candidateCount ?? 0) === 0 && (sessionCount ?? 0) === 0 && (archivedMappingCount ?? 0) > 0;
    const referenced =
      (candidateCount ?? 0) > 0 || (sessionCount ?? 0) > 0 || (archivedMappingCount ?? 0) > 0;

    if (referenced) {
      let archive = supabase.from('roles').update({ is_active: false }).eq('id', roleId);
      if (isInterviewer) archive = archive.eq('owner_id', req.authUser!.id);
      const { data, error } = await archive.select('id').maybeSingle();
      if (error) return next(error);
      if (!data) return res.status(404).json({ error: 'Role not found' });
      try {
        await recordAudit(req, 'resource.update', 200, {
          metadata: { role_id: roleId, action: 'archive' },
        });
      } catch {
        return res.status(500).json({
          error: { type: 'internal_error', message: 'Internal server error' },
        });
      }
      return res.json({
        outcome: 'archived',
        reason: historyOnlyInMappings ? 'deleted_ashby_mapping_exists' : 'candidates_or_sessions_exist',
        candidates: candidateCount ?? 0,
        sessions: sessionCount ?? 0,
        deleted_ashby_mappings: archivedMappingCount ?? 0,
      });
    }

    let remove = supabase.from('roles').delete().eq('id', roleId);
    if (isInterviewer) remove = remove.eq('owner_id', req.authUser!.id);
    const { data: deleted, error: deleteError } = await remove.select('id').maybeSingle();
    if (deleteError) return next(deleteError);
    if (!deleted) return res.status(404).json({ error: 'Role not found' });

    // AUDITED, and the failure is LOUD rather than closed. The row is already
    // gone by the time this runs, so a 500 here reports a lost audit record —
    // it does not roll the delete back. That is byte-for-byte what `POST /`
    // and `PUT /:id` in this file already do, and diverging for one verb would
    // be its own inconsistency; the earlier wording said "fail-closed", which
    // would have told a reader the write was undone.
    try {
      await recordAudit(req, 'resource.delete', 200, {
        metadata: { role_id: roleId },
      });
    } catch {
      return res.status(500).json({
        error: { type: 'internal_error', message: 'Internal server error' },
      });
    }

    return res.json({ outcome: 'deleted' });
  },
);

/** 0169: the copy's operator label: "<agent name or title> (copy)", within the 80-char column check. */
export function duplicateAgentName(agentName: string | null | undefined, title: string): string {
  const suffix = ' (copy)';
  const base = (agentName?.trim() ? agentName.trim() : title.trim()).slice(0, 80 - suffix.length).trimEnd();
  return `${base}${suffix}`;
}

/**
 * Duplicate an agent (0169). The copy gets the source's questions, job
 * description, required skills, interviewer instructions, bot type and its
 * active scorecard (as a frozen snapshot); the same spoken title; the label
 * "<agent> (copy)"; is active; and is owned by the caller so an interviewer
 * can edit it.
 *
 * NOT COPIED, by design: Ashby job mappings, candidates, call sessions,
 * assessments, phone engagements, per-candidate question sets and audit rows.
 * Nothing that points AT the source is touched. R1 role-play agents are
 * refused (they are seeded and managed on the R1 page).
 *
 * If the scorecard copy fails, the just-created copy is deleted (nothing
 * references it yet; its default scorecard cascades) and the answer is a 500
 * that says nothing was created.
 */
rolesRouter.post(
  '/:id/duplicate',
  requireRole('interviewer'),
  validateParams(roleIdParamSchema),
  validateBody(emptyBodySchema),
  async (req, res, next) => {
    const sourceId = req.params.id;
    const isInterviewer = req.authUser?.appRole === 'interviewer';

    let sourceQ = supabase
      .from('roles')
      .select(
        'id,title,agent_name,jd,required_skills,screening_template,interviewer_instructions,bot_type,interview_kind,active_scorecard_version_id',
      )
      .eq('id', sourceId);
    if (isInterviewer) sourceQ = sourceQ.eq('owner_id', req.authUser!.id);
    const { data: source, error: sourceError } = await sourceQ.maybeSingle();
    if (sourceError) return next(sourceError);
    if (!source) return res.status(404).json({ error: 'Role not found' });
    if (source.interview_kind != null) {
      return res.status(409).json({
        error: { type: 'conflict', message: 'R1 role-play agents cannot be duplicated.' },
      });
    }

    const { data: copy, error: insertError } = await supabase
      .from('roles')
      .insert({
        title: source.title,
        agent_name: duplicateAgentName(source.agent_name, source.title),
        jd: source.jd ?? null,
        required_skills: source.required_skills ?? [],
        screening_template: source.screening_template ?? [],
        interviewer_instructions: source.interviewer_instructions ?? '',
        ...(source.bot_type == null ? {} : { bot_type: source.bot_type }),
        is_active: true,
        owner_id: req.authUser!.id,
      })
      .select()
      .single();
    if (insertError) return next(insertError);

    let activeScorecardVersionId: string | null = copy.active_scorecard_version_id ?? null;
    if (source.active_scorecard_version_id) {
      try {
        const scorecard = await loadActiveRoleScorecard(supabase, sourceId);
        if (!scorecard) throw new Error('source scorecard unreadable');
        const copied = await copyRoleScorecard(supabase, scorecard, copy.id, req.authUser!.id);
        activeScorecardVersionId = copied.versionId;
      } catch {
        const { error: cleanupError } = await supabase.from('roles').delete().eq('id', copy.id);
        if (cleanupError) {
          rolesLogger.error('error_unhandled', { error_type: 'role_duplicate_cleanup_failed' });
          return res.status(500).json({
            error: { type: 'internal_error', message: 'Could not copy the scorecard. The copy was kept with the default scorecard.' },
          });
        }
        return res.status(500).json({
          error: { type: 'internal_error', message: 'Could not copy the scorecard; nothing was created.' },
        });
      }
    }

    // Question parts are keyed by question text, so the copy reuses the
    // source's parts with no provider call. Not awaited, never throws.
    void scheduleRoleQuestionParts(copy.id, copy.screening_template);

    try {
      await recordAudit(req, 'resource.create', 201, {
        metadata: { role_id: copy.id, duplicated_from: sourceId },
      });
    } catch {
      return res.status(500).json({
        error: { type: 'internal_error', message: 'Internal server error' },
      });
    }

    return res.status(201).json({
      ...copy,
      active_scorecard_version_id: activeScorecardVersionId,
      has_ashby_mapping: false,
      ashby_mapping_statuses: [],
    });
  },
);

/**
 * Archive an agent (0169): `is_active = false`, exactly what DELETE's archive
 * branch writes, and nothing else. Candidates, calls, engagements, callbacks
 * and Ashby links are untouched; un-archive is `PUT {is_active: true}`.
 *
 * Refused (409) while a LIVE Ashby mapping names the agent, with DELETE's
 * sentence: nothing on the dial path reads `roles.is_active`, so archiving a
 * mapped agent would not stop its calls. Idempotent: an archived agent answers
 * 200 again with no new audit row. R1 role-play agents are refused.
 */
rolesRouter.post(
  '/:id/archive',
  requireRole('interviewer'),
  validateParams(roleIdParamSchema),
  validateBody(emptyBodySchema),
  async (req, res, next) => {
    const roleId = req.params.id;
    const isInterviewer = req.authUser?.appRole === 'interviewer';

    let owned = supabase.from('roles').select('id,is_active,interview_kind').eq('id', roleId);
    if (isInterviewer) owned = owned.eq('owner_id', req.authUser!.id);
    const { data: role, error: roleError } = await owned.maybeSingle();
    if (roleError) return next(roleError);
    if (!role) return res.status(404).json({ error: 'Role not found' });
    if (role.interview_kind != null) {
      return res.status(409).json({
        error: { type: 'conflict', message: 'R1 role-play agents are managed on the R1 page.' },
      });
    }
    if (role.is_active === false) return res.json({ outcome: 'archived' });

    const { count: mappingCount, error: mappingError } = await supabase
      .from('ashby_job_mappings')
      .select('id', { count: 'exact', head: true })
      .eq('role_id', roleId)
      .is('archived_at', null);
    if (mappingError) return next(mappingError);
    if ((mappingCount ?? 0) > 0) {
      return res.status(409).json({
        error: {
          type: 'conflict',
          message:
            'This agent is mapped to an Ashby job. Remove the mapping in Ashby Live Jobs first.',
        },
      });
    }
    // 0208: a job's cold or warm bot is refused too, with the consequence.
    let archiveLanes: LaneAttachment[];
    try {
      archiveLanes = (await readLaneAttachments(roleId, null)).filter((a) => a.explicit);
    } catch (err) {
      return next(err);
    }
    if (archiveLanes.length > 0) {
      return res.status(409).json({
        error: {
          type: 'conflict',
          message: `${laneConsequence(archiveLanes, 'archive')} Pick another bot for that job in Ashby Live Jobs first.`,
        },
      });
    }

    let archive = supabase.from('roles').update({ is_active: false }).eq('id', roleId);
    if (isInterviewer) archive = archive.eq('owner_id', req.authUser!.id);
    const { data, error } = await archive.select('id').maybeSingle();
    if (error) return next(error);
    if (!data) return res.status(404).json({ error: 'Role not found' });
    try {
      await recordAudit(req, 'resource.update', 200, {
        metadata: { role_id: roleId, action: 'archive' },
      });
    } catch {
      return res.status(500).json({
        error: { type: 'internal_error', message: 'Internal server error' },
      });
    }
    return res.json({ outcome: 'archived' });
  },
);
