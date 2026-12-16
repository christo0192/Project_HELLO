/**
 * ashby-partner/schemas.ts — request validation for the bodies Ashby sends us.
 *
 * Mirrors Ashby's published request schemas (contract/*.json, read 2026-12-08) with
 * our own bounds. Only what the product needs survives parsing (owner ruling M9):
 * the three Ashby ids, the candidate's first and last name and email, the
 * application status and the job name. The phone product (products/phone.ts) drops
 * the name and the email as well: its replay key (`phoneDigest`) leaves them out. `hiringTeam`, `additional_fields`, `req_id`
 * and any unknown key are stripped by zod and never reach a store or a log.
 *
 * The two Ashby URLs are checked (https, an Ashby host, no credentials, no port)
 * and then DROPPED: nothing stores or fetches them.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Deliberately simple: one @, something on each side, a dot in the domain, no spaces. */
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{1,63}$/;

/** Hosts an Ashby profile or job URL may point at. */
export const ASHBY_URL_HOST_SUFFIX = 'ashbyhq.com';

export function isAshbyHttpsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return host === ASHBY_URL_HOST_SUFFIX || host.endsWith(`.${ASHBY_URL_HOST_SUFFIX}`);
}

const uuid = () => z.string().regex(UUID_RE);
const ashbyId = () => z.string().min(1).max(256);
const ashbyUrl = () => z.string().max(2048).refine(isAshbyHttpsUrl);

export const APPLICATION_STATUSES = ['Hired', 'Archived', 'Active', 'Lead'] as const;

export const startRequestSchema = z.object({
  assessment_type_id: uuid(),
  candidate: z.object({
    ashby_id: ashbyId(),
    first_name: z.string().trim().min(1).max(100),
    last_name: z.string().trim().max(100),
    email: z.string().trim().max(254).regex(EMAIL_RE),
    ashby_profile_url: ashbyUrl(),
  }),
  application: z.object({
    ashby_id: ashbyId(),
    status: z.enum(APPLICATION_STATUSES),
  }),
  job: z.object({
    ashby_id: ashbyId(),
    name: z.string().trim().min(1).max(200),
    ashby_job_url: ashbyUrl(),
  }),
});

export type StartRequestBody = z.infer<typeof startRequestSchema>;

/** What the start keeps: no URL, no hiring team, no additional fields. */
export interface StartRequest {
  assessmentTypeId: string;
  applicationId: string;
  applicationStatus: (typeof APPLICATION_STATUSES)[number];
  candidateId: string;
  candidateName: string;
  candidateEmail: string;
  jobId: string;
  jobName: string;
  /** SHA-256 hex of the normalised request: the replay key. */
  digest: string;
  /**
   * The phone product's replay key: SHA-256 hex of the normalised request WITHOUT the candidate's
   * name and email. Christy's reporting stores neither, not even inside a digest.
   */
  phoneDigest: string;
}

export type StartParse =
  | { ok: true; request: StartRequest }
  | { ok: false; field: string };

const FIELD_RE = /^[a-z_]+(?:\.[a-z_]+)*$/;

/** The first failing field as a schema path (never input text); `body` when none applies. */
function firstField(error: z.ZodError): string {
  const path = error.issues[0]?.path ?? [];
  const joined = path.map(String).join('.');
  return FIELD_RE.test(joined) ? joined : 'body';
}

export function parseStartRequest(body: unknown): StartParse {
  const parsed = startRequestSchema.safeParse(body);
  if (!parsed.success) return { ok: false, field: firstField(parsed.error) };
  const b = parsed.data;
  const candidateName = [b.candidate.first_name, b.candidate.last_name].filter((s) => s.length > 0).join(' ');
  const normalised = [
    b.assessment_type_id.toLowerCase(),
    b.candidate.ashby_id,
    b.candidate.first_name,
    b.candidate.last_name,
    b.candidate.email.toLowerCase(),
    b.application.ashby_id,
    b.application.status,
    b.job.ashby_id,
    b.job.name,
  ];
  const forPhone = [
    'phone',
    b.assessment_type_id.toLowerCase(),
    b.candidate.ashby_id,
    b.application.ashby_id,
    b.application.status,
    b.job.ashby_id,
    b.job.name,
  ];
  return {
    ok: true,
    request: {
      assessmentTypeId: b.assessment_type_id.toLowerCase(),
      applicationId: b.application.ashby_id,
      applicationStatus: b.application.status,
      candidateId: b.candidate.ashby_id,
      candidateName,
      candidateEmail: b.candidate.email,
      jobId: b.job.ashby_id,
      jobName: b.job.name,
      digest: createHash('sha256').update(JSON.stringify(normalised), 'utf8').digest('hex'),
      phoneDigest: createHash('sha256').update(JSON.stringify(forPhone), 'utf8').digest('hex'),
    },
  };
}

export const cancelRequestSchema = z.object({ assessment_id: uuid() });

/** The canonical (lower-case) assessment id, or null. */
export function parseCancelRequest(body: unknown): string | null {
  const parsed = cancelRequestSchema.safeParse(body);
  return parsed.success ? parsed.data.assessment_id.toLowerCase() : null;
}
