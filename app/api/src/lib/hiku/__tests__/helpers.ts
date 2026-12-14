/**
 * Shared fixtures for the Hiku engine tests: fake read, draft and live tools, a reply builder and an
 * engine wired to the in-memory store and the scripted driver. No model call, no network.
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readHikuConfig, type HikuConfig, type HikuEnv } from '../config.js';
import { HikuEngine, type HikuTurnUser } from '../engine.js';
import { HikuEventBus } from '../events.js';
import { MemoryHikuStore } from '../memory-store.js';
import { buildSystemPrompt, loadSystemPromptText } from '../render.js';
import { ScriptedDriver, type ScriptedOutcome } from '../scripted-driver.js';
import { HikuToolRegistry, type HikuToolDefinition } from '../tools/registry.js';

/**
 * The Hiku tables migration, read by the SQL pin tests. The ONE place its file name is written, so a
 * renumbering is a one-line change.
 */
export const HIKU_MIGRATION_URL = new URL('../../../../../supabase/migrations/0196_hiku_chat_tables.sql', import.meta.url);

/** A config for tests and fixtures: the defaults, switched on, everyone in the pilot, with overrides. */
export function hikuTestConfig(overrides: HikuEnv = {}): HikuConfig {
  return readHikuConfig({ HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: '*', ...overrides }).config;
}

export const USER_ID = '11111111-1111-4111-8111-111111111111';
export const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
export const MAPPING_ID = '33333333-3333-4333-8333-333333333333';

export interface FakeToolState {
  readCalls: number;
  draftCalls: number;
  liveHandlerCalls: number;
  livePreviewCalls: number;
  docText: string;
  /** When set, `test.slow_read` waits for it. */
  slowGate: Promise<void> | null;
  slowStarted: (() => void) | null;
  /** When set, `test.go_live`'s preview waits for it. */
  previewGate: Promise<void> | null;
  previewStarted: (() => void) | null;
}

export function newToolState(): FakeToolState {
  return { readCalls: 0, draftCalls: 0, liveHandlerCalls: 0, livePreviewCalls: 0, docText: 'A plain job description.', slowGate: null, slowStarted: null, previewGate: null, previewStarted: null };
}

export function fakeTools(state: FakeToolState): HikuToolDefinition[] {
  return [
    {
      name: 'test.read_agents',
      class: 'read',
      roles: ['admin', 'interviewer'],
      capability: 'reads',
      description: 'Lists agents (test tool).',
      input: z.object({ limit: z.number().int().min(1).max(50).optional() }).strict(),
      label: 'Reading the agents',
      handler: async () => {
        state.readCalls += 1;
        return {
          status: 'ok',
          httpStatus: 200,
          raw: { roles: [{ id: 'r1', title: 'Data Analyst', owner_email: 'someone' + String.fromCharCode(64) + 'example.test', phone: '+15550000000' }] },
        };
      },
      // Allow-list: id and title only; never the owner's e-mail or a phone number.
      shaper: (raw) => ({ data: { agents: ((raw as { roles: Array<{ id: string; title: string }> }).roles).map((r) => ({ id: r.id, title: r.title })) } }),
    },
    {
      name: 'test.read_doc',
      class: 'read',
      roles: ['admin', 'interviewer'],
      capability: 'reads',
      description: 'Reads a document written by someone else (test tool).',
      input: z.object({}).strict(),
      label: 'Reading the document',
      handler: async () => {
        state.readCalls += 1;
        return { status: 'ok', raw: { text: state.docText } };
      },
      shaper: (raw) => ({ data: { document: 'see untrusted block' }, untrusted: [{ source: 'jd', text: (raw as { text: string }).text }] }),
    },
    {
      name: 'test.admin_read',
      class: 'read',
      roles: ['admin'],
      capability: 'reads',
      description: 'An admin-only read (test tool).',
      input: z.object({}).strict(),
      label: 'Reading admin data',
      handler: async () => {
        state.readCalls += 1;
        return { status: 'ok', raw: { ok: true } };
      },
      shaper: () => ({ data: { ok: true } }),
    },
    {
      name: 'test.slow_read',
      class: 'read',
      roles: ['admin', 'interviewer'],
      capability: 'reads',
      description: 'A read that waits for the test (test tool).',
      input: z.object({}).strict(),
      label: 'Reading slowly',
      handler: async () => {
        state.readCalls += 1;
        state.slowStarted?.();
        if (state.slowGate) await state.slowGate;
        return { status: 'ok', raw: { done: true } };
      },
      shaper: () => ({ data: { done: true } }),
    },
    {
      name: 'test.rate_limited',
      class: 'read',
      roles: ['admin', 'interviewer'],
      capability: 'reads',
      description: 'A read whose route answers 429 (test tool).',
      input: z.object({}).strict(),
      label: 'Reading a busy route',
      handler: async () => ({ status: 'rate_limited', retryAfterS: 30 }),
      shaper: () => ({ data: {} }),
    },
    {
      name: 'test.save_draft',
      class: 'draft',
      roles: ['admin', 'interviewer'],
      capability: 'writes',
      description: 'Saves a draft nobody can reach yet (test tool).',
      input: z.object({ title: z.string().min(1).max(100) }).strict(),
      label: 'Saving a draft',
      labelFor: (args: { title: string }) => `Saving the draft ${args.title}`,
      handler: async (args: { title: string }) => {
        state.draftCalls += 1;
        return { status: 'ok', httpStatus: 201, raw: { id: 'd1', title: args.title } };
      },
      shaper: (raw) => ({ data: { id: (raw as { id: string }).id, saved: true } }),
    },
    {
      name: 'test.slow_draft',
      class: 'draft',
      roles: ['admin', 'interviewer'],
      capability: 'writes',
      description: 'A draft save that waits for the test (test tool).',
      input: z.object({}).strict(),
      label: 'Saving slowly',
      handler: async () => {
        state.draftCalls += 1;
        state.slowStarted?.();
        if (state.slowGate) await state.slowGate;
        return { status: 'ok', raw: { id: 'd2' } };
      },
      shaper: () => ({ data: { saved: true } }),
    },
    {
      name: 'test.go_live',
      class: 'live',
      roles: ['admin'],
      capability: 'ashby_go_live',
      description: 'Puts a mapping live; needs the user to confirm a card (test tool).',
      input: z.object({ mapping_id: z.string().uuid() }).strict(),
      label: 'Go live',
      materialFields: ['would_admit'],
      confirmLabel: 'Go live',
      preview: async (args: { mapping_id: string }) => {
        state.livePreviewCalls += 1;
        state.previewStarted?.();
        if (state.previewGate) await state.previewGate;
        return { preview: { mapping_id: args.mapping_id, job: 'Data Analyst', would_admit: 0 }, material: { would_admit: 0 } };
      },
      handler: async () => {
        state.liveHandlerCalls += 1;
        return { status: 'ok', raw: { executed: true } };
      },
      shaper: () => ({ data: { executed: true } }),
    },
    {
      name: 'test.pause_calls',
      class: 'live',
      roles: ['admin', 'interviewer'],
      capability: 'dialler_control',
      description: 'Pauses calls; needs a card (test tool, switch off by default).',
      input: z.object({}).strict(),
      label: 'Pause calls',
      materialFields: ['running'],
      confirmLabel: 'Pause calls',
      preview: async () => {
        state.livePreviewCalls += 1;
        return { preview: { running: true }, material: { running: true } };
      },
      handler: async () => {
        state.liveHandlerCalls += 1;
        return { status: 'ok', raw: {} };
      },
      shaper: () => ({ data: {} }),
    },
  ];
}

/** A model reply: prose, then exactly one hiku-actions block. */
export function reply(
  say: string,
  actions: { ask?: string[]; tool_calls?: Array<{ tool: string; args: Record<string, unknown> }>; end_turn?: boolean } = {},
): string {
  const block = {
    ask: actions.ask ?? [],
    tool_calls: actions.tool_calls ?? [],
    end_turn: actions.end_turn ?? !(actions.tool_calls && actions.tool_calls.length > 0),
  };
  return `${say}\n\n\`\`\`hiku-actions\n${JSON.stringify(block)}\n\`\`\`\n`;
}

export interface SetupOptions {
  outcomes?: ScriptedOutcome[];
  env?: HikuEnv;
  role?: HikuTurnUser['role'];
  userId?: string;
  firstName?: string;
  tools?: (state: FakeToolState) => HikuToolDefinition[];
  timing?: { renewEveryMs?: number; renewTimeoutMs?: number; claimRetryMs?: number; cancelPollMs?: number; toolTimeoutMs?: number };
  clock?: () => number;
  machineId?: string;
}

export function setup(options: SetupOptions = {}) {
  const config = hikuTestConfig({ HIKU_WRITES_ENABLED: 'true', HIKU_ASHBY_GO_LIVE_ENABLED: 'true', ...options.env });
  const store = new MemoryHikuStore();
  const toolState = newToolState();
  const registry = new HikuToolRegistry((options.tools ?? fakeTools)(toolState));
  const systemPrompt = buildSystemPrompt(loadSystemPromptText(), registry);
  const driver = new ScriptedDriver(options.outcomes ?? []);
  const events = new HikuEventBus();
  const engine = new HikuEngine({
    config,
    store,
    driver,
    registry,
    systemPrompt,
    events,
    machineId: options.machineId ?? 'test-machine',
    clock: options.clock,
    timing: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0, ...options.timing },
  });
  const user: HikuTurnUser = { id: options.userId ?? USER_ID, role: options.role ?? 'admin', firstName: options.firstName ?? 'Dana Tester' };
  const conversation = store.addConversation({ ownerId: user.id, kind: 'setup_christy' });

  async function post(text: string, conversationId = conversation.id) {
    await store.appendMessage({ conversationId, author: 'user', kind: 'text', body: text, clientMessageId: randomUUID() });
  }

  async function send(text: string, conversationId = conversation.id) {
    await post(text, conversationId);
    const queued = await engine.enqueue({ conversationId, userId: user.id, trigger: 'message' });
    if (queued.status !== 'queued') throw new Error(`not queued: ${queued.status}`);
    return engine.runTurn({ turnId: queued.turnId, user });
  }

  const hikuMessages = (conversationId = conversation.id) => store.messagesOf(conversationId).filter((m) => m.author !== 'user');
  const lastMessage = (conversationId = conversation.id) => {
    const list = store.messagesOf(conversationId);
    return list[list.length - 1];
  };

  return { config, store, registry, systemPrompt, driver, events, engine, user, conversation, toolState, post, send, hikuMessages, lastMessage };
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
