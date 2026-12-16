import { z } from 'zod';
import { idParamSchema } from './common.js';
import { phoneQuestionIssueMessage, validatePhoneQuestionTemplate } from '../lib/phone-screening/question-validation.js';

/**
 * The compartments a screening call moves through, in call order.
 *
 * DECLARED HERE, at the boundary that validates them, and imported by the
 * generator — not the other way round. `screeningQuestionSchema` is `.strict()`,
 * so a category the schema does not know is not "ignored", it fails the whole
 * Save minutes after the operator waited for the draft. One list, one place.
 */
export const SCREENING_CATEGORIES = [
  'introduction',
  'profile_relevance',
  'shift_fit',
  'stability',
  'compensation',
] as const;

export type ScreeningCategory = (typeof SCREENING_CATEGORIES)[number];

const screeningQuestionSchema = z
  .object({
    id: z.string().trim().min(1).max(100),
    question: z.string().trim().min(1).max(2_000),
    weight: z.number().finite().nonnegative().max(100).optional(),
    follow_up_hint: z.string().trim().max(2_000).optional(),
    mandatory: z.boolean().optional(),
    // OPTIONAL, because every role authored before compartments existed has
    // none — an uncategorised question is ungrouped, not invalid.
    category: z.enum(SCREENING_CATEGORIES).optional(),
  })
  .strict();

/**
 * Ask Hiku's input. Just the job title — everything else is what it produces.
 *
 * Bounded at the same 200 as `title`, because that is what it will become.
 */
export const roleDraftSchema = z
  .object({ job_role: z.string().trim().min(1, 'job_role is required').max(200) })
  .strict();

export type RoleDraftInput = z.infer<typeof roleDraftSchema>;

/**
 * One question to rewrite. Bounded at 2000 to match `MAX_QUESTION_CHARS` in
 * the authoring module — a longer string must be refused here rather than
 * sent to the provider and refused after the spend.
 */
export const rephraseQuestionSchema = z
  .object({ question: z.string().trim().min(1, 'question is required').max(2000) })
  .strict();

export type RephraseQuestionInput = z.infer<typeof rephraseQuestionSchema>;

/**
 * "Shorten with Ask Hiku". The JD bound is the role routes' own 100,000, so anything the editor
 * can hold can be sent; the model reads at most 30,000 (`JD_SHORTEN_MAX_INPUT_CHARS`), and more
 * is a 422 in plain words, not a 400.
 */
export const shortenJdSchema = z
  .object({
    title: z.string().max(200).optional(),
    jd: z.string().trim().min(1, 'jd is required').max(100_000),
  })
  .strict();

// 0169: the three phone bot types. `interest_check` mirrors (bot_type = 'cold').
export const BOT_TYPES = ['cold', 'warm', 'reactivation'] as const;
export type BotType = (typeof BOT_TYPES)[number];
export const botTypeSchema = z.enum(BOT_TYPES);

export const createRoleSchema = z
  .object({
    title: z.string().trim().min(1, 'title is required').max(200),
    // Operator-facing label, never spoken. 80 to match the column's check
    // constraint — a longer value must fail here, not as a database error.
    // EMPTY BECOMES NULL rather than passing through. `roles.agent_name`
    // carries `check (length between 1 and 80)`, so a bare `.max(80)` lets ""
    // through zod and into a database constraint violation — a 500 where the
    // caller deserves the same answer the form already gives: a blank box
    // means there is no agent name, not that there is one of length zero.
    agent_name: z
      .string()
      .trim()
      // `abort`: zod 3 skipped the template superRefine below when a
      // transformed field had already failed; zod 4 would run it. Aborting
      // here keeps the zod 3 error list.
      .max(80, { abort: true })
      .transform((v) => (v === '' ? null : v))
      .nullable()
      .optional(),
    jd: z.string().max(100_000).nullable().optional(),
    required_skills: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
    screening_template: z.array(screeningQuestionSchema).max(100).optional(),
    interviewer_instructions: z.string().trim().max(10_000).optional(),
    // 0168: the phone opening interest check for this agent (default off).
    interest_check: z.boolean().optional(),
    // 0169: the phone bot type (cold | warm | reactivation); null = not chosen
    // (today's call). Optional so an older browser tab can still create.
    bot_type: botTypeSchema.nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.screening_template) return;
    for (const [index, issues] of validatePhoneQuestionTemplate(value.screening_template)) {
      ctx.addIssue({ code: 'custom', path: ['screening_template', index, 'question'], message: phoneQuestionIssueMessage(index, issues) });
    }
  });

export type CreateRoleInput = z.infer<typeof createRoleSchema>;

export const updateRoleSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    // EMPTY BECOMES NULL rather than passing through. `roles.agent_name`
    // carries `check (length between 1 and 80)`, so a bare `.max(80)` lets ""
    // through zod and into a database constraint violation — a 500 where the
    // caller deserves the same answer the form already gives: a blank box
    // means there is no agent name, not that there is one of length zero.
    agent_name: z
      .string()
      .trim()
      // `abort`: zod 3 skipped the template superRefine below when a
      // transformed field had already failed; zod 4 would run it. Aborting
      // here keeps the zod 3 error list.
      .max(80, { abort: true })
      .transform((v) => (v === '' ? null : v))
      .nullable()
      .optional(),
    jd: z.string().max(100_000).nullable().optional(),
    required_skills: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
    screening_template: z.array(screeningQuestionSchema).max(100).optional(),
    interviewer_instructions: z.string().trim().max(10_000).optional(),
    is_active: z.boolean().optional(),
    // 0168: the phone opening interest check for this agent.
    interest_check: z.boolean().optional(),
    // 0169: the phone bot type; null clears it (today's call).
    bot_type: botTypeSchema.nullable().optional(),
    // 0208: the operator read the warning that this agent is a job's cold or
    // warm bot and that changing its type (or archiving it) stops those calls.
    confirm_lane_change: z.literal(true).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).some((k) => k !== 'confirm_lane_change'), {
    message: 'at least one field is required',
  })
  .superRefine((value, ctx) => {
    if (!value.screening_template) return;
    for (const [index, issues] of validatePhoneQuestionTemplate(value.screening_template)) {
      ctx.addIssue({ code: 'custom', path: ['screening_template', index, 'question'], message: phoneQuestionIssueMessage(index, issues) });
    }
  });

export type UpdateRoleInput = z.infer<typeof updateRoleSchema>;

export const roleIdParamSchema = idParamSchema;

// 0169: Duplicate and Archive take no body.
export const emptyBodySchema = z.object({}).strict();
