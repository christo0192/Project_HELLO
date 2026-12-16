/**
 * Ask Hiku slice M in the offline harness: the attention list, the hiring memory and "My Hiku agents"
 * (routes/hiku-mine.ts). OFF by default, as in production today: the health read's `capabilities_on` has
 * none of them, so the page asks nothing; `enableHikuMine` switches them on for a spec. Invented data only.
 *
 * The fake server keeps the API's rules that the page depends on: the owner is the harness user, 409 with
 * the server's sentence for a name clash and a stale version, 422 with the fixed sentence for a refused
 * memory, archiving takes an agent off every chat.
 */
import type { Dataset } from './data';

type Res = { status: number; json?: unknown };
type Req = { params: Record<string, string>; query: URLSearchParams; body: Record<string, unknown> | null };
type Handler = (req: Req, db: Dataset) => Res;

const AREAS = { candidates: true, agents: true, calling: true, ashby: true, reports: true, actions: false };
const STAMP = '2026-09-08T09:00:00.000Z';

export interface MineMemory { id: string; kind: string; subject: string; text: string; created_at: string; updated_at: string }
export interface MineAgent {
  id: string; name: string; icon: string; colour: string; description: string; instructions: string;
  inputs: Array<{ label: string; hint: string }>; answer_style: string; areas: Record<string, boolean>; starter: string;
  last_used_at: string | null; archived: boolean; archived_at: string | null; version: number; created_at: string; updated_at: string;
}

export interface HikuMineFixture {
  /** GET /api/hiku/attention answers this status (200 with `attention`, or an error status). */
  attentionStatus: number;
  attention: unknown;
  attentionAsked: number;
  memories: MineMemory[];
  agents: MineAgent[];
  chatAgent: Record<string, string>;
  n: number;
}

export const MINE_TEMPLATES = [
  { key: 'weekly_job_summary', name: 'Weekly job summary', icon: 'chart', colour: 'olive', description: 'A short weekly round-up for one job.', instructions: 'Summarise the last seven days for the job I name.', inputs: [{ label: 'Job', hint: 'Which Ashby job' }], answer_style: 'short', areas: { ...AREAS, calling: false }, starter: 'Give me this week for the job.' },
  { key: 'interview_brief', name: 'Interview brief', icon: 'people', colour: 'blue', description: 'One candidate, ready for the next interview.', instructions: 'Brief me for my interview with the candidate I name.', inputs: [{ label: 'Candidate', hint: 'Name as on the Candidates page' }], answer_style: 'detailed', areas: { ...AREAS, calling: false, ashby: false, reports: false }, starter: 'Brief me on this candidate.' },
  { key: 'compare_candidates', name: 'Compare these candidates', icon: 'compass', colour: 'terracotta', description: 'Side by side on the screening evidence.', instructions: 'Compare the candidates I list side by side on the screening evidence only.', inputs: [{ label: 'Candidates', hint: 'Two to five names' }], answer_style: 'table', areas: { ...AREAS, calling: false, ashby: false, reports: false }, starter: 'Compare these candidates.' },
];

export const MINE_ATTENTION = {
  day: '2026-09-08',
  quiet: false,
  items: [
    { code: 'hiku_unclear', state: 'ok', count: 0, names: [], more: false, reason: null, link: '/ask-hiku' },
    { code: 'selects_unreviewed', state: 'ok', count: 7, names: ['Aarav Example', 'Bela Example', 'Chirag Example', 'Divya Example', 'Esha Example'], more: true, reason: null, link: '/candidates?recommendation=advance&review=not_reviewed' },
    { code: 'lexy_to_review', state: 'ok', count: 2, names: ['Farah Example', 'Gautam Example'], more: false, reason: null, link: '/interviews?view=to-review' },
    { code: 'meet_today', state: 'ok', count: 0, names: [], more: false, reason: null, link: '/interviews/meet-bookings' },
    { code: 'ashby_failed', state: 'unavailable', count: null, names: [], more: false, reason: null, link: '/ashby-mission-control' },
    { code: 'agents_incomplete', state: 'ok', count: 1, names: ['Inside Sales Associate'], more: false, reason: null, link: '/roles' },
  ],
};

export function defaultHikuMineState(): HikuMineFixture {
  return { attentionStatus: 200, attention: MINE_ATTENTION, attentionAsked: 0, memories: [], agents: [], chatAgent: {}, n: 0 };
}

/** Switch the three parts on (health `capabilities_on`), as the owner would. */
export function enableHikuMine(db: Dataset): void {
  db.hiku.health = { ...db.hiku.health, capabilities_on: [...new Set([...(db.hiku.health.capabilities_on ?? []), 'reads', 'memory', 'user_agents'])] };
}

/** An agent already saved (for the use and archive specs). */
export function seedAgent(db: Dataset, name: string, extra: Partial<MineAgent> = {}): MineAgent {
  const m = db.hiku.mine;
  m.n += 1;
  const agent: MineAgent = {
    id: `0202eeee-0000-4000-8000-${String(m.n).padStart(12, '0')}`, name, icon: 'spark', colour: 'olive', description: 'Leads with the numbers.',
    instructions: 'Lead with conversion numbers, then names.', inputs: [], answer_style: 'short', areas: { ...AREAS }, starter: '',
    last_used_at: null, archived: false, archived_at: null, version: 1, created_at: STAMP, updated_at: STAMP, ...extra,
  };
  m.agents.unshift(agent);
  return agent;
}

const ok = (json: unknown): Res => ({ status: 200, json });
const missing: Res = { status: 404, json: { error: { code: 'not_found' } } };
const on = (db: Dataset, cap: string) => (db.hiku.health.capabilities_on ?? []).includes(cap);
const PROTECTED = /\b(?:women|men|female|male|age|religion|caste|married|over 40|under 30)\b/i;
const REFUSED = "I don't keep hiring preferences about age, gender, religion, caste or similar. If one slips through, I still won't use it.";

function agentFrom(body: Record<string, unknown>, base?: MineAgent): MineAgent | Res {
  const name = typeof body.name === 'string' ? body.name.trim() : base?.name ?? '';
  const instructions = typeof body.instructions === 'string' ? body.instructions.trim() : base?.instructions ?? '';
  if (!name || !instructions) return { status: 400, json: { error: { code: 'invalid_request' } } };
  return {
    ...(base ?? { id: '', last_used_at: null, archived: false, archived_at: null, version: 1, created_at: STAMP, updated_at: STAMP }),
    name, instructions,
    icon: String(body.icon ?? base?.icon ?? 'spark'), colour: String(body.colour ?? base?.colour ?? 'terracotta'),
    description: String(body.description ?? base?.description ?? ''), starter: String(body.starter ?? base?.starter ?? ''),
    answer_style: String(body.answer_style ?? base?.answer_style ?? 'short'),
    inputs: Array.isArray(body.inputs) ? (body.inputs as MineAgent['inputs']) : base?.inputs ?? [],
    areas: (body.areas as Record<string, boolean>) ?? base?.areas ?? { ...AREAS },
  } as MineAgent;
}

const clash = (db: Dataset, name: string, except: string | null) =>
  db.hiku.mine.agents.some((a) => !a.archived && a.id !== except && a.name.toLowerCase() === name.toLowerCase());

export function hikuMineRoutes(): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/hiku/attention', (_r, db) => {
      if (!on(db, 'reads')) return missing;
      db.hiku.mine.attentionAsked += 1;
      return db.hiku.mine.attentionStatus === 200 ? ok({ attention: db.hiku.mine.attention, checked_at: STAMP }) : { status: db.hiku.mine.attentionStatus, json: { error: { code: 'hiku_error' } } };
    }],
    ['GET', '/api/hiku/memories', ({ query }, db) => {
      if (!on(db, 'memory')) return missing;
      const q = (query.get('q') ?? '').toLowerCase();
      const all = db.hiku.mine.memories;
      return ok({ memories: q ? all.filter((m) => `${m.subject} ${m.text}`.toLowerCase().includes(q)) : all, total: all.length, limit: 200 });
    }],
    ['POST', '/api/hiku/memories', ({ body }, db) => {
      if (!on(db, 'memory')) return missing;
      const text = String(body?.text ?? '').trim();
      if (!text) return { status: 400, json: { error: { code: 'invalid_request' } } };
      if (PROTECTED.test(text)) return { status: 422, json: { error: { code: 'memory_refused', reason: 'protected', message: REFUSED } } };
      const m = db.hiku.mine;
      m.n += 1;
      const memory = { id: `0202dddd-0000-4000-8000-${String(m.n).padStart(12, '0')}`, kind: String(body?.kind ?? 'note'), subject: String(body?.subject ?? 'general') || 'general', text, created_at: STAMP, updated_at: STAMP };
      m.memories.unshift(memory);
      return { status: 201, json: { memory } };
    }],
    ['PUT', '/api/hiku/memories/:id', ({ params, body }, db) => {
      if (!on(db, 'memory')) return missing;
      const memory = db.hiku.mine.memories.find((m) => m.id === params.id);
      if (!memory) return missing;
      const text = String(body?.text ?? '').trim();
      if (PROTECTED.test(text)) return { status: 422, json: { error: { code: 'memory_refused', reason: 'protected', message: REFUSED } } };
      Object.assign(memory, { kind: String(body?.kind ?? memory.kind), subject: String(body?.subject ?? memory.subject), text });
      return ok({ memory });
    }],
    ['DELETE', '/api/hiku/memories/:id', ({ params }, db) => {
      const m = db.hiku.mine;
      const before = m.memories.length;
      m.memories = m.memories.filter((x) => x.id !== params.id);
      return m.memories.length < before ? { status: 204 } : missing;
    }],
    ['POST', '/api/hiku/memories/forget-all', ({ body }, db) => {
      if (body?.confirm !== 'forget everything') return { status: 400, json: { error: { code: 'confirm_required' } } };
      const deleted = db.hiku.mine.memories.length;
      db.hiku.mine.memories = [];
      return ok({ deleted });
    }],
    ['GET', '/api/hiku/my-agents', (_r, db) => (on(db, 'user_agents') ? ok({ agents: db.hiku.mine.agents, templates: MINE_TEMPLATES, limits: { in_use: 50, total: 100 } }) : missing)],
    ['POST', '/api/hiku/my-agents', ({ body }, db) => {
      if (!on(db, 'user_agents')) return missing;
      const made = agentFrom(body ?? {});
      if ('status' in made) return made;
      if (clash(db, made.name, null)) return { status: 409, json: { error: { code: 'name_taken', message: 'You already have an agent with that name.' } } };
      const m = db.hiku.mine;
      m.n += 1;
      const agent = { ...made, id: `0202eeee-0000-4000-8000-${String(m.n).padStart(12, '0')}` };
      m.agents.unshift(agent);
      return { status: 201, json: { agent } };
    }],
    ['PUT', '/api/hiku/my-agents/:id', ({ params, body }, db) => {
      const agent = db.hiku.mine.agents.find((a) => a.id === params.id);
      if (!agent) return missing;
      if (body?.version !== agent.version) return { status: 409, json: { error: { code: 'version_conflict', message: 'This agent changed since you opened it. Reload it and try again.' } } };
      const made = agentFrom(body ?? {}, agent);
      if ('status' in made) return made;
      if (clash(db, made.name, agent.id)) return { status: 409, json: { error: { code: 'name_taken', message: 'You already have an agent with that name.' } } };
      Object.assign(agent, made, { version: agent.version + 1 });
      return ok({ agent });
    }],
    ['POST', '/api/hiku/my-agents/:id/copy', ({ params }, db) => {
      const source = db.hiku.mine.agents.find((a) => a.id === params.id);
      if (!source) return missing;
      const m = db.hiku.mine;
      m.n += 1;
      const agent = { ...source, id: `0202eeee-0000-4000-8000-${String(m.n).padStart(12, '0')}`, name: `${source.name} (copy)`.slice(0, 40), version: 1, archived: false, archived_at: null };
      m.agents.unshift(agent);
      return { status: 201, json: { agent } };
    }],
    ['POST', '/api/hiku/my-agents/:id/archive', ({ params }, db) => {
      const agent = db.hiku.mine.agents.find((a) => a.id === params.id);
      if (!agent) return missing;
      Object.assign(agent, { archived: true, archived_at: STAMP, version: agent.version + 1 });
      for (const [chat, id] of Object.entries(db.hiku.mine.chatAgent)) if (id === agent.id) delete db.hiku.mine.chatAgent[chat];
      return ok({ agent });
    }],
    ['POST', '/api/hiku/my-agents/:id/restore', ({ params }, db) => {
      const agent = db.hiku.mine.agents.find((a) => a.id === params.id);
      if (!agent) return missing;
      Object.assign(agent, { archived: false, archived_at: null, version: agent.version + 1 });
      return ok({ agent });
    }],
    ['DELETE', '/api/hiku/my-agents/:id', ({ params }, db) => {
      const agent = db.hiku.mine.agents.find((a) => a.id === params.id);
      if (!agent) return missing;
      if (!agent.archived) return { status: 409, json: { error: { code: 'not_archived', message: 'Archive the agent before deleting it.' } } };
      db.hiku.mine.agents = db.hiku.mine.agents.filter((a) => a.id !== params.id);
      return { status: 204 };
    }],
    ['GET', '/api/hiku/conversations/:id/agent', ({ params }, db) => {
      if (!on(db, 'user_agents')) return missing;
      const id = db.hiku.mine.chatAgent[params.id];
      return ok({ agent: db.hiku.mine.agents.find((a) => a.id === id && !a.archived) ?? null });
    }],
    ['PUT', '/api/hiku/conversations/:id/agent', ({ params, body }, db) => {
      const agent = db.hiku.mine.agents.find((a) => a.id === body?.agent_id && !a.archived);
      if (!agent) return missing;
      db.hiku.mine.chatAgent[params.id] = agent.id;
      return ok({ agent });
    }],
    ['DELETE', '/api/hiku/conversations/:id/agent', ({ params }, db) => {
      delete db.hiku.mine.chatAgent[params.id];
      return { status: 204 };
    }],
  ];
}
