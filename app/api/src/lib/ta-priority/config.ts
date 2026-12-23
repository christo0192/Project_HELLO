/**
 * lib/ta-priority/config.ts — the TA priority agent's switch and allowlist (M058).
 *
 * TA_PRIORITY_ENABLED   `on` (trimmed, any case) turns the feature on; anything else, or unset, is off.
 *                       Read at the moment of use. Off: the worker is not built (no scheduler, no timer, no
 *                       database call), list rows carry no `ta_priority` key and the `priority` filter is
 *                       answered 422 unsupported_filter. Stored rows stay in the table, unread, so turning it
 *                       on again shows them at once (up to one pass old in ranking terms).
 * TA_PRIORITY_ASHBY_JOB_IDS
 *                       Comma-separated Ashby job ids. Each entry is trimmed and lower-cased; empty entries are
 *                       dropped; an entry that is not a UUID is dropped; at most 20 are kept. Default: empty
 *                       (no roles: the pass does nothing).
 *
 * THE INTERSECTION RULE (ruling M5). The jobs actually used are the environment list INTERSECTED with the
 * model's `validated_ashby_job_ids`: the formula and the figures its hover quotes were checked on those jobs
 * only, so widening needs a code change and a new proof, never an environment change alone. The number of
 * ids dropped (malformed, over the cap, or not validated) is logged as a count, never the ids.
 *
 * WHICH ROLES (ruling B1). The input RPC resolves each job to its mapping's main agent (`role_id`) and warm
 * agent (`warm_role_id`); never the cold agent (`cold_role_id`): New Lead candidates are outside the
 * validation and get no tag.
 */
import { TA_PRIORITY_MODEL_V1, type TaPriorityModel } from './model.js';

/** The most Ashby jobs one pass asks for (the input RPC refuses more). */
export const TA_PRIORITY_MAX_JOBS = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.TA_PRIORITY_ENABLED, process.env.TA_PRIORITY_ASHBY_JOB_IDS];
void _contractVisibleEnvReads;

/** The switch from a raw value: exactly `on` (trimmed, any case) is on. */
export function parseTaPrioritySwitch(raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'on';
}

/** Whether the feature is on, read from the environment at the moment of the call. */
export function isTaPriorityEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return parseTaPrioritySwitch(source.TA_PRIORITY_ENABLED);
}

export interface TaPriorityJobList {
  /** The jobs the pass asks for: well-formed, capped, and validated for the model. */
  jobIds: string[];
  /** Entries of the environment list not used (malformed, duplicate, over the cap, or not validated). */
  dropped: number;
}

/** The allowlist from a raw value, intersected with the model's validated jobs. */
export function parseTaPriorityJobIds(raw: unknown, model: TaPriorityModel = TA_PRIORITY_MODEL_V1): TaPriorityJobList {
  const entries = typeof raw === 'string' ? raw.split(',').map((x) => x.trim().toLowerCase()).filter((x) => x !== '') : [];
  const wellFormed = [...new Set(entries.filter((x) => UUID.test(x)))].slice(0, TA_PRIORITY_MAX_JOBS);
  const validated = new Set(model.validated_ashby_job_ids.map((x) => x.toLowerCase()));
  const jobIds = wellFormed.filter((x) => validated.has(x));
  return { jobIds, dropped: entries.length - jobIds.length };
}

export interface TaPriorityConfig extends TaPriorityJobList {
  enabled: boolean;
}

export function loadTaPriorityConfig(source: NodeJS.ProcessEnv = process.env): TaPriorityConfig {
  return { enabled: isTaPriorityEnabled(source), ...parseTaPriorityJobIds(source.TA_PRIORITY_ASHBY_JOB_IDS) };
}
