/**
 * whatsapp/sender.ts: one pass of the WhatsApp sender (M050).
 *
 *   1. plan (only while first messages are active): queue warm notices and cold questions, or skip a
 *      warm notice with a code, in SQL (whatsapp_plan).
 *   2. claim: take queued messages (first messages and replies) as `sending`.
 *   3. send each through Meta and settle it: the Meta id is hashed at once, only the digest is stored.
 *   4. heartbeat, only when 1 and 2 answered ok and first messages are active: the warm gate waits
 *      for an unsent notice only while this heartbeat is fresh (W2), so a stopped sender never holds
 *      a warm call.
 *
 * Logs carry counts and codes only: never a number, a name, words or a Meta id.
 */
import { createHash } from 'node:crypto';
import type { WhatsappClient } from './client.js';
import type { WhatsappConfig } from './config.js';
import { renderReply } from './render.js';
import type { PlanScope, WhatsappStore } from './store.js';

export const sha256Hex = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex');

export interface SenderTickResult {
  planned: boolean;
  claimed: number;
  sent: number;
  failed: number;
  heartbeat: boolean;
}

export interface SenderDeps {
  store: WhatsappStore;
  client: WhatsappClient;
  config: () => WhatsappConfig;
  /** First messages may be planned now (switch, sender, dialable due read, live dialling). */
  firstMessagesActive: () => boolean;
  /** What the dialler would dial, read per tick (F8, F12). Default: no hold, pipeline scope. */
  planScope?: () => PlanScope;
  clock?: () => Date;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
}

/** The first word of the stored name; empty becomes "there" in the template (W18). */
export function firstNameOf(name: string | null): string {
  if (typeof name !== 'string') return '';
  return name.trim().split(/\s+/)[0] ?? '';
}

export const SENDER_BOUNDS = Object.freeze({ planLimit: 50, claimLimit: 20 });

export async function runSenderTick(deps: SenderDeps): Promise<SenderTickResult> {
  const clock = deps.clock ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  const config = deps.config();
  const active = deps.firstMessagesActive();
  const out: SenderTickResult = { planned: false, claimed: 0, sent: 0, failed: 0, heartbeat: false };
  let healthy = true;

  if (active) {
    const scope = deps.planScope?.() ?? { excludePhoneParsing: false, dialAllowlist: null };
    const plan = await deps.store.plan(clock().toISOString(), config.dailyCap, config.warmInFlight, SENDER_BOUNDS.planLimit, scope);
    out.planned = plan.status === 'ok';
    if (!out.planned) {
      healthy = false;
      log('whatsapp_plan_error', { code: String(plan.status) });
    }
  }

  const claim = await deps.store.claim(clock().toISOString(), SENDER_BOUNDS.claimLimit);
  if (claim.status !== 'ok') {
    healthy = false;
    log('whatsapp_claim_error', { code: claim.status });
  }
  out.claimed = claim.items.length;

  for (const m of claim.items) {
    const to = typeof m.phone_e164 === 'string' ? m.phone_e164 : '';
    let result;
    if (m.purpose === 'reply') {
      const reply = renderReply(m.reply_code, config.handoffContact, m.text);
      if (reply === null) {
        await deps.store.settle(m.message_id, 'failed', null, 'unknown_code', 'other', clock().toISOString());
        out.failed += 1;
        continue;
      }
      result = await deps.client.sendReply(to, m.thread_id, reply);
    } else {
      result = await deps.client.sendTemplate(to, m.lane, m.thread_id, firstNameOf(m.name), m.job_title);
    }
    const now = clock().toISOString();
    if (result.ok) {
      const settled = await deps.store.settle(m.message_id, 'sent', sha256Hex(result.messageId), null, null, now);
      if (settled.status !== 'ok') log('whatsapp_settle_error', { code: String(settled.status) });
      out.sent += 1;
    } else if (result.kind === 'unknown') {
      // We cannot know whether Meta accepted it (F11): a first message is never sent again by itself;
      // the database retries a reply as a transient failure.
      const code = result.code.replace(/[^a-z0-9_]/g, '_').slice(0, 48) || 'meta_unknown';
      const settled = await deps.store.settle(m.message_id, 'unknown', null, code, null, now);
      if (settled.status !== 'ok') log('whatsapp_settle_error', { code: String(settled.status) });
      out.failed += 1;
      log('whatsapp_send_unknown', { purpose: m.purpose, code });
    } else {
      const code = result.code.replace(/[^a-z0-9_]/g, '_').slice(0, 48) || 'meta_error';
      const settled = await deps.store.settle(m.message_id, 'failed', null, code, result.kind, now);
      if (settled.status !== 'ok') log('whatsapp_settle_error', { code: String(settled.status) });
      out.failed += 1;
      log('whatsapp_send_failed', { purpose: m.purpose, kind: result.kind, code });
    }
  }

  if (active && healthy) {
    const beat = await deps.store.heartbeat(clock().toISOString());
    out.heartbeat = beat.status === 'ok';
  }
  return out;
}
