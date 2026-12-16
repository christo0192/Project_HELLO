/**
 * ashby/routing-lanes.ts: the COLD lane beside today's Hello Christy intake.
 *
 * Owner rule (2026-12-16): anyone bulk-uploaded or added by hand to the job's
 * New Lead stage is a cold lead and is called only by the job's cold bot, and
 * only when added after the cold switch went on. Anyone moved between New Lead
 * and Hello Christy after the new rules started is not called at all.
 *
 * WHAT THIS MODULE IS. It only ADDS a lane. Today's Hello Christy admission
 * (the enabled-mapping loader, the activation fence, the snapshot authorizer)
 * is not read or changed here, and with no cold lane every caller runs exactly
 * its old code. The database decides who may be dialled (0208); this module
 * decides only which applications get imported, under which lane, and which
 * links are marked blocked because of a move between the two stages.
 *
 * SOURCES (all from 0208, all optional):
 *   - `ashby_cold_lanes()`: one row per enabled, unarchived screening
 *     phone_primary mapping that has a valid cold bot and is open (switch on)
 *     or has an active cold test pass. Missing or failing = no cold lane, one
 *     warning, today's path untouched.
 *   - `phone_routing_state()`: the New Lead stage ids (stored, united with the
 *     current stage catalogue's) and the routing go-live (least of the two
 *     first-on times). Missing or failing = no conflict check (byte for byte
 *     today; nothing can be on without 0208).
 *   - `phone_route_role_for_link(p_link_id)`: the agent a new candidate shell
 *     gets.
 *   - `block_ashby_link_routing(p_link_id, p_reason, p_now)`: mark a link
 *     blocked after a move between the two stages.
 *
 * Kill switch: ASHBY_ROUTING_LANES (default on; `off` or `false` = no cold
 * lane, no conflict check, the shell role from the mapping, as before).
 *
 * Opaque ids and codes only. A candidate's name never passes through here.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { OpaqueRecord } from './types.js';
import type { ApplicationHistoryLister } from './activation-admission.js';

/** Kill switch ASHBY_ROUTING_LANES: default ON; only `off` / `false` turn it off. */
export function ashbyRoutingLanesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.ASHBY_ROUTING_LANES ?? '').trim().toLowerCase();
  return raw !== 'off' && raw !== 'false';
}

/** One row of `ashby_cold_lanes()`. */
export interface ColdLane {
  mappingId: string;
  externalJobId: string;
  /** The New Lead stage ids (global, every interview plan); the job's stage is one of them. */
  stageIds: string[];
  /** "Newly added" fence: the current New Lead interval must start at or after it. */
  fenceAt: string | null;
  /** The cold switch is on and the job has a valid cold bot. */
  open: boolean;
  /** Ashby candidate ids with an active cold test pass on this job. */
  testCandidateIds: string[];
  configVersion: number;
  activationEpoch: number;
  /** Routing go-live, or null before it. */
  conflictSince: string | null;
}

const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,256}$/;

function opaque(v: unknown): string | null {
  return typeof v === 'string' && OPAQUE_ID_RE.test(v) ? v : null;
}

function instant(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  return Number.isFinite(Date.parse(v)) ? v : null;
}

function idList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const id = opaque(x);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function int(v: unknown): number {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  if (typeof v === 'string' && /^-?\d{1,15}$/.test(v)) return Number(v);
  return 0;
}

/** Strictly parse the RPC answer. A malformed row is dropped (it admits nobody). */
export function parseColdLaneRows(data: unknown): ColdLane[] {
  if (!Array.isArray(data)) return [];
  const out: ColdLane[] = [];
  for (const raw of data) {
    if (raw === null || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const mappingId = opaque(r.mapping_id);
    const externalJobId = opaque(r.external_job_id);
    const stageIds = idList(r.stage_ids);
    if (!mappingId || !externalJobId || stageIds.length === 0) continue;
    out.push({
      mappingId,
      externalJobId,
      stageIds,
      fenceAt: instant(r.fence_at),
      open: r.open === true,
      testCandidateIds: idList(r.test_candidate_ids),
      configVersion: int(r.config_version),
      activationEpoch: int(r.activation_epoch),
      conflictSince: instant(r.conflict_since),
    });
  }
  return out;
}

/**
 * Index the lanes by job. Two rows for one job (one live mapping per job makes
 * that impossible) are ambiguous: the job gets no cold lane rather than a guess.
 */
export function buildColdLaneIndex(lanes: readonly ColdLane[]): Map<string, ColdLane> {
  const index = new Map<string, ColdLane>();
  const ambiguous = new Set<string>();
  for (const lane of lanes) {
    if (index.has(lane.externalJobId)) ambiguous.add(lane.externalJobId);
    else index.set(lane.externalJobId, lane);
  }
  for (const job of ambiguous) index.delete(job);
  return index;
}

/**
 * Does an application at `stageId` belong to this cold lane right now? A test
 * pass for this Ashby candidate wins (`viaTest`, no "newly added" fence);
 * otherwise the lane must be open. Null = not cold (today's `stage_not_ai`).
 */
export function matchColdLane(
  lane: ColdLane | null | undefined,
  stageId: string | null | undefined,
  candidateId: string | null | undefined,
): { viaTest: boolean } | null {
  if (!lane || !stageId || !lane.stageIds.includes(stageId)) return null;
  if (candidateId && lane.testCandidateIds.includes(candidateId)) return { viaTest: true };
  if (lane.open) return { viaTest: false };
  return null;
}

// ── Sources ────────────────────────────────────────────────────────────────

/** A logger with the repo's metadata-only shape. */
export interface RoutingLogger {
  warn(event: 'unknown_event', meta: { error_category: string; error_type: string }): void;
}

export interface ColdLaneSource {
  /** Every cold lane, or null when unavailable (RPC missing or failing, switch off). */
  list(): Promise<ColdLane[] | null>;
  /** The cold lane of one job, or null. Never throws. */
  forJob(externalJobId: string): Promise<ColdLane | null>;
}

/** How long a lanes read serves (the switches are admin actions, not a stream). */
export const COLD_LANES_CACHE_MS = 15_000;
/** At most one "lanes unavailable" warning per this window. */
export const ROUTING_WARN_EVERY_MS = 10 * 60_000;

function throttledWarn(logger: RoutingLogger | undefined, nowMs: () => number) {
  let lastAt = Number.NEGATIVE_INFINITY;
  return (category: string, type: string) => {
    const now = nowMs();
    if (now - lastAt < ROUTING_WARN_EVERY_MS) return;
    lastAt = now;
    try { logger?.warn('unknown_event', { error_category: category, error_type: type }); } catch { /* never fail on a log */ }
  };
}

/**
 * The cold lanes, from `ashby_cold_lanes()`. Fail-closed for the cold lane and
 * fail-OPEN for everything else: an error means "no cold lane", which is
 * exactly today's behaviour, plus one warning.
 */
export function createColdLaneSource(client: SupabaseClient, options: {
  enabled: boolean;
  logger?: RoutingLogger;
  nowMs?: () => number;
  cacheMs?: number;
}): ColdLaneSource {
  const nowMs = options.nowMs ?? (() => Date.now());
  const cacheMs = options.cacheMs ?? COLD_LANES_CACHE_MS;
  const warn = throttledWarn(options.logger, nowMs);
  let cached: { lanes: ColdLane[] | null; at: number } | null = null;
  let inFlight: Promise<ColdLane[] | null> | null = null;

  async function read(): Promise<ColdLane[] | null> {
    try {
      const { data, error } = await client.rpc('ashby_cold_lanes');
      if (error) {
        warn('ashby_routing_lanes_unavailable', 'rpc_error');
        return null;
      }
      return parseColdLaneRows(data);
    } catch {
      warn('ashby_routing_lanes_unavailable', 'rpc_threw');
      return null;
    }
  }

  async function list(): Promise<ColdLane[] | null> {
    if (!options.enabled) return null;
    const now = nowMs();
    if (cached && now - cached.at < cacheMs) return cached.lanes;
    if (!inFlight) {
      inFlight = read().then((lanes) => {
        cached = { lanes, at: now };
        return lanes;
      }).finally(() => { inFlight = null; });
    }
    return inFlight;
  }

  return {
    list,
    async forJob(externalJobId) {
      const lanes = await list();
      if (!lanes) return null;
      return buildColdLaneIndex(lanes).get(externalJobId) ?? null;
    },
  };
}

/** What the conflict rule needs from `phone_routing_control`. */
export interface RoutingControl {
  newLeadStageIds: string[];
  /** least(cold_first_on_at, warm_first_on_at); null = no conflict check at all. */
  goLiveAt: string | null;
}

/** Earliest of two instants (null when both are absent). */
export function leastInstant(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

/**
 * The answer of `phone_routing_state()` ({status, new_lead_stage_ids, go_live_at}: the stored New
 * Lead ids united with the current stage catalogue's, so a job on a later interview plan is
 * covered). The raw control-row shape (cold_first_on_at / warm_first_on_at) is still understood.
 */
export function parseRoutingControl(data: unknown): RoutingControl | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (row === null || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  if (r.status !== undefined && r.status !== 'ok') return null;
  return {
    newLeadStageIds: idList(r.new_lead_stage_ids),
    goLiveAt: 'go_live_at' in r
      ? instant(r.go_live_at)
      : leastInstant(instant(r.cold_first_on_at), instant(r.warm_first_on_at)),
  };
}

/** Read the routing state (RPC). Null on any failure (a database before 0208): no conflict check. */
export function createRoutingControlReader(client: SupabaseClient, options: {
  enabled: boolean;
  logger?: RoutingLogger;
  nowMs?: () => number;
  cacheMs?: number;
}): () => Promise<RoutingControl | null> {
  const nowMs = options.nowMs ?? (() => Date.now());
  const cacheMs = options.cacheMs ?? COLD_LANES_CACHE_MS;
  // One warning per window when the read fails, like the cold-lane source.
  const warn = throttledWarn(options.logger, nowMs);
  let cached: { value: RoutingControl | null; at: number } | null = null;
  return async () => {
    if (!options.enabled) return null;
    const now = nowMs();
    if (cached && now - cached.at < cacheMs) return cached.value;
    let value: RoutingControl | null = null;
    try {
      const { data, error } = await client.rpc('phone_routing_state');
      if (error) {
        warn('ashby_routing_state_unavailable', 'rpc_error');
      } else {
        value = parseRoutingControl(data);
        if (value === null) warn('ashby_routing_state_unavailable', 'unreadable_answer');
      }
    } catch {
      warn('ashby_routing_state_unavailable', 'rpc_threw');
      value = null;
    }
    cached = { value, at: now };
    return value;
  };
}

// ── History ────────────────────────────────────────────────────────────────

export interface HistoryRow {
  stageId: string;
  enteredMs: number;
  leftMs: number | null;
}

/**
 * Every validated row of an application's stage history, all pages. The same
 * strictness as `admitStageAfterActivation` (activation-admission.ts), whose
 * code is deliberately left untouched: malformed, future, incomplete or
 * looping evidence THROWS so the caller retries instead of guessing.
 */
export async function readStageHistory(
  client: ApplicationHistoryLister,
  input: { applicationId: string; maxPages?: number; deadlineAt?: number; nowMs?: () => number },
): Promise<HistoryRow[]> {
  const clock = input.nowMs ?? Date.now;
  const now = clock();
  const maxPages = Math.min(Math.max(Math.trunc(input.maxPages ?? 10), 1), 50);
  const deadlineAt = input.deadlineAt ?? now + 10_000;
  const rows: HistoryRow[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
    if (clock() >= deadlineAt) throw new Error('ashby_history_deadline');
    const page = await client.applicationListHistory<OpaqueRecord[]>({
      applicationId: input.applicationId, cursor, limit: 100, deadlineAt,
    });
    if (clock() >= deadlineAt) throw new Error('ashby_history_deadline');
    if (typeof page.moreDataAvailable !== 'boolean' || page.moreDataAvailablePresent === false) throw new Error('ashby_history_pagination_flag_missing');
    if (!Array.isArray(page.results)) throw new Error('ashby_history_results_malformed');
    for (const raw of page.results) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('ashby_history_row_malformed');
      const row = raw as Record<string, unknown>;
      if (typeof row.stageId !== 'string' || row.stageId.length < 1 || row.stageId.length > 256) throw new Error('ashby_history_stage_malformed');
      if (typeof row.enteredStageAt !== 'string') throw new Error('ashby_history_entry_time_malformed');
      const entered = Date.parse(row.enteredStageAt);
      if (!Number.isFinite(entered) || entered > now) throw new Error('ashby_history_entry_time_invalid');
      // An absent `leftStageAt` means "has not left" (see activation-admission.ts).
      const left = Object.prototype.hasOwnProperty.call(row, 'leftStageAt') ? row.leftStageAt : null;
      if (left !== null && typeof left !== 'string') throw new Error('ashby_history_exit_time_malformed');
      const leftMs = left === null ? null : Date.parse(left);
      if (left !== null && (leftMs === null || !Number.isFinite(leftMs) || leftMs < entered || leftMs > now)) throw new Error('ashby_history_exit_time_invalid');
      rows.push({ stageId: row.stageId, enteredMs: entered, leftMs });
    }
    if (!page.moreDataAvailable) return rows;
    if (typeof page.nextCursor !== 'string' || page.nextCursor.length === 0 || seen.has(page.nextCursor)) throw new Error('ashby_history_cursor_invalid');
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error('ashby_history_page_cap');
}

/**
 * The cold lane's "newly added" rule on read history: exactly one open
 * interval overall, on `stageId`, that started at or after `fenceAt`. A null
 * fence (a test pass) skips the time comparison but keeps the
 * one-open-interval rule. Throws `ashby_history_ambiguous` like the legacy
 * fence when the open interval is not unique.
 */
export function laneAdmissionFromHistory(
  rows: readonly HistoryRow[],
  stageId: string,
  fenceAt: string | null,
): 'admit' | 'not_after_activation' {
  const fenceMs = fenceAt === null ? null : Date.parse(fenceAt);
  if (fenceMs !== null && !Number.isFinite(fenceMs)) throw new Error('ashby_history_activation_time_invalid');
  let openTarget = 0;
  let openIntervals = 0;
  let eligible = false;
  for (const row of rows) {
    if (row.leftMs === null) openIntervals += 1;
    if (row.stageId === stageId && row.leftMs === null) {
      openTarget += 1;
      if (fenceMs === null || row.enteredMs >= fenceMs) eligible = true;
    }
  }
  if (openTarget !== 1 || openIntervals !== 1) throw new Error('ashby_history_ambiguous');
  return eligible ? 'admit' : 'not_after_activation';
}

/**
 * The owner's conflict rule (challenge M7), the same at import, re-import and
 * dial: the application has been in BOTH New Lead and Hello Christy (directly
 * or with stages between), and the LATER of its latest entries into the two is
 * at or after go-live. Null go-live = no check at all.
 */
export function stageConflictFromHistory(
  rows: readonly HistoryRow[],
  input: { helloChristyStageId: string; newLeadStageIds: readonly string[]; goLiveAt: string | null },
): boolean {
  if (!input.goLiveAt || input.newLeadStageIds.length === 0 || !input.helloChristyStageId) return false;
  const goLiveMs = Date.parse(input.goLiveAt);
  if (!Number.isFinite(goLiveMs)) return false;
  let latestNewLead: number | null = null;
  let latestChristy: number | null = null;
  for (const row of rows) {
    if (row.stageId === input.helloChristyStageId) {
      latestChristy = latestChristy === null ? row.enteredMs : Math.max(latestChristy, row.enteredMs);
    } else if (input.newLeadStageIds.includes(row.stageId)) {
      latestNewLead = latestNewLead === null ? row.enteredMs : Math.max(latestNewLead, row.enteredMs);
    }
  }
  if (latestNewLead === null || latestChristy === null) return false;
  return Math.max(latestNewLead, latestChristy) >= goLiveMs;
}

/** History-backed cold admission (one read). */
export async function admitColdByHistory(
  client: ApplicationHistoryLister,
  input: { applicationId: string; stageId: string; fenceAt: string | null; deadlineAt?: number; nowMs?: () => number },
): Promise<'admit' | 'not_after_activation'> {
  const rows = await readStageHistory(client, input);
  return laneAdmissionFromHistory(rows, input.stageId, input.fenceAt);
}

/** History-backed conflict check (one read). */
export async function detectStageConflict(
  client: ApplicationHistoryLister,
  input: {
    applicationId: string;
    helloChristyStageId: string;
    newLeadStageIds: readonly string[];
    goLiveAt: string | null;
    deadlineAt?: number;
    nowMs?: () => number;
  },
): Promise<boolean> {
  if (!input.goLiveAt || input.newLeadStageIds.length === 0) return false;
  const rows = await readStageHistory(client, input);
  return stageConflictFromHistory(rows, input);
}

// ── Link routing reads and writes ──────────────────────────────────────────

/** What the import needs to know about an existing link (0208 columns). */
export interface LinkRouting {
  callLane: 'cold' | null;
  routingBlock: string | null;
}

export interface LinkRoutingStore {
  /** Null when unreadable (a database before 0208 has no such columns). */
  read(applicationLinkId: string): Promise<LinkRouting | null>;
  /** `block_ashby_link_routing`. Throws on an RPC error (the import job retries). */
  block(applicationLinkId: string): Promise<string>;
  /** `phone_route_role_for_link`. Throws on an RPC error. */
  roleForLink(applicationLinkId: string): Promise<string | null>;
  /**
   * The link's lane for the shell-role fallback: null only when the database
   * provably has no routing columns (before 0208) or the link is gone; THROWS
   * on any other failure, so a cold link is never given the main role on a
   * transient error. Optional: without it `read` is used (the old behaviour).
   */
  readStrict?(applicationLinkId: string): Promise<LinkRouting | null>;
}

/** PostgREST / Postgres codes for "this column does not exist" (a database before 0208). */
const MISSING_COLUMN_CODES: ReadonlySet<string> = new Set(['42703', 'PGRST204']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createLinkRoutingStore(client: SupabaseClient): LinkRoutingStore {
  return {
    async read(applicationLinkId) {
      try {
        const { data, error } = await client
          .from('ashby_application_links')
          .select('call_lane, routing_block')
          .eq('id', applicationLinkId)
          .maybeSingle();
        if (error || !data) return null;
        const r = data as { call_lane?: unknown; routing_block?: unknown };
        return {
          callLane: r.call_lane === 'cold' ? 'cold' : null,
          routingBlock: typeof r.routing_block === 'string' ? r.routing_block : null,
        };
      } catch {
        return null;
      }
    },
    async block(applicationLinkId) {
      const { data, error } = await client.rpc('block_ashby_link_routing', {
        p_link_id: applicationLinkId,
        p_reason: 'stage_conflict',
      });
      if (error) throw new Error('ashby_routing_block_error');
      const status = (data as { status?: unknown } | null)?.status;
      return typeof status === 'string' ? status : 'unknown';
    },
    async readStrict(applicationLinkId) {
      const { data, error } = await client
        .from('ashby_application_links')
        .select('call_lane, routing_block')
        .eq('id', applicationLinkId)
        .maybeSingle();
      if (error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' && MISSING_COLUMN_CODES.has(code)) return null;
        throw new Error('ashby_routing_link_unreadable');
      }
      if (!data) return null;
      const r = data as { call_lane?: unknown; routing_block?: unknown };
      return {
        callLane: r.call_lane === 'cold' ? 'cold' : null,
        routingBlock: typeof r.routing_block === 'string' ? r.routing_block : null,
      };
    },
    async roleForLink(applicationLinkId) {
      const { data, error } = await client.rpc('phone_route_role_for_link', { p_link_id: applicationLinkId });
      if (error) throw new Error('ashby_routing_role_error');
      const value = Array.isArray(data) ? data[0] : data;
      return typeof value === 'string' && UUID_RE.test(value) ? value : null;
    },
  };
}

/**
 * The shell role for a link (challenge M6): the routing answer; on an error a
 * non-cold link falls back to the mapping's own role (today), a cold link
 * throws so the import job retries.
 */
export async function resolveShellRole(
  store: LinkRoutingStore,
  applicationLinkId: string,
  mappingRoleId: string,
): Promise<string> {
  let role: string | null = null;
  try {
    role = await store.roleForLink(applicationLinkId);
  } catch {
    role = null;
  }
  if (role) return role;
  // No answer: a cold link must never be given the mapping's own agent. When
  // the lane cannot be read either (a transient failure, not a database
  // before 0208), the job fails and retries rather than guess.
  let routing: LinkRouting | null;
  try {
    routing = store.readStrict ? await store.readStrict(applicationLinkId) : await store.read(applicationLinkId);
  } catch {
    throw new Error('ashby_routing_role_unavailable');
  }
  if (routing?.callLane === 'cold') throw new Error('ashby_routing_role_unavailable');
  return mappingRoleId;
}

/** Everything the runtime needs for routing. Absent = today's behaviour. */
export interface AshbyRoutingPorts {
  coldLanes: ColdLaneSource;
  control: () => Promise<RoutingControl | null>;
  links: LinkRoutingStore;
}

export function createAshbyRoutingPorts(client: SupabaseClient, options: {
  enabled: boolean;
  logger?: RoutingLogger;
}): AshbyRoutingPorts {
  return {
    coldLanes: createColdLaneSource(client, { enabled: options.enabled, logger: options.logger }),
    control: createRoutingControlReader(client, { enabled: options.enabled, logger: options.logger }),
    links: createLinkRoutingStore(client),
  };
}
