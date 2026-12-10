/**
 * ashby-partner/mail/worker.ts — the `ashby-partner-mail` job handler (M042 part B, S2; design 4.4
 * steps 2 to 6, on top of S1's `partner_mail_claim` / `partner_mail_settle`).
 *
 * ORDER, for one job `{ kind: 'mail', outbox_id }`:
 *   0  switch (`ASHBY_PARTNER_ENABLED` and `ASHBY_PARTNER_MAIL_ENABLED`) off -> defer (the job waits;
 *      the runtime does not even claim the queue then). Provider, sender or invitation key missing ->
 *      defer 10 min; an outbox row still pending 24 h after it was written is then claimed and settled
 *      `failed config_missing` (bounded).
 *   1  global daily cap: mails sent today (IST) >= `HIKU_MAIL_DAILY_CAP` -> defer to the next IST day,
 *      BEFORE the claim, so a cap wait never touches the outbox row.
 *   2  claim: pending (or a crashed `sending` row younger than 20 h) -> sending. Closed assessment ->
 *      `skipped`; a `sending` row older than 20 h -> `failed outcome_unknown` (in SQL; never resent).
 *   3  the claim's counts: the daily cap again (a race with another worker -> defer); 3 mails sent to
 *      this address in 24 h -> `failed recipient_rate_limited`.
 *   4  render facts from the CURRENT rows; the address suppressed under the current or the previous
 *      key -> `suppressed`; any required value outside its rule -> `failed render_refused` (error line).
 *   5  send to the assessment's `invite_email` (R2) with `Idempotency-Key: hiku-<outbox_id>`, so a retry
 *      after a lost answer cannot send twice inside the provider's 24-hour window.
 *   6  settle sent / failed; a retryable failure throws a closed code for the queue's retry (backoff),
 *      a 429 with Retry-After defers, and on the job's last attempt it settles `failed retry_exhausted`.
 *
 * RELEASE (ruling N1, `partner_mail_release`, 0167). Every deferral AFTER a claim (the cap race of
 * step 3, the 429 of step 6) first puts the row back to `pending` and gives back the attempt the
 * claim counted, so a wait never spends one of the row's ten attempts and never ages a row that was
 * not sent into `outcome_unknown`. A release that fails (an error, or the row no longer `sending`)
 * is logged as a closed code and the job still defers: the next claim then resumes the `sending`
 * row as a crashed send would (one attempt spent, still under the 20-hour rule).
 *
 * LOGS. One `hiku_mail_<outcome>` line per decision: the outcome, a closed code, the purpose, the
 * attempt and the first 8 hex of the outbox id. Never an address, name, subject, link, token or body.
 */

import type { QueueJob } from '../../../lib/queue/types.js';
import type { QueueHandler, QueueHandlerResult } from '../../../lib/queue/runner.js';
import { createLogger, type LoggerDeps } from '../../../lib/logger.js';
import { hikuMailProviderReady, type HikuMailConfig } from '../config.js';
import {
  mintPartnerInviteToken,
  partnerEmailHmacs,
  partnerInviteLink,
} from '../invite-token.js';
import type { MailClaimAnswer, MailSettleArgs, PartnerInvitationStore, PartnerMailStore } from '../store.js';
import { createFakeMailPort, type FakeMailPort } from './fake.js';
import type { HikuMailPort, HikuMailSendResult } from './port.js';
import { renderInviteMail, ttlDays, type InviteDeadline } from './render.js';
import { createResendMailPort } from './resend.js';

export const HIKU_MAIL_QUEUE = 'ashby-partner-mail';
/** Mails to one address in a rolling 24 hours (any connection). */
export const HIKU_MAIL_PER_ADDRESS_24H = 3;
export const HIKU_MAIL_CONFIG_DEFER_SEC = 600;
/** A pending row older than this, with the provider still unconfigured, is settled `config_missing`. */
export const HIKU_MAIL_CONFIG_GIVE_UP_MS = 24 * 3600_000;
const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 24 * 3600_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type HikuMailWorkerStore = Pick<PartnerInvitationStore, 'claimMail' | 'settleMail' | 'releaseMail'> & PartnerMailStore;

export interface HikuMailLogLine {
  level: 'info' | 'warn' | 'error';
  outcome: string;
  code?: string;
  purpose?: string;
  /** First 8 hex of the outbox id. */
  outbox?: string;
  attempt?: number;
}

export interface HikuMailWorkerDeps {
  store: HikuMailWorkerStore;
  config: () => HikuMailConfig;
  /** `ASHBY_PARTNER_ENABLED`, read per job. */
  partnerEnabled: () => boolean;
  /** The adapter for the configured provider, or null. */
  port: (config: HikuMailConfig) => HikuMailPort | null;
  /** WEB_ORIGIN, read per job. */
  webOrigin: () => string;
  now: () => Date;
  log: (line: HikuMailLogLine) => void;
}

/** The process's one test adapter (provider `fake`, NODE_ENV=test only). */
let processFake: FakeMailPort | null = null;
export function processFakeMailPort(): FakeMailPort {
  processFake ??= createFakeMailPort();
  return processFake;
}

/** The adapter for the configured provider, or null when it is not fully configured. */
export function createHikuMailPort(config: HikuMailConfig): HikuMailPort | null {
  if (!hikuMailProviderReady(config)) return null;
  if (config.provider === 'resend' && config.resendApiKey !== null && config.from !== null) {
    return createResendMailPort({ apiKey: config.resendApiKey, from: config.from });
  }
  if (config.provider === 'fake') {
    try { return processFakeMailPort(); } catch { return null; }
  }
  return null;
}

/** Logger-backed sink: closed values only (the logger allow-list drops anything else). */
export function hikuMailLogSink(loggerDeps?: LoggerDeps): (line: HikuMailLogLine) => void {
  const logger = createLogger('hiku-mail', loggerDeps);
  return (line) => {
    logger[line.level]('unknown_event', {
      error_category: `hiku_mail_${line.outcome}`,
      ...(line.code === undefined ? {} : { error_type: line.code }),
      ...(line.purpose === undefined ? {} : { phase: line.purpose }),
      ...(line.outbox === undefined ? {} : { rejection_reason: `outbox_${line.outbox}` }),
      ...(line.attempt === undefined ? {} : { turn_index: line.attempt }),
    });
  };
}

/** Start of the IST day that contains `now`, as a UTC instant. */
export function istDayStart(now: Date): Date {
  const local = now.getTime() + IST_OFFSET_MS;
  return new Date(local - (((local % DAY_MS) + DAY_MS) % DAY_MS) - IST_OFFSET_MS);
}

function secondsToNextIstDay(now: Date): number {
  return Math.max(1, Math.ceil((istDayStart(now).getTime() + DAY_MS - now.getTime()) / 1000));
}

function outboxIdOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as { kind?: unknown; outbox_id?: unknown };
  if (p.kind !== 'mail' || typeof p.outbox_id !== 'string') return null;
  const id = p.outbox_id.toLowerCase();
  return UUID_RE.test(id) ? id : null;
}

function defer(reasonCode: string, delaySeconds: number): QueueHandlerResult {
  return { outcome: 'defer', reasonCode, delaySeconds };
}

export function createHikuMailHandler(deps: HikuMailWorkerDeps): QueueHandler {
  return async (job: QueueJob<unknown>): Promise<QueueHandlerResult> => {
    const outboxId = outboxIdOf(job.payload);
    if (outboxId === null) {
      // A malformed job can never become valid: complete it without any read.
      deps.log({ level: 'warn', outcome: 'bad_payload' });
      return;
    }
    const prefix = outboxId.slice(0, 8);
    const now = deps.now();
    const nowIso = now.toISOString();
    const finalAttempt = job.attempts >= job.maxAttempts;
    const config = deps.config();

    // 0. Switches and configuration.
    if (!deps.partnerEnabled() || !config.mailEnabled) {
      deps.log({ level: 'info', outcome: 'deferred', code: 'switch_off', outbox: prefix });
      return defer('hiku_mail_switch_off', HIKU_MAIL_CONFIG_DEFER_SEC);
    }
    const port = config.inviteKey !== null && hikuMailProviderReady(config) ? deps.port(config) : null;
    if (port === null || config.inviteKey === null) {
      const facts = await deps.store.readOutbox(outboxId);
      if (facts !== null && facts.status === 'pending'
          && now.getTime() - Date.parse(facts.createdAt) > HIKU_MAIL_CONFIG_GIVE_UP_MS) {
        const claim = await deps.store.claimMail(outboxId, nowIso);
        if (claim.status === 'ok') {
          await settle(deps, { outboxId, status: 'failed', failureCode: 'config_missing', provider: null, messageId: null, now: nowIso },
            claim, 'error');
          return;
        }
        return endOnClaim(deps, claim, prefix);
      }
      deps.log({ level: 'warn', outcome: 'deferred', code: 'config_missing', outbox: prefix });
      return defer('hiku_mail_config_missing', HIKU_MAIL_CONFIG_DEFER_SEC);
    }

    // 1. The global daily cap, before the claim.
    const sentToday = await deps.store.countSentSince(istDayStart(now).toISOString());
    if (sentToday >= config.dailyCap) {
      deps.log({ level: 'warn', outcome: 'deferred', code: 'daily_cap_reached', outbox: prefix });
      return defer('hiku_mail_daily_cap', secondsToNextIstDay(now));
    }

    // 2. Claim.
    const claim = await deps.store.claimMail(outboxId, nowIso);
    if (claim.status !== 'ok') return endOnClaim(deps, claim, prefix);
    const base = { outbox: prefix, purpose: claim.purpose, attempt: claim.attempts };

    // 3. The claim's counts.
    if (claim.sentTodayIst >= config.dailyCap) {
      deps.log({ level: 'warn', outcome: 'deferred', code: 'daily_cap_reached', ...base });
      return deferAfterClaim(deps, outboxId, nowIso, base, defer('hiku_mail_daily_cap', secondsToNextIstDay(now)));
    }
    if (claim.addressSent24h >= HIKU_MAIL_PER_ADDRESS_24H) {
      await settle(deps, { outboxId, status: 'failed', failureCode: 'recipient_rate_limited', provider: null, messageId: null, now: nowIso },
        claim, 'warn');
      return;
    }

    // 4. Render from the current rows.
    const refuse = async (field: string): Promise<void> => {
      deps.log({ level: 'error', outcome: 'render_refused', code: field, ...base });
      await settle(deps, { outboxId, status: 'failed', failureCode: 'render_refused', provider: null, messageId: null, now: nowIso },
        claim, 'error');
    };
    const facts = await deps.store.readRenderFacts(claim.connectionId, claim.assessmentId);
    if (facts === null || facts.channel !== 'book') return refuse('assessment');
    if (facts.inviteEmail === null) return refuse('email');
    const keys = { current: config.inviteKey, previous: config.inviteKeyPrevious };
    const hmacs = partnerEmailHmacs(facts.inviteEmail, keys);
    if (hmacs.length === 0) return refuse('email');
    if (await deps.store.isSuppressed(hmacs)) {
      await settle(deps, { outboxId, status: 'suppressed', failureCode: null, provider: null, messageId: null, now: nowIso },
        claim, 'warn');
      return;
    }
    let token: string | null = null;
    let deadline: InviteDeadline;
    if (facts.origin === 'partner') {
      token = facts.inviteId === null ? null : mintPartnerInviteToken(facts.inviteId, facts.inviteGeneration, config.inviteKey);
      if (token === null) return refuse('link');
      if (facts.inviteExpiresAt === null) return refuse('deadline');
      deadline = { kind: 'date', expiresAt: facts.inviteExpiresAt };
    } else {
      const days = ttlDays(facts.inviteTtlHours);
      if (days === null) return refuse('deadline');
      deadline = { kind: 'days', days };
    }
    const rendered = renderInviteMail({
      company: facts.companyName ?? '',
      candidateName: facts.candidateName,
      jobName: facts.jobName,
      email: facts.inviteEmail,
      link: partnerInviteLink(deps.webOrigin(), token),
      deadline,
    });
    if (!rendered.ok) return refuse(rendered.field);

    // 5. Send.
    let result: HikuMailSendResult;
    try {
      result = await port.send({
        idempotencyKey: `hiku-${outboxId}`,
        to: facts.inviteEmail,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        tags: [{ name: 'outbox_id', value: outboxId }],
      });
    } catch {
      result = { ok: false, code: 'provider_unavailable', retryable: true };
    }

    // 6. Settle.
    if (result.ok) {
      await settle(deps, { outboxId, status: 'sent', failureCode: null, provider: port.provider, messageId: result.providerMessageId, now: nowIso },
        claim, 'info');
      return;
    }
    if (!result.retryable) {
      await settle(deps, { outboxId, status: 'failed', failureCode: result.code, provider: port.provider, messageId: null, now: nowIso },
        claim, result.code === 'provider_auth' || result.code === 'outcome_unknown' ? 'error' : 'warn');
      return;
    }
    if (finalAttempt) {
      await settle(deps, { outboxId, status: 'failed', failureCode: 'retry_exhausted', provider: port.provider, messageId: null, now: nowIso },
        claim, 'error');
      return;
    }
    if (result.code === 'rate_limited' && result.retryAfterSec !== undefined && result.retryAfterSec <= 3600) {
      deps.log({ level: 'warn', outcome: 'deferred', code: 'rate_limited', ...base });
      return deferAfterClaim(deps, outboxId, nowIso, base, defer('hiku_mail_rate_limited', Math.max(1, result.retryAfterSec)));
    }
    deps.log({ level: 'warn', outcome: 'retry', code: result.code, ...base });
    throw new Error(`hiku_mail_${result.code}`);
  };
}

/** A deferral after a claim: release the row first (N1), then defer whatever the release answered. */
async function deferAfterClaim(
  deps: HikuMailWorkerDeps,
  outboxId: string,
  nowIso: string,
  base: { outbox: string; purpose: string; attempt: number },
  result: QueueHandlerResult,
): Promise<QueueHandlerResult> {
  try {
    const answer = await deps.store.releaseMail(outboxId, nowIso);
    if (answer.status === 'ok') {
      deps.log({ level: 'info', outcome: 'released', ...base });
    } else {
      deps.log({ level: 'warn', outcome: 'release_refused', code: answer.status === 'not_sending' ? `not_sending_${answer.outboxStatus}` : answer.status, ...base });
    }
  } catch {
    deps.log({ level: 'warn', outcome: 'release_error', ...base });
  }
  return result;
}

function endOnClaim(deps: HikuMailWorkerDeps, claim: MailClaimAnswer, prefix: string): QueueHandlerResult {
  switch (claim.status) {
    case 'ok':
      return;
    case 'already_settled':
      deps.log({ level: 'info', outcome: 'already_settled', code: claim.outboxStatus, outbox: prefix });
      return;
    case 'skipped':
    case 'not_found':
      deps.log({ level: 'info', outcome: claim.status, outbox: prefix });
      return;
    case 'outcome_unknown':
    case 'retry_exhausted':
      // Settled failed in SQL; the operator checks the provider log before any resend.
      deps.log({ level: 'error', outcome: 'failed', code: claim.status, outbox: prefix });
      return;
    default:
      deps.log({ level: 'error', outcome: 'claim_error', code: claim.status, outbox: prefix });
      throw new Error('hiku_mail_claim_error');
  }
}

async function settle(
  deps: HikuMailWorkerDeps,
  args: MailSettleArgs,
  claim: Extract<MailClaimAnswer, { status: 'ok' }>,
  level: HikuMailLogLine['level'],
): Promise<void> {
  const answer = await deps.store.settleMail(args);
  const base = { outbox: args.outboxId.slice(0, 8), purpose: claim.purpose, attempt: claim.attempts };
  if (answer.status === 'ok') {
    deps.log({ level, outcome: args.status, ...(args.failureCode === null ? {} : { code: args.failureCode }), ...base });
    return;
  }
  if (answer.status === 'not_sending') {
    // Another worker settled it first: nothing more to do, and nothing is sent again.
    deps.log({ level: 'warn', outcome: 'already_settled', code: answer.outboxStatus, ...base });
    return;
  }
  deps.log({ level: 'error', outcome: 'settle_error', code: answer.status, ...base });
  throw new Error('hiku_mail_settle_error');
}
