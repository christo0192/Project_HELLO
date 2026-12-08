/**
 * M042 part B, S2: the invitation token, the suppression HMAC, the link and the mail renderer.
 * Invented data only.
 *
 * Token: mint/verify round trip, the previous key, a wrong generation, a tampered MAC or id, the
 * strict pattern. HMAC: normalised address, current + previous key. Link: built only from the invite
 * id, generation and key; the home variant has no token. Renderer: the subject and both bodies as
 * design 4.6 (golden files), every variable rule, escaping, dropped optionals, render_refused on a
 * required value, and no candidate or job text in the subject for hostile inputs.
 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PARTNER_INVITE_LINK_PATTERN,
  PARTNER_INVITE_TOKEN_PATTERN,
  mintPartnerInviteToken,
  normalizeInviteEmail,
  partnerEmailHmac,
  partnerEmailHmacs,
  partnerInviteLink,
  verifyPartnerInviteToken,
} from '../integrations/ashby-partner/invite-token.js';
import { normalizePublicEmail } from '../lib/r1/meet/public/normalize.js';
import {
  escapeHtml,
  formatIstDate,
  renderInviteMail,
  ttlDays,
  usableFirstName,
  usableJobName,
  type InviteMailInput,
} from '../integrations/ashby-partner/mail/render.js';

const KEY = Buffer.alloc(32, 7);
const OLD_KEY = Buffer.alloc(32, 9);
const INVITE = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const golden = (name: string): string =>
  readFileSync(new URL(`./fixtures/hiku-mail/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('invitation token', () => {
  it('mints the 22.g.43 shape and verifies under the current key', () => {
    const token = mintPartnerInviteToken(INVITE, 1, KEY)!;
    expect(token).toMatch(PARTNER_INVITE_TOKEN_PATTERN);
    expect(token.length).toBe(22 + 1 + 1 + 1 + 43);
    expect(verifyPartnerInviteToken(token, { current: KEY })).toEqual({ inviteId: INVITE, generation: 1 });
    // The token does not carry the id in clear text form.
    expect(token).not.toContain(INVITE);
  });

  it('a token minted under the previous key verifies while that key is kept, and not after', () => {
    const token = mintPartnerInviteToken(INVITE, 2, OLD_KEY)!;
    expect(verifyPartnerInviteToken(token, { current: KEY, previous: OLD_KEY })).toEqual({ inviteId: INVITE, generation: 2 });
    expect(verifyPartnerInviteToken(token, { current: KEY })).toBeNull();
    expect(verifyPartnerInviteToken(token, { current: KEY, previous: null })).toBeNull();
  });

  it('a wrong generation, a tampered MAC or id, or a wrong pattern does not verify', () => {
    const token = mintPartnerInviteToken(INVITE, 1, KEY)!;
    const [id, , mac] = token.split('.') as [string, string, string];
    expect(verifyPartnerInviteToken(`${id}.2.${mac}`, { current: KEY })).toBeNull();
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
    expect(verifyPartnerInviteToken(`${id}.1.${flip(mac, 5)}`, { current: KEY })).toBeNull();
    expect(verifyPartnerInviteToken(`${flip(id, 3)}.1.${mac}`, { current: KEY })).toBeNull();
    for (const bad of [
      '', token + 'x', token.slice(1), `${id}.0.${mac}`, `${id}.10.${mac}`, `${id}.1.${mac}=`,
      `${id}..${mac}`, token.replace('.', ':'), ` ${token}`, `${id}.1.${mac.slice(0, 42)}+`,
    ]) {
      expect(verifyPartnerInviteToken(bad, { current: KEY })).toBeNull();
    }
    // A wrong key never verifies.
    expect(verifyPartnerInviteToken(token, { current: OLD_KEY })).toBeNull();
  });

  it('refuses short keys, bad ids and out-of-range generations', () => {
    expect(mintPartnerInviteToken(INVITE, 1, Buffer.alloc(16, 1))).toBeNull();
    expect(mintPartnerInviteToken('not-a-uuid', 1, KEY)).toBeNull();
    expect(mintPartnerInviteToken(INVITE, 0, KEY)).toBeNull();
    expect(mintPartnerInviteToken(INVITE, 10, KEY)).toBeNull();
    expect(mintPartnerInviteToken(INVITE.toUpperCase(), 1, KEY)).toBe(mintPartnerInviteToken(INVITE, 1, KEY));
  });

  it('random ids and keys always round-trip', () => {
    for (let i = 0; i < 50; i += 1) {
      const key = randomBytes(32);
      const h = randomBytes(16).toString('hex');
      const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
      const g = 1 + (i % 9);
      expect(verifyPartnerInviteToken(mintPartnerInviteToken(id, g, key)!, { current: key })).toEqual({ inviteId: id, generation: g });
    }
  });
});

describe('suppression HMAC', () => {
  it('normalises the address as /book does and keys it', () => {
    const a = partnerEmailHmac('  Priya.Example@Example.COM ', KEY);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(partnerEmailHmac('priya.example@example.com', KEY)).toBe(a);
    expect(partnerEmailHmac('priya.example@example.com', OLD_KEY)).not.toBe(a);
    expect(partnerEmailHmac('not an address', KEY)).toBeNull();
    expect(partnerEmailHmac('priya.example@example.com', Buffer.alloc(8))).toBeNull();
  });

  it('answers the current and the previous key HMACs', () => {
    expect(partnerEmailHmacs('priya.example@example.com', { current: KEY, previous: OLD_KEY })).toEqual([
      partnerEmailHmac('priya.example@example.com', KEY),
      partnerEmailHmac('priya.example@example.com', OLD_KEY),
    ]);
    expect(partnerEmailHmacs('priya.example@example.com', { current: KEY })).toHaveLength(1);
  });
});

describe('the /book link', () => {
  it('partner: built from the invite id, generation and key only, and matches its pattern', () => {
    const token = mintPartnerInviteToken(INVITE, 3, KEY)!;
    const link = partnerInviteLink('https://hiku.example.com/, https://other.example.com', token);
    expect(link).toBe(`https://hiku.example.com/book#i=${token}`);
    expect(link).toMatch(PARTNER_INVITE_LINK_PATTERN);
    expect(link).not.toMatch(/@|\?/);
  });

  it('home: plain /book with no token', () => {
    const link = partnerInviteLink('https://hiku.example.com', null);
    expect(link).toBe('https://hiku.example.com/book');
    expect(link).toMatch(PARTNER_INVITE_LINK_PATTERN);
    expect(link).not.toContain('#');
  });

  it('the pattern refuses anything else', () => {
    for (const bad of [
      'http://hiku.example.com/book', 'https://hiku.example.com/book?x=1', 'https://hiku.example.com/bookx',
      'https://user@hiku.example.com/book', 'javascript:alert(1)', 'https://hiku.example.com/book#i=short',
      'https://hiku.example.com/book#i=' + 'A'.repeat(22) + '.1.' + 'A'.repeat(43) + '"><a',
    ]) {
      expect(bad).not.toMatch(PARTNER_INVITE_LINK_PATTERN);
    }
    expect('http://localhost:5173/book').toMatch(PARTNER_INVITE_LINK_PATTERN);
  });
});

const TOKEN = mintPartnerInviteToken(INVITE, 1, KEY)!;
function input(over: Partial<InviteMailInput> = {}): InviteMailInput {
  return {
    company: 'Example Company',
    candidateName: 'Priya Example',
    jobName: 'Sales Associate',
    email: 'priya.example@example.com',
    link: `https://hiku.example.com/book#i=${TOKEN}`,
    deadline: { kind: 'date', expiresAt: '2026-12-15T10:00:00.000Z' },
    ...over,
  };
}

describe('renderer (design 4.6)', () => {
  it('golden: subject, plain text and HTML of a partner invitation', () => {
    // A fixed sample in the link's shape (the bytes 0..15, generation 1, a dummy MAC): not a credential.
    const sample = [Buffer.from(Array.from({ length: 16 }, (_, i) => i)).toString('base64url'), '1', 'A'.repeat(42) + 'E'].join('.');
    const r = renderInviteMail(input({ link: `https://hiku.example.com/book#i=${sample}` }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.subject).toBe('Book your HIKU interview for Example Company');
    expect(r.text).toBe(golden('partner.txt'));
    expect(r.html).toBe(golden('partner.html'));
  });

  it('golden: the home variant (no first name, no job, "within 7 days", plain /book)', () => {
    const r = renderInviteMail(input({
      candidateName: null, jobName: null, link: 'https://hiku.example.com/book', deadline: { kind: 'days', days: 7 },
    }));
    expect(r.ok && r.text).toBe(golden('home.txt'));
    expect(r.ok && r.html).toContain('<p>Hello,</p>');
    expect(r.ok && r.html).toContain('Please book within 7 days. If you need more time');
    expect(r.ok && r.text).not.toContain('stops working');
    expect(r.ok && r.text).not.toContain('#i=');
  });

  it('the bold same-address sentence is in both parts, with the address', () => {
    const r = renderInviteMail(input());
    if (!r.ok) throw new Error('refused');
    expect(r.text).toContain('*** When you book, enter this email address: priya.example@example.com ***');
    expect(r.text).toContain('*** It must be the same address this email was sent to.');
    expect(r.html).toContain('<strong>When you book, enter this email address: priya.example@example.com. It must be the same address this email was sent to.');
    expect(r.text).toContain('includes a mock call');
    expect(r.text).toContain('HIKU');
    expect(r.text).not.toMatch(/role-play|roleplay/i);
  });

  it('first name: letters only, else "Hello,"', () => {
    expect(usableFirstName('Priya Example')).toBe('Priya');
    expect(usableFirstName("  O'Neil  Example")).toBe("O'Neil");
    expect(usableFirstName('Zoë Example')).toBe('Zoë');
    expect(usableFirstName('J.R. Example')).toBe('J.R.');
    for (const bad of ['', '   ', '<b>Priya</b>', 'Priya<script>', '1Priya', 'http://x.example', 'a@b.c', '-Priya', 'www.evil', 'evil.example', null]) {
      expect(usableFirstName(bad as string | null)).toBeNull();
    }
    expect(usableFirstName('A'.repeat(40))).toBe('A'.repeat(40));
    expect(usableFirstName('A'.repeat(41))).toBeNull();
    const r = renderInviteMail(input({ candidateName: '<img src=x onerror=alert(1)>' }));
    expect(r.ok && r.text.startsWith('Hello,\n')).toBe(true);
  });

  it('job: its pattern, no URL, www. or @; else the sentence drops it', () => {
    expect(usableJobName('Sales Associate (Inside Sales) - Pune')).toBe('Sales Associate (Inside Sales) - Pune');
    expect(usableJobName('C++ / R&D Engineer')).toBe('C++ / R&D Engineer');
    for (const bad of ['Visit www.evil.example', 'https://evil.example', 'mail me@evil.example', 'Job\nBcc: x', '<b>Job</b>', '', 'A'.repeat(81)]) {
      expect(usableJobName(bad)).toBeNull();
    }
    const r = renderInviteMail(input({ jobName: 'Apply at www.evil.example' }));
    expect(r.ok && r.text).toContain('the next step of your application: an interview with Lexy on HIKU.');
    expect(r.ok && r.text).not.toContain('evil');
  });

  it('required values refuse the whole mail', () => {
    const cases: Array<[Partial<InviteMailInput>, string]> = [
      [{ company: '' }, 'company'],
      [{ company: 'Example\nBcc: x@evil.example' }, 'company'],
      [{ company: '<b>Example</b>' }, 'company'],
      [{ email: 'not-an-address' }, 'email'],
      [{ email: 'a"b@example.com' }, 'email'],
      [{ email: 'a@example.com,b@example.com' }, 'email'],
      [{ email: 'a@example.com\r\nBcc: b@example.com' }, 'email'],
      [{ email: 'a​@example.com' }, 'email'],
      [{ link: 'https://evil.example/phish' }, 'link'],
      [{ link: 'http://hiku.example.com/book' }, 'link'],
      [{ deadline: { kind: 'date', expiresAt: 'soon' } }, 'deadline'],
      [{ deadline: { kind: 'days', days: 0 } }, 'deadline'],
      [{ deadline: { kind: 'days', days: 15 } }, 'deadline'],
    ];
    for (const [over, field] of cases) {
      expect(renderInviteMail(input(over))).toEqual({ ok: false, code: 'render_refused', field });
    }
  });

  it('hostile inputs never reach the subject, and the HTML holds no unescaped input', () => {
    const hostile = [
      'Priya\r\nBcc: victim@evil.example', '<script>alert(1)</script>', 'https://evil.example/login',
      'admin@evil.example', '"><img src=x>', 'www.evil.example', "Robert'); DROP TABLE x;--",
    ];
    for (const h of hostile) {
      const r = renderInviteMail(input({ candidateName: h, jobName: h }));
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.subject).toBe('Book your HIKU interview for Example Company');
      expect(r.subject).not.toMatch(/[\r\n<>@]/);
      for (const part of ['<script', '<img', 'evil.example', 'Bcc:', 'DROP TABLE']) {
        expect(r.html).not.toContain(part);
        expect(r.text).not.toContain(part);
      }
    }
    // A company with characters that need escaping is escaped in the HTML.
    const r = renderInviteMail(input({ company: "Example & Sons (O'Brien)" }));
    if (!r.ok) throw new Error('refused');
    expect(r.html).toContain('Example &amp; Sons (O&#39;Brien)');
    expect(r.html).not.toContain("Example & Sons (O'Brien)");
    expect(r.subject).toBe("Book your HIKU interview for Example & Sons (O'Brien)");
    // Every attribute and tag in the HTML is the template's own.
    const tags = r.html.match(/<[a-z][^>]*>/g) ?? [];
    for (const t of tags) expect(t).toMatch(/^<(html|head|meta|title|body|div|p|h2|a|br|strong)\b/);
  });

  it('IST dates and TTL days', () => {
    expect(formatIstDate('2026-12-15T18:29:00Z')).toBe('Tuesday 15 December 2026');
    expect(formatIstDate('2026-12-15T18:30:00Z')).toBe('Wednesday 16 December 2026');
    expect(formatIstDate('nope')).toBeNull();
    expect(ttlDays(168)).toBe(7);
    expect(ttlDays(24)).toBe(1);
    expect(ttlDays(336)).toBe(14);
    expect(ttlDays(23)).toBeNull();
    const one = renderInviteMail(input({ link: 'https://hiku.example.com/book', deadline: { kind: 'days', days: 1 } }));
    expect(one.ok && one.text).toContain('Please book within 1 day.');
    expect(escapeHtml(`<&>"'`)).toBe('&lt;&amp;&gt;&quot;&#39;');
  });
});

describe('normalizeInviteEmail is the /book normalisation', () => {
  it('equals normalizePublicEmail over a fixed corpus (a change on either side fails here)', () => {
    const corpus = [
      'priya.example@example.com', '  Priya.Example@Example.COM ', 'A.B+C@Gmail.com', 'x@y', '@example.com',
      'a@', 'a@@b.c', 'a b@c.d', 'a\u200b@c.d', 'a\u0000@c.d', 'ÉLODIE@EXAMPLE.FR', 'e\u0301lodie@example.fr',
      'İnci@example.com', 'ß@example.de', 'x'.repeat(250) + '@e.co', 'x'.repeat(1025), '', '   ', 'a@b.c\n',
      'Ａ@example.com', 'mixed.Case@Sub.Example.ORG', 'tab\t@x.y', 'quote"@x.y', 'ǅ@x.y',
    ];
    for (const raw of corpus) expect(normalizeInviteEmail(raw), JSON.stringify(raw)).toBe(normalizePublicEmail(raw));
    for (let i = 0; i < 300; i += 1) {
      const chars = Array.from({ length: 1 + (i % 17) }, (_, j) => String.fromCodePoint(32 + ((i * 7919 + j * 104729) % 0x2ff)));
      const raw = `${chars.join('')}@Ex${i}.Com`;
      expect(normalizeInviteEmail(raw), JSON.stringify(raw)).toBe(normalizePublicEmail(raw));
    }
  });
});
