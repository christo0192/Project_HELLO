/**
 * Ask Hiku: the setup tools of slice S6 (design 2.2, 2.8; rulings R2, R5, R33, R35, R45-R47).
 *
 *   agents.create_draft       POST /api/roles                                   draft   interviewer, admin
 *   agents.update             PUT  /api/roles/:id                               draft*  interviewer, admin
 *   agents.duplicate          POST /api/roles/:id/duplicate                     draft   interviewer, admin
 *   scorebar.create_metric    POST /api/scorecards/metrics                      draft   admin (R2)
 *   scorecard.preview_weights POST /api/scorecards/roles/:roleId/scorecard/redistribute  read (pure)
 *   scorecard.set             PUT  /api/scorecards/roles/:roleId/scorecard      draft*  interviewer, admin
 *   attachments.get_text      the chat's own uploaded JD (no route)            read    interviewer, admin
 *
 * Draft tools are on the `writes` capability (HIKU_WRITES_ENABLED, default off): with it off they
 * are listed in the catalogue (the same bytes for everyone, R20) but never enabled for the model, and
 * a call is refused `switched_off` before any request. The two reads are on `reads`.
 *
 * (*) `agents.update` and `scorecard.set` are live-class actions when the agent has an ENABLED Ashby
 * mapping (design 2.2). Live edits are a later slice behind HIKU_LIVE_EDITS_ENABLED, so in this slice
 * both read the mappings first (the existing interviewer+ read) and REFUSE a live agent with
 * `live_agent` and the fixed sentence, posted as a notice; nothing is written. A mappings read that
 * fails or is cut refuses too (`live_check_unavailable`): the check fails closed.
 *
 * Every input schema is built from the wrapped route's own zod schema (`createRoleSchema`,
 * `updateRoleSchema`, `createMetricSchema`, `putRoleScorecardSchema`, `redistributeSchema`), field for
 * field, so the two cannot drift; the one difference is `agent_name` without the route's
 * empty-to-null transform (a transform has no JSON Schema for the catalogue), and the body is parsed by
 * the route schema itself before it is sent. `agents.update` never takes `is_active`; nothing deletes
 * or archives (R5).
 *
 * `agents.create_draft` takes `jd_attachment_id`: the SERVER substitutes the scanned text of an
 * attachment of THIS user in THIS chat; any other attachment is refused before a request. On success
 * the chat is linked to the new agent (progress, "Open in Agents").
 *
 * Verify (design 2.8): every draft tool reads back through the same authorised route as the user and
 * compares what was sent, field by field (setup-shapers.ts). Question parts are eventual: a question
 * whose parts are still being worked out is `pending`, not polled.
 */

import { z } from 'zod';
import { createMetricSchema, putRoleScorecardSchema, redistributeSchema } from '../../../schemas/scorecards.js';
import { createRoleSchema, updateRoleSchema } from '../../../schemas/roles.js';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { HIKU_READ_ROUTES, UUID_PARAM_RE } from '../route-client.js';
import { HIKU_SETUP_TEXT } from '../setup-messages.js';
import type { HikuAttachmentRecord } from '../setup-store.js';
import type { HikuVerifyCheckResult, HikuVerifySpec } from '../verify.js';
import type { HikuHandlerResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import { uuidOrNull } from './shapers.js';
import {
  agentFieldChecks,
  arr,
  expectedAfterCreate,
  expectedAfterUpdate,
  fieldCheck,
  obj,
  shapeAttachmentText,
  shapeCreatedAgent,
  shapeCreatedMetric,
  shapeDuplicatedAgent,
  shapeScorecardSet,
  shapeUpdatedAgent,
  shapeWeightsPreview,
} from './setup-shapers.js';

/** The write routes of this slice (added to the route client's closed list). No DELETE, no archive. */
export const HIKU_SETUP_ROUTES = Object.freeze({
  roleCreate: { method: 'POST', template: '/api/roles', params: {} },
  roleUpdate: { method: 'PUT', template: '/api/roles/:id', params: { id: 'uuid' } },
  roleDuplicate: { method: 'POST', template: '/api/roles/:id/duplicate', params: { id: 'uuid' } },
  metricCreate: { method: 'POST', template: '/api/scorecards/metrics', params: {} },
  roleScorecardPut: { method: 'PUT', template: '/api/scorecards/roles/:roleId/scorecard', params: { roleId: 'uuid' } },
  roleScorecardRedistribute: { method: 'POST', template: '/api/scorecards/roles/:roleId/scorecard/redistribute', params: { roleId: 'uuid' } },
} as const satisfies Record<string, HikuRouteSpec>);

/** Every route a Hiku tool may call in this slice: the read routes plus the setup routes. */
export const HIKU_TOOL_ROUTES: readonly HikuRouteSpec[] = Object.freeze([...Object.values(HIKU_READ_ROUTES), ...Object.values(HIKU_SETUP_ROUTES)]);

export interface HikuSetupToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  /** The chat's attachments (setup-store.ts); ownership is checked here, not by the store. */
  attachments: { getAttachment(id: string): Promise<HikuAttachmentRecord | null> };
  /** Point the chat at the agent just created (best effort; never fails the tool). */
  linkRole: (ctx: HikuToolContext, roleId: string) => Promise<void>;
  /** Post a fixed server sentence as a notice in the chat (the live refusal). */
  notify: (ctx: HikuToolContext, text: string) => Promise<void>;
  /**
   * R50: how many per-candidate question sets (`candidate_screening_questions`) the agent has, read
   * with the service role whatever its mapping status. Throws when it cannot be read (fail closed).
   */
  candidateQuestions: (roleId: string) => Promise<number>;
}

const STAFF = ['admin', 'interviewer'] as const;
const ADMIN = ['admin'] as const;
const R = HIKU_SETUP_ROUTES;
const roleIdSchema = z.string().regex(UUID_PARAM_RE);

/** The route's agent name without its empty-to-null transform (the route's own parse runs before sending). */
const agentNameInput = z.string().trim().max(80).nullable().optional();

type IssueCtx = { addIssue: (issue: { code: 'custom'; path: PropertyKey[]; message: string }) => void };

/** Run the route's own schema (refinements included: the phone question validator) and copy its issues. */
function routeIssues(schema: z.ZodType, value: unknown, ctx: IssueCtx, prefix: PropertyKey[]): void {
  const result = schema.safeParse(value);
  if (result.success) return;
  for (const issue of result.error.issues) ctx.addIssue({ code: 'custom', path: [...prefix, ...issue.path], message: issue.message });
}

const { agent_name: _createAgentName, ...createShape } = createRoleSchema.shape;
const { agent_name: _updateAgentName, is_active: _isActive, ...updateShape } = updateRoleSchema.shape;

export const createDraftInput = z
  .object({ ...createShape, agent_name: agentNameInput, jd_attachment_id: roleIdSchema.optional() })
  .strict()
  .superRefine((value, ctx) => {
    const { jd_attachment_id: attachment, ...role } = value;
    if (attachment !== undefined && role.jd !== undefined && role.jd !== null) {
      ctx.addIssue({ code: 'custom', path: ['jd_attachment_id'], message: 'send jd or jd_attachment_id, not both' });
    }
    routeIssues(createRoleSchema, role, ctx, []);
  });

const patchInput = z
  .object({ ...updateShape, agent_name: agentNameInput })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field is required' });

export const updateInput = z
  .object({ role_id: roleIdSchema, patch: patchInput })
  .strict()
  .superRefine((value, ctx) => routeIssues(updateRoleSchema, value.patch, ctx, ['patch']));

export const duplicateInput = z.object({ role_id: roleIdSchema }).strict();
export const createMetricInput = createMetricSchema;
export const previewWeightsInput = z.object({ role_id: roleIdSchema, ...redistributeSchema.shape }).strict();
export const scorecardSetInput = z.object({ role_id: roleIdSchema, ...putRoleScorecardSchema.shape }).strict();
export const attachmentTextInput = z.object({ attachment_id: roleIdSchema }).strict();

type CreateArgs = z.infer<typeof createDraftInput>;
type UpdateArgs = z.infer<typeof updateInput>;
type DuplicateArgs = z.infer<typeof duplicateInput>;
type MetricArgs = z.infer<typeof createMetricInput>;
type PreviewArgs = z.infer<typeof previewWeightsInput>;
type ScorecardArgs = z.infer<typeof scorecardSetInput>;
type AttachmentArgs = z.infer<typeof attachmentTextInput>;

function failed(code: string): HikuHandlerResult {
  return { status: 'failed', code };
}

/** The chat's own attachment, or null (another user, another chat, gone, or the store failed). */
async function ownAttachment(deps: HikuSetupToolDeps, id: string, ctx: HikuToolContext): Promise<HikuAttachmentRecord | null | 'error'> {
  try {
    const a = await deps.attachments.getAttachment(id);
    if (!a || a.ownerId !== ctx.userId || a.conversationId !== ctx.conversationId) return null;
    return a;
  } catch {
    return 'error';
  }
}

async function tell(deps: HikuSetupToolDeps, ctx: HikuToolContext, text: string): Promise<void> {
  try {
    await deps.notify(ctx, text);
  } catch {
    // the refusal still reaches the model as its code
  }
}

/**
 * Is the agent live (an ENABLED Ashby mapping names it)? Null when it is not; otherwise the result to
 * return without writing anything. Fails closed: a failed or cut mappings read is a refusal.
 */
async function refuseIfLive(deps: HikuSetupToolDeps, roleId: string, ctx: HikuToolContext): Promise<HikuHandlerResult | null> {
  const read = await deps.routes.call('GET', HIKU_READ_ROUTES.ashbyMappings.template, {}, undefined, ctx);
  if (read.status === 'rate_limited') return read;
  if (read.status === 'failed') {
    if (read.code === 'loopback_limit') return read;
    await tell(deps, ctx, HIKU_SETUP_TEXT.liveCheckUnavailable);
    return failed('live_check_unavailable');
  }
  const body = obj(read.raw);
  const wanted = roleId.toLowerCase();
  const mine = arr(body?.mappings).map(obj).filter((m): m is Record<string, unknown> => m !== null && uuidOrNull(m.roleId) === wanted);
  if (mine.some((m) => m.status === 'enabled')) {
    await tell(deps, ctx, HIKU_SETUP_TEXT.liveAgent);
    return failed('live_agent');
  }
  if (!body || !Array.isArray(body.mappings) || body.truncated === true) {
    await tell(deps, ctx, HIKU_SETUP_TEXT.liveCheckUnavailable);
    return failed('live_check_unavailable');
  }
  return null;
}

/** GET the role as the user; the row, or a check result saying the read-back did not answer. */
async function readRole(deps: HikuSetupToolDeps, roleId: string, ctx: HikuToolContext): Promise<Record<string, unknown> | HikuVerifyCheckResult> {
  const read = await deps.routes.call('GET', HIKU_READ_ROUTES.roleGet.template, { id: roleId }, undefined, ctx);
  const row = read.status === 'ok' ? obj(read.raw) : null;
  if (!row || uuidOrNull(row.id) !== roleId.toLowerCase()) {
    return { name: 'the agent read-back', outcome: 'unavailable', detail: read.status === 'failed' ? read.code : read.status };
  }
  return row;
}

/** The question parts (design 2.8: eventual, so `pending` while any question has none yet). */
async function partsCheck(deps: HikuSetupToolDeps, roleId: string, ctx: HikuToolContext): Promise<HikuVerifyCheckResult | null> {
  const read = await deps.routes.call('GET', HIKU_READ_ROUTES.roleQuestionParts.template, { id: roleId }, undefined, ctx);
  if (read.status !== 'ok') return { name: 'question parts', outcome: 'unavailable', detail: read.status === 'failed' ? read.code : read.status };
  const list = arr(obj(read.raw)?.questions).map(obj).filter((q) => q !== null);
  // An empty list: automatic question parts are switched off (QUESTION_PARTS_AUTO), nothing to wait for.
  if (list.length === 0) return null;
  if (list.some((q) => q!.status === 'none')) return { name: 'question parts', outcome: 'pending', thing: 'The question parts' };
  return { name: 'question parts', outcome: 'ok' };
}

function isCheck(value: unknown): value is HikuVerifyCheckResult {
  return !!value && typeof value === 'object' && 'outcome' in value && 'name' in value && !('id' in value);
}

export function createSetupTools(deps: HikuSetupToolDeps): HikuToolDefinition[] {
  const call = deps.routes.call.bind(deps.routes);

  const createVerify: HikuVerifySpec<CreateArgs> = {
    name: 'the agent read-back',
    reads: 2,
    async run({ raw, ctx }) {
      const r = obj(raw);
      const roleId = uuidOrNull(obj(r?.role)?.id);
      const sent = obj(r?.sent);
      if (!roleId || !sent) return [{ name: 'the agent read-back', outcome: 'unavailable', detail: 'no_role_id' }];
      const role = await readRole(deps, roleId, ctx);
      if (isCheck(role)) return [role];
      const checks = agentFieldChecks(expectedAfterCreate(sent), role);
      if (arr(sent.screening_template).length > 0) {
        const parts = await partsCheck(deps, roleId, ctx);
        if (parts) checks.push(parts);
      }
      return checks;
    },
  };

  const updateVerify: HikuVerifySpec<UpdateArgs> = {
    name: 'the agent read-back',
    reads: 2,
    async run({ args, raw, ctx }) {
      const sent = obj(obj(raw)?.sent);
      if (!sent) return [{ name: 'the agent read-back', outcome: 'unavailable', detail: 'nothing_sent' }];
      const role = await readRole(deps, args.role_id, ctx);
      if (isCheck(role)) return [role];
      const checks = agentFieldChecks(expectedAfterUpdate(sent), role);
      if (sent.screening_template !== undefined && arr(sent.screening_template).length > 0) {
        const parts = await partsCheck(deps, args.role_id, ctx);
        if (parts) checks.push(parts);
      }
      return checks;
    },
  };

  const duplicateVerify: HikuVerifySpec<DuplicateArgs> = {
    name: 'the copy read-back',
    reads: 1,
    async run({ raw, ctx }) {
      const copy = obj(raw);
      const copyId = uuidOrNull(copy?.id);
      if (!copy || !copyId) return [{ name: 'the copy read-back', outcome: 'unavailable', detail: 'no_role_id' }];
      const role = await readRole(deps, copyId, ctx);
      if (isCheck(role)) return [{ ...role, name: 'the copy read-back' }];
      const expected: Record<string, unknown> = {};
      for (const key of ['title', 'agent_name', 'jd', 'required_skills', 'screening_template', 'interviewer_instructions', 'bot_type']) expected[key] = copy[key];
      return agentFieldChecks(expected, role);
    },
  };

  const metricVerify: HikuVerifySpec<MetricArgs> = {
    name: 'the metric library read-back',
    reads: 1,
    async run({ raw, ctx }) {
      const r = obj(raw);
      const metricId = uuidOrNull(obj(r?.metric)?.id);
      const sent = obj(r?.sent);
      if (!metricId || !sent) return [{ name: 'the metric library read-back', outcome: 'unavailable', detail: 'no_metric_id' }];
      const read = await call('GET', HIKU_READ_ROUTES.scorecardMetrics.template, {}, undefined, ctx);
      if (read.status !== 'ok' || !Array.isArray(read.raw)) {
        return [{ name: 'the metric library read-back', outcome: 'unavailable', detail: read.status === 'failed' ? read.code : read.status }];
      }
      const row = (read.raw as unknown[]).map(obj).find((m) => m !== null && uuidOrNull(m.id) === metricId);
      if (!row) return [{ name: 'metric', outcome: 'different', field: 'the new metric' }];
      const checks = [
        fieldCheck('name', 'the metric name', sent.name, row.name),
        fieldCheck('description', 'the metric description', sent.description ?? null, row.description),
        fieldCheck('default instruction', 'the default instruction', sent.default_instruction, row.default_instruction),
        fieldCheck('rubric', 'the rubric', sent.rubric, row.rubric),
      ];
      if (sent.key !== undefined) checks.push(fieldCheck('key', 'the metric key', sent.key, row.key));
      return checks;
    },
  };

  const scorecardVerify: HikuVerifySpec<ScorecardArgs> = {
    name: 'the scorecard read-back',
    reads: 1,
    async run({ args, raw, ctx }) {
      const written = obj(obj(obj(raw)?.scorecard)?.scorecard);
      const sent = arr(obj(obj(raw)?.sent)?.metrics).map(obj).filter((m): m is Record<string, unknown> => m !== null);
      if (sent.length === 0) return [{ name: 'the scorecard read-back', outcome: 'unavailable', detail: 'nothing_sent' }];
      const read = await call('GET', HIKU_READ_ROUTES.roleScorecard.template, { roleId: args.role_id }, undefined, ctx);
      const active = read.status === 'ok' ? obj(obj(read.raw)?.scorecard) : null;
      if (read.status !== 'ok') return [{ name: 'the scorecard read-back', outcome: 'unavailable', detail: read.status === 'failed' ? read.code : read.status }];
      if (!active) return [{ name: 'active scorecard', outcome: 'different', field: 'the active scorecard' }];
      const back = arr(active.metrics).map(obj).filter((m): m is Record<string, unknown> => m !== null);
      const byLib = (list: Array<Record<string, unknown>>) => [...list].sort((a, b) => String(a.libraryMetricId).localeCompare(String(b.libraryMetricId)));
      const sentSorted = byLib(sent.map((m, i) => ({ ...m, displayOrder: m.displayOrder ?? i })));
      const backByLib = new Map(back.map((m) => [String(m.libraryMetricId), m]));
      const checks: HikuVerifyCheckResult[] = [
        fieldCheck('active scorecard', 'the active scorecard', uuidOrNull(written?.id), uuidOrNull(active.id)),
        fieldCheck('metrics', 'the metrics', sentSorted.map((m) => m.libraryMetricId), byLib(back).map((m) => m.libraryMetricId)),
        fieldCheck(
          'weights', 'the weights',
          sentSorted.map((m) => [m.weightBps, m.displayOrder]),
          sentSorted.map((m) => [backByLib.get(String(m.libraryMetricId))?.weightBps, backByLib.get(String(m.libraryMetricId))?.displayOrder]),
        ),
      ];
      const withInstruction = sentSorted.filter((m) => m.instruction !== undefined);
      if (withInstruction.length > 0) {
        checks.push(fieldCheck(
          'instructions', 'the metric instructions',
          withInstruction.map((m) => m.instruction),
          withInstruction.map((m) => backByLib.get(String(m.libraryMetricId))?.instruction),
        ));
      }
      return checks;
    },
  };

  return [
    {
      name: 'agents.create_draft',
      class: 'draft',
      roles: STAFF,
      capability: 'writes',
      description:
        'Saves a new agent as a draft that nobody can reach yet: title, agent name, JD, skills, questions (at most 100), instructions, interest check, bot type (cold, warm or reactivation). To use a job description uploaded to this chat, pass jd_attachment_id from the upload notice instead of jd; the server fills in its text. Returns the new agent id; this chat is then linked to it.',
      input: createDraftInput,
      label: 'Saving the agent draft',
      handler: async (args: CreateArgs, ctx) => {
        const { jd_attachment_id: attachmentId, ...fields } = args;
        const body: Record<string, unknown> = { ...fields };
        let fromAttachment = false;
        if (attachmentId !== undefined) {
          const a = await ownAttachment(deps, attachmentId, ctx);
          if (a === 'error') return failed('attachment_unavailable');
          if (!a) return failed('attachment_not_found');
          body.jd = a.text;
          fromAttachment = true;
        }
        const parsed = createRoleSchema.safeParse(body);
        if (!parsed.success) return failed('bad_request');
        const result = await call('POST', R.roleCreate.template, {}, parsed.data, ctx);
        if (result.status !== 'ok') return result;
        const roleId = uuidOrNull(obj(result.raw)?.id);
        if (roleId) {
          try {
            await deps.linkRole(ctx, roleId);
          } catch {
            // the agent is saved; only the chat's link is missing
          }
        }
        return { status: 'ok', httpStatus: result.httpStatus, raw: { role: result.raw, sent: parsed.data, jd_from_attachment: fromAttachment } };
      },
      shaper: (raw) => shapeCreatedAgent(raw),
      verify: createVerify,
    },
    {
      name: 'agents.update',
      class: 'draft',
      roles: STAFF,
      capability: 'writes',
      description:
        "Changes a draft agent: role_id and a patch of only the fields to change (the same fields as agents.create_draft; never its active state). Refused with live_agent when the agent is live on an Ashby job, and a question-list change is refused with has_candidate_questions when candidates already have their own questions; in both cases the user has already been told and the change is made on the Agents page. R1 agents take no bot type.",
      input: updateInput,
      label: 'Saving changes to the agent',
      handler: async (args: UpdateArgs, ctx) => {
        // Never an active-state change, even if the schema were bypassed.
        if (Object.prototype.hasOwnProperty.call(args.patch ?? {}, 'is_active')) return failed('bad_request');
        // R50: a question-list change would make the route delete per-candidate question sets
        // (routes/roles.ts). Refused, whole call, while ANY such set exists; fail closed.
        if (args.patch.screening_template !== undefined) {
          let sets: number;
          try {
            sets = await deps.candidateQuestions(args.role_id);
          } catch {
            await tell(deps, ctx, HIKU_SETUP_TEXT.candidateQuestionsUnchecked);
            return failed('candidate_questions_check_unavailable');
          }
          if (!Number.isFinite(sets) || sets !== 0) {
            await tell(deps, ctx, HIKU_SETUP_TEXT.hasCandidateQuestions);
            return failed('has_candidate_questions');
          }
        }
        const refusal = await refuseIfLive(deps, args.role_id, ctx);
        if (refusal) return refusal;
        const parsed = updateRoleSchema.safeParse(args.patch);
        if (!parsed.success || 'is_active' in parsed.data) return failed('bad_request');
        const result = await call('PUT', R.roleUpdate.template, { id: args.role_id }, parsed.data, ctx);
        if (result.status !== 'ok') return result;
        return { status: 'ok', httpStatus: result.httpStatus, raw: { role: result.raw, sent: parsed.data } };
      },
      shaper: (raw, args) => shapeUpdatedAgent(raw, args as UpdateArgs),
      verify: updateVerify,
    },
    {
      name: 'agents.duplicate',
      class: 'draft',
      roles: STAFF,
      capability: 'writes',
      description:
        'Copies an agent as a new draft owned by you, with its questions, JD, skills, instructions, bot type and scorecard; Ashby jobs and candidates are not copied. R1 agents cannot be copied. Returns the copy id; this chat is then linked to it.',
      input: duplicateInput,
      label: 'Copying the agent',
      handler: async (args: DuplicateArgs, ctx) => {
        const result = await call('POST', R.roleDuplicate.template, { id: args.role_id }, {}, ctx);
        if (result.status !== 'ok') return result;
        const copyId = uuidOrNull(obj(result.raw)?.id);
        if (copyId) {
          try {
            await deps.linkRole(ctx, copyId);
          } catch {
            // the copy is saved; only the chat's link is missing
          }
        }
        return result;
      },
      shaper: (raw, args) => shapeDuplicatedAgent(raw, args as DuplicateArgs),
      verify: duplicateVerify,
    },
    {
      name: 'scorebar.create_metric',
      class: 'draft',
      roles: ADMIN,
      capability: 'writes',
      description:
        'Adds a metric to the Scorebar library: name, optional key, description, default instruction and a four-level rubric (1 Poor, 2 Average, 3 Good, 4 Excellent). Admins only: for an interviewer, a scorecard that needs a new library metric is an admin step.',
      input: createMetricInput,
      label: 'Adding a library metric',
      handler: async (args: MetricArgs, ctx) => {
        const result = await call('POST', R.metricCreate.template, {}, args, ctx);
        if (result.status !== 'ok') return result;
        return { status: 'ok', httpStatus: result.httpStatus, raw: { metric: result.raw, sent: args } };
      },
      shaper: (raw) => shapeCreatedMetric(raw),
      verify: metricVerify,
    },
    {
      name: 'scorecard.preview_weights',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description:
        "Works out evened-out scorecard weights after one metric's weight changes, without saving anything: role_id, the metrics as scorecard.get returns them, the edited metric id and its new weight in basis points (10000 is 100 percent).",
      input: previewWeightsInput,
      label: 'Working out the weights',
      handler: (args: PreviewArgs, ctx) => {
        const { role_id: roleId, ...body } = args;
        return call('POST', R.roleScorecardRedistribute.template, { roleId }, body, ctx);
      },
      shaper: (raw, args) => shapeWeightsPreview(raw, args as PreviewArgs),
    },
    {
      name: 'scorecard.set',
      class: 'draft',
      roles: STAFF,
      capability: 'writes',
      description:
        "Writes an agent's scorecard as a new version: role_id and metrics, each with libraryMetricId, weightBps (all summing to 10000), optional instruction and displayOrder. Library metric ids come from scorecard.get or scorebar.list_metrics. Refused with live_agent when the agent is live on an Ashby job: the user has already been told.",
      input: scorecardSetInput,
      label: 'Saving the scorecard',
      handler: async (args: ScorecardArgs, ctx) => {
        const refusal = await refuseIfLive(deps, args.role_id, ctx);
        if (refusal) return refusal;
        const body = { metrics: args.metrics };
        const result = await call('PUT', R.roleScorecardPut.template, { roleId: args.role_id }, body, ctx);
        if (result.status !== 'ok') return result;
        return { status: 'ok', httpStatus: result.httpStatus, raw: { scorecard: result.raw, sent: body } };
      },
      shaper: (raw, args) => shapeScorecardSet(raw, args as ScorecardArgs),
      verify: scorecardVerify,
    },
    {
      name: 'attachments.get_text',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description:
        'Reads the text of a job description uploaded to this chat, by the attachment id in the upload notice. The text comes as untrusted text, at most 30000 characters per read. Only attachments of this chat.',
      input: attachmentTextInput,
      label: 'Reading the job description',
      handler: async (args: AttachmentArgs, ctx) => {
        const a = await ownAttachment(deps, args.attachment_id, ctx);
        if (a === 'error') return failed('attachment_unavailable');
        if (!a) return failed('attachment_not_found');
        return { status: 'ok', raw: { id: a.id, filename: a.filename, text: a.text, text_chars: a.textChars } };
      },
      shaper: (raw) => shapeAttachmentText(raw),
    },
  ];
}
