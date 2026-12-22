/**
 * Candidate buckets: strict request shapes (an unknown key is a 400). Names, e-mail addresses and comment
 * text are judged by the database (422 codes); here only the type and a sane size are checked.
 */
import { z } from 'zod';
import { uuidSchema } from './common.js';

export const BUCKET_COLOURS = ['terracotta', 'blue', 'green', 'olive', 'violet', 'grey'] as const;
export const BUCKET_MARKS = ['yes', 'no', 'maybe'] as const;

const colour = z.enum(BUCKET_COLOURS);
const ids = (min: number) => z.array(uuidSchema).min(min).max(500);

export const bucketIdParams = z.object({ id: uuidSchema }).strict();
export const bucketShareParams = z.object({ id: uuidSchema, shareId: uuidSchema }).strict();
export const bucketThreadParams = z.object({ id: uuidSchema, candidateId: uuidSchema }).strict();
export const bucketCandidateParams = z.object({ candidateId: uuidSchema }).strict();

/**
 * A picked bucket (optionally with candidates), or (0228) a bucket that fills itself from the Candidates page's
 * filters, sent as the page's own address text in `rule_params` (read by lib/bucket-rule.ts). Not both.
 */
export const createBucketBody = z.object({
  name: z.string().max(200),
  colour: colour.optional(),
  candidate_ids: ids(0).optional(),
  rule_params: z.string().max(4096).optional(),
}).strict().refine((b) => b.candidate_ids === undefined || b.rule_params === undefined);

export const updateBucketBody = z.object({
  name: z.string().max(200).optional(),
  colour: colour.optional(),
}).strict().refine((b) => b.name !== undefined || b.colour !== undefined);

export const bucketMembersBody = z.object({
  add: ids(0).optional(),
  remove: ids(0).optional(),
}).strict().refine((b) => (b.add?.length ?? 0) + (b.remove?.length ?? 0) > 0);

export const bucketMoveBody = z.object({
  candidate_ids: ids(1),
  to: uuidSchema,
}).strict();

export const bucketShareBody = z.object({ email: z.string().max(320) }).strict();

export const bucketMessageBody = z.object({
  mark: z.enum(BUCKET_MARKS).optional(),
  body: z.string().max(2000).optional(),
}).strict().refine((b) => b.mark !== undefined || b.body !== undefined);

export const bucketNotificationsSeenBody = z.union([
  z.object({ all: z.literal(true) }).strict(),
  z.object({ bucket_id: uuidSchema, candidate_id: uuidSchema.optional() }).strict(),
]);
