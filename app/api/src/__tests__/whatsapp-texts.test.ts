import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUTTON_KEEP_THE_INVITE,
  BUTTON_PICK_A_TIME,
  BUTTON_STOP_ALL_MESSAGES,
  LEXY_CANDIDATE_TEXTS,
  LEXY_CONFIRM_NO,
  LEXY_CONFIRM_STOP,
  LEXY_FACTS,
  LEXY_INVITE_TEMPLATE_BODY,
  LEXY_REMINDER_TEMPLATE_BODY,
  LEXY_REPLY_CODES,
  REPLY_NO_DETAIL,
  isLexyReplyCode,
  lexyBookUrl,
  lexyReply,
  renderTemplateBodyFor,
  templateBodyForModelFor,
  templateSpec,
  ALL_CANDIDATE_TEXTS,
  BOOK_CANDIDATE_TEXTS,
  COLD_TEMPLATE_BODY,
  CONFIRM_NO,
  CONFIRM_STOP,
  CONFIRM_TOMORROW,
  CONFIRM_YES,
  REPLY_AI_DISCLOSURE,
  REPLY_FALLBACK,
  REPLY_HANDOFF,
  REPLY_LATE_YES,
  REPLY_MEDIA,
  REPLY_NO_MORE_DEFERRALS,
  REPLY_NOT_INTERESTED,
  REPLY_STOP,
  REPLY_TOMORROW,
  REPLY_YES_IN_HOURS,
  REPLY_YES_OUT_OF_HOURS,
  REPLY_YES_SOON,
  WARM_TEMPLATE_BODY,
  coldTemplate,
  confirmationFor,
  renderTemplateBody,
  templateBodyForModel,
  templateParameters,
  warmTemplate,
  withHandoff,
} from '../integrations/whatsapp/texts.js';

// The owner's final wording (brief.md, 2026-12-16 ~23:50 IST), copied by hand from the brief so a
// change to texts.ts that is not also a change to the owner's words fails here.
const OWNER_WARM =
  "Hi {first name}, this is Christy from Interview Kickstart. Thank you for your interest in the {job title} role. I'll call you on this number in about 10 minutes for a short phone screening. The call is recorded so the hiring team can review it. If now isn't a good time, tap Call me tomorrow.";
const OWNER_COLD =
  "Hi {first name}, this is Christy from Interview Kickstart. We came across your profile and we're hiring for a {job title} role that may suit you. Can I call you for a short chat about it? The call is recorded so the hiring team can review it. I'll only call if you tap Yes.";

function asOwnerWrote(body: string): string {
  return body.replace('{{1}}', '{first name}').replace('{{2}}', '{job title}');
}

describe('WhatsApp texts: first messages are the owner\'s final wording', () => {
  it('warm body, character for character', () => {
    expect(asOwnerWrote(WARM_TEMPLATE_BODY)).toBe(OWNER_WARM);
    expect(warmTemplate().body).toBe(WARM_TEMPLATE_BODY);
  });

  it('cold body, character for character', () => {
    expect(asOwnerWrote(COLD_TEMPLATE_BODY)).toBe(OWNER_COLD);
    expect(coldTemplate().body).toBe(COLD_TEMPLATE_BODY);
  });

  it('templates: names, language, category, buttons in order with their meaning', () => {
    const w = warmTemplate();
    expect(w.name).toBe('christy_warm_before_call_v1');
    expect(w.language).toBe('en');
    expect(w.category).toBe('UTILITY');
    expect(w.buttons.map((b) => [b.label, b.choice])).toEqual([
      ['Call me tomorrow', 'tomorrow'],
      ["Don't call me", 'stop'],
    ]);
    const c = coldTemplate();
    expect(c.name).toBe('christy_cold_interest_v1');
    expect(c.language).toBe('en');
    expect(c.category).toBe('MARKETING');
    expect(c.buttons.map((b) => [b.label, b.choice])).toEqual([
      ['Yes, call me', 'yes'],
      ['Not interested', 'no'],
    ]);
  });

  it('bodies fit Meta\'s rules: one {{1}} and one {{2}}, at most 1,024 characters, start with text', () => {
    for (const body of [WARM_TEMPLATE_BODY, COLD_TEMPLATE_BODY]) {
      expect(body.length).toBeLessThanOrEqual(1024);
      expect(body.match(/\{\{1\}\}/g)).toHaveLength(1);
      expect(body.match(/\{\{2\}\}/g)).toHaveLength(1);
      expect(body.match(/\{\{\d+\}\}/g)).toHaveLength(2);
      expect(body.startsWith('Hi ')).toBe(true);
    }
  });

  it('the templates cannot be changed at run time', () => {
    expect(Object.isFrozen(warmTemplate())).toBe(true);
    expect(Object.isFrozen(coldTemplate().buttons)).toBe(true);
  });
});

describe('WhatsApp texts: fixed replies are the owner\'s draft 1 word for word', () => {
  it('each reply', () => {
    expect(REPLY_YES_IN_HOURS).toBe("Thank you. I'll call you shortly.");
    expect(REPLY_YES_OUT_OF_HOURS).toBe("Thank you. I'll call you when our calling hours open at 9 AM.");
    expect(REPLY_TOMORROW).toBe("No problem. I'll call you tomorrow instead.");
    expect(REPLY_NOT_INTERESTED).toBe("Thanks for letting me know. We won't call you about this role.");
    expect(REPLY_STOP).toBe("Understood. You won't get any more calls or messages from us.");
    expect(REPLY_FALLBACK).toBe(
      'Sorry, I can only read the buttons here. Please tap one of them, and our hiring team will see your message.',
    );
  });
});

describe('WhatsApp texts: withHandoff (W16)', () => {
  it('unchanged when the contact is empty, blank or missing', () => {
    expect(withHandoff(REPLY_FALLBACK, '')).toBe(REPLY_FALLBACK);
    expect(withHandoff(REPLY_FALLBACK, '   ')).toBe(REPLY_FALLBACK);
    expect(withHandoff(REPLY_FALLBACK, null)).toBe(REPLY_FALLBACK);
    expect(withHandoff(REPLY_FALLBACK, undefined)).toBe(REPLY_FALLBACK);
  });

  it('appends the exact sentence when set', () => {
    expect(withHandoff(REPLY_FALLBACK, 'careers@example.test')).toBe(
      'Sorry, I can only read the buttons here. Please tap one of them, and our hiring team will see your message. For anything else, write to careers@example.test.',
    );
  });

  it('flattens the contact to one line and never doubles the full stop', () => {
    expect(withHandoff('A.', ' team@example.test.\n')).toBe('A. For anything else, write to team@example.test.');
    expect(withHandoff('A.', 'line one\r\nline two')).toBe('A. For anything else, write to line one line two.');
  });
});

describe('WhatsApp texts: template parameters (m11, W18)', () => {
  it('empty first name becomes "there"', () => {
    expect(templateParameters('', 'Account Executive')).toEqual(['there', 'Account Executive']);
    expect(templateParameters('   ', 'Account Executive')[0]).toBe('there');
    expect(templateParameters(null, 'Account Executive')[0]).toBe('there');
  });

  it('newlines, tabs and runs of spaces are flattened; the title is cut to 60 characters', () => {
    const [name, title] = templateParameters('Ana\tMaria', `Senior   Sales\nManager ${'x'.repeat(80)}`);
    expect(name).toBe('Ana Maria');
    expect(title).not.toMatch(/[\n\t]| {4,}/);
    expect(Array.from(title).length).toBeLessThanOrEqual(60);
    expect(title.startsWith('Senior Sales Manager')).toBe(true);
  });

  it('renders the warm body as the candidate reads it, and a name with $ signs is taken literally', () => {
    expect(renderTemplateBody('warm', 'Tara', 'Inside Sales Associate')).toBe(
      OWNER_WARM.replace('{first name}', 'Tara').replace('{job title}', 'Inside Sales Associate'),
    );
    expect(renderTemplateBody('cold', '$&', 'Role')).toContain('Hi $&, this is Christy');
  });

  it('the model copy of a body never carries the name (m9)', () => {
    const body = templateBodyForModel('cold', 'Inside Sales Associate');
    expect(body.startsWith('Hi {name}, this is Christy from Interview Kickstart.')).toBe(true);
    expect(body).toContain('Inside Sales Associate role');
  });
});

describe('WhatsApp texts: house rules for every candidate-facing text', () => {
  it('no long dashes, never the banned word, plain ASCII quotes', () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    const banned = new RegExp(['role', 'play'].join('[- ]?'), 'i');
    const curly = new RegExp(`[${String.fromCharCode(0x2018, 0x2019, 0x201c, 0x201d)}]`);
    for (const text of ALL_CANDIDATE_TEXTS) {
      expect(text).not.toMatch(dashes);
      expect(text).not.toMatch(banned);
      expect(text).not.toMatch(curly);
    }
  });

  it('confirmation and reply buttons fit Meta\'s 20-character limit; template buttons 25', () => {
    for (const c of [CONFIRM_STOP, CONFIRM_YES, CONFIRM_NO, CONFIRM_TOMORROW]) {
      expect(c.buttons).toHaveLength(2);
      for (const b of c.buttons) expect(b.label.length).toBeLessThanOrEqual(20);
      expect(new Set(c.buttons.map((b) => b.label)).size).toBe(2);
      expect(c.body.length).toBeLessThanOrEqual(1024);
    }
    for (const t of [warmTemplate(), coldTemplate()]) {
      for (const b of t.buttons) expect(b.label.length).toBeLessThanOrEqual(25);
    }
  });

  it('the STOP confirmation has the two buttons ruling W11 names', () => {
    expect(CONFIRM_STOP.buttons.map((b) => [b.label, b.choice])).toEqual([
      ['Stop all calls', 'stop'],
      ['Call me later', 'later'],
    ]);
  });

  it('confirmationFor maps every proposal', () => {
    expect(confirmationFor('yes')).toBe(CONFIRM_YES);
    expect(confirmationFor('no')).toBe(CONFIRM_NO);
    expect(confirmationFor('stop')).toBe(CONFIRM_STOP);
    expect(confirmationFor('tomorrow')).toBe(CONFIRM_TOMORROW);
  });

  it('keeps the replies the owner confirmed on 2026-12-17 word for word', () => {
    expect([
      REPLY_YES_SOON, REPLY_MEDIA, REPLY_LATE_YES, REPLY_HANDOFF, REPLY_AI_DISCLOSURE, REPLY_NO_MORE_DEFERRALS,
      CONFIRM_STOP.body, CONFIRM_YES.body, CONFIRM_NO.body, CONFIRM_TOMORROW.body,
    ]).toEqual([
      "Thank you. I'll call you soon.",
      'I can only read typed messages here. Please type your answer or tap a button.',
      'Thank you. Our hiring team will see your message and get back to you about this role.',
      // Owner 2026-12-17 ~22:15 IST "2. yes": both bots, word for word, no final full stop.
      "I don't have that detail right now, but I can help with questions about the role or the next step",
      "Yes, I'm an AI assistant at Interview Kickstart. Our hiring team can see this chat.",
      "I can't move the call again. Our hiring team will see your message.",
      'Do you want us to stop all calls and messages to this number? If you only want a different time, tap Call me later.',
      'Just to check: shall I call you about this role? Please tap a button.',
      'Just to check: are you not interested in this role? Please tap a button.',
      'Shall I call you tomorrow instead? Please tap a button.',
    ]);
  });

  it('every text after draft 1 says in the source whether the owner confirmed it (W21)', () => {
    const src = readFileSync(resolve(__dirname, '../integrations/whatsapp/texts.ts'), 'utf8');
    const ownerConstants = new Set([
      'WARM_TEMPLATE_BODY', 'COLD_TEMPLATE_BODY', 'BUTTON_CALL_ME_TOMORROW', 'BUTTON_DONT_CALL_ME',
      'BUTTON_YES_CALL_ME', 'BUTTON_NOT_INTERESTED', 'REPLY_YES_IN_HOURS', 'REPLY_YES_OUT_OF_HOURS',
      'REPLY_TOMORROW', 'REPLY_NOT_INTERESTED', 'REPLY_STOP', 'REPLY_FALLBACK',
    ]);
    const unconfirmed = new Set([
      'BUTTON_STOP_ALL_CALLS', 'BUTTON_CALL_ME', 'BUTTON_CALL_ME_TODAY', 'REPLY_ALREADY_YES', 'REPLY_ALREADY_NO', 'REPLY_ALREADY_TOMORROW',
      // M052 Lexy labels: new words for Legal.
      'BUTTON_STOP_ALL_MESSAGES', 'BUTTON_KEEP_THE_INVITE',
      // M053 "Call me now": every tap text is a proposal the owner and Legal have not read.
      'BUTTON_CALL_ME_NOW', 'REPLY_TAP_CALLING', 'REPLY_TAP_SOON', 'REPLY_TAP_OUT_OF_HOURS', 'REPLY_TAP_TOMORROW',
      'REPLY_TAP_BOOKED', 'REPLY_TAP_CLOSED', 'REPLY_TAP_MISSED', 'REPLY_TAP_LAPSED', 'REPLY_TAP_OFFER',
      'REPLY_TAP_OFFER_HINGLISH', 'REPLY_TAP_OFFER_HINDI',
      // M053 fix round 1 (FX-2): the gap line, no button.
      'REPLY_TAP_GAP', 'REPLY_TAP_GAP_HINGLISH', 'REPLY_TAP_GAP_HINDI',
      // Simulation 2026-12-22 fixes: the chat limit line, the "can't call this minute" line, the just-the-words line.
      'REPLY_CHAT_LIMIT', 'REPLY_CHAT_LIMIT_HINGLISH', 'REPLY_CHAT_LIMIT_HINDI', 'REPLY_CHAT_LIMIT_CALL',
      'REPLY_CHAT_LIMIT_CALL_HINGLISH', 'REPLY_CHAT_LIMIT_CALL_HINDI', 'REPLY_CHAT_LIMIT_ASK', 'REPLY_CHAT_LIMIT_ASK_HINGLISH',
      'REPLY_CHAT_LIMIT_ASK_HINDI', 'REPLY_CALL_SOON_HINGLISH', 'REPLY_CALL_SOON_HINDI', 'REPLY_TAP_JUST_WORDS',
      'REPLY_TAP_JUST_WORDS_HINGLISH', 'REPLY_TAP_JUST_WORDS_HINDI',
      // M063 "book a call time": every booking text is a proposal the owner and Legal have not read (X5).
      'BUTTON_BOOK_YES', 'BUTTON_OTHER_TIMES', 'BUTTON_CHANGE_TIME', 'BUTTON_CANCEL_TIME', 'BUTTON_SEE_TIMES',
      'REPLY_BOOK_ASK', 'REPLY_BOOK_OK', 'REPLY_BOOK_MOVED', 'REPLY_BOOK_HAVE', 'REPLY_BOOK_TAKEN', 'REPLY_BOOK_CANCELLED',
      'REPLY_BOOK_LIST', 'REPLY_BOOK_LIST_NOT_FREE', 'REPLY_BOOK_LIST_GONE', 'REPLY_BOOK_LIST_HOURS', 'REPLY_BOOK_LIST_FAR',
      'REPLY_BOOK_NONE',
    ]);
    const lines = src.split('\n');
    const declared = [...src.matchAll(/^export const ((?:REPLY|BUTTON|CONFIRM)_[A-Z_]+)\b/gm)].map((m) => m[1]);
    expect(declared.length).toBeGreaterThan(15);
    for (const name of declared) {
      if (ownerConstants.has(name)) continue;
      const at = lines.findIndex((l) => l.startsWith(`export const ${name} =`) || l.startsWith(`export const ${name}:`));
      const before = lines.slice(Math.max(0, at - 4), at).join('\n');
      const confirmed = name === 'REPLY_CALL_CUT_OFF' ? 'owner confirmed 2026-12-29 (0270)' : 'owner confirmed 2026-12-17';
      expect(before, name).toContain(unconfirmed.has(name) ? 'not yet confirmed' : confirmed);
    }
  });

  it('M063: the 17 booking texts each say "not yet confirmed (M063)" directly above, ASCII only, labels within 20', () => {
    const src = readFileSync(resolve(__dirname, '../integrations/whatsapp/texts.ts'), 'utf8');
    const lines = src.split('\n');
    const names = [
      'BUTTON_BOOK_YES', 'BUTTON_OTHER_TIMES', 'BUTTON_CHANGE_TIME', 'BUTTON_CANCEL_TIME', 'BUTTON_SEE_TIMES',
      'REPLY_BOOK_ASK', 'REPLY_BOOK_OK', 'REPLY_BOOK_MOVED', 'REPLY_BOOK_HAVE', 'REPLY_BOOK_TAKEN', 'REPLY_BOOK_CANCELLED',
      'REPLY_BOOK_LIST', 'REPLY_BOOK_LIST_NOT_FREE', 'REPLY_BOOK_LIST_GONE', 'REPLY_BOOK_LIST_HOURS', 'REPLY_BOOK_LIST_FAR',
      'REPLY_BOOK_NONE',
    ];
    for (const name of names) {
      const at = lines.findIndex((l) => l.startsWith(`export const ${name} =`));
      expect(at, name).toBeGreaterThan(0);
      expect(lines[at - 1], name).toMatch(/^\/\*\* not yet confirmed \(M063\): .+\. \*\/$/);
    }
    for (const t of BOOK_CANDIDATE_TEXTS) {
      expect(/^[\x20-\x7e]+$/.test(t), t).toBe(true);
      expect(t).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`));
    }
    expect(BOOK_CANDIDATE_TEXTS).toHaveLength(17);
    for (const b of BOOK_CANDIDATE_TEXTS.slice(0, 5)) expect(b.length).toBeLessThanOrEqual(20);
  });
});

// ── M052 Lexy ─────────────────────────────────────────────────────────────────────────────────
// Copied by hand from brief.md (owner 2026-12-17 ~22:15 IST, "1. yes", Legal approved).
const OWNER_LEXY_INVITE =
  "Hi {first name}, this is Lexy, from Interview Kickstart. You're invited to the next step for the {job title} role: an online interview on Google Meet. It is recorded so the hiring team can review it. Tap below to pick a time, or reply here with any questions.";
// Copied by hand from brief.md (owner 2026-12-17 ~22:30 IST "2. yes", checked with Legal, FINAL).
const OWNER_LEXY_REMINDER =
  'Hi {first name}, this is Lexy, from Interview Kickstart. Your online interview on Google Meet for the {job title} role is not booked yet. Tap below to pick a time, or reply here with any questions.';
const OWNER_NO_DETAIL = "I don't have that detail right now, but I can help with questions about the role or the next step";

describe('WhatsApp texts: Lexy (M052)', () => {
  it('the invite body is the owner\'s final wording, character for character', () => {
    expect(asOwnerWrote(LEXY_INVITE_TEMPLATE_BODY)).toBe(OWNER_LEXY_INVITE);
    expect(templateSpec('lexy_invite').body).toBe(LEXY_INVITE_TEMPLATE_BODY);
  });

  it('the "no detail" line is the owner\'s, for both bots', () => {
    expect(REPLY_NO_DETAIL).toBe(OWNER_NO_DETAIL);
    expect(REPLY_HANDOFF).toBe(OWNER_NO_DETAIL);
    expect(lexyReply('lexy_unknown')).toEqual({ kind: 'text', body: OWNER_NO_DETAIL });
  });

  it('invite template: name, URL button first to /book, Not interested quick reply second', () => {
    const t = templateSpec('lexy_invite');
    expect(t.name).toBe('lexy_r1_invite_v1');
    expect(t.category).toBe('UTILITY');
    expect(t.approved).toBe(true);
    expect(t.envName).toBe('WHATSAPP_TEMPLATE_LEXY_INVITE');
    expect(t.buttons).toEqual([
      { type: 'url', index: 0, label: 'Pick a time', path: '/book' },
      { type: 'quick_reply', index: 1, label: 'Not interested', choice: 'no' },
    ]);
  });

  it('reminder template: the owner\'s final wording, but no default name (ruling R5)', () => {
    const r = templateSpec('lexy_reminder');
    expect(r.name).toBe('');
    expect(r.approved).toBe(true);
    expect(asOwnerWrote(LEXY_REMINDER_TEMPLATE_BODY)).toBe(OWNER_LEXY_REMINDER);
    expect(r.envName).toBe('WHATSAPP_TEMPLATE_LEXY_REMINDER');
    expect(r.body).toBe(LEXY_REMINDER_TEMPLATE_BODY);
  });

  it('Christy\'s templates in the shared shape keep their names and button order', () => {
    expect(templateSpec('warm').buttons.map((b) => [b.type, b.index, b.label])).toEqual([
      ['quick_reply', 0, 'Call me tomorrow'],
      ['quick_reply', 1, "Don't call me"],
    ]);
    expect(templateSpec('cold').name).toBe('christy_cold_interest_v1');
    expect(templateSpec('warm').envName).toBe('WHATSAPP_TEMPLATE_WARM');
  });

  it('Lexy bodies fit Meta\'s rules and render with the name, or with {name} for the model', () => {
    for (const body of [LEXY_INVITE_TEMPLATE_BODY, LEXY_REMINDER_TEMPLATE_BODY]) {
      expect(body.length).toBeLessThanOrEqual(1024);
      expect(body.match(/\{\{\d+\}\}/g)).toEqual(['{{1}}', '{{2}}']);
    }
    expect(renderTemplateBodyFor('lexy_invite', 'Rohan', 'Inside Sales Associate')).toBe(
      OWNER_LEXY_INVITE.replace('{first name}', 'Rohan').replace('{job title}', 'Inside Sales Associate'),
    );
    expect(renderTemplateBodyFor('lexy_invite', '', '')).toContain('Hi there, this is Lexy');
    expect(templateBodyForModelFor('lexy_invite', 'Inside Sales Associate')).toMatch(/^Hi \{name\}, this is Lexy/);
    expect(renderTemplateBodyFor('warm', 'Tara', 'X')).toBe(renderTemplateBody('warm', 'Tara', 'X'));
  });

  it('button labels fit Meta: template buttons 25, reply buttons 20', () => {
    for (const b of templateSpec('lexy_invite').buttons) expect(b.label.length).toBeLessThanOrEqual(25);
    for (const c of [LEXY_CONFIRM_STOP, LEXY_CONFIRM_NO]) {
      for (const b of c.buttons) expect(b.label.length).toBeLessThanOrEqual(20);
    }
    expect([BUTTON_PICK_A_TIME, BUTTON_STOP_ALL_MESSAGES, BUTTON_KEEP_THE_INVITE]).toEqual([
      'Pick a time', 'Stop all messages', 'Keep the invite',
    ]);
  });

  it('confirmations: STOP is a number-wide stop or keep; no is not interested or keep', () => {
    expect(LEXY_CONFIRM_STOP.buttons.map((b) => b.choice)).toEqual(['stop', 'keep']);
    expect(LEXY_CONFIRM_NO.buttons.map((b) => b.choice)).toEqual(['no', 'keep']);
    expect(lexyReply('lexy_confirm_stop')).toEqual({ kind: 'buttons', body: LEXY_CONFIRM_STOP.body, buttons: LEXY_CONFIRM_STOP.buttons });
    expect(lexyReply('lexy_confirm_no')?.kind).toBe('buttons');
  });

  it('every Lexy code renders; unknown codes render nothing', () => {
    for (const code of LEXY_REPLY_CODES) {
      const r = lexyReply(code, { bookUrl: 'https://hiku.example.test/book' });
      expect(r, code).not.toBeNull();
      expect(isLexyReplyCode(code)).toBe(true);
    }
    expect(lexyReply('handoff')).toBeNull();
    expect(lexyReply('lexy_nope')).toBeNull();
    expect(lexyReply(null)).toBeNull();
    for (const code of LEXY_REPLY_CODES) expect(code).toMatch(/^[a-z0-9_]{1,48}$/);
  });

  it('the link message is written by code, with a safe https /book URL only', () => {
    expect(lexyReply('lexy_link', { bookUrl: 'https://hiku.example.test/book' })).toEqual({
      kind: 'text',
      body: 'You can pick a time for your interview here: https://hiku.example.test/book\nPlease use the email address and mobile number from your application.',
    });
    expect(lexyBookUrl('https://hiku.example.test/book/')).toBe('https://hiku.example.test/book');
    for (const bad of [
      null, '', 'http://hiku.example.test/book', 'https://hiku.example.test/', 'https://hiku.example.test/book?x=1',
      'https://u:p@hiku.example.test/book', 'https://hiku.example.test/book#a', 'javascript:alert(1)', 'not a url',
      `https://${'a'.repeat(300)}.test/book`,
    ]) {
      expect(lexyBookUrl(bad), String(bad)).toBeNull();
    }
    expect(lexyReply('lexy_link', { bookUrl: 'http://x.test/book' })).toBeNull();
    expect(lexyReply('lexy_link')).toBeNull();
  });

  it('house rules hold for every Lexy text: no long dashes, no banned word, ASCII quotes, no link', () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    const banned = new RegExp(['role', 'play'].join('[- ]?'), 'i');
    const curly = new RegExp(`[${String.fromCharCode(0x2018, 0x2019, 0x201c, 0x201d)}]`);
    for (const text of [...LEXY_CANDIDATE_TEXTS, ...LEXY_FACTS]) {
      expect(text).not.toMatch(dashes);
      expect(text).not.toMatch(banned);
      expect(text).not.toMatch(curly);
      expect(text).not.toMatch(/https?:\/\//);
    }
  });

  it('LEXY_FACTS: sixteen facts (camera S9, two steps P2), none about length, language, pay or results', () => {
    expect(LEXY_FACTS).toHaveLength(16);
    const joined = LEXY_FACTS.join(' ').toLowerCase();
    for (const word of ['minute', 'hour', 'salary', 'english', 'hindi', 'result', 'offer']) {
      expect(joined, word).not.toContain(word);
    }
    expect(Object.isFrozen(LEXY_FACTS)).toBe(true);
  });

  it('every Lexy text not from the owner says so in the source', () => {
    const src = readFileSync(resolve(__dirname, '../integrations/whatsapp/texts.ts'), 'utf8');
    const lines = src.split('\n');
    const names = [...src.matchAll(/^export const (LEXY_(?:REPLY|CONFIRM|LINK)_[A-Z0-9_]+)\b/gm)]
      .map((m) => m[1])
      .filter((name) => name !== 'LEXY_REPLY_CODES');
    expect(names.length).toBeGreaterThanOrEqual(8);
    for (const name of names) {
      const at = lines.findIndex((l) => l.startsWith(`export const ${name}`));
      const before = lines.slice(Math.max(0, at - 4), at).join('\n');
      expect(before, name).toContain('not yet confirmed');
    }
  });
});

describe('M052 fix round: F7 cancel-how code, F9 fallback words', () => {
  it('F9: the Lexy fallback points to the button her first message really has, not a link', async () => {
    const t = await import('../integrations/whatsapp/texts.js');
    expect(t.LEXY_REPLY_FALLBACK).toBe(
      "Sorry, I couldn't answer that just now. You can pick a time whenever you like with the Pick a time button in my first message.",
    );
    expect(t.lexyReply('lexy_fallback')).toEqual({ kind: 'text', body: t.LEXY_REPLY_FALLBACK });
  });

  it('F7: booked + a "Not interested" tap gets the cancel-how words under their own code', async () => {
    const t = await import('../integrations/whatsapp/texts.js');
    expect(t.LEXY_REPLY_CODES).toContain('lexy_cancel_how');
    expect(t.isLexyReplyCode('lexy_cancel_how')).toBe(true);
    expect(t.lexyReply('lexy_cancel_how')).toEqual({ kind: 'text', body: t.LEXY_REPLY_CANCEL_HOW });
    // The 0216 reply_code column allows at most 40 characters.
    for (const code of t.LEXY_REPLY_CODES) expect(code.length).toBeLessThanOrEqual(40);
  });
});
