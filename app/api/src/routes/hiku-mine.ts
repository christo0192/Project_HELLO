/**
 * Ask Hiku, slice M (ruling R71 items 3 to 5): the attention list, the hiring memory and "My Hiku agents".
 *
 * Mounted by createApp next to the other Hiku routers ONLY when the Hiku runtime exists, behind the SAME
 * visibility gate (interviewer or admin, in the pilot list, never a shared viewer; anyone else gets the same
 * 404 as a missing path), with its own rate bucket in app.ts.
 *
 *   GET    /mine                            which parts are on for me {attention, memory, agents}
 *   GET    /attention                       today's list (built at most once a minute per user)        reads
 *   GET    /memories                        my memories, newest first                                  memory
 *   POST   /memories                        save one (the card's Save, or the panel's Add)            memory
 *   PUT    /memories/:id                    change one of mine                                         memory
 *   DELETE /memories/:id                    forget one of mine                                         memory
 *   POST   /memories/forget-all             { confirm: "forget everything" }                           memory
 *   GET    /my-agents                       my agents (in use and archived) and the three templates    user_agents
 *   POST   /my-agents                       create                                                     user_agents
 *   GET    /my-agents/:id                   one of mine                                                user_agents
 *   PUT    /my-agents/:id                   change { version, ...fields } (409 when it changed meanwhile)
 *   POST   /my-agents/:id/copy              a copy named "<name> (copy)"
 *   POST   /my-agents/:id/archive|restore   { version }; archiving takes it off every chat at once
 *   DELETE /my-agents/:id                   an archived one only
 *   GET|PUT|DELETE /conversations/:id/agent the agent answering in my chat { agent_id }
 *
 * OWNERSHIP. The signed-in user's id goes into every store query (mine/store.ts); nobody else's memory, agent
 * or chat can be named by id: it answers the same 404 as a missing one, admins included. Each part answers
 * 404 while its switch is off (HIKU_MEMORY_ENABLED, HIKU_USER_AGENTS_ENABLED; the attention list follows
 * HIKU_READS_ENABLED). Nothing here calls a model.
 *
 * LOGS. A fixed event word only (the logger's allow-list); never an id of a row, a memory, a name or an instruction.
 */

import { Router, type Request, type Response } from 'express';
import { extractBearerToken } from '../lib/auth.js';
import { createLogger } from '../lib/logger.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { MEMORY_PER_ACCOUNT, MEMORY_REFUSAL_TEXT } from '../lib/hiku/mine/memory-text.js';
import { AGENT_TEMPLATES, AGENT_NAME_MAX, agentTextRefusal, agentView, parseAgentFields, parseMemory } from '../lib/hiku/mine/validate.js';
import { AGENTS_IN_USE_MAX, AGENTS_TOTAL_MAX, type HikuMemoryRow, type HikuUserAgentFields } from '../lib/hiku/mine/store.js';

const log = createLogger('hiku');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FORGET_ALL_CONFIRM = 'forget everything';
const SEARCH_MAX = 80;

/** The fixed sentences of this router's refusals (shown by the page as they are). */
export const MINE_TEXT = Object.freeze({
  memoryLimit: `You have ${MEMORY_PER_ACCOUNT} memories, the most I keep. Forget one to add another.`,
  memoryExists: 'That is already in your memory.',
  agentLimit: `You have ${AGENTS_IN_USE_MAX} agents in use, the most there can be. Archive one first.`,
  agentTotalLimit: `You have ${AGENTS_TOTAL_MAX} agents counting archived ones. Delete an archived one first.`,
  nameTaken: 'You already have an agent with that name.',
  versionConflict: 'This agent changed since you opened it. Reload it and try again.',
  notArchived: 'Archive the agent before deleting it.',
  archived: 'That agent is archived. Restore it to use it.',
});

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

function fail(res: Response, status: number, code: string, message?: string, extra?: Record<string, unknown>): void {
  res.status(status).json({ error: { code, ...(message ? { message } : {}), ...(extra ?? {}) } });
}

function serverError(res: Response): void {
  if (!res.headersSent) fail(res, 500, 'hiku_error');
}

function memoryView(m: HikuMemoryRow): Record<string, unknown> {
  return { id: m.id, kind: m.kind, subject: m.subject, text: m.text, created_at: m.createdAt, updated_at: m.updatedAt };
}

function idParam(req: Request): string | null {
  const id = String(req.params.id ?? '');
  return id.length === 36 && UUID_RE.test(id) ? id.toLowerCase() : null;
}

/** A word-for-word filter over subject and text (in memory: at most 200 rows, no pattern reaches the database). */
function matches(m: HikuMemoryRow, q: string): boolean {
  const needle = q.normalize('NFKC').toLowerCase();
  return `${m.subject}\n${m.text}`.normalize('NFKC').toLowerCase().includes(needle);
}

export function createHikuMineRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();
  const caps = rt.config.capabilities;

  // The same visibility gate as routes/hiku.ts: nothing below reads anything for anyone else.
  router.use((req, res, next) => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser)) {
      notFound(res);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const memoryOn = (res: Response): boolean => {
    if (caps.memory === true) return true;
    notFound(res);
    return false;
  };
  const agentsOn = (res: Response): boolean => {
    if (caps.user_agents === true) return true;
    notFound(res);
    return false;
  };
  const me = (req: Request): string => req.authUser!.id;

  router.get('/mine', (_req, res) => {
    res.json({ attention: caps.reads === true, memory: caps.memory === true, agents: caps.user_agents === true });
  });

  // ── M1 attention ───────────────────────────────────────────────────────
  router.get('/attention', async (req, res) => {
    try {
      if (caps.reads !== true) return notFound(res);
      const user = req.authUser!;
      const { attention, cachedAt } = await rt.mine.attention({
        userId: user.id,
        role: user.appRole === 'admin' ? 'admin' : 'interviewer',
        session: { token: extractBearerToken(req.headers.authorization) ?? '', userId: user.id, clientIp: req.ip ?? null },
      });
      res.json({ attention, checked_at: new Date(cachedAt).toISOString() });
    } catch {
      serverError(res);
    }
  });

  // ── M2 memory ──────────────────────────────────────────────────────────
  router.get('/memories', async (req, res) => {
    try {
      if (!memoryOn(res)) return;
      const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, SEARCH_MAX) : '';
      const all = await rt.mine.store.listMemories(me(req));
      const shown = q === '' ? all : all.filter((m) => matches(m, q));
      res.json({ memories: shown.map(memoryView), total: all.length, limit: MEMORY_PER_ACCOUNT });
    } catch {
      serverError(res);
    }
  });

  router.post('/memories', async (req, res) => {
    try {
      if (!memoryOn(res)) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { source_conversation_id: source, ...rest } = body;
      const parsed = parseMemory(rest);
      if (!parsed.ok) {
        if (parsed.code === 'refused') return fail(res, 422, 'memory_refused', MEMORY_REFUSAL_TEXT[parsed.refusal], { reason: parsed.refusal });
        return fail(res, 400, 'invalid_request');
      }
      // The chat it came from, only when it is the user's own (else none is kept).
      let sourceId: string | null = null;
      if (typeof source === 'string' && source.length === 36 && UUID_RE.test(source)) {
        const chat = await rt.chats.getConversation(source.toLowerCase());
        if (chat && chat.ownerId === me(req)) sourceId = chat.id;
      } else if (source !== undefined && source !== null) {
        return fail(res, 400, 'invalid_request');
      }
      // Review N4: checked first, and the unique index holds it under a race.
      const held = await rt.mine.store.listMemories(me(req));
      if (held.some((m) => m.text.toLowerCase() === parsed.value.text.toLowerCase())) return fail(res, 409, 'memory_exists', MINE_TEXT.memoryExists);
      const saved = await rt.mine.store.insertMemory(me(req), { ...parsed.value, sourceConversationId: sourceId });
      if (saved === 'limit') return fail(res, 409, 'memory_limit', MINE_TEXT.memoryLimit);
      if (saved === 'exists') return fail(res, 409, 'memory_exists', MINE_TEXT.memoryExists);
      log.info('unknown_event', { error_category: 'hiku_memory_saved' });
      res.status(201).json({ memory: memoryView(saved) });
    } catch {
      serverError(res);
    }
  });

  router.put('/memories/:id', async (req, res) => {
    try {
      if (!memoryOn(res)) return;
      const id = idParam(req);
      if (!id) return notFound(res);
      const parsed = parseMemory(req.body ?? {});
      if (!parsed.ok) {
        if (parsed.code === 'refused') return fail(res, 422, 'memory_refused', MEMORY_REFUSAL_TEXT[parsed.refusal], { reason: parsed.refusal });
        return fail(res, 400, 'invalid_request');
      }
      const updated = await rt.mine.store.updateMemory(me(req), id, parsed.value);
      if (!updated) return notFound(res);
      res.json({ memory: memoryView(updated) });
    } catch {
      serverError(res);
    }
  });

  router.post('/memories/forget-all', async (req, res) => {
    try {
      if (!memoryOn(res)) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.confirm !== FORGET_ALL_CONFIRM || Object.keys(body).length !== 1) return fail(res, 400, 'confirm_required');
      // Review S5: the proposal cards in the chats these came from are blanked too (best effort, then the rows).
      for (const m of await rt.mine.store.listMemories(me(req))) {
        if (m.sourceConversationId) await rt.mine.store.blankMemoryCards(me(req), m.sourceConversationId, m.text).catch(() => 0);
      }
      const deleted = await rt.mine.store.deleteAllMemories(me(req));
      log.info('unknown_event', { error_category: 'hiku_memory_forget_all' });
      res.json({ deleted });
    } catch {
      serverError(res);
    }
  });

  router.delete('/memories/:id', async (req, res) => {
    try {
      if (!memoryOn(res)) return;
      const id = idParam(req);
      if (!id) return notFound(res);
      const held = (await rt.mine.store.listMemories(me(req))).find((m) => m.id === id);
      if (!held || !(await rt.mine.store.deleteMemory(me(req), id))) return notFound(res);
      // Review S5: the card that showed it in its chat is blanked too.
      if (held.sourceConversationId) await rt.mine.store.blankMemoryCards(me(req), held.sourceConversationId, held.text).catch(() => 0);
      res.status(204).end();
    } catch {
      serverError(res);
    }
  });

  // ── M3 My Hiku agents ──────────────────────────────────────────────────
  const refusal = (res: Response, r: 'limit' | 'total_limit' | 'name_taken' | 'version'): void => {
    if (r === 'limit') return fail(res, 409, 'agent_limit', MINE_TEXT.agentLimit);
    if (r === 'total_limit') return fail(res, 409, 'agent_total_limit', MINE_TEXT.agentTotalLimit);
    if (r === 'name_taken') return fail(res, 409, 'name_taken', MINE_TEXT.nameTaken);
    return fail(res, 409, 'version_conflict', MINE_TEXT.versionConflict);
  };
  const version = (body: unknown): number | null => {
    const v = (body as Record<string, unknown> | null)?.version;
    return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 1_000_000 ? v : null;
  };

  router.get('/my-agents', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const agents = await rt.mine.store.listAgents(me(req));
      res.json({
        agents: agents.map(agentView),
        templates: AGENT_TEMPLATES.map(({ key, ...t }) => ({ key, ...agentView({ ...t, id: '', version: 0, lastUsedAt: null, archivedAt: null, createdAt: '', updatedAt: '' }) })),
        limits: { in_use: AGENTS_IN_USE_MAX, total: AGENTS_TOTAL_MAX },
      });
    } catch {
      serverError(res);
    }
  });

  router.post('/my-agents', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const parsed = parseAgentFields(req.body ?? {}, false);
      if (!parsed.ok) return fail(res, 400, 'invalid_request', undefined, { field: parsed.field });
      const refused = agentTextRefusal(parsed.value);
      if (refused) return fail(res, 422, 'agent_refused', MEMORY_REFUSAL_TEXT[refused], { reason: refused });
      const saved = await rt.mine.store.insertAgent(me(req), parsed.value as HikuUserAgentFields);
      if (typeof saved === 'string') return refusal(res, saved);
      log.info('unknown_event', { error_category: 'hiku_agent_saved' });
      res.status(201).json({ agent: agentView(saved) });
    } catch {
      serverError(res);
    }
  });

  router.get('/my-agents/:id', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const id = idParam(req);
      const agent = id ? await rt.mine.store.getAgent(me(req), id) : null;
      if (!agent) return notFound(res);
      res.json({ agent: agentView(agent) });
    } catch {
      serverError(res);
    }
  });

  router.put('/my-agents/:id', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const id = idParam(req);
      if (!id) return notFound(res);
      const v = version(req.body);
      const { version: _v, ...fields } = (req.body ?? {}) as Record<string, unknown>;
      if (v === null) return fail(res, 400, 'invalid_request', undefined, { field: 'version' });
      const parsed = parseAgentFields(fields, true);
      if (!parsed.ok) return fail(res, 400, 'invalid_request', undefined, { field: parsed.field });
      const refused = agentTextRefusal(parsed.value);
      if (refused) return fail(res, 422, 'agent_refused', MEMORY_REFUSAL_TEXT[refused], { reason: refused });
      const saved = await rt.mine.store.updateAgent(me(req), id, v, parsed.value);
      if (saved === null) return notFound(res);
      if (typeof saved === 'string') return refusal(res, saved);
      res.json({ agent: agentView(saved) });
    } catch {
      serverError(res);
    }
  });

  router.post('/my-agents/:id/copy', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const id = idParam(req);
      const source = id ? await rt.mine.store.getAgent(me(req), id) : null;
      if (!source) return notFound(res);
      const { id: _id, ownerId: _o, lastUsedAt: _l, archivedAt: _a, version: _ver, createdAt: _c, updatedAt: _u, ...fields } = source;
      const refused = agentTextRefusal(fields);
      if (refused) return fail(res, 422, 'agent_refused', MEMORY_REFUSAL_TEXT[refused], { reason: refused });
      for (let n = 1; n <= 5; n += 1) {
        const suffix = n === 1 ? ' (copy)' : ` (copy ${n})`;
        const name = `${source.name.slice(0, AGENT_NAME_MAX - suffix.length).trimEnd()}${suffix}`;
        const saved = await rt.mine.store.insertAgent(me(req), { ...fields, name });
        if (saved === 'name_taken') continue;
        if (typeof saved === 'string') return refusal(res, saved);
        return res.status(201).json({ agent: agentView(saved) });
      }
      refusal(res, 'name_taken');
    } catch {
      serverError(res);
    }
  });

  for (const action of ['archive', 'restore'] as const) {
    router.post(`/my-agents/:id/${action}`, async (req, res) => {
      try {
        if (!agentsOn(res)) return;
        const id = idParam(req);
        if (!id) return notFound(res);
        const v = version(req.body);
        if (v === null) return fail(res, 400, 'invalid_request', undefined, { field: 'version' });
        if (action === 'restore') {
          const current = await rt.mine.store.getAgent(me(req), id);
          if (!current) return notFound(res);
          const refused = agentTextRefusal(current);
          if (refused) return fail(res, 422, 'agent_refused', MEMORY_REFUSAL_TEXT[refused], { reason: refused });
        }
        const saved = await rt.mine.store.updateAgent(me(req), id, v, { archived: action === 'archive' });
        if (saved === null) return notFound(res);
        if (typeof saved === 'string') return refusal(res, saved);
        // Archived: off every chat at once (a turn already running keeps what it read at its start).
        if (action === 'archive') await rt.mine.store.clearAgentChats(me(req), id);
        res.json({ agent: agentView(saved) });
      } catch {
        serverError(res);
      }
    });
  }

  router.delete('/my-agents/:id', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const id = idParam(req);
      const agent = id ? await rt.mine.store.getAgent(me(req), id) : null;
      if (!agent || !id) return notFound(res);
      if (agent.archivedAt === null) return fail(res, 409, 'not_archived', MINE_TEXT.notArchived);
      if (!(await rt.mine.store.deleteAgent(me(req), id))) return notFound(res);
      res.status(204).end();
    } catch {
      serverError(res);
    }
  });

  /** My active chat named by `:id`, or a 404 has been sent. */
  const ownChat = async (req: Request, res: Response): Promise<string | null> => {
    const id = idParam(req);
    const chat = id ? await rt.chats.getConversation(id) : null;
    if (!chat || chat.ownerId !== me(req)) {
      notFound(res);
      return null;
    }
    if (chat.status !== 'active') {
      fail(res, 409, 'conversation_archived');
      return null;
    }
    return chat.id;
  };

  router.get('/conversations/:id/agent', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const chat = await ownChat(req, res);
      if (!chat) return;
      const agent = await rt.mine.store.getChatAgent(me(req), chat);
      res.json({ agent: agent ? agentView(agent) : null });
    } catch {
      serverError(res);
    }
  });

  router.put('/conversations/:id/agent', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const agentId = typeof body.agent_id === 'string' && body.agent_id.length === 36 && UUID_RE.test(body.agent_id) ? body.agent_id.toLowerCase() : null;
      if (!agentId || Object.keys(body).length !== 1) return fail(res, 400, 'invalid_request');
      const chat = await ownChat(req, res);
      if (!chat) return;
      const set = await rt.mine.store.setChatAgent(me(req), chat, agentId);
      if (set === 'not_found') return notFound(res);
      if (set === 'archived') return fail(res, 409, 'agent_archived', MINE_TEXT.archived);
      const agent = await rt.mine.store.getChatAgent(me(req), chat);
      res.json({ agent: agent ? agentView(agent) : null });
    } catch {
      serverError(res);
    }
  });

  router.delete('/conversations/:id/agent', async (req, res) => {
    try {
      if (!agentsOn(res)) return;
      const chat = await ownChat(req, res);
      if (!chat) return;
      await rt.mine.store.clearChatAgent(me(req), chat);
      res.status(204).end();
    } catch {
      serverError(res);
    }
  });

  return router;
}
