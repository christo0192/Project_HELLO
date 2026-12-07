/**
 * Which roles a role filter lists (the Dashboard; on Candidates, the fallback
 * for when the Ashby job filter cannot answer).
 *
 * Owner decision (M008): a role filter lists only the roles that have an
 * Ashby job mapping, each named by its role title. The SERVER decides which
 * roles those are: `GET /api/roles` flags every row with `has_ashby_mapping`
 * (true iff a non-archived mapping names the role, in any status — `enabled`
 * (live), `paused` or `drift`). The filters use the roles they already load;
 * they make no mappings request of their own.
 *
 * Why not the Mission Control mappings list, as before: that read is
 * interviewer+ (a viewer got 403 and saw every role), capped at the 200
 * newest mappings (an older mapped role vanished, and Candidates cleared a
 * valid `?role=`), and audited (every page load wrote a `resource.list` row).
 *
 * FALLBACK. The web app and the API deploy independently. A payload whose
 * rows do not all carry a boolean `has_ashby_mapping` comes from an API older
 * than the flag, and the filter lists EVERY role — the behaviour before
 * M008 — never an empty or broken control. Once the flag is present, only
 * `has_ashby_mapping === true` is listed.
 */
import { numberDuplicates, uniqueRoleLabels } from './role-label';

export interface RoleFilterOption {
  /** The role id: the option VALUE the filter sends. */
  id: string;
  /** The role title, disambiguated by `uniqueRoleLabels`. */
  label: string;
}

export type FilterableRole = {
  id: string;
  title: string;
  agent_name?: string | null;
  has_ashby_mapping?: boolean | null;
  ashby_mapping_statuses?: readonly string[] | null;
};

/** The Ashby job state a filter can scope to (see `ashby_mapping_statuses`). */
export type AshbyJobState = 'active' | 'paused';

/**
 * True when every row carries the server's `ashby_mapping_statuses` array.
 * False means an older API: the Active / Paused control is hidden rather
 * than shown filtering everything away.
 */
export function hasMappingStatuses(roles: readonly FilterableRole[]): boolean {
  return roles.length > 0 && roles.every((role) => Array.isArray(role.ashby_mapping_statuses));
}

/**
 * Does the role belong to the Ashby job state? Active = at least one
 * non-archived mapping is `enabled` (Live); Paused = at least one is
 * `paused`. `drift` (Out of sync) is in neither. A role with both a live and
 * a paused mapping matches both.
 */
export function roleMatchesJobState(role: FilterableRole, state: AshbyJobState | null): boolean {
  if (!state) return true;
  const statuses = role.ashby_mapping_statuses ?? [];
  return statuses.includes(state === 'active' ? 'enabled' : 'paused');
}

/** The slice of a candidate the per-candidate Ashby job scope reads. */
export type JobStatusCandidate = {
  role_id: string | null;
  ashby_job_status?: 'enabled' | 'paused' | 'drift' | null;
};

/**
 * True when the loaded candidates carry the server's per-candidate
 * `ashby_job_status` (an older API omits it). Needs at least one row: an
 * empty set cannot say, and has nothing to scope anyway.
 */
export function candidatesCarryJobStatus(candidates: readonly JobStatusCandidate[]): boolean {
  return candidates.length > 0 && candidates.every((c) => c.ashby_job_status !== undefined);
}

/**
 * Does the candidate belong to the Ashby job state? Per CANDIDATE: the status
 * of the job its own application link points at (enabled = Active, paused =
 * Paused; drift and no link are in neither). Falls back to the role-level
 * rule when the API predates `ashby_job_status`.
 */
export function candidateMatchesJobState(
  candidate: JobStatusCandidate,
  state: AshbyJobState,
  perCandidate: boolean,
  roleById: ReadonlyMap<string, FilterableRole>,
): boolean {
  if (perCandidate) return candidate.ashby_job_status === (state === 'active' ? 'enabled' : 'paused');
  const role = candidate.role_id != null ? roleById.get(candidate.role_id) : undefined;
  return role ? roleMatchesJobState(role, state) : false;
}

/**
 * True when the payload carries the server's mapping flag — every row has a
 * boolean `has_ashby_mapping`. False means an older API: list every role.
 */
export function hasMappingFlag(roles: readonly FilterableRole[]): boolean {
  return roles.every((role) => typeof role.has_ashby_mapping === 'boolean');
}

/** The roles a filter lists: the mapped ones, or every role on an older API. */
export function listedRoles<T extends FilterableRole>(
  roles: readonly T[],
  jobState: AshbyJobState | null = null,
): T[] {
  const mapped = hasMappingFlag(roles) ? roles.filter((role) => role.has_ashby_mapping === true) : [...roles];
  return jobState ? mapped.filter((role) => roleMatchesJobState(role, jobState)) : mapped;
}

/** The options a role filter lists after "All roles", sorted by label. */
export function roleFilterOptions(
  roles: readonly FilterableRole[],
  jobState: AshbyJobState | null = null,
): RoleFilterOption[] {
  const listed = listedRoles(roles, jobState);
  const labels = uniqueRoleLabels(listed);
  return listed
    .map((role) => ({ id: role.id, label: labels.get(role.id) ?? role.title }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

/**
 * True when `selectedId` must fall back to "All roles": the roles are loaded
 * and the selection is not among the options. Never true before the roles
 * load (or when their read failed), so a slow or failed request can never
 * clear a filter the user set.
 */
export function shouldResetRoleFilter(
  selectedId: string | null,
  rolesLoaded: boolean,
  options: readonly RoleFilterOption[],
): boolean {
  if (!selectedId || !rolesLoaded) return false;
  return !options.some((option) => option.id === selectedId);
}

// ── The Ashby job filter (Candidates page, owner request 2026-12-07) ─────────
//
// One HELLO role can be mapped to several Ashby jobs (an India job and a US
// job on one role), so a role filter cannot tell them apart. The Candidates
// dropdown lists the Ashby JOBS instead, by the name saved on each mapping
// (`GET /api/candidates/ashby-jobs`), and filters the loaded rows on their own
// `ashby_job_id` client-side. Every non-archived job is listed, live and
// paused: the Active / Paused control intersects with it, as it did with a role.
//
// FALLBACK: the web and the API deploy separately. When the jobs request fails
// (an API older than it answers 404) or the rows do not carry `ashby_job_id`,
// the page keeps the ROLE dropdown exactly as before.

/** The slice of a job the dropdown reads (`CandidateAshbyJob`). */
export type FilterableJob = {
  id: string;
  name: string | null;
  role_id: string | null;
};

export interface JobFilterOption {
  /** The mapping id: the option VALUE and the `job` URL param. */
  id: string;
  /** What the option reads; unique among the options. */
  label: string;
  /** The job's HELLO role, if any (narrows the Pipeline-by-role panel). */
  roleId: string | null;
}

/** What a job with no saved name and no known role reads as. */
export const UNNAMED_JOB_LABEL = 'Unnamed Ashby job';

/**
 * The options after "All jobs", sorted by label like the role filter. A job
 * reads as its saved name; with none, its role's title; with neither,
 * "Unnamed Ashby job". Two that would read the same are told apart, each step
 * only where needed: first the role title in brackets (`Advisor (Sales US)`),
 * then whatever still clashes is numbered after a middle dot (`Advisor · 2`),
 * the role filter's own rule.
 */
export function jobFilterOptions(
  jobs: readonly FilterableJob[],
  roles: readonly FilterableRole[],
): JobFilterOption[] {
  const titleById = new Map<string, string>();
  for (const role of roles) {
    const title = role.title?.trim();
    if (title) titleById.set(role.id, title);
  }
  const roleTitle = (job: FilterableJob) => (job.role_id ? titleById.get(job.role_id) ?? null : null);
  const base = (job: FilterableJob) => job.name?.trim() || roleTitle(job) || UNNAMED_JOB_LABEL;
  const counts = new Map<string, number>();
  for (const job of jobs) counts.set(base(job), (counts.get(base(job)) ?? 0) + 1);
  const labels = numberDuplicates(
    jobs.map((job) => {
      const label = base(job);
      const title = roleTitle(job);
      const clash = (counts.get(label) ?? 0) > 1 && title !== null && title !== label;
      return { id: job.id, label: clash ? `${label} (${title})` : label };
    }),
  );
  return jobs
    .map((job) => ({ id: job.id, label: labels.get(job.id) ?? base(job), roleId: job.role_id ?? null }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

/**
 * True when the loaded rows carry the server's `ashby_job_id`. An API older
 * than the field, or a response whose job read was incomplete, omits it from
 * every row: then the job filter cannot answer and the role dropdown stays.
 * An empty set cannot say either way, so it does not count against the jobs.
 */
export function candidatesCarryJobId(candidates: ReadonlyArray<{ ashby_job_id?: string | null }>): boolean {
  return candidates.every((c) => c.ashby_job_id !== undefined);
}
