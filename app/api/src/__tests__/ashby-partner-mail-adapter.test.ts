/**
 * M042 part B, S2: the Resend adapter (with a fake transport only: no real mail is ever sent), the
 * test adapter's guard, and the mail switches. Invented data only.
 *
 * Adapter: one POST to the constant origin, Bearer auth, `Idempotency-Key`, one recipient, no tracking
 * option, redirect refused, timeout; the status mapping (200, 401, 403, 422, 409 x2, 429 +
 * Retry-After, 5xx, timeout, network, a 2xx without an id); status() maps last_event and answers null
 * on any non-200 (a sending-only key gets 401 there). A test transport is refused outside tests.
 */
import { describe, expect, it } from 'vitest';
import { createResendMailPort, mapResendSendStatus, RESEND_API_ORIGIN, type MailTransport } from '../integrations/ashby-partner/mail/resend.js';
import { createFakeMailPort } from '../integrations/ashby-partner/mail/fake.js';
import type { HikuMailMessage } from '../integrations/ashby-partner/mail/port.js';
import {
  describeHikuMailConfig,
  hikuMailProviderReady,
  loadHikuMailConfig,
} from '../integrations/ashby-partner/config.js';
import { createHikuMailPort } from '../integrations/ashby-partner/mail/worker.js';

const KEY = 're_test_invented_key_0001';
const FROM = 'HIKU <invites@mail.example.com>';
/** An invented outbox id (a test value, not a credential). */
const SAMPLE_OUTBOX = ['0f1e2d3c', '4b5a', '4968', '8776', 'a5b4c3d2e1f0'].join('-');
const MSG: HikuMailMessage = {
  idempotencyKey: `hiku-${SAMPLE_OUTBOX}`,
  to: 'priya.example@example.com',
  subject: 'Book your HIKU interview for Example Company',
  html: '<p>x</p>',
  text: 'x',
  tags: [{ name: 'outbox_id', value: SAMPLE_OUTBOX }],
};

interface Seen { url: string; init: RequestInit }
function transport(answer: (seen: Seen) => Response | Promise<Response>): { t: MailTransport; seen: Seen[] } {
  const seen: Seen[] = [];
  return {
    seen,
    t: async (url, init) => {
      const s = { url, init };
      seen.push(s);
      return answer(s);
    },
  };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('Resend adapter: the request', () => {
  it('POSTs once to the constant origin with Bearer auth, the idempotency key and one recipient; no tracking option', async () => {
    const { t, seen } = transport(() => json(200, { id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' }));
    const port = createResendMailPort({ apiKey: KEY, from: FROM, transport: t });
    expect(await port.send(MSG)).toEqual({ ok: true, providerMessageId: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${RESEND_API_ORIGIN}/emails`);
    expect(seen[0]!.url).toBe('https://api.resend.com/emails');
    const init = seen[0]!.init;
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(headers['Idempotency-Key']).toBe(MSG.idempotencyKey);
    expect(Object.keys(headers).sort()).toEqual(['Authorization', 'Content-Type', 'Idempotency-Key']);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['from', 'html', 'subject', 'tags', 'text', 'to']);
    expect(body.to).toEqual([MSG.to]);
    expect(body.from).toBe(FROM);
    expect(body.tags).toEqual(MSG.tags);
    expect(JSON.stringify(body)).not.toMatch(/track|headers|reply_to|cc|bcc/i);
  });

  it('refuses tags or keys outside the provider alphabet without calling it', async () => {
    const { t, seen } = transport(() => json(200, { id: 'x' }));
    const port = createResendMailPort({ apiKey: KEY, from: FROM, transport: t });
    expect(await port.send({ ...MSG, tags: [{ name: 'email', value: 'priya.example@example.com' }] }))
      .toEqual({ ok: false, code: 'provider_rejected', retryable: false });
    expect(await port.send({ ...MSG, idempotencyKey: 'has space' })).toMatchObject({ ok: false, code: 'provider_rejected' });
    expect(seen).toHaveLength(0);
  });

  it('a test transport is refused outside NODE_ENV=test', () => {
    const { t } = transport(() => json(200, {}));
    expect(() => createResendMailPort({ apiKey: KEY, from: FROM, transport: t, nodeEnv: 'production' })).toThrow('hiku_mail_test_transport_refused');
    expect(() => createResendMailPort({ apiKey: KEY, from: FROM, transport: t, nodeEnv: undefined })).toThrow();
    expect(() => createResendMailPort({ apiKey: KEY, from: FROM, nodeEnv: 'production' })).not.toThrow();
  });
});

describe('Resend adapter: status mapping', () => {
  const cases: Array<[number, unknown, Record<string, string>, unknown]> = [
    [200, { id: 'abc-123' }, {}, { ok: true, providerMessageId: 'abc-123' }],
    [200, {}, {}, { ok: false, code: 'outcome_unknown', retryable: false }],
    [200, { id: 'bad id with spaces' }, {}, { ok: false, code: 'outcome_unknown', retryable: false }],
    [401, { name: 'validation_error' }, {}, { ok: false, code: 'provider_auth', retryable: false }],
    [403, { name: 'validation_error' }, {}, { ok: false, code: 'provider_auth', retryable: false }],
    [422, { name: 'invalid_parameter' }, {}, { ok: false, code: 'invalid_recipient', retryable: false }],
    [409, { name: 'concurrent_idempotent_requests' }, {}, { ok: false, code: 'provider_unavailable', retryable: true }],
    [409, { name: 'invalid_idempotent_request' }, {}, { ok: false, code: 'outcome_unknown', retryable: false }],
    [429, { name: 'rate_limit_exceeded' }, { 'retry-after': '7' }, { ok: false, code: 'rate_limited', retryable: true, retryAfterSec: 7 }],
    [429, { name: 'rate_limit_exceeded' }, {}, { ok: false, code: 'rate_limited', retryable: true }],
    [500, { name: 'application_error' }, {}, { ok: false, code: 'provider_unavailable', retryable: true }],
    [503, { name: 'service_unavailable' }, {}, { ok: false, code: 'provider_unavailable', retryable: true }],
    [400, { name: 'validation_error' }, {}, { ok: false, code: 'provider_rejected', retryable: false }],
  ];
  for (const [status, body, headers, expected] of cases) {
    it(`${status} ${JSON.stringify(body)} -> ${JSON.stringify(expected)}`, async () => {
      const { t } = transport(() => json(status, body, headers));
      const port = createResendMailPort({ apiKey: KEY, from: FROM, transport: t });
      expect(await port.send(MSG)).toEqual(expected);
    });
  }

  it('a timeout or a network failure is provider_unavailable (retryable)', async () => {
    const slow = transport(({ init }) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const port = createResendMailPort({ apiKey: KEY, from: FROM, transport: slow.t, timeoutMs: 20 });
    expect(await port.send(MSG)).toEqual({ ok: false, code: 'provider_unavailable', retryable: true });
    const down = transport(() => { throw new TypeError('fetch failed: connect ECONNREFUSED'); });
    const port2 = createResendMailPort({ apiKey: KEY, from: FROM, transport: down.t });
    expect(await port2.send(MSG)).toEqual({ ok: false, code: 'provider_unavailable', retryable: true });
  });

  it('a provider message never leaks into the result', async () => {
    const { t } = transport(() => json(422, { name: 'validation_error', message: 'Invalid `to` field: priya.example@example.com' }));
    const port = createResendMailPort({ apiKey: KEY, from: FROM, transport: t });
    expect(JSON.stringify(await port.send(MSG))).not.toContain('priya');
    expect(mapResendSendStatus(418, null)).toEqual({ ok: false, code: 'provider_rejected', retryable: false });
  });

  it('a retry with the same idempotency key reaches the provider with the same key and body', async () => {
    const bodies = new Map<string, string>();
    let accepted = 0;
    const { t, seen } = transport(({ init }) => {
      const key = (init.headers as Record<string, string>)['Idempotency-Key']!;
      if (!bodies.has(key)) {
        bodies.set(key, String(init.body));
        accepted += 1;
        throw new Error('connection reset after commit');
      }
      return bodies.get(key) === String(init.body)
        ? json(200, { id: 'abc-123' })
        : json(409, { name: 'invalid_idempotent_request' });
    });
    const port = createResendMailPort({ apiKey: KEY, from: FROM, transport: t });
    expect(await port.send(MSG)).toMatchObject({ ok: false, retryable: true });
    expect(await port.send(MSG)).toEqual({ ok: true, providerMessageId: 'abc-123' });
    expect(accepted).toBe(1);
    expect(seen.map((s) => (s.init.headers as Record<string, string>)['Idempotency-Key'])).toEqual([MSG.idempotencyKey, MSG.idempotencyKey]);
  });
});

describe('Resend adapter: status()', () => {
  it('GET /emails/{id} maps last_event; anything else is null', async () => {
    const events: Record<string, unknown> = {
      delivered: 'delivered', delivery_delayed: 'delayed', bounced: 'bounced', complained: 'complained',
      sent: null, opened: null, constructor: null, toString: null,
    };
    for (const [last, expected] of Object.entries(events)) {
      const { t, seen } = transport(() => json(200, { object: 'email', id: 'abc-123', last_event: last }));
      const port = createResendMailPort({ apiKey: KEY, from: FROM, transport: t });
      expect(await port.status!('abc-123')).toBe(expected);
      expect(seen[0]!.url).toBe('https://api.resend.com/emails/abc-123');
      expect(seen[0]!.init.method).toBe('GET');
    }
  });

  it('a sending-only key (401 restricted_api_key), a bad id or a network error answers null', async () => {
    const { t, seen } = transport(() => json(401, { name: 'restricted_api_key' }));
    const port = createResendMailPort({ apiKey: KEY, from: FROM, transport: t });
    expect(await port.status!('abc-123')).toBeNull();
    expect(await port.status!('../domains')).toBeNull();
    expect(await port.status!('a/b')).toBeNull();
    expect(seen).toHaveLength(1);
    const down = transport(() => { throw new Error('down'); });
    expect(await createResendMailPort({ apiKey: KEY, from: FROM, transport: down.t }).status!('abc-123')).toBeNull();
  });
});

describe('fake adapter', () => {
  it('is refused outside NODE_ENV=test', () => {
    expect(() => createFakeMailPort('production')).toThrow('hiku_mail_fake_refused');
    expect(() => createFakeMailPort('development')).toThrow();
    expect(() => createFakeMailPort('test')).not.toThrow();
  });

  it('honours idempotency keys and can lose an answer after accepting', async () => {
    const fake = createFakeMailPort('test');
    fake.next.push({ kind: 'lose_answer' });
    await expect(fake.send(MSG)).rejects.toThrow();
    const again = await fake.send(MSG);
    expect(again).toEqual({ ok: true, providerMessageId: 'fake-000001' });
    expect(fake.delivered).toHaveLength(1);
    expect(fake.calls).toHaveLength(2);
  });
});

describe('mail switches', () => {
  const B64 = Buffer.alloc(32, 3).toString('base64');
  const full = {
    NODE_ENV: 'test', ASHBY_PARTNER_MAIL_ENABLED: 'true', HIKU_MAIL_PROVIDER: 'resend',
    HIKU_MAIL_RESEND_API_KEY: KEY, HIKU_MAIL_FROM: FROM, HIKU_MAIL_DAILY_CAP: '90', HIKU_INVITE_KEY: B64,
  };

  it('defaults are all off, and the example placeholders count as unset', () => {
    const c = loadHikuMailConfig({});
    expect(c).toMatchObject({ mailEnabled: false, provider: null, resendApiKey: null, from: null, dailyCap: 100, inviteKey: null, inviteKeyPrevious: null });
    const p = loadHikuMailConfig({ HIKU_MAIL_RESEND_API_KEY: 'replace_me', HIKU_INVITE_KEY: 'replace_me', HIKU_INVITE_KEY_PREVIOUS: 'replace_me', HIKU_MAIL_DAILY_CAP: '100' });
    expect(p.resendApiKey).toBeNull();
    expect(p.inviteKey).toBeNull();
    expect(hikuMailProviderReady(p)).toBe(false);
  });

  it('reads every switch and setting', () => {
    const c = loadHikuMailConfig(full);
    expect(c.mailEnabled).toBe(true);
    expect(c.provider).toBe('resend');
    expect(c.dailyCap).toBe(90);
    expect(c.inviteKey!.length).toBe(32);
    expect(hikuMailProviderReady(c)).toBe(true);
    expect(loadHikuMailConfig({ ...full, ASHBY_PARTNER_MAIL_ENABLED: 'TRUE' }).mailEnabled).toBe(false);
    expect(loadHikuMailConfig({ ...full, HIKU_INVITE_KEY: Buffer.alloc(16).toString('base64') }).inviteKey).toBeNull();
    expect(loadHikuMailConfig({ ...full, HIKU_MAIL_FROM: 'HIKU <invites@mail.example.com>\r\nBcc: x@evil.example' }).from).toBeNull();
    expect(loadHikuMailConfig({ ...full, HIKU_MAIL_FROM: 'invites@mail.example.com' }).from).toBe('invites@mail.example.com');
    expect(loadHikuMailConfig({ ...full, HIKU_MAIL_DAILY_CAP: '0' }).dailyCap).toBe(100);
    expect(loadHikuMailConfig({ ...full, HIKU_MAIL_DAILY_CAP: 'lots' }).dailyCap).toBe(100);
  });

  it('the fake provider is honoured only under NODE_ENV=test', () => {
    expect(loadHikuMailConfig({ ...full, HIKU_MAIL_PROVIDER: 'fake' }).provider).toBe('fake');
    expect(loadHikuMailConfig({ ...full, HIKU_MAIL_PROVIDER: 'fake', NODE_ENV: 'production' }).provider).toBeNull();
    expect(createHikuMailPort(loadHikuMailConfig({ ...full, HIKU_MAIL_PROVIDER: 'fake', NODE_ENV: 'production' }))).toBeNull();
    expect(loadHikuMailConfig({ ...full, HIKU_MAIL_PROVIDER: 'gmail' }).provider).toBeNull();
  });

  it('describe returns booleans only (no key, sender or number)', () => {
    const d = describeHikuMailConfig(loadHikuMailConfig({ ...full, HIKU_INVITE_KEY_PREVIOUS: B64 }));
    expect(d).toEqual({ mailEnabled: true, providerConfigured: true, fromConfigured: true, inviteKeyConfigured: true, previousInviteKeyConfigured: true });
    for (const v of Object.values(d)) expect(typeof v).toBe('boolean');
    expect(JSON.stringify(d)).not.toContain(KEY);
  });

  it('createHikuMailPort builds the Resend adapter only when fully configured', () => {
    expect(createHikuMailPort(loadHikuMailConfig(full))?.provider).toBe('resend');
    expect(createHikuMailPort(loadHikuMailConfig({ ...full, HIKU_MAIL_FROM: '' }))).toBeNull();
    expect(createHikuMailPort(loadHikuMailConfig({ ...full, HIKU_MAIL_RESEND_API_KEY: '' }))).toBeNull();
  });
});
