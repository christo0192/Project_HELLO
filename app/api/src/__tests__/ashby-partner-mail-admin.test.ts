/**
 * M042 part B, S2: the HIKU mail commands of scripts/ashby-partner-admin.ts. Invented data only.
 *
 * mail-test reads ONE address from stdin (never argv), refuses without a provider, sends the fixed
 * template with invented sample values through the port, and is audited; the address is never printed
 * or audited. resend-invite / mail-status / suppress-email / unsuppress-email / set-company-name /
 * set-invite-ttl call their store method, are audited (except the read), and print codes only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import {
  MAIL_TEST_SAMPLE,
  createSupabaseAdminMailStore,
  runAshbyPartnerAdmin,
  type AdminAudit,
  type AdminMailStore,
  type AdminStore,
} from '../../scripts/ashby-partner-admin.js';
import { loadHikuMailConfig } from '../integrations/ashby-partner/config.js';
import { partnerEmailHmac } from '../integrations/ashby-partner/invite-token.js';
import { createFakeMailPort } from '../integrations/ashby-partner/mail/fake.js';

const ACTOR = '6e000000-0000-4000-8000-0000000000a1';
const CONN = '6e000000-0000-4000-8000-000000000001';
const ASSESS = '6e000000-0000-4000-8000-000000000002';
const OUTBOX = '6e000000-0000-4000-8000-000000000003';
const OPERATOR = 'owner.invented@example.org';
const KEY = Buffer.alloc(32, 5);
const OLD = Buffer.alloc(32, 6);

const env = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: 'test', HIKU_MAIL_PROVIDER: 'fake', HIKU_MAIL_FROM: 'HIKU <invites@mail.example.com>',
  HIKU_INVITE_KEY: KEY.toString('base64'), HIKU_INVITE_KEY_PREVIOUS: OLD.toString('base64'), ...over,
});

function harness(stdin = `${OPERATOR}\n`, e: NodeJS.ProcessEnv = env()) {
  const calls: Array<[string, unknown[]]> = [];
  const suppressed = new Set<string>();
  const mailStore: AdminMailStore = {
    async resendInvite(a, actor, rotate, now) {
      calls.push(['resendInvite', [a, actor, rotate, now]]);
      return a === ASSESS ? { status: 'ok', outboxId: OUTBOX, inviteGeneration: rotate ? 2 : 1 } : { status: 'not_found' };
    },
    async mailStatus(a) {
      calls.push(['mailStatus', [a]]);
      return a === ASSESS
        ? { found: true, rows: [{ seq: 1, purpose: 'invite', status: 'sent', attempts: 1, failure_code: null, delivery_event: null, provider: 'resend', created_at: '2026-12-08T06:00:00Z', sent_at: '2026-12-08T06:00:05Z' }] }
        : { found: false, rows: [] };
    },
    async suppress(h) { calls.push(['suppress', [h]]); const had = suppressed.has(h); suppressed.add(h); return !had; },
    async unsuppress(hs) { calls.push(['unsuppress', [hs]]); let n = 0; for (const h of hs) if (suppressed.delete(h)) n += 1; return n; },
    async setCompanyName(c, n, now) { calls.push(['setCompanyName', [c, n, now]]); return c === CONN; },
    async setInviteTtl(c, h, now) { calls.push(['setInviteTtl', [c, h, now]]); return c === CONN; },
    // 0211 (S3b): every fixture here is in 'hiku' mode; ashby-partner-invite-mail-by.test.ts covers 'ashby'.
    async inviteMailFacts(c) { calls.push(['inviteMailFacts', [c]]); return c === CONN ? { isHome: false, inviteMailBy: 'hiku' } : null; },
    async setInviteMailBy(c, by, now) { calls.push(['setInviteMailBy', [c, by, now]]); return c === CONN; },
    // A read before the resend; not recorded, so `calls` still lists the writes these tests check.
    async assessmentInviteMail(a) { return a === ASSESS ? { assessment: 'hiku', connection: 'hiku' } : null; },
  };
  const audits: Array<{ command: string; metadata: Record<string, unknown> }> = [];
  const audit: AdminAudit = async (_actor, command, _event, metadata) => { audits.push({ command, metadata }); };
  const out: string[] = [];
  const err: string[] = [];
  const fake = createFakeMailPort('test');
  let stdinReads = 0;
  const run = (argv: string[]) => runAshbyPartnerAdmin(argv, {
    store: {} as AdminStore,
    audit,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    now: () => new Date('2026-12-08T06:00:00Z'),
    mail: {
      store: mailStore,
      readStdin: async () => { stdinReads += 1; return stdin; },
      config: () => loadHikuMailConfig(e),
      port: (c) => (c.provider === 'fake' ? fake : null),
      webOrigin: () => 'https://hiku.example.com',
    },
  });
  return { calls, audits, out, err, fake, suppressed, run, stdinReads: () => stdinReads };
}

const everything = (h: ReturnType<typeof harness>) => JSON.stringify([h.out, h.err, h.audits, h.calls]);

describe('mail-test', () => {
  it('sends the fixed template with invented sample values to the ONE stdin address, audited, never printed', async () => {
    const h = harness(`  ${OPERATOR.toUpperCase()}  \n`);
    expect(await h.run(['mail-test', '--actor', ACTOR])).toBe(0);
    expect(h.fake.delivered).toHaveLength(1);
    const m = h.fake.delivered[0]!;
    expect(m.to).toBe(OPERATOR);
    expect(m.subject).toBe(`Book your HIKU interview for ${MAIL_TEST_SAMPLE.company}`);
    expect(m.text).toContain(`enter this email address: ${MAIL_TEST_SAMPLE.email}`);
    expect(m.text).toContain('Hello Sample,');
    expect(m.text).toMatch(/https:\/\/hiku\.example\.com\/book#i=[A-Za-z0-9_-]{22}\.1\.[A-Za-z0-9_-]{43}/);
    expect(m.idempotencyKey).toMatch(/^hiku-test-[0-9a-f-]{36}$/);
    expect(h.audits).toEqual([{ command: 'mail-test', metadata: { resource: 'hiku_mail_test', provider: 'fake', outcome: 'accepted' } }]);
    expect(everything(h).toLowerCase()).not.toContain(OPERATOR);
  });

  it('refuses without a provider (before reading stdin) and never reads the address from argv', async () => {
    const h = harness(`${OPERATOR}\n`, env({ HIKU_MAIL_PROVIDER: '' }));
    expect(await h.run(['mail-test', '--actor', ACTOR])).toBe(2);
    expect(h.stdinReads()).toBe(0);
    expect(h.fake.calls).toHaveLength(0);
    const a = harness('');
    expect(await a.run(['mail-test', '--actor', ACTOR, OPERATOR])).toBe(2);
    expect(a.fake.calls).toHaveLength(0);
    expect(everything(a)).not.toContain(OPERATOR);
    const b = harness('');
    expect(await b.run(['mail-test', '--actor', ACTOR])).toBe(2);
    const c = harness(`${OPERATOR}\nsecond.invented@example.org\n`);
    expect(await c.run(['mail-test', '--actor', ACTOR])).toBe(2);
    expect(c.fake.calls).toHaveLength(0);
  });

  it('a provider refusal is a closed code, audited, exit 1', async () => {
    const h = harness();
    h.fake.next.push({ kind: 'fail', result: { ok: false, code: 'provider_auth', retryable: false } });
    expect(await h.run(['mail-test', '--actor', ACTOR])).toBe(1);
    expect(h.err).toEqual(['test mail not accepted: provider_auth']);
    expect(h.audits[0]!.metadata.outcome).toBe('provider_auth');
  });
});

describe('resend-invite and mail-status', () => {
  it('resend-invite queues through partner_mail_resend, with --rotate, and is audited', async () => {
    const h = harness();
    expect(await h.run(['resend-invite', '--assessment', ASSESS, '--actor', ACTOR, '--rotate'])).toBe(0);
    expect(h.calls[0]).toEqual(['resendInvite', [ASSESS, ACTOR, true, '2026-12-08T06:00:00.000Z']]);
    expect(h.audits[0]!.metadata).toMatchObject({ resource: 'partner_mail_outbox', assessment_id: ASSESS, outbox_id: OUTBOX, rotate: true, invite_generation: 2 });
    expect(h.out[0]).toContain('earlier link revoked');
    const r = harness();
    expect(await r.run(['resend-invite', '--assessment', '6e000000-0000-4000-8000-0000000000ff', '--actor', ACTOR])).toBe(1);
    expect(r.err).toEqual(['resend refused: not_found']);
    expect(r.audits).toHaveLength(0);
  });

  it('mail-status prints codes and times only, and needs no stdin', async () => {
    const h = harness();
    expect(await h.run(['mail-status', '--assessment', ASSESS])).toBe(0);
    const printed = JSON.parse(h.out.join('\n')) as { mails: Array<Record<string, unknown>> };
    expect(Object.keys(printed.mails[0]!).sort()).toEqual(['attempts', 'created_at', 'delivery_event', 'failure_code', 'provider', 'purpose', 'sent_at', 'seq', 'status']);
    expect(h.stdinReads()).toBe(0);
    expect(await harness().run(['mail-status', '--assessment', '6e000000-0000-4000-8000-0000000000ff'])).toBe(2);
  });
});

describe('suppress-email and unsuppress-email', () => {
  it('suppress stores only the HMAC of the normalised stdin address under the current key; audited without the address', async () => {
    const h = harness(` ${OPERATOR.toUpperCase()}\n`);
    expect(await h.run(['suppress-email', '--actor', ACTOR])).toBe(0);
    const hmac = partnerEmailHmac(OPERATOR, KEY)!;
    expect(h.calls).toEqual([['suppress', [hmac]]]);
    expect(h.audits[0]!.metadata).toEqual({ resource: 'partner_mail_suppression', hmac_prefix: hmac.slice(0, 8), added: true });
    expect(everything(h).toLowerCase()).not.toContain(OPERATOR);
    expect(await h.run(['suppress-email', '--actor', ACTOR])).toBe(0);
    expect(h.out.at(-1)).toContain('already suppressed');
  });

  it('unsuppress removes the HMAC under the current and the previous key', async () => {
    const h = harness();
    h.suppressed.add(partnerEmailHmac(OPERATOR, OLD)!);
    expect(await h.run(['unsuppress-email', '--actor', ACTOR])).toBe(0);
    expect(h.calls[0]).toEqual(['unsuppress', [[partnerEmailHmac(OPERATOR, KEY), partnerEmailHmac(OPERATOR, OLD)]]]);
    expect(h.out).toEqual(['1 suppression row(s) removed']);
    expect(h.audits[0]!.metadata).toEqual({ resource: 'partner_mail_suppression', removed: 1 });
  });

  it('refuses without HIKU_INVITE_KEY, and a bad address is not echoed', async () => {
    const h = harness(`${OPERATOR}\n`, env({ HIKU_INVITE_KEY: '' }));
    expect(await h.run(['suppress-email', '--actor', ACTOR])).toBe(2);
    expect(h.calls).toHaveLength(0);
    const b = harness('not an address <script>\n');
    expect(await b.run(['suppress-email', '--actor', ACTOR])).toBe(2);
    expect(everything(b)).not.toContain('<script');
    expect(everything(b)).not.toContain('not an address');
  });
});

describe('set-company-name and set-invite-ttl', () => {
  it('set-company-name checks the column pattern and is audited', async () => {
    const h = harness();
    expect(await h.run(['set-company-name', '--connection', CONN, '--name', 'Example & Sons (India)', '--actor', ACTOR])).toBe(0);
    expect(h.calls[0]).toEqual(['setCompanyName', [CONN, 'Example & Sons (India)', '2026-12-08T06:00:00.000Z']]);
    expect(h.audits[0]!.metadata).toEqual({ resource: 'partner_connection', connection_id: CONN, company_display_name: 'Example & Sons (India)' });
    for (const bad of ['<b>Evil</b>', 'Evil\nBcc: x', '-Leading', 'evil@example.org', 'A'.repeat(81)]) {
      const r = harness();
      expect(await r.run(['set-company-name', '--connection', CONN, '--name', bad, '--actor', ACTOR])).toBe(2);
      expect(r.calls).toHaveLength(0);
    }
  });

  it('set-invite-ttl takes 24 to 336 hours and is audited', async () => {
    const h = harness();
    expect(await h.run(['set-invite-ttl', '--connection', CONN, '--hours', '72', '--actor', ACTOR])).toBe(0);
    expect(h.audits[0]!.metadata).toEqual({ resource: 'partner_connection', connection_id: CONN, invite_ttl_hours: 72 });
    for (const bad of ['23', '337', '1.5', 'week']) {
      const r = harness();
      expect(await r.run(['set-invite-ttl', '--connection', CONN, '--hours', bad, '--actor', ACTOR])).toBe(2);
      expect(r.calls).toHaveLength(0);
    }
    expect(await harness().run(['set-invite-ttl', '--connection', '6e000000-0000-4000-8000-0000000000ff', '--hours', '72', '--actor', ACTOR])).toBe(2);
  });

  it('without mail deps the commands are unavailable', async () => {
    const out: string[] = [];
    const code = await runAshbyPartnerAdmin(['mail-status', '--assessment', ASSESS], {
      store: {} as AdminStore, audit: async () => undefined, out: (l) => out.push(l), err: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(out[0]).toContain('not available');
  });
});

describe('Supabase adapter of the mail commands', () => {
  it('mail-status selects codes and times only, never the address', async () => {
    const selects: string[] = [];
    const builder = (data: unknown) => {
      const b: Record<string, unknown> = {};
      b.select = (cols: string) => { selects.push(cols); return b; };
      b.eq = () => b;
      b.order = () => Promise.resolve({ data: [], error: null });
      b.maybeSingle = () => Promise.resolve({ data, error: null });
      return b;
    };
    const client = { from: (t: string) => builder(t === 'partner_assessments' ? { id: ASSESS } : null), rpc: async () => ({ data: {}, error: null }) } as unknown as SupabaseClient;
    const store = createSupabaseAdminMailStore(client);
    expect(await store.mailStatus(ASSESS)).toEqual({ found: true, rows: [] });
    expect(selects.join(',')).not.toMatch(/email|name|message_id/);
  });
});
