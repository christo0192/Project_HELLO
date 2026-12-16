/**
 * M042 part B, S2: the `ashby-partner-mail` worker and the partner runtime. Invented data only.
 *
 * The store double mirrors S1's SQL (`partner_mail_claim` / `partner_mail_settle`, 0166): claim moves
 * pending (or a sending row younger than 20 h) to sending and answers the two counts; a sending row
 * older than 20 h -> failed outcome_unknown; a closed assessment -> skipped; settle only from sending.
 *
 * Worker: never sends with the switch off, the provider missing, the cap reached, the address
 * suppressed (current or previous key) or the assessment closed; per-address limit 3/24 h;
 * render_refused; the recipient is invite_email; exactly one send after a lost answer (same key);
 * a sending row is settled once; crash-resume within 20 h; outcome_unknown after 20 h;
 * retry_exhausted on the last attempt; config_missing after 24 h; a 429 with Retry-After defers.
 * Slice S3 (N1): every deferral after a claim releases the row (`partner_mail_release`, 0167) first,
 * so the wait spends no attempt and never ages the row into outcome_unknown; a deferral before the
 * claim releases nothing; a failed release still defers.
 * Logs: no address, name, link or token. Runtime: null unless both switches are on; building it does
 * no I/O; claims the mail queue only while both switches are on (S6: the update queue has its own
 * switch, ashby-partner-update-worker.test.ts).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { QueueJob } from '../lib/queue/types.js';
import { Queue } from '../lib/queue/index.js';
import { MemoryAdapter } from '../lib/queue/memory-adapter.js';
import { loadHikuMailConfig, type HikuMailConfig } from '../integrations/ashby-partner/config.js';
import { mintPartnerInviteToken, partnerEmailHmac } from '../integrations/ashby-partner/invite-token.js';
import { createFakeMailPort, type FakeMailPort } from '../integrations/ashby-partner/mail/fake.js';
import {
  HIKU_MAIL_QUEUE,
  createHikuMailHandler,
  hikuMailLogSink,
  istDayStart,
  type HikuMailLogLine,
  type HikuMailWorkerStore,
} from '../integrations/ashby-partner/mail/worker.js';
import type { MailClaimAnswer, MailRenderFacts, MailSettleArgs } from '../integrations/ashby-partner/store.js';
import { createAshbyPartnerRuntime } from '../integrations/ashby-partner/runtime.js';

const KEY = Buffer.alloc(32, 7);
const OLD_KEY = Buffer.alloc(32, 9);
const CONN = '6c000000-0000-4000-8000-000000000001';
const ASSESS = '6c000000-0000-4000-8000-0000000000a1';
const OUTBOX = '6c000000-0000-4000-8000-0000000000b1';
const INVITE = '6c000000-0000-4000-8000-0000000000c1';
const ADDRESS = 'meera.invented@example.org';
const NAME = 'Meera Inventedname';
const T0 = new Date('2026-12-08T06:00:00.000Z');
const H = 3600_000;

const baseEnv = (): NodeJS.ProcessEnv => ({
  NODE_ENV: 'test',
  ASHBY_PARTNER_ENABLED: 'true',
  ASHBY_PARTNER_MAIL_ENABLED: 'true',
  HIKU_MAIL_PROVIDER: 'fake',
  HIKU_MAIL_FROM: 'HIKU <invites@mail.example.com>',
  HIKU_MAIL_DAILY_CAP: '90',
  HIKU_INVITE_KEY: KEY.toString('base64'),
  WEB_ORIGIN: 'https://hiku.example.com',
});

interface OutboxRow {
  id: string; assessmentId: string; connectionId: string; purpose: 'invite' | 'resend'; seq: number;
  status: string; attempts: number; failureCode: string | null; provider: string | null;
  messageId: string | null; sentAt: number | null; updatedAt: number; createdAt: number; email: string;
}

function world(over: { origin?: 'partner' | 'home_link'; facts?: Partial<MailRenderFacts> } = {}) {
  let nowMs = T0.getTime();
  const outbox: OutboxRow[] = [{
    id: OUTBOX, assessmentId: ASSESS, connectionId: CONN, purpose: 'invite', seq: 1, status: 'pending',
    attempts: 0, failureCode: null, provider: null, messageId: null, sentAt: null, updatedAt: nowMs, createdAt: nowMs, email: ADDRESS,
  }];
  const state = {
    closed: false, suppressed: new Set<string>(), settles: [] as MailSettleArgs[], claims: 0, failSettleOnce: false,
    releases: [] as string[], releaseFails: false,
  };
  const origin = over.origin ?? 'partner';
  const facts: MailRenderFacts = {
    origin,
    channel: 'book',
    inviteId: origin === 'partner' ? INVITE : null,
    inviteGeneration: 1,
    inviteExpiresAt: '2026-12-15T06:00:00.000Z',
    inviteEmail: ADDRESS,
    jobName: 'Inside Sales Associate',
    candidateName: NAME,
    companyName: 'Example Company',
    inviteTtlHours: 168,
    ...over.facts,
  };
  const dayStart = (ms: number) => istDayStart(new Date(ms)).getTime();
  const store: HikuMailWorkerStore = {
    async readOutbox(id) {
      const o = outbox.find((x) => x.id === id);
      return o ? { outboxId: o.id, connectionId: o.connectionId, assessmentId: o.assessmentId, status: o.status as never, createdAt: new Date(o.createdAt).toISOString() } : null;
    },
    async readRenderFacts(c, a) {
      return c === CONN && a === ASSESS ? { ...facts } : null;
    },
    async countSentSince(since) {
      const s = Date.parse(since);
      return outbox.filter((o) => o.sentAt !== null && o.sentAt >= s).length;
    },
    async isSuppressed(hmacs) {
      return hmacs.some((h) => state.suppressed.has(h));
    },
    async claimMail(id, nowIso): Promise<MailClaimAnswer> {
      state.claims += 1;
      const now = Date.parse(nowIso);
      const o = outbox.find((x) => x.id === id);
      if (!o) return { status: 'not_found' };
      if (o.status === 'sending' && o.updatedAt <= now - 20 * H) {
        Object.assign(o, { status: 'failed', failureCode: 'outcome_unknown', updatedAt: now });
        return { status: 'outcome_unknown' };
      }
      if (o.status !== 'pending' && o.status !== 'sending') return { status: 'already_settled', outboxStatus: o.status as never };
      if (state.closed) { Object.assign(o, { status: 'skipped', updatedAt: now }); return { status: 'skipped' }; }
      if (o.attempts >= 10) { Object.assign(o, { status: 'failed', failureCode: 'retry_exhausted' }); return { status: 'retry_exhausted' }; }
      const address = outbox.filter((x) => x.email === o.email && x.sentAt !== null && x.sentAt > now - 24 * H).length;
      const today = outbox.filter((x) => x.sentAt !== null && x.sentAt >= dayStart(now)).length;
      Object.assign(o, { status: 'sending', attempts: o.attempts + 1, updatedAt: now });
      return {
        status: 'ok', outboxId: o.id, assessmentId: o.assessmentId, connectionId: o.connectionId, purpose: o.purpose,
        seq: o.seq, attempts: o.attempts, origin, inviteGeneration: facts.inviteGeneration,
        inviteExpiresAt: facts.inviteExpiresAt!, addressSent24h: address, sentTodayIst: today,
      };
    },
    async releaseMail(id, nowIso) {
      // partner_mail_release (0167): sending -> pending, the attempt given back, never below zero
      state.releases.push(id);
      if (state.releaseFails) throw new Error('ashby_partner_mail_release_rpc_error');
      const o = outbox.find((x) => x.id === id);
      if (!o) return { status: 'not_found' };
      if (o.status !== 'sending') return { status: 'not_sending', outboxStatus: o.status as never };
      Object.assign(o, { status: 'pending', attempts: Math.max(o.attempts - 1, 0), updatedAt: Date.parse(nowIso) });
      return { status: 'ok', attempts: o.attempts };
    },
    async settleMail(a) {
      state.settles.push(a);
      if (state.failSettleOnce) { state.failSettleOnce = false; throw new Error('ashby_partner_mail_settle_rpc_error'); }
      const o = outbox.find((x) => x.id === a.outboxId);
      if (!o) return { status: 'not_found' };
      if (o.status !== 'sending') return { status: 'not_sending', outboxStatus: o.status as never };
      const now = Date.parse(a.now);
      Object.assign(o, {
        status: a.status, failureCode: a.status === 'sent' ? null : a.failureCode, provider: a.provider ?? o.provider,
        messageId: a.status === 'sent' ? a.messageId : o.messageId, sentAt: a.status === 'sent' ? now : null, updatedAt: now,
      });
      return { status: 'ok', outboxStatus: a.status };
    },
  };
  const fake = createFakeMailPort('test');
  const lines: HikuMailLogLine[] = [];
  const raw: string[] = [];
  const sink = hikuMailLogSink({ writer: (l) => raw.push(l) });
  let env = baseEnv();
  const handler = () => createHikuMailHandler({
    store,
    config: (): HikuMailConfig => loadHikuMailConfig(env),
    partnerEnabled: () => env.ASHBY_PARTNER_ENABLED === 'true',
    port: (c) => (c.provider === 'fake' ? fake : null),
    webOrigin: () => env.WEB_ORIGIN ?? '',
    now: () => new Date(nowMs),
    log: (l) => { lines.push(l); sink(l); },
  });
  let jobAttempt = 0;
  const job = (attempts?: number, maxAttempts = 6): QueueJob<unknown> => {
    jobAttempt = attempts ?? jobAttempt + 1;
    return {
      id: 'job-1', name: HIKU_MAIL_QUEUE, payload: { kind: 'mail', outbox_id: OUTBOX }, status: 'active',
      attempts: jobAttempt, maxAttempts, priority: 0, scheduledAt: T0.toISOString(), createdAt: T0.toISOString(),
    };
  };
  return {
    outbox, state, fake, lines, raw, store, facts,
    run: async (attempts?: number, maxAttempts?: number) => handler()(job(attempts, maxAttempts)),
    setEnv: (e: NodeJS.ProcessEnv) => { env = e; },
    advance: (ms: number) => { nowMs += ms; },
    nowMs: () => nowMs,
    addSent: (n: number, email = 'someone.else@example.org', at = nowMs) => {
      for (let i = 0; i < n; i += 1) {
        outbox.push({ id: `sent-${outbox.length}`, assessmentId: 'x', connectionId: CONN, purpose: 'invite', seq: 1, status: 'sent',
          attempts: 1, failureCode: null, provider: 'fake', messageId: 'm', sentAt: at, updatedAt: at, createdAt: at, email });
      }
    },
  };
}

const row = (w: ReturnType<typeof world>) => w.outbox[0]!;

describe('mail worker: sends', () => {
  it('a partner invitation: one mail to invite_email, key hiku-<outbox>, settled sent', async () => {
    const w = world();
    expect(await w.run()).toBeUndefined();
    expect(w.fake.delivered).toHaveLength(1);
    const m = w.fake.delivered[0]!;
    expect(m.to).toBe(ADDRESS);
    expect(m.idempotencyKey).toBe(`hiku-${OUTBOX}`);
    expect(m.tags).toEqual([{ name: 'outbox_id', value: OUTBOX }]);
    expect(m.subject).toBe('Book your HIKU interview for Example Company');
    const token = mintPartnerInviteToken(INVITE, 1, KEY)!;
    expect(m.text).toContain(`https://hiku.example.com/book#i=${token}`);
    expect(m.text).toContain('Hello Meera,');
    expect(m.text).toContain('Please book by Tuesday 15 December 2026.');
    expect(row(w)).toMatchObject({ status: 'sent', provider: 'fake', messageId: 'fake-000001' });
    expect(w.state.settles).toHaveLength(1);
  });

  it('a home invitation: plain /book, no token, "within 7 days"', async () => {
    const w = world({ origin: 'home_link' });
    await w.run();
    const m = w.fake.delivered[0]!;
    expect(m.text).toContain('https://hiku.example.com/book\n');
    expect(m.text).not.toContain('#i=');
    expect(m.text).toContain('Please book within 7 days.');
  });

  it('a rotated generation renders the new token, and the old one is not in the mail', async () => {
    const w = world({ facts: { inviteGeneration: 3 } });
    await w.run();
    expect(w.fake.delivered[0]!.text).toContain(mintPartnerInviteToken(INVITE, 3, KEY)!);
    expect(w.fake.delivered[0]!.text).not.toContain(mintPartnerInviteToken(INVITE, 1, KEY)!);
  });
});

describe('mail worker: never sends', () => {
  it('with the mail switch or the partner switch off (defers, no claim)', async () => {
    for (const e of [{ ASHBY_PARTNER_MAIL_ENABLED: 'false' }, { ASHBY_PARTNER_ENABLED: 'false' }]) {
      const w = world();
      w.setEnv({ ...baseEnv(), ...e });
      expect(await w.run()).toMatchObject({ outcome: 'defer', reasonCode: 'hiku_mail_switch_off' });
      expect(w.state.claims).toBe(0);
      expect(w.fake.calls).toHaveLength(0);
      expect(row(w).status).toBe('pending');
    }
  });

  it('with the provider, the sender or the invitation key missing (defers 10 min; after 24 h config_missing)', async () => {
    for (const e of [{ HIKU_MAIL_PROVIDER: '' }, { HIKU_MAIL_FROM: '' }, { HIKU_INVITE_KEY: 'replace_me' }, { HIKU_MAIL_PROVIDER: 'resend' }]) {
      const w = world();
      w.setEnv({ ...baseEnv(), ...e });
      expect(await w.run()).toMatchObject({ outcome: 'defer', reasonCode: 'hiku_mail_config_missing', delaySeconds: 600 });
      expect(w.state.claims).toBe(0);
      w.advance(25 * H);
      expect(await w.run()).toBeUndefined();
      expect(row(w)).toMatchObject({ status: 'failed', failureCode: 'config_missing' });
      expect(w.fake.calls).toHaveLength(0);
    }
  });

  it('when the global daily cap is reached (defers to the next IST day before any claim)', async () => {
    const w = world();
    w.addSent(90);
    const r = await w.run();
    expect(r).toMatchObject({ outcome: 'defer', reasonCode: 'hiku_mail_daily_cap' });
    // 06:00Z = 11:30 IST; the next IST day starts 12.5 h later.
    expect((r as { delaySeconds: number }).delaySeconds).toBe(12.5 * 3600);
    expect(w.state.claims).toBe(0);
    expect(w.fake.calls).toHaveLength(0);
    expect(row(w).status).toBe('pending');
    // Yesterday's (IST) mails do not count.
    const y = world();
    y.addSent(90, undefined, T0.getTime() - 12 * H);
    await y.run();
    expect(y.fake.delivered).toHaveLength(1);
  });

  it('when another worker reached the cap between the check and the claim (defers after the claim)', async () => {
    const w = world();
    const count = w.store.countSentSince;
    w.store.countSentSince = async (s) => { const n = await count(s); w.addSent(90); return n; };
    expect(await w.run()).toMatchObject({ outcome: 'defer', reasonCode: 'hiku_mail_daily_cap' });
    expect(w.fake.calls).toHaveLength(0);
    // N1: released back to pending, the claim's attempt given back
    expect(row(w)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(w.state.releases).toEqual([OUTBOX]);
  });

  it('when 3 mails went to the address in 24 h (failed recipient_rate_limited)', async () => {
    const w = world();
    w.addSent(3, ADDRESS, T0.getTime() - 23 * H);
    await w.run();
    expect(w.fake.calls).toHaveLength(0);
    expect(row(w)).toMatchObject({ status: 'failed', failureCode: 'recipient_rate_limited' });
    const ok = world();
    ok.addSent(2, ADDRESS, T0.getTime() - 23 * H);
    ok.addSent(5, ADDRESS, T0.getTime() - 25 * H);
    await ok.run();
    expect(ok.fake.delivered).toHaveLength(1);
  });

  it('when the address is suppressed under the current or the previous key (suppressed)', async () => {
    for (const key of [KEY, OLD_KEY]) {
      const w = world();
      w.setEnv({ ...baseEnv(), HIKU_INVITE_KEY_PREVIOUS: OLD_KEY.toString('base64') });
      w.state.suppressed.add(partnerEmailHmac(ADDRESS, key)!);
      await w.run();
      expect(w.fake.calls).toHaveLength(0);
      expect(row(w).status).toBe('suppressed');
    }
    // The suppression entry was made from the address typed in another case: normalisation matches it.
    const w = world();
    w.state.suppressed.add(partnerEmailHmac(ADDRESS.toUpperCase(), KEY)!);
    await w.run();
    expect(row(w).status).toBe('suppressed');
  });

  it('when the assessment is closed (skipped)', async () => {
    const w = world();
    w.state.closed = true;
    await w.run();
    expect(w.fake.calls).toHaveLength(0);
    expect(row(w).status).toBe('skipped');
  });

  it('when a required value fails its rule (failed render_refused, error line with the field only)', async () => {
    const cases: Array<[Partial<MailRenderFacts>, string]> = [
      [{ companyName: null }, 'company'],
      [{ companyName: 'Evil\nBcc: x' }, 'company'],
      [{ inviteEmail: null }, 'email'],
      [{ inviteEmail: 'not-an-address' }, 'email'],
      [{ inviteId: null }, 'link'],
      [{ inviteExpiresAt: null }, 'deadline'],
      [{ channel: 'browser' }, 'assessment'],
    ];
    for (const [f, field] of cases) {
      const w = world({ facts: f });
      await w.run();
      expect(w.fake.calls).toHaveLength(0);
      expect(row(w)).toMatchObject({ status: 'failed', failureCode: 'render_refused' });
      expect(w.lines).toContainEqual(expect.objectContaining({ level: 'error', outcome: 'render_refused', code: field }));
    }
    const bad = world();
    bad.setEnv({ ...baseEnv(), WEB_ORIGIN: 'https://evil.example/phish?x=' });
    await bad.run();
    expect(row(bad)).toMatchObject({ status: 'failed', failureCode: 'render_refused' });
  });

  it('a malformed job payload completes with no read at all', async () => {
    const w = world();
    const h = createHikuMailHandler({
      store: w.store, config: () => loadHikuMailConfig(baseEnv()), partnerEnabled: () => true,
      port: () => w.fake, webOrigin: () => '', now: () => T0, log: (l) => w.lines.push(l),
    });
    expect(await h({ id: 'j', name: HIKU_MAIL_QUEUE, payload: { kind: 'mail', outbox_id: 'x; drop' }, status: 'active', attempts: 1, maxAttempts: 6, priority: 0, scheduledAt: '', createdAt: '' })).toBeUndefined();
    expect(w.state.claims).toBe(0);
    expect(w.lines).toEqual([{ level: 'warn', outcome: 'bad_payload' }]);
  });
});

describe('mail worker: retries and exactly once', () => {
  it('a lost answer: the retry sends with the same key, the provider delivers once, settled once', async () => {
    const w = world();
    w.fake.next.push({ kind: 'lose_answer' });
    await expect(w.run()).rejects.toThrow('hiku_mail_provider_unavailable');
    expect(row(w).status).toBe('sending');
    w.advance(2 * 60_000);
    await w.run();
    expect(w.fake.calls.map((c) => c.idempotencyKey)).toEqual([`hiku-${OUTBOX}`, `hiku-${OUTBOX}`]);
    expect(w.fake.delivered).toHaveLength(1);
    expect(row(w)).toMatchObject({ status: 'sent', attempts: 2 });
    expect(w.state.settles.filter((s) => s.status === 'sent')).toHaveLength(1);
    // A third delivery of the same job finds it settled and sends nothing.
    await w.run();
    expect(w.fake.calls).toHaveLength(2);
  });

  it('a settle that failed after the send: the retry re-sends under the same key (no second delivery) and settles once', async () => {
    const w = world();
    w.state.failSettleOnce = true;
    await expect(w.run()).rejects.toThrow();
    await w.run();
    expect(w.fake.delivered).toHaveLength(1);
    expect(row(w).status).toBe('sent');
  });

  it('a sending row is settled once: a second settle answers not_sending and nothing is sent again', async () => {
    const w = world();
    // Another worker settles between our send and our settle.
    const settle = w.store.settleMail;
    let first = true;
    w.store.settleMail = async (a) => {
      if (first) { first = false; await settle({ ...a }); }
      return settle(a);
    };
    await w.run();
    expect(w.fake.delivered).toHaveLength(1);
    expect(w.lines).toContainEqual(expect.objectContaining({ outcome: 'already_settled', code: 'sent' }));
  });

  it('crash-resume within 20 h re-sends under the same key; after 20 h it is outcome_unknown and never resent', async () => {
    const w = world();
    // A worker claimed and died before settling (no send recorded by the provider).
    await w.store.claimMail(OUTBOX, new Date(w.nowMs()).toISOString());
    w.advance(19 * H);
    await w.run();
    expect(w.fake.delivered).toHaveLength(1);
    expect(row(w).status).toBe('sent');

    const late = world();
    await late.store.claimMail(OUTBOX, new Date(late.nowMs()).toISOString());
    late.advance(20 * H);
    await late.run();
    expect(late.fake.calls).toHaveLength(0);
    expect(row(late)).toMatchObject({ status: 'failed', failureCode: 'outcome_unknown' });
    expect(late.lines).toContainEqual(expect.objectContaining({ level: 'error', code: 'outcome_unknown' }));
  });

  it('retryable failures throw a closed code; on the last attempt: failed retry_exhausted', async () => {
    const w = world();
    w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'provider_unavailable', retryable: true } });
    await expect(w.run(1)).rejects.toThrow('hiku_mail_provider_unavailable');
    w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'provider_unavailable', retryable: true } });
    await w.run(6, 6);
    expect(row(w)).toMatchObject({ status: 'failed', failureCode: 'retry_exhausted' });
  });

  it('a 429 with Retry-After defers by it; without it, the queue backoff', async () => {
    const w = world();
    w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 30 } });
    expect(await w.run()).toMatchObject({ outcome: 'defer', reasonCode: 'hiku_mail_rate_limited', delaySeconds: 30 });
    expect(row(w)).toMatchObject({ status: 'pending', attempts: 0 });
    w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true } });
    await expect(w.run()).rejects.toThrow('hiku_mail_rate_limited');
    // a retry (the queue's backoff) is a spent attempt: no release
    expect(row(w)).toMatchObject({ status: 'sending', attempts: 1 });
    await w.run();
    expect(row(w)).toMatchObject({ status: 'sent', attempts: 2 });
    expect(w.state.releases).toEqual([OUTBOX]);
  });

  it('non-retryable provider answers settle failed with their code', async () => {
    for (const code of ['provider_auth', 'invalid_recipient', 'provider_rejected', 'outcome_unknown'] as const) {
      const w = world();
      w.fake.next.push({ kind: 'fail', result: { ok: false, code, retryable: false } });
      await w.run();
      expect(row(w)).toMatchObject({ status: 'failed', failureCode: code });
    }
  });
});

describe('mail worker: release after a claim (N1, partner_mail_release)', () => {
  it('a 429 deferral releases the row: the next run sends with attempt 1, not 2', async () => {
    const w = world();
    w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 30 } });
    await w.run();
    expect(w.state.releases).toEqual([OUTBOX]);
    expect(row(w)).toMatchObject({ status: 'pending', attempts: 0 });
    w.advance(30_000);
    await w.run();
    expect(row(w)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(w.fake.delivered).toHaveLength(1);
    expect(w.lines.map((l) => l.outcome)).toContain('released');
  });

  it('a wait longer than 20 hours after a post-claim deferral is sent normally, never outcome_unknown', async () => {
    const w = world();
    w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 3600 } });
    await w.run();
    w.advance(25 * H);
    await w.run();
    expect(row(w)).toMatchObject({ status: 'sent', failureCode: null });
    expect(w.fake.delivered).toHaveLength(1);
  });

  it('ten post-claim deferrals never spend the ten attempts of the row', async () => {
    const w = world();
    for (let i = 0; i < 10; i += 1) {
      w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 5 } });
      // a deferral refunds the job's attempt too (queue runner), so the job stays on attempt 1
      expect(await w.run(1)).toMatchObject({ outcome: 'defer', reasonCode: 'hiku_mail_rate_limited' });
      w.advance(5_000);
    }
    expect(row(w)).toMatchObject({ status: 'pending', attempts: 0 });
    await w.run();
    expect(row(w)).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('a deferral BEFORE the claim (switch off, config missing, the daily cap) releases nothing', async () => {
    const off = world();
    off.setEnv({ ...baseEnv(), ASHBY_PARTNER_MAIL_ENABLED: 'false' });
    await off.run();
    const cfg = world();
    cfg.setEnv({ ...baseEnv(), HIKU_MAIL_PROVIDER: '' });
    await cfg.run();
    const cap = world();
    cap.addSent(90);
    await cap.run();
    for (const x of [off, cfg, cap]) {
      expect(x.state.releases).toEqual([]);
      expect(row(x)).toMatchObject({ status: 'pending', attempts: 0 });
    }
  });

  it('a release that fails still defers; the next run resumes the sending row and sends once', async () => {
    const w = world();
    w.state.releaseFails = true;
    w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 30 } });
    expect(await w.run()).toMatchObject({ outcome: 'defer', reasonCode: 'hiku_mail_rate_limited' });
    expect(row(w)).toMatchObject({ status: 'sending', attempts: 1 });
    expect(w.lines.map((l) => l.outcome)).toContain('release_error');
    w.state.releaseFails = false;
    w.advance(30_000);
    await w.run();
    expect(row(w)).toMatchObject({ status: 'sent', attempts: 2 });
    expect(w.fake.delivered).toHaveLength(1);
  });

  it('a release refused because the row is no longer sending is logged as a closed code and still defers', async () => {
    const w = world();
    const release = w.store.releaseMail;
    w.store.releaseMail = async (id, now) => {
      row(w).status = 'failed';
      return release(id, now);
    };
    w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 30 } });
    expect(await w.run()).toMatchObject({ outcome: 'defer' });
    expect(w.lines.find((l) => l.outcome === 'release_refused')).toMatchObject({ code: 'not_sending_failed', level: 'warn' });
  });
});

describe('mail worker: logs', () => {
  it('no log line of the worker carries the address, the name, the link or the token', async () => {
    const scenarios: Array<(w: ReturnType<typeof world>) => void> = [
      () => undefined,
      (w) => { w.fake.next.push({ kind: 'lose_answer' }); },
      (w) => { w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'provider_auth', retryable: false } }); },
      (w) => { w.addSent(3, ADDRESS); },
      (w) => { w.state.suppressed.add(partnerEmailHmac(ADDRESS, KEY)!); },
      (w) => { w.facts.companyName = null; },
      (w) => { w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 30 } }); },
      (w) => { w.state.releaseFails = true; w.fake.next.push({ kind: 'fail', result: { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 30 } }); },
    ];
    const token = mintPartnerInviteToken(INVITE, 1, KEY)!;
    const forbidden = [ADDRESS, 'meera', 'Meera', 'Inventedname', token, token.slice(0, 22), token.slice(-43), '#i=',
      'hiku.example.com', INVITE, KEY.toString('base64'), 'Example Company', 'Inside Sales'];
    for (const setup of scenarios) {
      const w = world({ facts: {} });
      setup(w);
      try { await w.run(); } catch { /* retry path */ }
      try { await w.run(); } catch { /* retry path */ }
      const all = JSON.stringify([w.lines, w.raw]);
      expect(w.raw.length).toBeGreaterThan(0);
      for (const f of forbidden) expect(all).not.toContain(f);
      for (const line of w.raw) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        for (const k of Object.keys(parsed)) {
          expect(['timestamp', 'level', 'component', 'event', 'correlationId', 'error_category', 'error_type', 'phase', 'rejection_reason', 'turn_index']).toContain(k);
        }
        expect(String(parsed.error_category)).toMatch(/^hiku_mail_[a-z_]+$/);
        if (parsed.rejection_reason !== undefined) expect(parsed.rejection_reason).toMatch(/^outbox_[0-9a-f]{8}$/);
      }
    }
  });
});

describe('partner runtime', () => {
  const recordingClient = () => {
    const calls: string[] = [];
    const handler: ProxyHandler<object> = {
      get: (_t, prop) => { calls.push(String(prop)); return new Proxy(() => undefined, handler); },
      apply: () => { calls.push('call'); return new Proxy(() => undefined, handler); },
    };
    return { client: new Proxy(() => undefined, handler) as never, calls };
  };

  it('is null unless the partner switch is on; without the mail switch it never claims the mail queue (R-G)', () => {
    for (const e of [{}, { ASHBY_PARTNER_MAIL_ENABLED: 'true' }, { ASHBY_PARTNER_ENABLED: 'yes', ASHBY_PARTNER_MAIL_ENABLED: 'true' }]) {
      const { client, calls } = recordingClient();
      expect(createAshbyPartnerRuntime({ env: () => e, client })).toBeNull();
      expect(calls).toEqual([]);
    }
    // R-G: the partner switch alone builds the runtime for the phone reconcile; mail stays off.
    for (const e of [{ ASHBY_PARTNER_ENABLED: 'true' }, { ASHBY_PARTNER_ENABLED: 'true', ASHBY_PARTNER_MAIL_ENABLED: 'yes' }]) {
      const { client, calls } = recordingClient();
      const rt = createAshbyPartnerRuntime({ env: () => e, client });
      expect(rt).not.toBeNull();
      expect(calls).toEqual([]);
      expect(rt!.shouldClaim(HIKU_MAIL_QUEUE)).toBe(false);
    }
  });

  it('building it does no I/O and arms no timer; with only the mail switch it claims only the mail queue', () => {
    const { client, calls } = recordingClient();
    const timers: number[] = [];
    const rt = createAshbyPartnerRuntime({
      env: baseEnv, client, scheduler: { setTimer: (_fn, ms) => { timers.push(ms); return {}; }, clearTimer: () => undefined },
    });
    expect(rt).not.toBeNull();
    expect(calls).toEqual([]);
    expect(timers).toEqual([]);
    // Slice S6: one runner over both queues, each claimed only while its own switch is on (R3).
    expect(rt!.queues).toEqual(['ashby-partner-mail', 'ashby-partner-update']);
    expect(rt!.shouldClaim('ashby-partner-mail')).toBe(true);
    expect(rt!.shouldClaim('ashby-partner-update')).toBe(false);
  });

  it('drives a real queue job end to end, and claims nothing once a switch is off', async () => {
    const w = world();
    let env = baseEnv();
    const clock = () => new Date(w.nowMs()).toISOString();
    const queue = new Queue(new MemoryAdapter({ clock }), { clock });
    const fake: FakeMailPort = w.fake;
    const expired: string[] = [];
    const rt = createAshbyPartnerRuntime({
      env: () => env,
      queue,
      invitationStore: {
        claimMail: w.store.claimMail, settleMail: w.store.settleMail, releaseMail: w.store.releaseMail,
        expireInvitations: async (now) => { expired.push(now); return { status: 'ok', closed: 0 }; },
      },
      mailStore: w.store,
      port: () => fake,
      now: () => new Date(w.nowMs()),
      logger: { writer: () => undefined },
      mailLog: () => undefined,
    })!;
    // An update job sits on its own queue and is never claimed here (R3).
    await queue.enqueue('ashby-partner-update', { kind: 'update', assessment_id: ASSESS });
    env = { ...baseEnv(), ASHBY_PARTNER_MAIL_ENABLED: 'false' };
    await queue.enqueue(HIKU_MAIL_QUEUE, { kind: 'mail', outbox_id: OUTBOX }, { maxAttempts: 6 });
    await rt.tickAll();
    expect(fake.calls).toHaveLength(0);
    expect(w.state.claims).toBe(0);
    env = baseEnv();
    await rt.tickAll();
    // The runner settles the job in the background; wait for it.
    await vi.waitFor(() => expect(row(w).status).toBe('sent'));
    expect(fake.delivered).toHaveLength(1);
    expect(expired.length).toBeGreaterThan(0);
    const update = await queue.claim('ashby-partner-update');
    expect(update?.name).toBe('ashby-partner-update');
    await rt.stop();
  });

  it('index.ts builds it in its own try/catch, starts it and stops it on shutdown', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(index).toMatch(/let ashbyPartnerRuntime: AshbyPartnerRuntimeHandle \| null = null;\ntry \{\n  ashbyPartnerRuntime = createAshbyPartnerRuntime\(\);\n\} catch \{/);
    expect(index).toContain("error_category: 'ashby_partner_runtime_start_failed'");
    expect(index).toContain('ashbyPartnerRuntime.scheduler.start();');
    expect(index).toContain('await ashbyPartnerRuntime.stop();');
    expect(index.indexOf('let ashbyPartnerRuntime')).toBeGreaterThan(index.indexOf('let r1StorageRuntime'));
  });

  it('the runtime and worker sources never print: only the closed sink and queue metadata', () => {
    for (const f of ['../integrations/ashby-partner/runtime.ts', '../integrations/ashby-partner/mail/worker.ts']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src).not.toMatch(/console\./);
      expect(src).not.toMatch(/log\([^)]*(inviteEmail|candidateName|token|link|rendered)/);
    }
  });
});
