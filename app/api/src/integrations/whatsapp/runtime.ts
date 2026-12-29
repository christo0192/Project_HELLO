/**
 * whatsapp/runtime.ts: the WhatsApp loops (M050).
 *
 * WITH THE SHIPPED DEFAULTS THIS CONSTRUCTS NOTHING: `createWhatsappRuntime` returns null unless
 * WHATSAPP_ENABLED is true, or a sender (token and number id) or the webhook secrets are set. Building
 * it does no I/O; nothing runs until `scheduler.start()`.
 *
 *   whatsapp-sender     every 15 s while a sender is configured: plans first messages (only while
 *                       WHATSAPP_ENABLED, PHONE_DUE_READ_MODE=dialable and live dialling; only rows
 *                       the dialler would dial, F8/F12), sends queued messages and
 *                       replies, beats the heartbeat (sender.ts).
 *   whatsapp-reconcile  every 60 s: stuck sends become unknown, expired rows close, final cold
 *                       verdicts close their calls, STOP confirmations expire, retention (W7).
 *   whatsapp-chat       every 10 s while WHATSAPP_CHAT_ENABLED and a sender: the model's turns
 *                       (chat-worker.ts); with WHATSAPP_TAP_ENABLED also the Call me now offer (M053).
 *   whatsapp-source-check  every quarter hour, only while WHATSAPP_SOURCES_ENABLED (with Bot knowledge on): the
 *                       daily check of live Sources links, 01:00 to 06:00 IST (source-watch.ts, M067). Off: no loop.
 *
 * M052 Lexy, inside the same runtime (nothing new is built while WhatsApp is not configured):
 *   - the sender also plans and sends Lexy's invites and reminders (lexy-sender.ts), with the Ashby
 *     pre-flight before each one (lexy-preflight.ts; one attempt, 5 s, the existing ASHBY_API_KEY);
 *   - the reconcile loop also runs whatsapp_lexy_reconcile (booked, reminders due, expiry);
 *   - the chat loop also runs Lexy's chat (lexy-chat-worker.ts), and lists the question behind each of
 *     Christy's handoffs (the approved "no detail" line) for staff, as Lexy's are;
 * The automatic R1 trigger (lexy-auto.ts) runs in the Ashby runtime (ashby/runtime-workers.ts), next to
 * the signal worker and the Ashby client it needs, not here: one place, so it never runs twice.
 *
 * Every switch is read per tick. Logs: codes and counts only.
 *
 * Simulation 2026-12-22 (reply speed): the chat loop is woken by `whatsapp:chat` (the webhook stored a typed
 * message for the chat) and the sender by `whatsapp:sender` (a chat turn settled with a reply queued, or the
 * webhook's action queued a fixed reply), through the process wake bus. Only with LOOP_WAKE_MODE=on, and only
 * on the machine that got the webhook; the timers stay as the fallback, so a missed wake costs exactly the
 * old delay.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { BEAT_PERIOD_MS, createLoopScheduler, type LoopSchedulerHandle, type LoopSchedulerOptions } from '../../lib/scheduler.js';
import { createLogger } from '../../lib/logger.js';
import { wake } from '../../lib/wake-bus.js';
import { supabase } from '../../lib/supabase.js';
import { createAshbyClient } from '../ashby/client.js';
import { loadAshbyRuntimeConfig } from '../ashby/config.js';
import { createR1PublicMatchFactsStore } from '../../lib/r1/meet/public/match-facts-store.js';
import { runChatTick } from './chat-worker.js';
import { createWhatsappClient, type WhatsappClient } from './client.js';
import {
  loadWhatsappConfig,
  sourcesArmed,
  whatsappCanSend,
  whatsappFirstMessagesActive,
  whatsappLexyFirstMessagesActive,
  whatsappPlanScope,
  whatsappRuntimeWanted,
  type WhatsappConfig,
} from './config.js';
import { runLexyChatTick } from './lexy-chat-worker.js';
import { runLexyPreflight, type LexyPreflightResult } from './lexy-preflight.js';
import { lexyBookingState, type LexyBooking } from './lexy-sender.js';
import { runSenderTick } from './sender.js';
import { createSupabaseLexyStore, createSupabaseWhatsappStore, type Json, type LexyStore, type WhatsappStore } from './store.js';
import { inboundTicks, type TickMemory } from './natural-ticks.js';
import { wakeChatAfterQuiet, withNaturalLexyTurns, withNaturalTurns } from './natural-turns.js';
import { knowledgeReader, knowledgeUnreadLogDue, knowledgeWithPagesReader } from './knowledge.js';
import { createSupabaseKnowledgeStore, type KnowledgeStore } from './knowledge-store.js';
import { sharedSourceQueue, type SourceQueue } from './source-queue.js';
import { sourceReader } from './source-reader.js';
import { createSupabaseSourceStore, type SourceStore, type SourceTurnStore } from './source-store.js';
import { createSourceWatch } from './source-watch.js';

export const WHATSAPP_RUNTIME_BOUNDS = Object.freeze({
  senderPollMs: 15_000,
  reconcilePollMs: 60_000,
  chatPollMs: 10_000,
  sourceCheckPollMs: BEAT_PERIOD_MS,
  reconcileBatch: 200,
});

/** The wake keys each WhatsApp loop subscribes to (simulation 2026-12-22). The reconcile loop keeps its timer. */
export const WHATSAPP_LOOP_WAKE_KEYS = Object.freeze({
  'whatsapp-sender': Object.freeze(['whatsapp:sender'] as const),
  'whatsapp-chat': Object.freeze(['whatsapp:chat'] as const),
});

export interface WhatsappRuntimeHandle {
  scheduler: LoopSchedulerHandle;
  tickAll(): Promise<void>;
  stop(): Promise<void>;
}

export interface WhatsappRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  store?: WhatsappStore;
  client?: WhatsappClient;
  clock?: () => Date;
  scheduler?: Partial<LoopSchedulerOptions>;
  /** M052 test seams. */
  lexyStore?: LexyStore;
  lexyBooking?: () => LexyBooking;
  lexyPreflight?: ((ashbyApplicationId: string | null | undefined) => Promise<LexyPreflightResult>) | null;
  /** Test seam: what a chat settle calls to wake the sender. Default: the process wake bus `whatsapp:sender`. */
  wakeSender?: () => void;
  /** 0268 test seam: what a sent "I'll call you" wakes. Default: the process wake bus `phone:due`. */
  wakeDue?: () => void;
  /** M057 test seam: the Bot knowledge reads (one per chat turn). */
  knowledgeStore?: Pick<KnowledgeStore, 'forThread' | 'forInvite'>;
  /** M067 test seam: the claim and the reading queue of the daily check. */
  sources?: { store: Pick<SourceStore, 'checkClaim'>; queue: Pick<SourceQueue, 'check'> };
  /** M067 test seam: the live page sections (one read per chat turn, side by side with the notes). */
  sourceTurns?: Pick<SourceTurnStore, 'forThread' | 'forInvite'>;
  /** M066 test seams: the raw ids for the ticks, and what wakes the chat loop after the quiet wait. */
  ticks?: TickMemory;
  wakeChatLater?: () => void;
}

/**
 * Christy's handoff answers the approved "no detail" line: list the question for staff too (design 4.7,
 * both bots; Lexy's are listed by her settle in SQL). Best effort: the reply has gone either way.
 */
export function withHandoffQuestions(
  store: WhatsappStore,
  lexyStore: Pick<LexyStore, 'openQuestionAdd'>,
  log: (event: string, fields: Record<string, string | number | boolean>) => void,
): WhatsappStore {
  return {
    ...store,
    chatSettle: async (threadId, claimedAt, kind, text, action, now) => {
      const settled = await store.chatSettle(threadId, claimedAt, kind, text, action, now);
      // Simulation round S1: a handoff that kept her words settles as a reply marked handoff; list it too.
      // M066: `sent: 'none'` = they said stop or not interested while it was written: nothing went, nothing to list.
      if ((kind === 'handoff' || (kind === 'reply' && action === 'handoff')) && settled.status === 'ok' && !(settled.sent === 'none' && settled.action === 'none')) {
        const listed = await lexyStore.openQuestionAdd(threadId, 'other', now);
        if (!listed) log('whatsapp_open_question_error', {});
      }
      return settled;
    },
  };
}

/**
 * Wake the sender after a chat settle that queued something (`status` ok and anything but `none` sent), so
 * the reply goes now instead of at the sender's next timer. Never throws; with wakes off it does nothing.
 */
export function wakeSenderAfterSettle(settled: { status?: unknown; sent?: unknown } | null | undefined, wakeSender: () => void): void {
  try {
    if (settled !== null && typeof settled === 'object' && settled.status === 'ok' && settled.sent !== 'none') wakeSender();
  } catch {
    /* a wake never breaks a settle */
  }
}

/** The store with every chat settle followed by a sender wake (Christy's two settles; Lexy's below). */
export function withSenderWake(store: WhatsappStore, wakeSender: () => void): WhatsappStore {
  const out: WhatsappStore = {
    ...store,
    chatSettle: async (...a) => {
      const r = await store.chatSettle(...a);
      wakeSenderAfterSettle(r, wakeSender);
      return r;
    },
  };
  if (typeof store.chatSettleTap === 'function') {
    const settleTap = store.chatSettleTap.bind(store);
    out.chatSettleTap = async (...a) => {
      const r = await settleTap(...a);
      wakeSenderAfterSettle(r, wakeSender);
      return r;
    };
  }
  // M063: a booking settle queues a reply (an ask, a list, or the no-booking line): wake the sender too.
  if (typeof store.chatSettleBook === 'function') {
    const settleBook = store.chatSettleBook.bind(store);
    out.chatSettleBook = async (...a) => {
      const r = await settleBook(...a);
      wakeSenderAfterSettle(r, wakeSender);
      return r;
    };
  }
  // N70: a fixed text with the AI line in front of it.
  const { settleLed } = store;
  if (typeof settleLed === 'function') {
    out.settleLed = async (...a) => {
      const r = await settleLed(...a);
      wakeSenderAfterSettle(r, wakeSender);
      return r;
    };
  }
  return out;
}

export function withLexySenderWake(store: LexyStore, wakeSender: () => void): LexyStore {
  const { settleLed } = store;
  const woken = async (settle: Promise<Json>): Promise<Json> => {
    const r = await settle;
    wakeSenderAfterSettle(r, wakeSender);
    return r;
  };
  return {
    ...store,
    chatSettle: (...a) => woken(store.chatSettle(...a)),
    ...(typeof settleLed === 'function' ? { settleLed: (...a: Parameters<typeof settleLed>) => woken(settleLed(...a)) } : {}),
  };
}

/** M066 (N15): the ticks call of one turn: once, not awaited, never throws; codes only. */
export function showTypingWith(
  client: Pick<WhatsappClient, 'showTyping'>,
  ticks: TickMemory,
  clock: () => Date,
  log: (event: string, fields: Record<string, string | number | boolean>) => void,
): (midSha: string | null) => void {
  return (midSha) => {
    try {
      const id = ticks.take(midSha, clock().getTime());
      if (id === null || typeof client.showTyping !== 'function') return;
      void client.showTyping(id).then((ok) => { if (!ok) log('whatsapp_typing_not_sent', {}); }, () => undefined);
    } catch {
      /* ticks never break a turn */
    }
  };
}

export function createWhatsappRuntime(options: WhatsappRuntimeOptions = {}): WhatsappRuntimeHandle | null {
  const env = options.env ?? process.env;
  const config = (): WhatsappConfig => loadWhatsappConfig(env);
  if (!whatsappRuntimeWanted(config())) return null;
  const clock = options.clock ?? (() => new Date());
  const store = options.store ?? createSupabaseWhatsappStore(supabase as unknown as SupabaseClient);
  const lexyStore = options.lexyStore ?? createSupabaseLexyStore(supabase as unknown as SupabaseClient);
  const lexyBooking = options.lexyBooking ?? lexyBookingState;
  const knowledgeStore = options.knowledgeStore ?? createSupabaseKnowledgeStore(supabase as unknown as SupabaseClient);
  // M057: one read per turn, by thread (Christy) or invite (Lexy); built once, used only while the env arm is on.
  const christyKnowledge = knowledgeReader((id) => knowledgeStore.forThread(id));
  const lexyKnowledge = knowledgeReader((id) => knowledgeStore.forInvite(id));
  // M067 (S3): the notes and the live page sections side by side; used only while Sources is armed (read per tick).
  const sourceTurns = options.sourceTurns ?? createSupabaseSourceStore(supabase as unknown as SupabaseClient);
  const pagesUnread = (event: string) => (code: string): void => {
    if (knowledgeUnreadLogDue(event, code, clock().getTime())) log(event, { code });
  };
  const christySources = knowledgeWithPagesReader(christyKnowledge, (id) => sourceTurns.forThread(id), pagesUnread('whatsapp_chat_sources_unread'));
  const lexySources = knowledgeWithPagesReader(lexyKnowledge, (id) => sourceTurns.forInvite(id), pagesUnread('whatsapp_lexy_chat_sources_unread'));
  // The Ashby pre-flight: built per call from the existing key (none configured = Lexy waits).
  const lexyPreflight = (): ((id: string | null | undefined) => Promise<LexyPreflightResult>) | null => {
    if (options.lexyPreflight !== undefined) return options.lexyPreflight;
    const ashby = loadAshbyRuntimeConfig(env);
    if (!ashby.apiKeyConfigured) return null;
    const client = createAshbyClient({ apiKey: ashby.apiKey, maxAttempts: 1, timeoutMs: 5000 });
    const facts = createR1PublicMatchFactsStore(supabase);
    const requireR1Stage = lexyBooking().requireR1Stage;
    return (id) => runLexyPreflight({ ashby: client, facts: (views, req) => facts.facts(views, req), requireR1Stage }, id);
  };

  const logger = createLogger('whatsapp');
  const log = (event: string, fields: Record<string, string | number | boolean>): void => {
    const code = typeof fields.code === 'string' ? fields.code : typeof fields.kind === 'string' ? fields.kind : undefined;
    logger.warn('unknown_event', {
      error_category: event,
      ...(code !== undefined ? { error_type: code.slice(0, 48) } : {}),
    });
  };

  const senderTick = async (): Promise<boolean> => {
    const c = config();
    if (!whatsappCanSend(c)) return false;
    try {
      const client = options.client ?? createWhatsappClient(c);
      const r = await runSenderTick({
        store,
        client,
        config: () => c,
        firstMessagesActive: () => whatsappFirstMessagesActive(c, env),
        planScope: () => whatsappPlanScope(env),
        clock,
        log,
        onCallTold: options.wakeDue ?? (() => { wake('phone:due'); }),
        lexy: {
          store: lexyStore,
          active: () => whatsappLexyFirstMessagesActive(c),
          booking: lexyBooking,
          preflight: lexyPreflight(),
        },
      });
      return r.claimed > 0;
    } catch {
      log('whatsapp_sender_throw', {});
      return false;
    }
  };

  // M066 (0260): "Are you not interested in this role?" that nobody answered. It runs here, not in the chat, and never
  // asks WHATSAPP_NATURAL_ENABLED: the database switch alone holds those calls, so it alone decides (0 while it is off).
  const naturalExpireTick = async (): Promise<boolean> => {
    if (store.naturalExpire === undefined) return false;
    try {
      const r = await store.naturalExpire(clock().toISOString());
      if (r.status !== 'ok' && r.status !== 'not_deployed') log('whatsapp_natural_expire_error', { code: r.status });
      return r.settled > 0;
    } catch {
      log('whatsapp_natural_expire_throw', {});
      return false;
    }
  };

  const reconcileOnce = async (): Promise<boolean> => {
    try {
      const r = await store.reconcile(clock().toISOString(), WHATSAPP_RUNTIME_BOUNDS.reconcileBatch);
      if (r.status !== 'ok') {
        log('whatsapp_reconcile_error', { code: String(r.status) });
        return false;
      }
      const worked = ['unknown', 'expired', 'closed', 'confirm_expired', 'not_asked'].some((k) => Number(r[k]) > 0);
      // Lexy's own pass (0222): booked, reminders due, expiry. Not deployed yet: nothing to do.
      const lr = await lexyStore.reconcile(clock().toISOString(), WHATSAPP_RUNTIME_BOUNDS.reconcileBatch);
      if (lr.status !== 'ok' && lr.status !== 'not_deployed') log('whatsapp_lexy_reconcile_error', { code: String(lr.status) });
      const lexyWorked = lr.status === 'ok'
        && ['booked', 'reopened', 'interviewed', 'booked_msgs', 'expired', 'stopped', 'closed_application', 'undeliverable', 'held']
          .some((k) => Number(lr[k]) > 0);
      return worked || lexyWorked;
    } catch {
      log('whatsapp_reconcile_throw', {});
      return false;
    }
  };

  // Its own step: an error of the reconcile never keeps it from running, nor the other way round.
  const reconcileTick = async (): Promise<boolean> => {
    const expired = await naturalExpireTick();
    return (await reconcileOnce()) || expired;
  };

  const wakeSender = options.wakeSender ?? (() => { wake('whatsapp:sender'); });

  const ticks = options.ticks ?? inboundTicks;
  const wakeChatLater = options.wakeChatLater ?? (() => { wakeChatAfterQuiet(() => { wake('whatsapp:chat'); }); });

  const chatTick = async (): Promise<boolean> => {
    const c = config();
    if (!c.chatEnabled || !whatsappCanSend(c)) return false;
    try {
      // M053: the Call me now offer only while WHATSAPP_TAP_ENABLED (read per tick, like every switch).
      // M057: knowledge is read only while WHATSAPP_KNOWLEDGE_ENABLED is not "false" (default on); off, the
      // workers get no reader and make no extra call.
      const knowledgeOn = c.knowledgeEnabled === true;
      // M067: the page sections too, only while WHATSAPP_SOURCES_ENABLED (default off); off, no extra read.
      const sourcesOn = sourcesArmed(c);
      // M066: 0260's claim and settle, and the ticks, only while WHATSAPP_NATURAL_ENABLED (read per tick).
      const natural = c.naturalEnabled === true;
      const typing = natural ? { showTyping: showTypingWith(options.client ?? createWhatsappClient(c), ticks, clock, log) } : {};
      const r = await runChatTick({
        store: withSenderWake(withHandoffQuestions(natural ? withNaturalTurns(store, wakeChatLater) : store, lexyStore, log), wakeSender),
        dailyTurns: c.chatDailyTurns,
        tapEnabled: c.tapEnabled === true,
        ...(knowledgeOn ? { knowledgeFor: sourcesOn ? christySources : christyKnowledge } : {}),
        // M063: "book a call time" only while WHATSAPP_BOOK_ENABLED (read per tick); off, no extra read.
        ...(c.bookEnabled === true
          ? { bookEnabled: true, bookExcludePhoneParsing: () => whatsappPlanScope(env).excludePhoneParsing }
          : {}),
        ...typing,
        clock,
        log,
      });
      let lexyClaimed = 0;
      try {
        lexyClaimed = (await runLexyChatTick({
          store: withLexySenderWake(natural ? withNaturalLexyTurns(lexyStore, wakeChatLater) : lexyStore, wakeSender),
          canSendLink: () => lexyBooking().bookUrl !== null,
          dailyTurns: c.chatDailyTurns,
          ...(knowledgeOn ? { knowledgeFor: sourcesOn ? lexySources : lexyKnowledge } : {}),
          ...typing,
          clock,
          log,
        })).claimed;
      } catch {
        log('whatsapp_lexy_chat_throw', {});
      }
      return r.claimed > 0 || lexyClaimed > 0;
    } catch {
      log('whatsapp_chat_throw', {});
      return false;
    }
  };

  // M067: built only while Sources is armed. The queue is the process's one queue, which index.ts closes first.
  const sourceCheckTick = sourcesArmed(config())
    ? createSourceWatch({
        ...(options.sources ?? { store: createSupabaseSourceStore(supabase as unknown as SupabaseClient), queue: sharedSourceQueue(sourceReader) }),
        armed: () => sourcesArmed(config()),
        clock,
        log: (code) => log('whatsapp_source_read', { code }),
      })
    : null;

  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'whatsapp',
    loops: [
      { name: 'whatsapp-sender', intervalMs: WHATSAPP_RUNTIME_BOUNDS.senderPollMs, idleCeilingMs: 60_000, tick: senderTick, wakeKeys: WHATSAPP_LOOP_WAKE_KEYS['whatsapp-sender'] },
      { name: 'whatsapp-reconcile', intervalMs: WHATSAPP_RUNTIME_BOUNDS.reconcilePollMs, idleCeilingMs: 60_000, tick: reconcileTick },
      { name: 'whatsapp-chat', intervalMs: WHATSAPP_RUNTIME_BOUNDS.chatPollMs, idleCeilingMs: 60_000, tick: chatTick, wakeKeys: WHATSAPP_LOOP_WAKE_KEYS['whatsapp-chat'] },
      // On the shared quarter hours, not on its interval: the default interval mode would run it every minute.
      ...(sourceCheckTick === null ? [] : [{
        name: 'whatsapp-source-check', intervalMs: WHATSAPP_RUNTIME_BOUNDS.sourceCheckPollMs, beatOffsetMs: 10_000, tick: sourceCheckTick,
      }]),
    ],
  });

  return {
    scheduler,
    async tickAll() {
      await senderTick();
      await chatTick();
      await reconcileTick();
      await sourceCheckTick?.();
    },
    async stop() {
      await scheduler.stop();
    },
  };
}
