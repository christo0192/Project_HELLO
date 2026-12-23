/**
 * Ask Hiku, slice M: the store of hiring memories, "My Hiku agents" and which agent answers in which chat
 * (migration 0202). New tables only.
 *
 * OWNER IN EVERY QUERY. Each method takes the signed-in user's id and puts `owner_id = <it>` in the query
 * itself, for reads, updates and deletes alike: an id of somebody else's row reads as "not found", never as
 * that row. Nothing here takes an owner from a request body. The database adds its own guards (0202): the
 * limits under a per-owner lock, a frozen owner, and a chat's agent of the same owner and in use.
 *
 * Errors are stable codes (HikuStoreError); no row content ever goes into one.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { HikuStoreError } from '../store.js';
import { AGENT_AREAS, DEFAULT_AGENT_AREAS, parseAreas, type HikuAgentAreas } from './areas.js';
import { MEMORY_PER_ACCOUNT, type HikuMemoryKind } from './memory-text.js';

export const AGENTS_IN_USE_MAX = 50;
export const AGENTS_TOTAL_MAX = 100;
export const AGENT_ICONS = ['spark', 'briefcase', 'chart', 'people', 'calendar', 'phone', 'compass', 'note'] as const;
export const AGENT_COLOURS = ['terracotta', 'olive', 'blue', 'green', 'violet', 'ink'] as const;
export const AGENT_STYLES = ['short', 'detailed', 'table'] as const;
export type HikuAgentIcon = (typeof AGENT_ICONS)[number];
export type HikuAgentColour = (typeof AGENT_COLOURS)[number];
export type HikuAgentStyle = (typeof AGENT_STYLES)[number];

export interface HikuMemoryRow {
  id: string;
  ownerId: string;
  kind: HikuMemoryKind;
  subject: string;
  text: string;
  sourceConversationId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HikuAgentInput {
  label: string;
  hint: string;
}

export interface HikuUserAgentFields {
  name: string;
  icon: HikuAgentIcon;
  colour: HikuAgentColour;
  description: string;
  instructions: string;
  inputs: HikuAgentInput[];
  answerStyle: HikuAgentStyle;
  areas: HikuAgentAreas;
  starter: string;
}

export interface HikuUserAgentRow extends HikuUserAgentFields {
  id: string;
  ownerId: string;
  lastUsedAt: string | null;
  archivedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type HikuAgentWriteRefusal = 'limit' | 'total_limit' | 'name_taken';

export interface HikuMineStore {
  listMemories(ownerId: string): Promise<HikuMemoryRow[]>;
  /** 'exists': the owner already has this text (case ignored; 0202's unique index, review N4). */
  insertMemory(ownerId: string, m: { kind: HikuMemoryKind; subject: string; text: string; sourceConversationId: string | null }): Promise<HikuMemoryRow | 'limit' | 'exists'>;
  updateMemory(ownerId: string, id: string, m: { kind: HikuMemoryKind; subject: string; text: string }): Promise<HikuMemoryRow | null>;
  deleteMemory(ownerId: string, id: string): Promise<boolean>;
  /** Every memory of the owner; how many went. */
  deleteAllMemories(ownerId: string): Promise<number>;

  listAgents(ownerId: string): Promise<HikuUserAgentRow[]>;
  getAgent(ownerId: string, id: string): Promise<HikuUserAgentRow | null>;
  insertAgent(ownerId: string, fields: HikuUserAgentFields): Promise<HikuUserAgentRow | HikuAgentWriteRefusal>;
  /** Only when the stored version is `version`; null when the agent is not the owner's. */
  updateAgent(ownerId: string, id: string, version: number, change: Partial<HikuUserAgentFields> & { archived?: boolean }): Promise<HikuUserAgentRow | HikuAgentWriteRefusal | 'version' | null>;
  /** An archived agent only; false otherwise. */
  deleteAgent(ownerId: string, id: string): Promise<boolean>;
  touchAgent(ownerId: string, id: string, atIso: string): Promise<void>;

  /** The chat's agent, when the chat and the agent are the owner's and the agent is in use. */
  getChatAgent(ownerId: string, conversationId: string): Promise<HikuUserAgentRow | null>;
  /** 'ok', or why not ('not_found': the chat or the agent is not the owner's; 'archived'). */
  setChatAgent(ownerId: string, conversationId: string, agentId: string): Promise<'ok' | 'not_found' | 'archived'>;
  clearChatAgent(ownerId: string, conversationId: string): Promise<void>;
  /** Removes the agent from every chat of the owner (an archive). */
  clearAgentChats(ownerId: string, agentId: string): Promise<void>;
  /**
   * Review S3/S4: the live phone agents (an enabled Ashby mapping) without a scorecard or without questions,
   * read slim (no job description). `ownerId` scopes it exactly as GET /api/roles is scoped;
   * null reads every agent (admin and interviewer, M056). Lexy agents (interview_kind sales_r1) have neither and are skipped.
   */
  liveAgentGaps(ownerId: string | null): Promise<{ count: number; titles: string[] }>;
  /**
   * Full access only (the caller checks): Christy callbacks overdue, by the product's own definition (0042
   * phone_backlog: status scheduled or confirmed and starts_at in the past). One HEAD count and the five
   * earliest names through the appointment's engagement; no RPC, no audit row.
   */
  overdueCallbacks(nowIso: string): Promise<{ count: number; names: string[] }>;
  /**
   * Review S5: "Forget" also blanks the proposal card that showed this text in the owner's chat it came
   * from (the card becomes `{type: 'memory_forgotten'}` with the body "Forgotten."). How many were blanked.
   */
  blankMemoryCards(ownerId: string, conversationId: string, text: string): Promise<number>;
}

type Row = Record<string, unknown>;

const MEMORY_COLUMNS = 'id, owner_id, kind, subject, text, source_conversation_id, created_at, updated_at';
const AGENT_COLUMNS =
  'id, owner_id, name, icon, colour, description, instructions, inputs, answer_style, areas, starter, last_used_at, archived_at, version, created_at, updated_at';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function toMemory(row: Row): HikuMemoryRow {
  return {
    id: str(row.id),
    ownerId: str(row.owner_id),
    kind: str(row.kind) as HikuMemoryKind,
    subject: str(row.subject),
    text: str(row.text),
    sourceConversationId: strOrNull(row.source_conversation_id),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toInputs(value: unknown): HikuAgentInput[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 4)
    .map((v) => (v && typeof v === 'object' ? (v as Row) : {}))
    .map((v) => ({ label: str(v.label), hint: str(v.hint) }))
    .filter((v) => v.label !== '');
}

function toAgent(row: Row): HikuUserAgentRow {
  return {
    id: str(row.id),
    ownerId: str(row.owner_id),
    name: str(row.name),
    icon: str(row.icon) as HikuAgentIcon,
    colour: str(row.colour) as HikuAgentColour,
    description: str(row.description),
    instructions: str(row.instructions),
    inputs: toInputs(row.inputs),
    answerStyle: str(row.answer_style) as HikuAgentStyle,
    // A stored row always holds all six (0202 CHECK); anything else narrows to nothing.
    areas: parseAreas(row.areas) ?? Object.freeze(Object.fromEntries(AGENT_AREAS.map((a) => [a, false])) as Record<(typeof AGENT_AREAS)[number], boolean>),
    starter: str(row.starter),
    lastUsedAt: strOrNull(row.last_used_at),
    archivedAt: strOrNull(row.archived_at),
    version: typeof row.version === 'number' ? row.version : 1,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function agentColumns(f: Partial<HikuUserAgentFields>): Row {
  const out: Row = {};
  if (f.name !== undefined) out.name = f.name;
  if (f.icon !== undefined) out.icon = f.icon;
  if (f.colour !== undefined) out.colour = f.colour;
  if (f.description !== undefined) out.description = f.description;
  if (f.instructions !== undefined) out.instructions = f.instructions;
  if (f.inputs !== undefined) out.inputs = f.inputs.map((i) => ({ label: i.label, hint: i.hint }));
  if (f.answerStyle !== undefined) out.answer_style = f.answerStyle;
  if (f.areas !== undefined) out.areas = { ...f.areas };
  if (f.starter !== undefined) out.starter = f.starter;
  return out;
}

/** A guard's refusal word (0202 raises P0001 with a message starting with it), else null. */
function guardWord(error: unknown): string | null {
  const e = error as { code?: unknown; message?: unknown } | null;
  if (!e || e.code !== 'P0001' || typeof e.message !== 'string') return null;
  const m = /^(hiku_[a-z_]+)/.exec(e.message);
  return m ? m[1] : null;
}

function agentRefusal(error: unknown): HikuAgentWriteRefusal | null {
  const e = error as { code?: unknown } | null;
  if (e?.code === '23505') return 'name_taken';
  const word = guardWord(error);
  if (word === 'hiku_agent_limit') return 'limit';
  if (word === 'hiku_agent_total_limit') return 'total_limit';
  return null;
}

export function createSupabaseHikuMineStore(client: SupabaseClient): HikuMineStore {
  return {
    async listMemories(ownerId) {
      const { data, error } = await client
        .from('hiku_memories')
        .select(MEMORY_COLUMNS)
        .eq('owner_id', ownerId)
        .order('updated_at', { ascending: false })
        .limit(MEMORY_PER_ACCOUNT);
      if (error) throw new HikuStoreError('hiku_mine_memory_read');
      return ((data ?? []) as Row[]).map(toMemory);
    },

    async insertMemory(ownerId, m) {
      const { data, error } = await client
        .from('hiku_memories')
        .insert({ owner_id: ownerId, kind: m.kind, subject: m.subject, text: m.text, source_conversation_id: m.sourceConversationId })
        .select(MEMORY_COLUMNS)
        .single();
      if (error) {
        if (guardWord(error) === 'hiku_memory_limit') return 'limit';
        if ((error as { code?: unknown }).code === '23505') return 'exists';
        throw new HikuStoreError('hiku_mine_memory_insert');
      }
      return toMemory(data as Row);
    },

    async updateMemory(ownerId, id, m) {
      const { data, error } = await client
        .from('hiku_memories')
        .update({ kind: m.kind, subject: m.subject, text: m.text })
        .eq('id', id)
        .eq('owner_id', ownerId)
        .select(MEMORY_COLUMNS);
      if (error) throw new HikuStoreError('hiku_mine_memory_update');
      const rows = (data ?? []) as Row[];
      return rows.length === 1 ? toMemory(rows[0]) : null;
    },

    async deleteMemory(ownerId, id) {
      const { data, error } = await client.from('hiku_memories').delete().eq('id', id).eq('owner_id', ownerId).select('id');
      if (error) throw new HikuStoreError('hiku_mine_memory_delete');
      return ((data ?? []) as Row[]).length === 1;
    },

    async deleteAllMemories(ownerId) {
      const { data, error } = await client.from('hiku_memories').delete().eq('owner_id', ownerId).select('id');
      if (error) throw new HikuStoreError('hiku_mine_memory_delete');
      return ((data ?? []) as Row[]).length;
    },

    async listAgents(ownerId) {
      const { data, error } = await client
        .from('hiku_user_agents')
        .select(AGENT_COLUMNS)
        .eq('owner_id', ownerId)
        .order('updated_at', { ascending: false })
        .limit(AGENTS_TOTAL_MAX);
      if (error) throw new HikuStoreError('hiku_mine_agent_read');
      return ((data ?? []) as Row[]).map(toAgent);
    },

    async getAgent(ownerId, id) {
      const { data, error } = await client.from('hiku_user_agents').select(AGENT_COLUMNS).eq('id', id).eq('owner_id', ownerId).limit(1);
      if (error) throw new HikuStoreError('hiku_mine_agent_read');
      const rows = (data ?? []) as Row[];
      return rows.length === 1 ? toAgent(rows[0]) : null;
    },

    async insertAgent(ownerId, fields) {
      const { data, error } = await client
        .from('hiku_user_agents')
        .insert({ owner_id: ownerId, ...agentColumns(fields) })
        .select(AGENT_COLUMNS)
        .single();
      if (error) {
        const refusal = agentRefusal(error);
        if (refusal) return refusal;
        throw new HikuStoreError('hiku_mine_agent_insert');
      }
      return toAgent(data as Row);
    },

    async updateAgent(ownerId, id, version, change) {
      const columns: Row = { ...agentColumns(change), version: version + 1 };
      if (change.archived !== undefined) columns.archived_at = change.archived ? new Date().toISOString() : null;
      const { data, error } = await client
        .from('hiku_user_agents')
        .update(columns)
        .eq('id', id)
        .eq('owner_id', ownerId)
        .eq('version', version)
        .select(AGENT_COLUMNS);
      if (error) {
        const refusal = agentRefusal(error);
        if (refusal) return refusal;
        throw new HikuStoreError('hiku_mine_agent_update');
      }
      const rows = (data ?? []) as Row[];
      if (rows.length === 1) return toAgent(rows[0]);
      return (await this.getAgent(ownerId, id)) ? 'version' : null;
    },

    async deleteAgent(ownerId, id) {
      const { data, error } = await client
        .from('hiku_user_agents')
        .delete()
        .eq('id', id)
        .eq('owner_id', ownerId)
        .not('archived_at', 'is', null)
        .select('id');
      if (error) throw new HikuStoreError('hiku_mine_agent_delete');
      return ((data ?? []) as Row[]).length === 1;
    },

    async touchAgent(ownerId, id, atIso) {
      // Not counted as an edit: the version stays (an open form must not go stale because the agent was used).
      const { error } = await client.from('hiku_user_agents').update({ last_used_at: atIso }).eq('id', id).eq('owner_id', ownerId);
      if (error) throw new HikuStoreError('hiku_mine_agent_touch');
    },

    async getChatAgent(ownerId, conversationId) {
      const { data, error } = await client
        .from('hiku_chat_agents')
        .select('agent_id')
        .eq('conversation_id', conversationId)
        .eq('owner_id', ownerId)
        .limit(1);
      if (error) throw new HikuStoreError('hiku_mine_chat_agent_read');
      const rows = (data ?? []) as Row[];
      const agentId = rows.length === 1 ? strOrNull(rows[0].agent_id) : null;
      if (!agentId) return null;
      const agent = await this.getAgent(ownerId, agentId);
      return agent && agent.archivedAt === null ? agent : null;
    },

    async setChatAgent(ownerId, conversationId, agentId) {
      const agent = await this.getAgent(ownerId, agentId);
      if (!agent) return 'not_found';
      if (agent.archivedAt !== null) return 'archived';
      const { error } = await client
        .from('hiku_chat_agents')
        .upsert({ conversation_id: conversationId, owner_id: ownerId, agent_id: agentId, set_at: new Date().toISOString() }, { onConflict: 'conversation_id' });
      if (error) {
        const word = guardWord(error);
        if (word === 'hiku_chat_agent_not_owner' || (error as { code?: unknown }).code === '23503') return 'not_found';
        if (word === 'hiku_chat_agent_archived') return 'archived';
        throw new HikuStoreError('hiku_mine_chat_agent_write');
      }
      return 'ok';
    },

    async clearChatAgent(ownerId, conversationId) {
      const { error } = await client.from('hiku_chat_agents').delete().eq('conversation_id', conversationId).eq('owner_id', ownerId);
      if (error) throw new HikuStoreError('hiku_mine_chat_agent_write');
    },

    async clearAgentChats(ownerId, agentId) {
      const { error } = await client.from('hiku_chat_agents').delete().eq('agent_id', agentId).eq('owner_id', ownerId);
      if (error) throw new HikuStoreError('hiku_mine_chat_agent_write');
    },

    async blankMemoryCards(ownerId, conversationId, text) {
      // The chat must be the owner's: read it first, with the owner in the query.
      const { data: chat, error: chatError } = await client.from('hiku_conversations').select('id').eq('id', conversationId).eq('owner_id', ownerId).limit(1);
      if (chatError) throw new HikuStoreError('hiku_mine_card_blank');
      if (((chat ?? []) as Row[]).length !== 1) return 0;
      const { data, error } = await client
        .from('hiku_messages')
        .select('id, card')
        .eq('conversation_id', conversationId)
        .eq('kind', 'card')
        .eq('card->>type', 'memory_proposal')
        .limit(200);
      if (error) throw new HikuStoreError('hiku_mine_card_blank');
      const want = text.toLowerCase();
      let n = 0;
      for (const row of (data ?? []) as Row[]) {
        const memory = (row.card as { memory?: { text?: unknown } } | null)?.memory;
        if (typeof memory?.text !== 'string' || memory.text.toLowerCase() !== want) continue;
        const { error: upError } = await client
          .from('hiku_messages')
          .update({ card: { type: 'memory_forgotten' }, body: 'Forgotten.' })
          .eq('id', row.id as string)
          .eq('conversation_id', conversationId);
        if (upError) throw new HikuStoreError('hiku_mine_card_blank');
        n += 1;
      }
      return n;
    },

    async overdueCallbacks(nowIso) {
      const { count, error } = await client
        .from('phone_appointments')
        .select('id', { count: 'exact', head: true })
        .in('status', ['scheduled', 'confirmed'])
        .lt('starts_at', nowIso);
      if (error) throw new HikuStoreError('hiku_mine_attention_read');
      const n = count ?? 0;
      if (n === 0) return { count: 0, names: [] };
      const { data, error: nameError } = await client
        .from('phone_appointments')
        .select('starts_at, phone_engagements(candidates(name))')
        .in('status', ['scheduled', 'confirmed'])
        .lt('starts_at', nowIso)
        .order('starts_at', { ascending: true })
        .limit(5);
      // The names are a nicety: without them the count and the link still stand.
      if (nameError) return { count: n, names: [] };
      const names: string[] = [];
      for (const row of (data ?? []) as Row[]) {
        const eng = row.phone_engagements as { candidates?: { name?: unknown } | null } | null;
        if (typeof eng?.candidates?.name === 'string') names.push(eng.candidates.name);
      }
      return { count: n, names };
    },

    async liveAgentGaps(ownerId) {
      const { data: maps, error: mapError } = await client
        .from('ashby_job_mappings')
        .select('role_id')
        .is('archived_at', null)
        .eq('status', 'enabled')
        .not('role_id', 'is', null)
        .limit(1_000);
      if (mapError) throw new HikuStoreError('hiku_mine_attention_read');
      const liveIds = [...new Set(((maps ?? []) as Row[]).map((m) => m.role_id).filter((v): v is string => typeof v === 'string'))];
      if (liveIds.length === 0) return { count: 0, titles: [] };
      let count = 0;
      const titles: string[] = [];
      for (let i = 0; i < liveIds.length; i += 100) {
        // Slim: no job description, no instructions; the question list only for its length.
        let q = client
          .from('roles')
          .select('id, title, interview_kind, active_scorecard_version_id, screening_template')
          .in('id', liveIds.slice(i, i + 100));
        if (ownerId !== null) q = q.eq('owner_id', ownerId);
        const { data, error } = await q;
        if (error) throw new HikuStoreError('hiku_mine_attention_read');
        for (const r of (data ?? []) as Row[]) {
          if (r.interview_kind !== null && r.interview_kind !== undefined) continue;
          const noScorecard = r.active_scorecard_version_id === null || r.active_scorecard_version_id === undefined;
          const noQuestions = !Array.isArray(r.screening_template) || r.screening_template.length === 0;
          if (!noScorecard && !noQuestions) continue;
          count += 1;
          if (titles.length < 5 && typeof r.title === 'string') titles.push(r.title);
        }
      }
      return { count, titles };
    },
  };
}

/**
 * In-memory store for tests and the offline evaluation: the same owner rules and the 0202 guards (limits,
 * one name per owner among agents in use, a chat's agent of the same owner). `chatOwner` tells which chats
 * exist and whose they are (the database reads hiku_conversations for that).
 */
export class MemoryHikuMineStore implements HikuMineStore {
  readonly memories = new Map<string, HikuMemoryRow>();
  readonly agents = new Map<string, HikuUserAgentRow>();
  readonly chatAgents = new Map<string, { ownerId: string; agentId: string }>();
  private n = 0;

  constructor(
    private readonly chatOwner: (conversationId: string) => string | null = () => null,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  private id(): string {
    this.n += 1;
    return `0202aaaa-0000-4000-8000-${String(this.n).padStart(12, '0')}`;
  }

  private now(): string {
    return new Date(this.clock()).toISOString();
  }

  async listMemories(ownerId: string) {
    return [...this.memories.values()].filter((m) => m.ownerId === ownerId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async insertMemory(ownerId: string, m: { kind: HikuMemoryKind; subject: string; text: string; sourceConversationId: string | null }) {
    const mine = await this.listMemories(ownerId);
    if (mine.length >= MEMORY_PER_ACCOUNT) return 'limit' as const;
    if (mine.some((x) => x.text.toLowerCase() === m.text.toLowerCase())) return 'exists' as const;
    const now = this.now();
    const row: HikuMemoryRow = { id: this.id(), ownerId, ...m, createdAt: now, updatedAt: now };
    this.memories.set(row.id, row);
    return { ...row };
  }

  async updateMemory(ownerId: string, id: string, m: { kind: HikuMemoryKind; subject: string; text: string }) {
    const row = this.memories.get(id);
    if (!row || row.ownerId !== ownerId) return null;
    const next = { ...row, ...m, updatedAt: this.now() };
    this.memories.set(id, next);
    return { ...next };
  }

  async deleteMemory(ownerId: string, id: string) {
    const row = this.memories.get(id);
    if (!row || row.ownerId !== ownerId) return false;
    return this.memories.delete(id);
  }

  async deleteAllMemories(ownerId: string) {
    let n = 0;
    for (const [id, row] of this.memories) if (row.ownerId === ownerId && this.memories.delete(id)) n += 1;
    return n;
  }

  async listAgents(ownerId: string) {
    return [...this.agents.values()].filter((a) => a.ownerId === ownerId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((a) => ({ ...a }));
  }

  async getAgent(ownerId: string, id: string) {
    const row = this.agents.get(id);
    return row && row.ownerId === ownerId ? { ...row } : null;
  }

  private nameTaken(ownerId: string, name: string, exceptId: string | null): boolean {
    const lower = name.toLowerCase();
    return [...this.agents.values()].some((a) => a.ownerId === ownerId && a.archivedAt === null && a.id !== exceptId && a.name.toLowerCase() === lower);
  }

  private inUse(ownerId: string, exceptId: string | null): number {
    return [...this.agents.values()].filter((a) => a.ownerId === ownerId && a.archivedAt === null && a.id !== exceptId).length;
  }

  async insertAgent(ownerId: string, fields: HikuUserAgentFields) {
    const all = [...this.agents.values()].filter((a) => a.ownerId === ownerId).length;
    if (all >= AGENTS_TOTAL_MAX) return 'total_limit' as const;
    if (this.inUse(ownerId, null) >= AGENTS_IN_USE_MAX) return 'limit' as const;
    if (this.nameTaken(ownerId, fields.name, null)) return 'name_taken' as const;
    const now = this.now();
    const row: HikuUserAgentRow = { ...fields, areas: { ...fields.areas }, inputs: fields.inputs.map((i) => ({ ...i })), id: this.id(), ownerId, lastUsedAt: null, archivedAt: null, version: 1, createdAt: now, updatedAt: now };
    this.agents.set(row.id, row);
    return { ...row };
  }

  async updateAgent(ownerId: string, id: string, version: number, change: Partial<HikuUserAgentFields> & { archived?: boolean }) {
    const row = this.agents.get(id);
    if (!row || row.ownerId !== ownerId) return null;
    if (row.version !== version) return 'version' as const;
    const { archived, ...fields } = change;
    const archivedAt = archived === undefined ? row.archivedAt : archived ? this.now() : null;
    if (row.archivedAt !== null && archivedAt === null && this.inUse(ownerId, id) >= AGENTS_IN_USE_MAX) return 'limit' as const;
    const name = fields.name ?? row.name;
    if (archivedAt === null && this.nameTaken(ownerId, name, id)) return 'name_taken' as const;
    const next: HikuUserAgentRow = { ...row, ...fields, archivedAt, version: row.version + 1, updatedAt: this.now() };
    this.agents.set(id, next);
    return { ...next };
  }

  async deleteAgent(ownerId: string, id: string) {
    const row = this.agents.get(id);
    if (!row || row.ownerId !== ownerId || row.archivedAt === null) return false;
    this.agents.delete(id);
    for (const [c, v] of this.chatAgents) if (v.agentId === id) this.chatAgents.delete(c);
    return true;
  }

  async touchAgent(ownerId: string, id: string, atIso: string) {
    const row = this.agents.get(id);
    if (row && row.ownerId === ownerId) this.agents.set(id, { ...row, lastUsedAt: atIso });
  }

  async getChatAgent(ownerId: string, conversationId: string) {
    const link = this.chatAgents.get(conversationId);
    if (!link || link.ownerId !== ownerId) return null;
    const agent = await this.getAgent(ownerId, link.agentId);
    return agent && agent.archivedAt === null ? agent : null;
  }

  async setChatAgent(ownerId: string, conversationId: string, agentId: string) {
    if (this.chatOwner(conversationId) !== ownerId) return 'not_found' as const;
    const agent = await this.getAgent(ownerId, agentId);
    if (!agent) return 'not_found' as const;
    if (agent.archivedAt !== null) return 'archived' as const;
    this.chatAgents.set(conversationId, { ownerId, agentId });
    return 'ok' as const;
  }

  async clearChatAgent(ownerId: string, conversationId: string) {
    const link = this.chatAgents.get(conversationId);
    if (link && link.ownerId === ownerId) this.chatAgents.delete(conversationId);
  }

  async clearAgentChats(ownerId: string, agentId: string) {
    for (const [c, v] of this.chatAgents) if (v.ownerId === ownerId && v.agentId === agentId) this.chatAgents.delete(c);
  }

  /** Test seam: the blanked cards (owner, chat, text). */
  readonly blanked: Array<{ ownerId: string; conversationId: string; text: string }> = [];

  async blankMemoryCards(ownerId: string, conversationId: string, text: string) {
    if (this.chatOwner(conversationId) !== ownerId) return 0;
    this.blanked.push({ ownerId, conversationId, text });
    return 1;
  }

  /** Test seam: what overdueCallbacks answers (or throws when set to 'fail'). */
  overdue: { count: number; names: string[] } | 'fail' = { count: 0, names: [] };

  async overdueCallbacks(_nowIso: string) {
    if (this.overdue === 'fail') throw new Error('down');
    return { count: this.overdue.count, names: [...this.overdue.names] };
  }

  /** Test seam: what liveAgentGaps answers. */
  gaps: { count: number; titles: string[] } = { count: 0, titles: [] };

  async liveAgentGaps(_ownerId: string | null) {
    return { count: this.gaps.count, titles: [...this.gaps.titles] };
  }
}

export { DEFAULT_AGENT_AREAS };
