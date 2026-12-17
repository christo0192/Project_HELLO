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
 *                       (chat-worker.ts).
 *
 * M052 Lexy, inside the same runtime (nothing new is built while WhatsApp is not configured):
 *   - the sender also plans and sends Lexy's invites and reminders (lexy-sender.ts), with the Ashby
 *     pre-flight before each one (lexy-preflight.ts; one attempt, 5 s, the existing ASHBY_API_KEY);
 *   - the reconcile loop also runs whatsapp_lexy_reconcile (booked, reminders due, expiry);
 *   - the chat loop also runs Lexy's chat (lexy-chat-worker.ts), and lists the question behind each of
 *     Christy's handoffs (the approved "no detail" line) for staff, as Lexy's are;
 *   - whatsapp-lexy-auto (15 s) and whatsapp-lexy-sweep (30 min): the automatic R1 trigger
 *     (lexy-auto.ts), which does nothing while the lexy_auto switch is off.
 *
 * Every switch is read per tick. Logs: codes and counts only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLoopScheduler, type LoopSchedulerHandle, type LoopSchedulerOptions } from '../../lib/scheduler.js';
import { createLogger } from '../../lib/logger.js';
import { supabase } from '../../lib/supabase.js';
import { createAshbyClient } from '../ashby/client.js';
import { loadAshbyRuntimeConfig } from '../ashby/config.js';
import { createR1PublicMatchFactsStore } from '../../lib/r1/meet/public/match-facts-store.js';
import { runChatTick } from './chat-worker.js';
import { createWhatsappClient, type WhatsappClient } from './client.js';
import {
  loadWhatsappConfig,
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
import { createSupabaseLexyStore, createSupabaseWhatsappStore, type LexyStore, type WhatsappStore } from './store.js';

export const WHATSAPP_RUNTIME_BOUNDS = Object.freeze({
  senderPollMs: 15_000,
  reconcilePollMs: 60_000,
  chatPollMs: 10_000,
  reconcileBatch: 200,
  lexyAutoPollMs: 15_000,
  lexySweepPollMs: 30 * 60_000,
});

/** The automatic R1 trigger's two loops (lexy-auto.ts, Builder 1). Each answers true when it did work. */
export interface LexyAutoLoops {
  workerTick(): Promise<boolean>;
  sweepTick(): Promise<boolean>;
}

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
  lexyAuto?: LexyAutoLoops | null;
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
      if (kind === 'handoff' && settled.status === 'ok') {
        const listed = await lexyStore.openQuestionAdd(threadId, 'other', now);
        if (!listed) log('whatsapp_open_question_error', {});
      }
      return settled;
    },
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
  const lexyAuto: LexyAutoLoops | null = options.lexyAuto === undefined ? null : options.lexyAuto;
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

  const reconcileTick = async (): Promise<boolean> => {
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

  const chatTick = async (): Promise<boolean> => {
    const c = config();
    if (!c.chatEnabled || !whatsappCanSend(c)) return false;
    try {
      const r = await runChatTick({ store: withHandoffQuestions(store, lexyStore, log), dailyTurns: c.chatDailyTurns, clock, log });
      let lexyClaimed = 0;
      try {
        lexyClaimed = (await runLexyChatTick({ store: lexyStore, dailyTurns: c.chatDailyTurns, clock, log })).claimed;
      } catch {
        log('whatsapp_lexy_chat_throw', {});
      }
      return r.claimed > 0 || lexyClaimed > 0;
    } catch {
      log('whatsapp_chat_throw', {});
      return false;
    }
  };

  const lexyAutoTick = async (): Promise<boolean> => {
    if (lexyAuto === null) return false;
    try {
      return await lexyAuto.workerTick();
    } catch {
      log('whatsapp_lexy_auto_throw', {});
      return false;
    }
  };

  const lexySweepTick = async (): Promise<boolean> => {
    if (lexyAuto === null) return false;
    try {
      return await lexyAuto.sweepTick();
    } catch {
      log('whatsapp_lexy_sweep_throw', {});
      return false;
    }
  };

  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'whatsapp',
    loops: [
      { name: 'whatsapp-sender', intervalMs: WHATSAPP_RUNTIME_BOUNDS.senderPollMs, idleCeilingMs: 60_000, tick: senderTick },
      { name: 'whatsapp-reconcile', intervalMs: WHATSAPP_RUNTIME_BOUNDS.reconcilePollMs, idleCeilingMs: 60_000, tick: reconcileTick },
      { name: 'whatsapp-chat', intervalMs: WHATSAPP_RUNTIME_BOUNDS.chatPollMs, idleCeilingMs: 60_000, tick: chatTick },
      { name: 'whatsapp-lexy-auto', intervalMs: WHATSAPP_RUNTIME_BOUNDS.lexyAutoPollMs, idleCeilingMs: 60_000, tick: lexyAutoTick },
      { name: 'whatsapp-lexy-sweep', intervalMs: WHATSAPP_RUNTIME_BOUNDS.lexySweepPollMs, idleCeilingMs: WHATSAPP_RUNTIME_BOUNDS.lexySweepPollMs, tick: lexySweepTick },
    ],
  });

  return {
    scheduler,
    async tickAll() {
      await senderTick();
      await chatTick();
      await reconcileTick();
      await lexyAutoTick();
    },
    async stop() {
      await scheduler.stop();
    },
  };
}
