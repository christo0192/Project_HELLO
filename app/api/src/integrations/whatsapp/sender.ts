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
 * M052, Lexy (lexy-sender.ts), when `lexy` is given:
 *   0. one count read: today's Lexy first messages; Christy's planner gets the total cap less these
 *      (design 5.3). Unreadable or not deployed: 0, so Christy works exactly as before.
 *   1b. after Christy's plan, Lexy's (reminders, then invites) within the shared cap.
 *   3b. a Lexy invite or reminder first passes the Ashby pre-flight: refused = failed with the code
 *       and the invite refused; Ashby down = queued again as a transient failure; then the template.
 *   Replies render with the booking page URL; `lexy_link` without a usable URL fails `no_book_link`.
 * The heartbeat stays Christy's (her warm gate reads it).
 *
 * M053 "Call me now", only while `config.tapEnabled` (WHATSAPP_TAP_ENABLED=true):
 *   1c. once per tick, before the claim: the tap follow-ups (`whatsapp_tap_followups`: "Sorry I missed
 *       you" / "couldn't call you just now", each with the button). A non-ok answer logs its code only.
 *   3c. a warm notice goes with the tap template only when a tap template name is set AND the database
 *       answers `tap` (whatsapp_tap_choose: the switch is on, or the row is already a tap notice). Any
 *       other answer, a missing method or a thrown error sends today's `warm` template.
 *   Off: no tap call is made and every request body is today's.
 *
 * Logs carry counts and codes only: never a number, a name, words or a Meta id.
 */
import { createHash } from 'node:crypto';
import { tellsOfACall } from './asked-call.js';
import type { WhatsappClient } from './client.js';
import type { WhatsappConfig } from './config.js';
import { isLexyFirst, planLexy, sendLexyFirstMessage, type LexySenderDeps } from './lexy-sender.js';
import { renderReply } from './render.js';
import type { ClaimedMessage, PlanScope, WhatsappStore } from './store.js';
import type { WhatsappTemplateKey } from './texts.js';
import type { NaturalVoice } from './texts-natural.js';

export const sha256Hex = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex');

export interface SenderTickResult {
  planned: boolean;
  claimed: number;
  sent: number;
  failed: number;
  heartbeat: boolean;
  /** Lexy's plan answered ok this tick (false when Lexy is not active). */
  lexyPlanned: boolean;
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
  /** M052: Lexy's planner, pre-flight and booking link. Absent: Christy only, as in M050. */
  lexy?: LexySenderDeps;
  /** 0268: a reply that tells them of a call was sent: the call waited for it, so the dialler looks at once. Never throws. */
  onCallTold?: () => void;
}

/** The first word of the stored name; empty becomes "there" in the template (W18). */
export function firstNameOf(name: string | null): string {
  if (typeof name !== 'string') return '';
  return name.trim().split(/\s+/)[0] ?? '';
}

export const SENDER_BOUNDS = Object.freeze({ planLimit: 50, claimLimit: 20, tapFollowupLimit: 20 });

/** M053 FX-8: the half-on check runs once per process (reset only by tests). */
let tapHalfOnChecked = false;
export function resetTapHalfOnCheckForTests(): void {
  tapHalfOnChecked = false;
}

/**
 * M053: the template for one of Christy's first messages. Cold: `cold`. Warm: `warm_tap` only when the
 * tap side is armed, a tap template name is set and the database answers `tap` for this row; anything
 * else (off, no name, no method, another answer, an error) is today's `warm`. Never throws.
 */
export async function christyTemplateKey(
  store: WhatsappStore,
  config: WhatsappConfig,
  m: Pick<ClaimedMessage, 'message_id' | 'lane' | 'purpose'>,
  now: string,
): Promise<WhatsappTemplateKey> {
  if (m.lane === 'cold') return 'cold';
  if (!config.tapEnabled || config.templateWarmTap === null || m.purpose !== 'warm_notice' || store.tapChoose === undefined) {
    return 'warm';
  }
  try {
    return (await store.tapChoose(m.message_id, true, now)) === 'tap' ? 'warm_tap' : 'warm';
  } catch {
    return 'warm';
  }
}

export async function runSenderTick(deps: SenderDeps): Promise<SenderTickResult> {
  const clock = deps.clock ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  const config = deps.config();
  const active = deps.firstMessagesActive();
  const out: SenderTickResult = { planned: false, claimed: 0, sent: 0, failed: 0, heartbeat: false, lexyPlanned: false };
  let healthy = true;
  const lexyActive = deps.lexy?.active() === true;
  const booking = deps.lexy?.booking() ?? { publicOn: false, bookUrl: null, requireR1Stage: false };

  // Design 5.3 step 1: Christy's planner gets the total less today's Lexy first messages.
  let christyCap = config.dailyCap;
  if (active && deps.lexy !== undefined) {
    const lexyToday = await deps.lexy.store.firstToday(clock().toISOString());
    christyCap = Math.max(0, config.dailyCap - (lexyToday ?? 0));
  }

  if (active) {
    const scope = deps.planScope?.() ?? { excludePhoneParsing: false, dialAllowlist: null };
    const plan = await deps.store.plan(clock().toISOString(), christyCap, config.warmInFlight, SENDER_BOUNDS.planLimit, scope);
    out.planned = plan.status === 'ok';
    if (!out.planned) {
      healthy = false;
      log('whatsapp_plan_error', { code: String(plan.status) });
    }
  }

  // Design 5.3 step 2: Lexy after Christy, within the shared cap and the Christy reserve.
  if (lexyActive && deps.lexy !== undefined) {
    const lp = await planLexy(deps.lexy, config, booking, clock().toISOString());
    out.lexyPlanned = lp.status === 'ok';
    if (!out.lexyPlanned) log('whatsapp_lexy_plan_error', { code: String(lp.status) });
  }

  // M053: the tap follow-ups, once per tick before the claim, so a follow-up queued now goes this tick.
  if (config.tapEnabled && deps.store.tapFollowups !== undefined) {
    try {
      const f = await deps.store.tapFollowups(clock().toISOString(), SENDER_BOUNDS.tapFollowupLimit);
      if (f.status !== 'ok') log('whatsapp_tap_followups_error', { code: String(f.status).slice(0, 48) });
    } catch {
      log('whatsapp_tap_followups_error', { code: 'thrown' });
    }
  }

  // M053 FX-8: half on (the database switch on, WHATSAPP_TAP_ENABLED unset): taps are stamped but no urgent
  // read or follow-up runs. Asked once per process; one code line, no data. Never throws.
  if (!config.tapEnabled && !tapHalfOnChecked && deps.store.tapOverview !== undefined) {
    tapHalfOnChecked = true;
    try {
      const o = await deps.store.tapOverview(clock().toISOString());
      if (o.status === 'ok' && o.tap_on === true) log('whatsapp_tap_half_on', {});
    } catch {
      // the check is advice only
    }
  }

  const claim = await deps.store.claim(clock().toISOString(), SENDER_BOUNDS.claimLimit);
  if (claim.status !== 'ok') {
    healthy = false;
    log('whatsapp_claim_error', { code: claim.status });
  }
  out.claimed = claim.items.length;

  // M066: which words each claimed reply was created with (0260 `voice`), one read per tick and only while armed.
  // A failed read sends the words of the day, but "are you not interested?" waits (N80): a "haan" closes the
  // application only after the Hinglish question, so its words may not differ from the stored voice. The `nat_*` codes need no read: they have one wording.
  let voices: Record<string, NaturalVoice> = {};
  let voicesUnread = false;
  if (config.naturalEnabled && deps.store.naturalVoices !== undefined) {
    const ids = claim.items.filter((m) => m.purpose === 'reply').map((m) => m.message_id);
    if (ids.length > 0) {
      try {
        voices = await deps.store.naturalVoices(ids);
      } catch {
        voices = {};
        voicesUnread = true;
        log('whatsapp_voices_unread', { count: ids.length });
      }
    }
  }

  for (const m of claim.items) {
    const to = typeof m.phone_e164 === 'string' ? m.phone_e164 : '';
    let result;
    if (m.purpose === 'reply') {
      if (voicesUnread && m.reply_code === 'confirm_no') {
        await deps.store.settle(m.message_id, 'failed', null, 'voice_unread', 'transient', clock().toISOString());
        out.failed += 1;
        continue;
      }
      const reply = renderReply(m.reply_code, config.handoffContact, m.text, { bookUrl: booking.bookUrl, voice: voices[m.message_id] ?? null });
      if (reply === null) {
        // The link message needs the open booking page; anything else unknown is never sent.
        const why = m.reply_code === 'lexy_link' ? 'no_book_link' : 'unknown_code';
        await deps.store.settle(m.message_id, 'failed', null, why, 'other', clock().toISOString());
        out.failed += 1;
        log('whatsapp_reply_unrenderable', { code: why });
        continue;
      }
      result = await deps.client.sendReply(to, m.thread_id, reply);
    } else if (isLexyFirst(m.purpose)) {
      if (deps.lexy === undefined) {
        // A Lexy row reached a sender built without Lexy: try again later, never send blind.
        await deps.store.settle(m.message_id, 'failed', null, 'lexy_not_wired', 'transient', clock().toISOString());
        out.failed += 1;
        continue;
      }
      const lx = await sendLexyFirstMessage(deps.lexy, deps.client, { ...m, purpose: m.purpose }, firstNameOf(m.name));
      if (lx.kind === 'refused') {
        const r = await deps.lexy.store.preflightRefuse(m.message_id, lx.code, clock().toISOString());
        if (r.status !== 'ok') log('whatsapp_settle_error', { code: String(r.status) });
        out.failed += 1;
        log('whatsapp_lexy_preflight', { code: lx.code });
        continue;
      }
      if (lx.kind === 'retry') {
        const r = await deps.store.settle(m.message_id, 'failed', null, 'ashby_unavailable', 'transient', clock().toISOString());
        if (r.status !== 'ok') log('whatsapp_settle_error', { code: String(r.status) });
        out.failed += 1;
        log('whatsapp_lexy_preflight', { code: lx.code });
        continue;
      }
      result = lx.result;
    } else {
      const key = await christyTemplateKey(deps.store, config, m, clock().toISOString());
      result = await deps.client.sendTemplate(to, key, m.thread_id, firstNameOf(m.name), m.job_title);
    }
    const now = clock().toISOString();
    if (result.ok) {
      const settled = await deps.store.settle(m.message_id, 'sent', sha256Hex(result.messageId), null, null, now);
      if (settled.status !== 'ok') log('whatsapp_settle_error', { code: String(settled.status) });
      else if (m.purpose === 'reply' && tellsOfACall(m.reply_code)) deps.onCallTold?.();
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
