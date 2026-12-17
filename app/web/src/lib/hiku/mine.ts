/**
 * Ask Hiku, slice M (R71 items 3 to 5): the attention list, the hiring memory and "My Hiku agents" on the
 * page. The API calls (routes/hiku-mine.ts), the shapes the page draws (each checked before drawing, as
 * cards.ts does), and every sentence these parts write (MINE_COPY; all NEW, listed in the slice report).
 *
 * Stored text (a memory, an agent's name or instructions) is only ever rendered as React text, never as
 * markup.
 */
import { apiClient } from '../api-client';

export type AttentionCode =
  | 'calling_halted'
  | 'hiku_unclear'
  | 'selects_unreviewed'
  | 'callbacks_overdue'
  | 'lexy_to_review'
  | 'meet_today'
  | 'ashby_failed'
  | 'agents_incomplete';

export interface AttentionItem {
  code: AttentionCode;
  state: 'ok' | 'unavailable';
  count: number | null;
  names: string[];
  more: boolean;
  reason: string | null;
  link: string | null;
  /** selects_unreviewed (calibration slice 1): how many of the count have no Ashby decision on record, and who. */
  ashby?: { decision_known: boolean; pending: number | null; unknown: number; already_decided: number | null; unknown_names: string[] };
}

export interface Attention {
  day: string;
  items: AttentionItem[];
  quiet: boolean;
}

export type MemoryKind = 'preference' | 'person' | 'job' | 'note';
export interface Memory {
  id: string;
  kind: MemoryKind;
  subject: string;
  text: string;
  created_at: string;
  updated_at: string;
}

export const AGENT_AREAS = ['candidates', 'agents', 'calling', 'ashby', 'reports', 'actions'] as const;
export type AgentArea = (typeof AGENT_AREAS)[number];
export const AGENT_ICONS = ['spark', 'briefcase', 'chart', 'people', 'calendar', 'phone', 'compass', 'note'] as const;
export const AGENT_COLOURS = ['terracotta', 'olive', 'blue', 'green', 'violet', 'ink'] as const;
export const AGENT_STYLES = ['short', 'detailed', 'table'] as const;

export interface AgentDraft {
  name: string;
  icon: (typeof AGENT_ICONS)[number];
  colour: (typeof AGENT_COLOURS)[number];
  description: string;
  instructions: string;
  inputs: Array<{ label: string; hint: string }>;
  answer_style: (typeof AGENT_STYLES)[number];
  areas: Record<AgentArea, boolean>;
  starter: string;
}

export interface MyAgent extends AgentDraft {
  id: string;
  version: number;
  archived: boolean;
  last_used_at: string | null;
}

export interface MineStatus {
  attention: boolean;
  memory: boolean;
  agents: boolean;
}

const enc = encodeURIComponent;
const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });

export const mineApi = {
  status: () => apiClient.request<MineStatus>('/api/hiku/mine'),
  attention: () => apiClient.request<{ attention: Attention; checked_at: string }>('/api/hiku/attention'),
  memories: (q = '') => apiClient.request<{ memories: Memory[]; total: number; limit: number }>(`/api/hiku/memories${q ? `?q=${enc(q)}` : ''}`),
  saveMemory: (m: { kind: MemoryKind; subject?: string; text: string; source_conversation_id?: string }) =>
    apiClient.request<{ memory: Memory }>('/api/hiku/memories', { method: 'POST', ...json(m) }),
  updateMemory: (id: string, m: { kind: MemoryKind; subject: string; text: string }) =>
    apiClient.request<{ memory: Memory }>(`/api/hiku/memories/${enc(id)}`, { method: 'PUT', ...json(m) }),
  deleteMemory: (id: string) => apiClient.request<void>(`/api/hiku/memories/${enc(id)}`, { method: 'DELETE' }),
  forgetAll: () => apiClient.request<{ deleted: number }>('/api/hiku/memories/forget-all', { method: 'POST', ...json({ confirm: 'forget everything' }) }),
  agents: () => apiClient.request<{ agents: MyAgent[]; templates: Array<AgentDraft & { key: string }>; limits: { in_use: number; total: number } }>('/api/hiku/my-agents'),
  createAgent: (a: AgentDraft) => apiClient.request<{ agent: MyAgent }>('/api/hiku/my-agents', { method: 'POST', ...json(a) }),
  updateAgent: (id: string, version: number, a: Partial<AgentDraft>) =>
    apiClient.request<{ agent: MyAgent }>(`/api/hiku/my-agents/${enc(id)}`, { method: 'PUT', ...json({ version, ...a }) }),
  copyAgent: (id: string) => apiClient.request<{ agent: MyAgent }>(`/api/hiku/my-agents/${enc(id)}/copy`, { method: 'POST', ...json({}) }),
  archiveAgent: (id: string, version: number, archive: boolean) =>
    apiClient.request<{ agent: MyAgent }>(`/api/hiku/my-agents/${enc(id)}/${archive ? 'archive' : 'restore'}`, { method: 'POST', ...json({ version }) }),
  deleteAgent: (id: string) => apiClient.request<void>(`/api/hiku/my-agents/${enc(id)}`, { method: 'DELETE' }),
  chatAgent: (conversationId: string) => apiClient.request<{ agent: MyAgent | null }>(`/api/hiku/conversations/${enc(conversationId)}/agent`),
  setChatAgent: (conversationId: string, agentId: string) =>
    apiClient.request<{ agent: MyAgent | null }>(`/api/hiku/conversations/${enc(conversationId)}/agent`, { method: 'PUT', ...json({ agent_id: agentId }) }),
  clearChatAgent: (conversationId: string) => apiClient.request<void>(`/api/hiku/conversations/${enc(conversationId)}/agent`, { method: 'DELETE' }),
};

export const MINE_KEYS = {
  status: ['hiku-mine', 'status'] as const,
  attention: ['hiku-mine', 'attention'] as const,
  memories: (q: string) => ['hiku-mine', 'memories', q] as const,
  agents: ['hiku-mine', 'agents'] as const,
  chatAgent: (id: string) => ['hiku-mine', 'chat-agent', id] as const,
};

/** Every sentence slice M shows (all NEW: no design text existed). */
export const MINE_COPY = Object.freeze({
  attentionHeading: 'Needs you today',
  refresh: 'Refresh',
  refreshLabel: 'Refresh what needs you today',
  attentionQuiet: 'Nothing needs you right now.',
  attentionLoading: 'Checking what needs you…',
  attentionFailed: 'Could not check what needs you. Try again in a minute.',
  couldNotCheck: 'could not check',
  andMore: (n: number) => `and ${n} more`,
  ashbyUnknown: (n: number) => `${n} with no Ashby decision on record`,
  open: 'Open',
  attentionLabel: {
    calling_halted: 'Calling is halted',
    hiku_unclear: 'Hiku actions with an unclear outcome',
    selects_unreviewed: 'Selects to review',
    callbacks_overdue: 'Christy callbacks overdue',
    lexy_to_review: 'Lexy rounds waiting for review',
    meet_today: 'Meet bookings today',
    ashby_failed: 'Failed Ashby operations',
    agents_incomplete: 'Live agents without a scorecard or questions',
  } satisfies Record<AttentionCode, string>,
  haltReason: (reason: string) => `Reason: ${reason.replace(/_/g, ' ')}`,

  memoryButton: 'Memory',
  memoryHeading: 'Memory',
  memoryIntro: 'What you asked Hiku to remember. Only you see it, and Hiku uses it only in your chats.',
  memorySearch: 'Search memory',
  memoryEmpty: 'Nothing remembered yet. Say "remember that …" in a chat, or add one here.',
  memoryNone: 'No memory matches that search.',
  memoryAdd: 'Add to memory',
  memoryText: 'What to remember',
  memorySubject: 'About (a job, a person, or leave empty for general)',
  memoryKind: 'Kind',
  memoryKinds: { preference: 'Preference', person: 'Person', job: 'Job', note: 'Note' } satisfies Record<MemoryKind, string>,
  general: 'General',
  edit: 'Edit',
  save: 'Save',
  cancel: 'Cancel',
  forget: 'Forget',
  forgetAll: 'Forget everything',
  forgetAllTitle: 'Forget everything?',
  forgetAllBody: 'Hiku will no longer remember anything you saved. This cannot be undone.',
  forgotAll: (n: number) => `Forgot ${n} ${n === 1 ? 'memory' : 'memories'}.`,
  memoryCount: (n: number, limit: number) => `${n} of ${limit}`,
  saveFailed: 'Could not save. Try again.',
  readFailed: 'Could not read this. Try again.',

  proposalHeading: 'Save to memory?',
  proposalSave: 'Save to memory',
  proposalSaved: 'Saved to your memory.',
  proposalDismiss: 'Not now',
  proposalDismissed: 'Not saved.',

  agentsButton: 'My Hiku agents',
  agentsHeading: 'My Hiku agents',
  agentsIntro: 'Your own helpers for Ask Hiku. Only you see them. They can narrow what Hiku looks at, never widen it, and anything that goes live still waits for your confirmation.',
  agentsEmpty: 'No agents yet. Start from a template or make your own.',
  newAgent: 'New agent',
  fromTemplate: 'Start from a template',
  archivedHeading: 'Archived',
  use: 'Use in a chat',
  copy: 'Copy',
  archive: 'Archive',
  restore: 'Restore',
  delete: 'Delete',
  agentName: 'Name',
  agentDescription: 'One line about it',
  agentInstructions: 'Instructions',
  agentInstructionsHint: 'What it should do and what to lead with. It cannot change Hiku\'s rules or skip a confirmation.',
  agentStyle: 'Answer style',
  agentStyles: { short: 'Short', detailed: 'Detailed', table: 'Table' } as Record<string, string>,
  agentAreas: 'What it may look at',
  agentAreaNames: { candidates: 'Candidates', agents: 'Agents and scorecards', calling: 'Calling', ashby: 'Ashby', reports: 'Reports', actions: 'Actions (each still needs your confirmation)' } satisfies Record<AgentArea, string>,
  agentStarter: 'Starter line',
  agentInputs: 'Inputs (up to four)',
  agentInputLabel: 'Label',
  agentInputHint: 'Hint',
  addInput: 'Add an input',
  removeInput: 'Remove input',
  agentIcon: 'Icon',
  agentIconNames: { spark: 'Spark', briefcase: 'Briefcase', chart: 'Chart', people: 'People', calendar: 'Calendar', phone: 'Phone', compass: 'Compass', note: 'Note' } as Record<string, string>,
  agentColourNames: { terracotta: 'Terracotta', olive: 'Olive', blue: 'Blue', green: 'Green', violet: 'Violet', ink: 'Ink' } as Record<string, string>,
  agentColour: 'Colour',
  agentSaved: 'Agent saved.',

  agentProposalHeading: 'A draft of your agent',
  agentProposalOpen: 'Open in the form',

  mentionLabel: 'Choose one of your agents. Enter picks, Escape closes.',
  mentionEmpty: 'No agent matches.',
  mentionCount: (n: number) => `${n} ${n === 1 ? 'agent' : 'agents'}. Enter picks, Escape closes.`,
  answeringAs: 'Answering as',
  removeAgent: 'Remove',
  removeAgentLabel: (name: string) => `Stop using ${name} in this chat`,
  pickAgent: (name: string) => `Use ${name}`,
  agentSetFailed: 'Could not switch the agent. Try again.',
  agentNotApplied: 'The chat opened without your agent. Pick it again with @ before you send.',
  homeAgents: 'Your agents',
});

/** The fixed swatch class of an agent's colour (decorative: the name is always written). */
export const COLOUR_CLASS: Record<(typeof AGENT_COLOURS)[number], string> = {
  terracotta: 'bg-info',
  olive: 'bg-unresolved',
  blue: 'bg-moving',
  green: 'bg-ready',
  violet: 'bg-closed',
  ink: 'bg-ink',
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** A slice M card the server built, checked in full; null for anything else. */
export type MineCard =
  | { kind: 'memory_proposal'; memory: { kind: MemoryKind; subject: string; text: string } }
  | { kind: 'agent_proposal'; agent: AgentDraft };

export function parseMineCard(card: unknown): MineCard | null {
  if (!isObj(card)) return null;
  if (card.type === 'memory_proposal' && isObj(card.memory)) {
    const m = card.memory;
    if (!['preference', 'person', 'job', 'note'].includes(String(m.kind)) || !str(m.subject, 80) || !str(m.text, 400) || m.text.trim() === '') return null;
    return { kind: 'memory_proposal', memory: { kind: m.kind as MemoryKind, subject: m.subject, text: m.text } };
  }
  if (card.type === 'agent_proposal' && isObj(card.agent)) {
    const a = card.agent;
    const areas = isObj(a.areas) ? a.areas : null;
    if (!str(a.name, 40) || !str(a.instructions, 4000) || !str(a.description, 120) || !str(a.starter, 200)) return null;
    if (!areas || !AGENT_AREAS.every((k) => typeof areas[k] === 'boolean')) return null;
    if (!(AGENT_ICONS as readonly string[]).includes(String(a.icon)) || !(AGENT_COLOURS as readonly string[]).includes(String(a.colour))) return null;
    if (!(AGENT_STYLES as readonly string[]).includes(String(a.answer_style))) return null;
    const inputs = Array.isArray(a.inputs) ? a.inputs.filter(isObj).slice(0, 4).map((i) => ({ label: String(i.label ?? '').slice(0, 40), hint: String(i.hint ?? '').slice(0, 80) })) : [];
    return {
      kind: 'agent_proposal',
      agent: {
        name: a.name,
        icon: a.icon as AgentDraft['icon'],
        colour: a.colour as AgentDraft['colour'],
        description: a.description,
        instructions: a.instructions,
        inputs,
        answer_style: a.answer_style as AgentDraft['answer_style'],
        areas: Object.fromEntries(AGENT_AREAS.map((k) => [k, areas[k] as boolean])) as Record<AgentArea, boolean>,
        starter: a.starter,
      },
    };
  }
  return null;
}

/** The server's own sentence on a refusal (memory_refused, limits), else the fallback. */
export function mineErrorText(error: unknown, fallback: string): string {
  const e = error as { code?: unknown; message?: unknown; status?: unknown } | null;
  const message = typeof e?.message === 'string' ? e.message.trim() : '';
  if (message !== '' && !/^\d{3}\b/.test(message) && typeof e?.code === 'string' && e.code !== 'hiku_error' && e.code !== 'invalid_request') return message;
  return fallback;
}
