/**
 * Ask Hiku: the change log (owner ruling R71, migration 0203). "add logs of these important changes came from
 * which account".
 *
 * ONE writer module, two callers:
 *   - confirm.ts, for every confirmed live action: `start` BEFORE the action runs (fail-closed: if the row cannot
 *     be written the action does not run, except the halt of all calling, R63, whose row is written after), then
 *     `finish` at every way the click ends (done, different, failed, unclear, not_run), and again when reconcile
 *     settles an unclear one by read-back;
 *   - the registry's draft success path, for every saved draft (agent created / changed / copied, scorecard set,
 *     metric created): one completed row from the read-back, NOT fail-closed (a lost row is an operator event;
 *     the saved draft stays).
 * The account is stored as it was then (id, e-mail, role) and the client IP shortened as the audit does. What the
 * row says about the target comes from the card the user confirmed (the stored preview) or the draft's args,
 * through `describeChange` (change-log-describe.ts), never from model text.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { minimizeIp } from '../audit.js';

export const HIKU_CHANGE_OUTCOMES = ['started', 'done', 'different', 'failed', 'unclear', 'not_run'] as const;
export type HikuChangeOutcome = (typeof HIKU_CHANGE_OUTCOMES)[number];
export type HikuChangeTargetKind = 'candidate' | 'application' | 'job' | 'mapping' | 'agent' | 'scorecard' | 'metric' | 'calling';

export interface HikuChangeActor {
  id: string;
  email: string | null;
  role: 'admin' | 'interviewer' | 'viewer';
  /** The request's IP; stored shortened (IPv4 /24, IPv6 /48). */
  ip?: string | null;
}

/** What a row says about the change: built by the server from the card or the draft (change-log-describe.ts). */
export interface HikuChangeFacts {
  targetKind?: HikuChangeTargetKind | null;
  targetId?: string | null;
  targetName?: string | null;
  candidateId?: string | null;
  ashbyCandidateId?: string | null;
  ashbyApplicationId?: string | null;
  ashbyJobId?: string | null;
  before?: string | null;
  after?: string | null;
  /** A note's first 200 characters. */
  detail?: string | null;
}

export interface HikuChangeEntry extends HikuChangeFacts {
  source: 'confirm' | 'draft';
  action: string;
  pendingActionId?: string | null;
  toolCallId?: string | null;
  conversationId?: string | null;
  actor: HikuChangeActor;
  outcome: HikuChangeOutcome;
  outcomeCode?: string | null;
}

export interface HikuChangeRow {
  id: string;
  createdAt: string;
  completedAt: string | null;
  source: 'confirm' | 'draft';
  action: string;
  actorId: string;
  actorEmail: string | null;
  actorRole: string;
  conversationId: string | null;
  pendingActionId: string | null;
  targetKind: string | null;
  targetId: string | null;
  targetName: string | null;
  ashbyCandidateId: string | null;
  ashbyApplicationId: string | null;
  ashbyJobId: string | null;
  before: string | null;
  after: string | null;
  detail: string | null;
  outcome: HikuChangeOutcome;
  outcomeCode: string | null;
}

export interface HikuChangeFilter {
  actorId?: string;
  action?: string;
  /** Inclusive start, exclusive end (ISO instants). */
  fromIso?: string;
  toIso?: string;
  /** Rows about this HIKU candidate or this Ashby candidate. */
  candidateId?: string;
  targetId?: string;
  /** The account: rows whose stored e-mail contains this text (case ignored). */
  accountContains?: string;
  limit: number;
  /** Rows to skip, newest first (paging past the first page). */
  offset?: number;
}

export interface HikuChangeLogStore {
  /** Insert one row (throws when it cannot be written). */
  insert(entry: HikuChangeEntry): Promise<void>;
  /**
   * Complete the row of one confirmed card: started -> any outcome, or unclear -> done / different / failed.
   * False when no row was open (none was written, or it is already final).
   */
  finish(pendingActionId: string, outcome: Exclude<HikuChangeOutcome, 'started'>, code: string | null): Promise<boolean>;
  /**
   * The ONE claim of a confirmed card's started row, right before its Ashby write (review M1): atomic in the
   * database (claimed_at null -> now, once; the trigger allows nothing else). Answers the row's pending action
   * id when this call claimed it; null when there is no such started row for this account, tool and tool call,
   * or it was claimed already (a second request, process or replay).
   */
  claim(toolCallId: string, actorId: string, action: string): Promise<string | null>;
  /** The confirm row of this tool call, account and tool (without claiming it); null when there is none. */
  findCard(toolCallId: string, actorId: string, action: string): Promise<{ pendingActionId: string; outcome: HikuChangeOutcome; claimed: boolean } | null>;
  /**
   * Rows still `started` from before an instant (a crash in the middle): -> `unclear` / stale. One account's
   * (reconcile), or every account's when `actorId` is null (the sweep: accounts that never come back).
   */
  markStale(actorId: string | null, beforeIso: string): Promise<number>;
  list(filter: HikuChangeFilter): Promise<HikuChangeRow[]>;
  /** Rows of one account for some actions since an instant (the daily write cap). */
  countSince(actorId: string, actions: readonly string[], sinceIso: string): Promise<number>;
}

const ACTION_RE = /^[a-z][a-z0-9_]{0,40}(\.[a-z][a-z0-9_]{0,40}){0,2}$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

function cut(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const t = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (t === '') return null;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** The row as stored: every text bounded, the IP shortened, the code checked. */
export function changeRow(entry: HikuChangeEntry, nowIso: string): Record<string, unknown> {
  if (!ACTION_RE.test(entry.action)) throw new Error('hiku_change_log_action_invalid');
  return {
    source: entry.source,
    action: entry.action,
    pending_action_id: entry.pendingActionId ?? null,
    tool_call_id: entry.toolCallId ?? null,
    conversation_id: entry.conversationId ?? null,
    actor_id: entry.actor.id,
    actor_email: cut(entry.actor.email, 320),
    actor_role: entry.actor.role,
    client_ip: cut(minimizeIp(entry.actor.ip ?? undefined) ?? null, 64),
    target_kind: entry.targetKind ?? null,
    target_id: cut(entry.targetId, 256),
    target_name: cut(entry.targetName, 200),
    candidate_id: entry.candidateId ?? null,
    ashby_candidate_id: cut(entry.ashbyCandidateId, 256),
    ashby_application_id: cut(entry.ashbyApplicationId, 256),
    ashby_job_id: cut(entry.ashbyJobId, 256),
    before_text: cut(entry.before, 300),
    after_text: cut(entry.after, 300),
    detail: cut(entry.detail, 200),
    outcome: entry.outcome,
    outcome_code: entry.outcomeCode && CODE_RE.test(entry.outcomeCode) ? entry.outcomeCode : null,
    completed_at: entry.outcome === 'started' ? null : nowIso,
  };
}

const COLUMNS = 'id, created_at, completed_at, source, action, actor_id, actor_email, actor_role, conversation_id, pending_action_id, target_kind, target_id, target_name, ashby_candidate_id, ashby_application_id, ashby_job_id, before_text, after_text, detail, outcome, outcome_code';

function fromDb(r: Record<string, unknown>): HikuChangeRow {
  const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return {
    id: String(r.id),
    createdAt: String(r.created_at),
    completedAt: s(r.completed_at),
    source: r.source === 'draft' ? 'draft' : 'confirm',
    action: String(r.action),
    actorId: String(r.actor_id),
    actorEmail: s(r.actor_email),
    actorRole: String(r.actor_role),
    conversationId: s(r.conversation_id),
    pendingActionId: s(r.pending_action_id),
    targetKind: s(r.target_kind),
    targetId: s(r.target_id),
    targetName: s(r.target_name),
    ashbyCandidateId: s(r.ashby_candidate_id),
    ashbyApplicationId: s(r.ashby_application_id),
    ashbyJobId: s(r.ashby_job_id),
    before: s(r.before_text),
    after: s(r.after_text),
    detail: s(r.detail),
    outcome: (HIKU_CHANGE_OUTCOMES as readonly string[]).includes(String(r.outcome)) ? (r.outcome as HikuChangeOutcome) : 'unclear',
    outcomeCode: s(r.outcome_code),
  };
}

export function createSupabaseHikuChangeLog(client: SupabaseClient, clock: () => number = Date.now): HikuChangeLogStore {
  return {
    async insert(entry) {
      const { error } = await client.from('hiku_change_log').insert(changeRow(entry, new Date(clock()).toISOString()));
      if (error) throw new Error('hiku_change_log_insert');
    },
    async finish(pendingActionId, outcome, code) {
      const patch: Record<string, unknown> = {
        outcome,
        outcome_code: code && CODE_RE.test(code) ? code : null,
        completed_at: new Date(clock()).toISOString(),
      };
      // The open states this outcome may come from (the trigger enforces the same).
      const from = outcome === 'not_run' ? ['started'] : outcome === 'unclear' ? ['started'] : ['started', 'unclear'];
      const { data, error } = await client
        .from('hiku_change_log')
        .update(patch)
        .eq('pending_action_id', pendingActionId)
        .in('outcome', from)
        .select('id');
      if (error) throw new Error('hiku_change_log_finish');
      return Array.isArray(data) && data.length > 0;
    },
    async list(filter) {
      const size = Math.max(1, Math.min(filter.limit, 1_000));
      const from = Math.max(0, Math.min(filter.offset ?? 0, 100_000));
      let q = client.from('hiku_change_log').select(COLUMNS).order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, from + size - 1);
      if (filter.actorId) q = q.eq('actor_id', filter.actorId);
      if (filter.action) q = q.eq('action', filter.action);
      if (filter.fromIso) q = q.gte('created_at', filter.fromIso);
      if (filter.toIso) q = q.lt('created_at', filter.toIso);
      if (filter.candidateId) q = q.eq('candidate_id', filter.candidateId);
      if (filter.targetId) q = q.eq('target_id', filter.targetId);
      // PostgREST's ilike has no ESCAPE clause: its escape character is the backslash.
      if (filter.accountContains) q = q.ilike('actor_email', `%${filter.accountContains.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const { data, error } = await q;
      if (error) throw new Error('hiku_change_log_list');
      return (data ?? []).map((r) => fromDb(r as Record<string, unknown>));
    },
    async claim(toolCallId, actorId, action) {
      const { data, error } = await client
        .from('hiku_change_log')
        .update({ claimed_at: new Date(clock()).toISOString() })
        .eq('tool_call_id', toolCallId)
        .eq('actor_id', actorId)
        .eq('action', action)
        .eq('source', 'confirm')
        .eq('outcome', 'started')
        .is('claimed_at', null)
        .select('pending_action_id');
      if (error) throw new Error('hiku_change_log_claim');
      const row = Array.isArray(data) && data.length === 1 ? (data[0] as { pending_action_id?: unknown }) : null;
      return typeof row?.pending_action_id === 'string' ? row.pending_action_id : null;
    },
    async findCard(toolCallId, actorId, action) {
      const { data, error } = await client
        .from('hiku_change_log')
        .select('pending_action_id, outcome, claimed_at')
        .eq('tool_call_id', toolCallId)
        .eq('actor_id', actorId)
        .eq('action', action)
        .eq('source', 'confirm')
        .limit(1)
        .maybeSingle();
      if (error) throw new Error('hiku_change_log_find');
      const r = data as { pending_action_id?: unknown; outcome?: unknown; claimed_at?: unknown } | null;
      if (!r || typeof r.pending_action_id !== 'string') return null;
      const outcome = (HIKU_CHANGE_OUTCOMES as readonly string[]).includes(String(r.outcome)) ? (r.outcome as HikuChangeOutcome) : 'unclear';
      return { pendingActionId: r.pending_action_id, outcome, claimed: typeof r.claimed_at === 'string' };
    },
    async markStale(actorId, beforeIso) {
      let q = client
        .from('hiku_change_log')
        .update({ outcome: 'unclear', outcome_code: 'stale', completed_at: new Date(clock()).toISOString() })
        .eq('outcome', 'started')
        .lt('created_at', beforeIso);
      if (actorId) q = q.eq('actor_id', actorId);
      const { data, error } = await q.select('id');
      if (error) throw new Error('hiku_change_log_stale');
      return Array.isArray(data) ? data.length : 0;
    },
    async countSince(actorId, actions, sinceIso) {
      const { count, error } = await client
        .from('hiku_change_log')
        .select('id', { count: 'exact', head: true })
        .eq('actor_id', actorId)
        .in('action', [...actions])
        .gte('created_at', sinceIso);
      if (error) throw new Error('hiku_change_log_count');
      return count ?? 0;
    },
  };
}

/** The same contract in memory (tests, the offline evaluation). Enforces the trigger's rules too. */
export class MemoryHikuChangeLog implements HikuChangeLogStore {
  readonly rows: Array<Record<string, unknown> & { id: string; created_at: string }> = [];
  failInsert = false;
  failFinish = false;
  constructor(private readonly clock: () => number = Date.now) {}

  async insert(entry: HikuChangeEntry): Promise<void> {
    if (this.failInsert) throw new Error('hiku_change_log_insert');
    const row = changeRow(entry, new Date(this.clock()).toISOString());
    if (row.pending_action_id && this.rows.some((r) => r.pending_action_id === row.pending_action_id)) throw new Error('hiku_change_log_insert');
    this.rows.push({ ...row, id: `log-${this.rows.length + 1}`, created_at: new Date(this.clock()).toISOString() });
  }

  async finish(pendingActionId: string, outcome: Exclude<HikuChangeOutcome, 'started'>, code: string | null): Promise<boolean> {
    if (this.failFinish) throw new Error('hiku_change_log_finish');
    const from = outcome === 'not_run' || outcome === 'unclear' ? ['started'] : ['started', 'unclear'];
    const row = this.rows.find((r) => r.pending_action_id === pendingActionId && from.includes(String(r.outcome)));
    if (!row) return false;
    row.outcome = outcome;
    row.outcome_code = code && CODE_RE.test(code) ? code : null;
    row.completed_at = new Date(this.clock()).toISOString();
    return true;
  }

  async claim(toolCallId: string, actorId: string, action: string): Promise<string | null> {
    const row = this.rows.find((r) => r.tool_call_id === toolCallId && r.actor_id === actorId && r.action === action
      && r.source === 'confirm' && r.outcome === 'started' && (r.claimed_at === null || r.claimed_at === undefined));
    if (!row) return null;
    row.claimed_at = new Date(this.clock()).toISOString();
    return typeof row.pending_action_id === 'string' ? row.pending_action_id : null;
  }

  async findCard(toolCallId: string, actorId: string, action: string): Promise<{ pendingActionId: string; outcome: HikuChangeOutcome; claimed: boolean } | null> {
    const r = this.rows.find((x) => x.tool_call_id === toolCallId && x.actor_id === actorId && x.action === action && x.source === 'confirm');
    if (!r || typeof r.pending_action_id !== 'string') return null;
    return { pendingActionId: r.pending_action_id, outcome: r.outcome as HikuChangeOutcome, claimed: typeof r.claimed_at === 'string' };
  }

  async markStale(actorId: string | null, beforeIso: string): Promise<number> {
    let n = 0;
    for (const r of this.rows) {
      if ((actorId === null || r.actor_id === actorId) && r.outcome === 'started' && r.created_at < beforeIso) {
        r.outcome = 'unclear';
        r.outcome_code = 'stale';
        r.completed_at = new Date(this.clock()).toISOString();
        n += 1;
      }
    }
    return n;
  }

  async list(filter: HikuChangeFilter): Promise<HikuChangeRow[]> {
    return this.rows
      .filter((r) => (!filter.actorId || r.actor_id === filter.actorId) && (!filter.action || r.action === filter.action)
        && (!filter.fromIso || r.created_at >= filter.fromIso) && (!filter.toIso || r.created_at < filter.toIso)
        && (!filter.candidateId || r.candidate_id === filter.candidateId) && (!filter.targetId || r.target_id === filter.targetId)
        && (!filter.accountContains || String(r.actor_email ?? '').toLowerCase().includes(filter.accountContains.toLowerCase())))
      .slice()
      .reverse()
      .slice(filter.offset ?? 0, (filter.offset ?? 0) + filter.limit)
      .map(fromDb);
  }

  async countSince(actorId: string, actions: readonly string[], sinceIso: string): Promise<number> {
    return this.rows.filter((r) => r.actor_id === actorId && actions.includes(String(r.action)) && r.created_at >= sinceIso).length;
  }
}
