/** Section 6 bodies. Lexical identity failures remain inputs to matching, never schema exceptions. */
import { z } from 'zod';
import { parseR1MeetInstant } from '../ticket.js';
import { R1_MEET_MANAGE_TOKEN_PATTERN } from './manage-token.js';
import { R1_MEET_GRID_PATTERN } from './tokens.js';

export const r1PublicConsentSchema = z.object({
  template_version: z.string().min(1).max(64),
  consents: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).min(1).max(8)
    .refine((items) => new Set(items).size === items.length),
  in_india: z.boolean(),
  // The single-checkbox form (owner 2026-12-07): the id of the agreement the page showed
  // (agreement.ts). Absent on the five-box form.
  agreement_id: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
const token = z.string().regex(R1_MEET_MANAGE_TOKEN_PATTERN);
const grid = z.string().regex(R1_MEET_GRID_PATTERN);
/** RFC 3339 (seconds required, S06-T6-3); reject calendar rollover (Date.parse alone accepts e.g. February 30) and 24:00. */
export const r1PublicInstantSchema = z.string().max(64).refine((value) => {
  if (parseR1MeetInstant(value) === null || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return false;
  const date = value.slice(0, 10), ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
});
const instant = r1PublicInstantSchema;
export const r1PublicBookSchema = z.object({
  request_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
  name: z.string().min(1).max(100), email: z.string().min(3).max(254), phone: z.string().min(1).max(32),
  slot_start: instant, grid_token: grid, consent: r1PublicConsentSchema, website: z.string().max(200),
  // The choice step (duplicates release): the opaque option the page picked; checked in tokens.ts.
  option: z.string().max(64).optional(),
}).strict();
export const r1PublicManageSchema = z.object({ token }).strict();
export const r1PublicMoveSchema = z.object({ token, slot_start: instant, grid_token: grid }).strict();
export const r1PublicCancelSchema = z.object({ token, withdraw_consent: z.boolean() }).strict();
export const r1PublicReconsentSchema = z.object({ token, consent: r1PublicConsentSchema }).strict();
export type R1PublicBookBody = z.infer<typeof r1PublicBookSchema>;
export type R1PublicConsentBody = z.infer<typeof r1PublicConsentSchema>;

/** Only the parsed body or null leaves validation; never return Zod issues or submitted data. */
export function readR1PublicBody<T>(schema: z.ZodType<T>, body: unknown): T | null {
  const result = schema.safeParse(body);
  return result.success ? result.data : null;
}
