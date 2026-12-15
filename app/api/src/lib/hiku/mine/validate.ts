/**
 * Ask Hiku, slice M: one parser for a memory and one for an agent, shared by the routes (the user's Save) and
 * the proposal tools (what Hiku may put on a card). Each cleans the text first (mine/memory-text.ts) and then
 * checks sizes and fixed sets, so the stored value is exactly what the user saw.
 */

import { AGENT_AREAS, DEFAULT_AGENT_AREAS, parseAreas, type HikuAgentAreas } from './areas.js';
import { cleanBlock, cleanLine, MEMORY_GENERAL_SUBJECT, MEMORY_KINDS, MEMORY_SUBJECT_MAX, MEMORY_TEXT_MAX, memoryRefusal, type HikuMemoryKind, type HikuMemoryRefusal } from './memory-text.js';
import { AGENT_COLOURS, AGENT_ICONS, AGENT_STYLES, type HikuAgentInput, type HikuUserAgentFields } from './store.js';

export const AGENT_NAME_MAX = 40;
export const AGENT_DESCRIPTION_MAX = 120;
export const AGENT_INSTRUCTIONS_MAX = 4_000;
export const AGENT_STARTER_MAX = 200;
export const AGENT_INPUTS_MAX = 4;
export const AGENT_INPUT_LABEL_MAX = 40;
export const AGENT_INPUT_HINT_MAX = 80;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);

export type HikuMemoryParse =
  | { ok: true; value: { kind: HikuMemoryKind; subject: string; text: string } }
  | { ok: false; code: 'invalid' }
  | { ok: false; code: 'refused'; refusal: HikuMemoryRefusal };

/** A memory from untrusted input. Raw text longer than the limit is refused, never cut silently. */
export function parseMemory(input: unknown): HikuMemoryParse {
  const v = obj(input);
  if (!v) return { ok: false, code: 'invalid' };
  const allowed = new Set(['kind', 'subject', 'text']);
  if (Object.keys(v).some((k) => !allowed.has(k))) return { ok: false, code: 'invalid' };
  if (typeof v.kind !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(v.kind)) return { ok: false, code: 'invalid' };
  if (typeof v.text !== 'string' || v.text.length > MEMORY_TEXT_MAX * 2) return { ok: false, code: 'invalid' };
  if (v.subject !== undefined && (typeof v.subject !== 'string' || v.subject.length > MEMORY_SUBJECT_MAX * 2)) return { ok: false, code: 'invalid' };
  const text = cleanLine(v.text, MEMORY_TEXT_MAX + 1);
  const subject = cleanLine(v.subject ?? '', MEMORY_SUBJECT_MAX + 1) || MEMORY_GENERAL_SUBJECT;
  if (text === '' || text.length > MEMORY_TEXT_MAX || subject.length > MEMORY_SUBJECT_MAX) return { ok: false, code: 'invalid' };
  const refusal = memoryRefusal(subject === MEMORY_GENERAL_SUBJECT ? null : subject, text);
  if (refusal) return { ok: false, code: 'refused', refusal };
  return { ok: true, value: { kind: v.kind as HikuMemoryKind, subject: subject.toLowerCase() === MEMORY_GENERAL_SUBJECT ? MEMORY_GENERAL_SUBJECT : subject, text } };
}

export type HikuAgentParse = { ok: true; value: HikuUserAgentFields } | { ok: false; code: 'invalid'; field: string };

/**
 * The shared content check (security review M1) over every text of an agent: name, description,
 * instructions, starter line, input labels and hints. Run on save, change, copy, restore and proposal.
 */
export function agentTextRefusal(f: Partial<Pick<HikuUserAgentFields, 'name' | 'description' | 'instructions' | 'starter' | 'inputs'>>): HikuMemoryRefusal | null {
  const parts = [f.name, f.description, f.instructions, f.starter, ...(f.inputs ?? []).flatMap((i) => [i.label, i.hint])];
  for (const p of parts) {
    if (typeof p !== 'string' || p.trim() === '') continue;
    const r = memoryRefusal(p);
    if (r) return r;
  }
  return null;
}

const AGENT_KEYS = ['name', 'icon', 'colour', 'description', 'instructions', 'inputs', 'answer_style', 'areas', 'starter'] as const;

function line(v: unknown, max: number, field: string, required: boolean): string | { field: string } {
  if (v === undefined || v === null) return required ? { field } : '';
  if (typeof v !== 'string' || v.length > max * 2) return { field };
  const t = cleanLine(v, max + 1);
  if (t.length > max || (required && t === '')) return { field };
  return t;
}

/**
 * Agent fields from untrusted input. `partial` (an edit) accepts any subset; a create needs name and
 * instructions, and the rest take their defaults (areas: everything but actions).
 */
export function parseAgentFields(input: unknown, partial: boolean): { ok: true; value: Partial<HikuUserAgentFields> } | { ok: false; code: 'invalid'; field: string } {
  const v = obj(input);
  if (!v) return { ok: false, code: 'invalid', field: 'body' };
  for (const k of Object.keys(v)) if (!(AGENT_KEYS as readonly string[]).includes(k)) return { ok: false, code: 'invalid', field: k };
  const out: Partial<HikuUserAgentFields> = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(v, k) && v[k] !== undefined;

  if (has('name') || !partial) {
    const r = line(v.name, AGENT_NAME_MAX, 'name', true);
    if (typeof r !== 'string') return { ok: false, code: 'invalid', ...r };
    out.name = r;
  }
  if (has('instructions') || !partial) {
    if (typeof v.instructions !== 'string' || v.instructions.length > AGENT_INSTRUCTIONS_MAX * 2) return { ok: false, code: 'invalid', field: 'instructions' };
    const t = cleanBlock(v.instructions, AGENT_INSTRUCTIONS_MAX + 1);
    if (t === '' || t.length > AGENT_INSTRUCTIONS_MAX) return { ok: false, code: 'invalid', field: 'instructions' };
    out.instructions = t;
  }
  if (has('description') || !partial) {
    const r = line(v.description, AGENT_DESCRIPTION_MAX, 'description', false);
    if (typeof r !== 'string') return { ok: false, code: 'invalid', ...r };
    out.description = r;
  }
  if (has('starter') || !partial) {
    const r = line(v.starter, AGENT_STARTER_MAX, 'starter', false);
    if (typeof r !== 'string') return { ok: false, code: 'invalid', ...r };
    out.starter = r;
  }
  if (has('icon') || !partial) {
    const icon = v.icon ?? 'spark';
    if (typeof icon !== 'string' || !(AGENT_ICONS as readonly string[]).includes(icon)) return { ok: false, code: 'invalid', field: 'icon' };
    out.icon = icon as HikuUserAgentFields['icon'];
  }
  if (has('colour') || !partial) {
    const colour = v.colour ?? 'terracotta';
    if (typeof colour !== 'string' || !(AGENT_COLOURS as readonly string[]).includes(colour)) return { ok: false, code: 'invalid', field: 'colour' };
    out.colour = colour as HikuUserAgentFields['colour'];
  }
  if (has('answer_style') || !partial) {
    const style = v.answer_style ?? 'short';
    if (typeof style !== 'string' || !(AGENT_STYLES as readonly string[]).includes(style)) return { ok: false, code: 'invalid', field: 'answer_style' };
    out.answerStyle = style as HikuUserAgentFields['answerStyle'];
  }
  if (has('areas') || !partial) {
    const areas: HikuAgentAreas | null = v.areas === undefined ? DEFAULT_AGENT_AREAS : parseAreas(v.areas);
    if (!areas) return { ok: false, code: 'invalid', field: 'areas' };
    out.areas = Object.freeze(Object.fromEntries(AGENT_AREAS.map((a) => [a, areas[a]]))) as HikuAgentAreas;
  }
  if (has('inputs') || !partial) {
    const raw = v.inputs ?? [];
    if (!Array.isArray(raw) || raw.length > AGENT_INPUTS_MAX) return { ok: false, code: 'invalid', field: 'inputs' };
    const inputs: HikuAgentInput[] = [];
    for (const item of raw) {
      const o = obj(item);
      if (!o || Object.keys(o).some((k) => k !== 'label' && k !== 'hint')) return { ok: false, code: 'invalid', field: 'inputs' };
      const label = line(o.label, AGENT_INPUT_LABEL_MAX, 'inputs', true);
      const hint = line(o.hint, AGENT_INPUT_HINT_MAX, 'inputs', false);
      if (typeof label !== 'string' || typeof hint !== 'string') return { ok: false, code: 'invalid', field: 'inputs' };
      inputs.push({ label, hint });
    }
    out.inputs = inputs;
  }
  if (partial && Object.keys(out).length === 0) return { ok: false, code: 'invalid', field: 'body' };
  return { ok: true, value: out };
}

/** The agent as the API answers it (snake_case, no owner id). */
export function agentView(a: { id: string; version: number; lastUsedAt: string | null; archivedAt: string | null; createdAt: string; updatedAt: string } & HikuUserAgentFields): Record<string, unknown> {
  return {
    id: a.id,
    name: a.name,
    icon: a.icon,
    colour: a.colour,
    description: a.description,
    instructions: a.instructions,
    inputs: a.inputs.map((i) => ({ label: i.label, hint: i.hint })),
    answer_style: a.answerStyle,
    areas: { ...a.areas },
    starter: a.starter,
    last_used_at: a.lastUsedAt,
    archived: a.archivedAt !== null,
    archived_at: a.archivedAt,
    version: a.version,
    created_at: a.createdAt,
    updated_at: a.updatedAt,
  };
}

/** Three starting points for the form (design M3). Fixed text. */
export const AGENT_TEMPLATES: ReadonlyArray<{ key: string } & HikuUserAgentFields> = Object.freeze([
  {
    key: 'weekly_job_summary',
    name: 'Weekly job summary',
    icon: 'chart',
    colour: 'olive',
    description: 'A short weekly round-up for one job.',
    instructions: 'Summarise the last seven days for the job I name: who came in, how many were scored, the verdict split and what changed since last week. Lead with the one thing I should act on. Keep it to five lines unless I ask for more.',
    inputs: [{ label: 'Job', hint: 'Which Ashby job' }],
    answerStyle: 'short',
    areas: { candidates: true, agents: true, calling: false, ashby: true, reports: true, actions: false },
    starter: 'Give me this week for the job.',
  },
  {
    key: 'interview_brief',
    name: 'Interview brief',
    icon: 'people',
    colour: 'blue',
    description: 'One candidate, ready for the next interview.',
    instructions: 'For the candidate I name, give me a brief for my interview: the verdict and score, the strongest and weakest answers with what they said, and three questions I should ask to test the weak spots. Never guess anything the screening did not cover.',
    inputs: [{ label: 'Candidate', hint: 'Name as on the Candidates page' }],
    answerStyle: 'detailed',
    areas: { candidates: true, agents: true, calling: false, ashby: false, reports: false, actions: false },
    starter: 'Brief me on this candidate.',
  },
  {
    key: 'compare_candidates',
    name: 'Compare these candidates',
    icon: 'compass',
    colour: 'terracotta',
    description: 'Side by side on the screening evidence.',
    instructions: 'Compare the candidates I list side by side on the screening evidence only: verdict, score, each metric and the best line each of them said. End with who I should talk to first and why, in one sentence.',
    inputs: [{ label: 'Candidates', hint: 'Two to five names' }],
    answerStyle: 'table',
    areas: { candidates: true, agents: true, calling: false, ashby: false, reports: false, actions: false },
    starter: 'Compare these candidates.',
  },
] as Array<{ key: string } & HikuUserAgentFields>);
