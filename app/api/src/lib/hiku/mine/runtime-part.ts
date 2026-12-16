/**
 * Ask Hiku, slice M: what the runtime needs for the attention list, the memory and "My Hiku agents", in one
 * place so runtime.ts only wires it (a few lines).
 *
 *   store          the 0202 tables (built on first use, like the setup and report stores)
 *   toolDeps       the proposal tools' and attention.today's deps (tools/mine-tools.ts)
 *   personalFor    the memory and agent block of one turn (mine/personal.ts), read at the start of the turn;
 *                  only what the switches allow; a read that fails leaves that part out (logged by code)
 *   attention      GET /api/hiku/attention: the list on a loopback session of its own, cached per user for
 *                  a minute so the home page can never run it more often
 */

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { HikuConfig } from '../config.js';
import type { HikuRouteClient, HikuTurnSession } from '../route-client.js';
import type { HikuStore } from '../store.js';
import type { HikuToolClass, HikuToolContext, HikuToolRegistry } from '../tools/registry.js';
import type { HikuMineToolDeps } from '../tools/mine-tools.js';
import { buildAttention, type HikuAttention } from './attention.js';
import { agentUnavailablePersonal, buildPersonal, type HikuPersonal } from './personal.js';
import { createSupabaseHikuMineStore, type HikuMineStore } from './store.js';

export const ATTENTION_CACHE_MS = 60_000;
const CHAT_TEXT_MESSAGES = 12;

export interface HikuMinePart {
  readonly store: HikuMineStore;
  toolDeps(postCard: HikuMineToolDeps['postCard']): Omit<HikuMineToolDeps, 'routes' | 'clock'>;
  personalFor(input: { userId: string; conversationId: string; turnId?: string }): Promise<HikuPersonal | null>;
  /** Forget a turn's agent areas (the turn ended). */
  endTurn(turnId: string): void;
  attention(input: { userId: string; role: 'admin' | 'interviewer'; session: HikuTurnSession }): Promise<{ attention: HikuAttention; cachedAt: number }>;
}

export function createHikuMinePart(opts: {
  config: HikuConfig;
  store: Pick<HikuStore, 'countUnresolvedActions' | 'listRecentMessages'>;
  routes: Pick<HikuRouteClient, 'openTurn' | 'closeTurn' | 'call'>;
  registry: () => HikuToolRegistry;
  clock: () => number;
  supabase?: SupabaseClient;
  makeMineStore?: (config: HikuConfig) => HikuMineStore;
  log: (event: string, fields?: { code?: string }) => void;
}): HikuMinePart {
  let real: HikuMineStore | null = null;
  const need = (): HikuMineStore => {
    if (!real) {
      if (opts.makeMineStore) real = opts.makeMineStore(opts.config);
      else if (opts.supabase) real = createSupabaseHikuMineStore(opts.supabase);
      else throw new Error('hiku_supabase_client_missing');
    }
    return real;
  };
  // A proxy so callers hold one object while the real store is built on first use.
  const store = new Proxy({} as HikuMineStore, {
    get: (_t, prop) => {
      const s = need() as unknown as Record<string | symbol, unknown>;
      const v = s[prop];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(s) : v;
    },
  });

  const latestUserText = async (conversationId: string): Promise<string | null> => {
    const recent = await opts.store.listRecentMessages(conversationId, CHAT_TEXT_MESSAGES);
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      // Review S1: a turn whose newest input is an upload has no user words to propose from.
      if (recent[i].card && (recent[i].card as { type?: unknown }).type === 'attachment') return null;
      if (recent[i].author === 'user') return recent[i].body ?? null;
    }
    return null;
  };

  const cache = new Map<string, { at: number; attention: HikuAttention }>();
  // Review N1: the chat agent's areas for the turn that read them (attention.today leaves those items out).
  const areasByTurn = new Map<string, { calling?: boolean; ashby?: boolean }>();
  const gapsFor = (userId: string, role: 'admin' | 'interviewer') => store.liveAgentGaps(role === 'admin' ? null : userId);
  const inflight = new Map<string, Promise<{ attention: HikuAttention; cachedAt: number }>>();

  return {
    store,
    toolDeps(postCard) {
      return {
        unresolvedActions: (ctx: HikuToolContext) => opts.store.countUnresolvedActions(ctx.userId),
        agentGaps: (ctx: HikuToolContext) => gapsFor(ctx.userId, ctx.role === 'admin' ? 'admin' : 'interviewer'),
        overdueCallbacks: () => store.overdueCallbacks(new Date(opts.clock()).toISOString()),
        areasOff: (ctx: HikuToolContext) => areasByTurn.get(ctx.turnId),
        latestUserText: (ctx: HikuToolContext) => latestUserText(ctx.conversationId),
        postCard,
      };
    },
    endTurn(turnId) {
      areasByTurn.delete(turnId);
    },
    async personalFor({ userId, conversationId, turnId }) {
      const memoryOn = opts.config.capabilities.memory === true;
      const agentsOn = opts.config.capabilities.user_agents === true;
      if (!memoryOn && !agentsOn) return null;
      let memories = null;
      let agent = null;
      let chatText = '';
      try {
        const recent = await opts.store.listRecentMessages(conversationId, CHAT_TEXT_MESSAGES);
        chatText = recent.filter((m) => m.author === 'user').map((m) => m.body ?? '').join('\n');
      } catch {
        chatText = '';
      }
      if (memoryOn) {
        try {
          memories = await store.listMemories(userId);
        } catch {
          opts.log('hiku_mine_memory_unavailable');
        }
      }
      if (agentsOn) {
        try {
          agent = await store.getChatAgent(userId, conversationId);
          if (agent) {
            if (turnId) areasByTurn.set(turnId, { calling: agent.areas.calling !== true, ashby: agent.areas.ashby !== true });
            if (areasByTurn.size > 500) areasByTurn.delete(areasByTurn.keys().next().value as string);
            const id = agent.id;
            void store.touchAgent(userId, id, new Date(opts.clock()).toISOString()).catch(() => opts.log('hiku_mine_agent_touch_failed'));
          }
        } catch {
          // Review S2: fail closed. The user chose to narrow this chat; without the agent, only the always-tools.
          opts.log('hiku_mine_agent_unavailable');
          return agentUnavailablePersonal();
        }
      }
      const classOf = (name: string): HikuToolClass | null => opts.registry().get(name)?.class ?? null;
      return buildPersonal({ memories, agent, chatText, classOf });
    },
    async attention({ userId, role, session }) {
      const now = opts.clock();
      // Review N9: keyed by role too (a role change never serves the other role's list).
      const key = `${userId}:${role}`;
      const held = cache.get(key);
      // At most one build a minute per user (a refresh inside the minute gets the same answer), and one at a time.
      if (held && now - held.at < ATTENTION_CACHE_MS) return { attention: held.attention, cachedAt: held.at };
      const running = inflight.get(key);
      if (running) return running;
      const build = buildFresh(key, userId, role, session, now).finally(() => inflight.delete(key));
      inflight.set(key, build);
      return build;
    },
  };

  async function buildFresh(key: string, userId: string, role: 'admin' | 'interviewer', session: HikuTurnSession, now: number): Promise<{ attention: HikuAttention; cachedAt: number }> {
      const sessionId = `attention-${randomUUID()}`;
      opts.routes.openTurn(sessionId, { ...session, userId });
      try {
        const attention = await buildAttention({
          role,
          clock: opts.clock,
          call: (route, body, query) => opts.routes.call(route.method, route.template, {}, body, { turnId: sessionId, userId, callId: randomUUID() }, query),
          unresolvedActions: () => opts.store.countUnresolvedActions(userId),
          agentGaps: () => gapsFor(userId, role),
          overdueCallbacks: () => store.overdueCallbacks(new Date(opts.clock()).toISOString()),
          // Fixed source names and milliseconds only: which source was slow, when the list was.
          onTimings: (ms) => opts.log('hiku_attention_built', { code: Object.entries(ms).map(([k, v]) => `${k}=${v}`).join(' ') }),
        });
        cache.set(key, { at: now, attention });
        if (cache.size > 1_000) cache.delete(cache.keys().next().value as string);
        return { attention, cachedAt: now };
      } finally {
        opts.routes.closeTurn(sessionId);
      }
  }
}
