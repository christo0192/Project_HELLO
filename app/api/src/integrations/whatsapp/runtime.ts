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
 * Every switch is read per tick. Logs: codes and counts only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLoopScheduler, type LoopSchedulerHandle, type LoopSchedulerOptions } from '../../lib/scheduler.js';
import { createLogger } from '../../lib/logger.js';
import { supabase } from '../../lib/supabase.js';
import { runChatTick } from './chat-worker.js';
import { createWhatsappClient, type WhatsappClient } from './client.js';
import {
  loadWhatsappConfig,
  whatsappCanSend,
  whatsappFirstMessagesActive,
  whatsappPlanScope,
  whatsappRuntimeWanted,
  type WhatsappConfig,
} from './config.js';
import { runSenderTick } from './sender.js';
import { createSupabaseWhatsappStore, type WhatsappStore } from './store.js';

export const WHATSAPP_RUNTIME_BOUNDS = Object.freeze({
  senderPollMs: 15_000,
  reconcilePollMs: 60_000,
  chatPollMs: 10_000,
  reconcileBatch: 200,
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
}

export function createWhatsappRuntime(options: WhatsappRuntimeOptions = {}): WhatsappRuntimeHandle | null {
  const env = options.env ?? process.env;
  const config = (): WhatsappConfig => loadWhatsappConfig(env);
  if (!whatsappRuntimeWanted(config())) return null;
  const clock = options.clock ?? (() => new Date());
  const store = options.store ?? createSupabaseWhatsappStore(supabase as unknown as SupabaseClient);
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
      return worked;
    } catch {
      log('whatsapp_reconcile_throw', {});
      return false;
    }
  };

  const chatTick = async (): Promise<boolean> => {
    const c = config();
    if (!c.chatEnabled || !whatsappCanSend(c)) return false;
    try {
      const r = await runChatTick({ store, dailyTurns: c.chatDailyTurns, clock, log });
      return r.claimed > 0;
    } catch {
      log('whatsapp_chat_throw', {});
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
    ],
  });

  return {
    scheduler,
    async tickAll() {
      await senderTick();
      await chatTick();
      await reconcileTick();
    },
    async stop() {
      await scheduler.stop();
    },
  };
}
