/**
 * M054: the TA reply box's words. Every closed-box code and every refusal comes out as its own plain
 * sentence (never the code), the counter counts like the API (code points after trimming), the newest
 * message time is sent back exactly as received, and the web copy of the API's types is the API file
 * word for word.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EXTRA_SWITCH_COPY,
  STAFF_REPLY_MAX,
  newestSeen,
  replyBlockLine,
  replyCounter,
  replyLength,
  replyRefusalLine,
  staffFailureLabel,
  staffSenderLabel,
  tapWaitLine,
} from './whatsapp-staff-reply';
import type { WhatsappStaffReplyBlock } from './whatsapp-staff-reply-types';

const BLOCK_LINES: Record<WhatsappStaffReplyBlock, string> = {
  off: 'Replying from HIKU is switched off. An admin can switch it on in Overview.',
  not_connected: "WhatsApp is not connected yet, so replies can't be sent.",
  paused: 'WhatsApp messages are paused. Nothing can be sent until an admin resumes them.',
  dsar_hold: "This candidate's data is held for a data request, so we can't message them.",
  opted_out: 'This candidate asked us not to message them (STOP). Replies are blocked.',
  number_changed: "The candidate's number has changed since this chat, so replies are blocked.",
  window_closed: "You can reply only within 24 hours of the candidate's last message. Their last message was on 21 Dec 2026, 10:00 IST, so WhatsApp won't deliver a typed reply now.",
  bot_replying: 'Christy is answering this chat right now. Try again in a minute.',
};

describe('replyBlockLine: why the box is closed (design section 1)', () => {
  it.each(Object.entries(BLOCK_LINES))('%s', (code, line) => {
    expect(replyBlockLine(code as WhatsappStaffReplyBlock, 'christy', '21 Dec 2026, 10:00 IST')).toBe(line);
  });

  it('window closed and the candidate never wrote: only templates', () => {
    expect(replyBlockLine('window_closed', 'lexy', null)).toBe("The candidate hasn't written to us, so WhatsApp only allows approved templates.");
  });

  it('names the bot of the chat', () => {
    expect(replyBlockLine('bot_replying', 'lexy', null)).toBe('Lexy is answering this chat right now. Try again in a minute.');
  });

  it('an unknown code is a general sentence, never the code', () => {
    const line = replyBlockLine('something_new' as WhatsappStaffReplyBlock, 'christy', null);
    expect(line).toBe("Replies can't be sent on this chat right now.");
    expect(replyBlockLine(null, 'christy', null)).toBe(line);
  });
});

describe('replyRefusalLine: a refused send', () => {
  it.each([
    // The false positives a TA meets (review minor 4) are named, so the refusal is never untrue.
    ['link_not_allowed', 'Remove the link. Only the interview booking link can be sent here. Words joined by a full stop, like "time.In" or "ASP.NET", count as a link too: add a space or write them another way.'],
    ['contact_in_text', "Remove the phone number or email address. Replies can't share contact details. Ten digits close together, like 1200000-1500000, count as a phone number too: write 12-15 lakh."],
    ['too_long', 'Keep it under 1,000 characters (now 1,204).'],
    ['empty', 'Type a message first.'],
    ['bad_characters', 'Remove the special control characters.'],
    ['rate_limited_you', "You're sending a lot. Wait a few minutes."],
    ['rate_limited_thread', 'This chat has had many replies. Wait a few minutes.'],
    ['stale_view', 'New messages arrived. The chat was reloaded: read them, then send again.'],
    ['bot_replying', 'Lexy is answering this chat right now. Try again in a minute.'],
    ['opted_out', 'This candidate asked us not to message them (STOP). Replies are blocked.'],
    ['paused', 'WhatsApp messages are paused. Nothing can be sent until an admin resumes them.'],
  ])('%s', (code, line) => {
    expect(replyRefusalLine(code, 'lexy', 1204, null)).toBe(line);
  });

  it('an unknown code gives null (the caller falls back on the HTTP status)', () => {
    expect(replyRefusalLine('brand_new', 'christy', 1, null)).toBeNull();
    expect(replyRefusalLine(null, 'christy', 1, null)).toBeNull();
  });
});

describe('the counter counts like the API', () => {
  it('code points after trimming; 1000 fits, 1001 is over', () => {
    expect(replyLength('  hi  ')).toBe(2);
    expect(replyLength('😀😀')).toBe(2);
    expect(replyCounter('a'.repeat(STAFF_REPLY_MAX))).toEqual({ line: '1,000 / 1,000', over: false, count: 1000 });
    expect(replyCounter(` ${'a'.repeat(1001)} `)).toEqual({ line: '1,001 / 1,000', over: true, count: 1001 });
    expect(replyCounter('').line).toBe('0 / 1,000');
  });
});

describe('a TA message in the list', () => {
  it('says who sent it, or the team, never anything that is not a first name', () => {
    expect(staffSenderLabel('Priya')).toBe('Sent by Priya (team)');
    expect(staffSenderLabel(null)).toBe('Sent by the team');
    expect(staffSenderLabel(undefined)).toBe('Sent by the team');
    expect(staffSenderLabel('priya.sharma@example.com')).toBe('Sent by the team');
    expect(staffSenderLabel('<b>x</b>')).toBe('Sent by the team');
  });

  it.each([
    ['window_closed', 'The 24-hour window had closed.'],
    ['meta_131047', 'The 24-hour window had closed.'],
    ['opted_out', 'The candidate opted out.'],
    ['number_changed', "The candidate's number changed."],
    ['expired', 'Not sent within 24 hours.'],
    ['meta_131026', 'WhatsApp could not deliver to this number.'],
    ['meta_unavailable', 'WhatsApp was unavailable. Send it again.'],
    ['unknown_code', 'HIKU could not send it (needs an engineer).'],
    ['meta_999', 'WhatsApp did not accept it (meta_999).'],
    [null, 'WhatsApp did not accept it.'],
    ['<script>', 'WhatsApp did not accept it.'],
  ])('failure %s', (code, line) => {
    expect(staffFailureLabel(code)).toBe(line);
  });
});

describe('newestSeen (F6 seen_until)', () => {
  it('the newest message time, exactly as the API sent it', () => {
    expect(
      newestSeen([
        { at: '2026-12-21T04:00:00.123456+00:00' },
        { at: '2026-12-21T05:30:00.654321+00:00' },
        { at: '2026-12-21T05:00:00Z' },
      ]),
    ).toBe('2026-12-21T05:30:00.654321+00:00');
  });

  it('no message: the start of time, so any message on the thread is newer', () => {
    expect(newestSeen([])).toBe('1970-01-01T00:00:00Z');
    expect(newestSeen([{ at: 'not a time' }])).toBe('1970-01-01T00:00:00Z');
  });
});

describe('the two Overview rows', () => {
  it('say what they do in words', () => {
    expect(EXTRA_SWITCH_COPY.staff_reply.title).toBe('Replies from the team');
    expect(EXTRA_SWITCH_COPY.tap.title).toBe('Call me now button');
    expect(tapWaitLine(120)).toBe("If the candidate doesn't tap, Christy calls after 120 minutes.");
  });
});

describe('the types are the API file, word for word', () => {
  it('web copy = API file below the copy header', () => {
    const norm = (t: string) => t.replace(/\r\n/g, '\n');
    const web = norm(readFileSync(resolve(process.cwd(), 'src/lib/whatsapp-staff-reply-types.ts'), 'utf8'));
    const apiFile = norm(readFileSync(resolve(process.cwd(), '../api/src/routes/whatsapp-staff-reply-types.ts'), 'utf8'));
    const body = web.slice(web.indexOf('*/\n') + 3);
    expect(body).toBe(apiFile);
  });
});
