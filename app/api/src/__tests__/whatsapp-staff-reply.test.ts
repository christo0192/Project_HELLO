/**
 * M054: the TA reply's text rule (integrations/whatsapp/staff-reply.ts) and its store
 * (staff-reply-store.ts). The rule mirrors 0231's whatsapp_staff_text_problem case for case: the table
 * below is the same one app/supabase/tests/whatsapp_staff_reply_assert.sql (S7) runs on Postgres.
 * All text, numbers and addresses are invented.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { STAFF_REPLY_CODES, STAFF_REPLY_MAX, staffReplyLength, staffReplyProblem, staffReplyTrim } from '../integrations/whatsapp/staff-reply.js';
import { createSupabaseStaffReplyStore } from '../integrations/whatsapp/staff-reply-store.js';

const U = 'https://hiku.example.test/book';
const chr = (n: number) => String.fromCodePoint(n);

// [name, text, bookUrl, expected] -- identical rows in whatsapp_staff_reply_assert.sql S7.
const TABLE: [string, string, string | null, string | null][] = [
  ['empty', '   ', null, 'empty'],
  ['nbsp_only', `${chr(160)} ${chr(8239)}`, null, 'empty'],
  ['max', 'a'.repeat(1000), null, null],
  ['max_padded', `  ${'a'.repeat(1000)}\n`, null, null],
  ['too_long', 'a'.repeat(1001), null, 'too_long'],
  ['emoji_counted_once', '😀'.repeat(1000), null, null],
  ['newlines_ok', 'Line one\nLine two\r\n\tindented', null, null],
  ['control', `Hi${chr(7)}`, null, 'bad_characters'],
  ['bidi', `Hi ${chr(8238)}olleh`, null, 'bad_characters'],
  ['https', 'See https://x.y', null, 'link_not_allowed'],
  ['www', 'See www.example', null, 'link_not_allowed'],
  ['bare', 'Go to example.com now', null, 'link_not_allowed'],
  ['bare_in', 'Visit careers.in', null, 'link_not_allowed'],
  ['bcom_ok', 'Your B.Com and M.Com degrees are fine', null, null],
  ['email', 'Mail priya@example.test', null, 'contact_in_text'],
  ['phone', 'Call 9876543210', null, 'contact_in_text'],
  ['phone_spaced', 'Call 98765 43210', null, 'contact_in_text'],
  ['phone_double_space', 'Call 98765  43210', null, 'contact_in_text'],
  ['phone_dots', 'Call 98765.43210', null, 'contact_in_text'],
  ['phone_brackets', 'Call (987) 654-3210', null, 'contact_in_text'],
  ['phone_fullwidth', 'Call ９８７６５４３２１０', null, 'contact_in_text'],
  ['link_zero_width', `See ht${chr(8203)}tps://x.y`, null, 'link_not_allowed'],
  // Review minor 5: LRM, RLM and ALM are folded out like the zero-width marks.
  ['phone_lrm', `Call 98765${chr(8206)}43210`, null, 'contact_in_text'],
  ['phone_rlm', `Call 98765${chr(8207)}43210`, null, 'contact_in_text'],
  ['phone_alm', `Call 98765${chr(1564)}43210`, null, 'contact_in_text'],
  ['link_fullwidth', 'See ｗｗｗ．example', null, 'link_not_allowed'],
  // Re-review major 2: U+0130 folds to a plain "i" in both (Postgres lower()); U+0131 stays itself.
  ['link_dotted_capital_i', `See w${chr(0x130)}ki.com`, null, 'link_not_allowed'],
  ['link_dotted_capital_i_upper', `See W${chr(0x130)}K${chr(0x130)}.COM`, null, 'link_not_allowed'],
  ['dotless_i_ok', `See w${chr(0x131)}ki.com`, null, null],
  ['link_fullwidth_domain', 'See ｗｉｋｉ．ｃｏｍ', null, 'link_not_allowed'],
  ['date_time_ok', 'Your interview is on 23.12.2026 10.30 IST', null, null],
  ['date_slash_ok', 'Slot: 23/12/2026 at 4:30 pm', null, null],
  ['iso_date_ok', 'On 2026-12-23 at 10:30', null, null],
  ['date_then_phone', 'On 23.12.2026 call 98765 43210', null, 'contact_in_text'],
  ['time_then_phone', 'At 10.30 call 9876543210', null, 'contact_in_text'],
  ['phone_pairs', 'Call 98 76 54 32 10', null, 'contact_in_text'],
  ['phone_dash', 'Call 98765-43210', null, 'contact_in_text'],
  ['range_ok', 'The band is 10000 - 20000 a month, 2024-2025 batch', null, null],
  ['book_open', `Book here: ${U}`, U, null],
  ['book_upper_ok', `Book here: ${U.toUpperCase()}`, U, null],
  ['book_closed', `Book here: ${U}`, null, 'link_not_allowed'],
  ['book_other_path', 'Book here: https://hiku.example.test/booking', U, 'link_not_allowed'],
  ['book_plus_domain', `Book here: ${U}.evil.com`, U, 'link_not_allowed'],
  ['book_query', `Book here: ${U}?ref=x`, U, 'link_not_allowed'],
  ['book_sentence_end', `Book here: ${U}. Thanks!`, U, null],
  ['book_twice', `${U} or ${U}`, U, null],
];

describe('staffReplyProblem: the same table as 0231 (S7)', () => {
  for (const [name, text, url, want] of TABLE) {
    it(name, () => {
      expect(staffReplyProblem(text, url)).toBe(want);
    });
  }

  it('the SQL assert holds every row of this table, word for word', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../../supabase/tests/whatsapp_staff_reply_assert.sql', import.meta.url), 'utf8');
    for (const [name] of TABLE) expect(sql, name).toContain(`('${name}', `);
  });

  it('counts code points like SQL length(), after a JavaScript trim', () => {
    expect(staffReplyLength('  😀😀  ')).toBe(2);
    expect(staffReplyLength('😀'.repeat(STAFF_REPLY_MAX))).toBe(1000);
    expect('😀'.repeat(STAFF_REPLY_MAX).length).toBe(2000); // UTF-16 units: why zod only guards the shape
    expect(staffReplyProblem('😀'.repeat(STAFF_REPLY_MAX + 1), null)).toBe('too_long');
    expect(staffReplyTrim(`${chr(65279)} hi ${chr(12288)}`)).toBe('hi');
  });

  it('an empty bookUrl allows nothing; a URL is matched case-blind but only whole', () => {
    expect(staffReplyProblem(`Book: ${U}`, '')).toBe('link_not_allowed');
    expect(staffReplyProblem(`Book: ${U}/extra`, U)).toBe('link_not_allowed');
    expect(staffReplyProblem(`(${U})`, U)).toBe(null);
  });

  it('a phone number next to an allowed URL is still refused', () => {
    expect(staffReplyProblem(`${U} or call 9876543210`, U)).toBe('contact_in_text');
  });

  it('never throws on odd input', () => {
    expect(staffReplyProblem(undefined as unknown as string, null)).toBe('empty');
    expect(staffReplyProblem('\u0000', null)).toBe('bad_characters');
  });

  it('the code list holds every refusal the SQL can answer', () => {
    for (const c of ['off', 'paused', 'dsar_hold', 'opted_out', 'number_changed', 'window_closed', 'bot_replying',
      'stale_view', 'empty', 'too_long', 'bad_characters', 'contact_in_text', 'link_not_allowed',
      'rate_limited_thread', 'rate_limited_you', 'not_found', 'invalid_request']) {
      expect(STAFF_REPLY_CODES).toContain(c);
    }
  });
});

describe('createSupabaseStaffReplyStore', () => {
  const client = (rpc: (fn: string, args: unknown) => unknown) => ({ rpc: vi.fn(async (fn: string, args: unknown) => rpc(fn, args)) }) as unknown as SupabaseClient & { rpc: ReturnType<typeof vi.fn> };

  it('passes every argument by its SQL name', async () => {
    const c = client(() => ({ data: { status: 'ok', message_id: 'm' }, error: null }));
    const s = createSupabaseStaffReplyStore(c);
    await s.send({ threadId: 't', actorId: 'a', ownerId: null, text: 'hi', allowedUrl: U, clientKey: 'k', seenUntil: '2026-11-03T04:35:00.123456+00:00', now: 'n' });
    expect(c.rpc).toHaveBeenLastCalledWith('whatsapp_staff_reply', {
      p_thread_id: 't', p_actor: 'a', p_owner_id: null, p_text: 'hi', p_allowed_url: U, p_client_key: 'k',
      p_seen_until: '2026-11-03T04:35:00.123456+00:00', p_now: 'n',
    });
    await s.check('t', 'o', 'n');
    expect(c.rpc).toHaveBeenLastCalledWith('whatsapp_staff_reply_check', { p_thread_id: 't', p_owner_id: 'o', p_now: 'n' });
    await s.handback('t', 'a', null, 'n');
    expect(c.rpc).toHaveBeenLastCalledWith('whatsapp_staff_handback', { p_thread_id: 't', p_actor: 'a', p_owner_id: null, p_now: 'n' });
    await s.settings();
    expect(c.rpc).toHaveBeenLastCalledWith('whatsapp_staff_reply_settings', {});
    await s.setSwitch(true, 4, 'a', 'n');
    expect(c.rpc).toHaveBeenLastCalledWith('set_whatsapp_staff_reply_switch', { p_on: true, p_expected_version: 4, p_actor: 'a', p_now: 'n' });
  });

  it('F9: a missing function answers not_deployed; another error db_error without its text; a throw db_error', async () => {
    const missing = createSupabaseStaffReplyStore(client(() => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } })));
    expect(await missing.check('t', null, 'n')).toEqual({ status: 'not_deployed' });
    const pg = createSupabaseStaffReplyStore(client(() => ({ data: null, error: { code: '42883', message: 'function does not exist' } })));
    expect(await pg.settings()).toEqual({ status: 'not_deployed' });
    const other = createSupabaseStaffReplyStore(client(() => ({ data: null, error: { code: '23505', message: 'duplicate key value 9876543210' } })));
    expect(await other.send({ threadId: 't', actorId: 'a', ownerId: null, text: 'x', allowedUrl: null, clientKey: 'k', seenUntil: 's', now: 'n' })).toEqual({ status: 'db_error' });
    const threw = createSupabaseStaffReplyStore(client(() => { throw new Error('socket 9876543210'); }));
    expect(await threw.handback('t', 'a', null, 'n')).toEqual({ status: 'db_error' });
    const odd = createSupabaseStaffReplyStore(client(() => ({ data: [1, 2], error: null })));
    expect(await odd.check('t', null, 'n')).toEqual({ status: 'bad_answer' });
  });
});

describe('F7: the model reads a TA\'s lines as the team\'s, and is told so only when there is one', async () => {
  const { buildChatUserPrompt, chatSystemPromptFor, TEAM_NOTE, teamLineForModel } = await import('../integrations/whatsapp/chat.js');
  const { buildLexyUserPrompt, LEXY_SYSTEM_PROMPT } = await import('../integrations/whatsapp/lexy-chat.js');
  const { historyForModel } = await import('../integrations/whatsapp/chat-worker.js');
  const { lexyHistoryForModel } = await import('../integrations/whatsapp/lexy-chat-worker.js');
  const SIGNED = 'Hi Meera, your call is at 4 pm.\n\n— Priya, Interview Kickstart hiring team';
  const base = {
    job: { title: 'Inside Sales Associate', description: 'Pune office.' },
    lane: 'warm' as const, state: 'notice_sent', allowed: [], hours: { open: '09:00', close: '21:00' },
  };

  it('a team line loses the signature and the greeting\'s name', () => {
    expect(teamLineForModel(SIGNED)).toBe('Hi {name}, your call is at 4 pm.');
    expect(teamLineForModel('Thanks for waiting.\n\n— Interview Kickstart hiring team')).toBe('Thanks for waiting.');
    expect(teamLineForModel('No signature here')).toBe('No signature here');
  });

  it('a signature the claim cut at 1,000 characters still loses the name (review minor 3)', () => {
    const long = 'a'.repeat(985);
    const cut = `${long}\n\n— Priya, Interview Kickstart hiring team`.slice(0, 1000);
    expect(cut).toContain('— Priya, Int');
    expect(cut.endsWith('hiring team')).toBe(false);
    expect(teamLineForModel(cut)).toBe(long);
    expect(teamLineForModel(`${long}\n\n— Pri`)).toBe(long);
    expect(teamLineForModel(`${long}\n\n—`)).toBe(long);
  });

  it('Christy: with a team line the user message carries team_note and the line as "team"; without one, nothing changes', () => {
    const withTeam = buildChatUserPrompt({ ...base, chat: [
      { from: 'christy', text: 'Hello from Christy.' }, { from: 'team', text: SIGNED }, { from: 'candidate', text: 'ok thanks' }] })!;
    const j = JSON.parse(withTeam) as { team_note?: string; chat: { from: string; text: string }[] };
    expect(j.team_note).toBe(TEAM_NOTE);
    expect(j.chat).toContainEqual({ from: 'team', text: 'Hi {name}, your call is at 4 pm.' });
    expect(JSON.stringify(j.chat)).not.toMatch(/Priya|Meera|hiring team/);
    const without = buildChatUserPrompt({ ...base, chat: [{ from: 'christy', text: 'Hello from Christy.' }, { from: 'candidate', text: 'ok thanks' }] })!;
    expect(without).not.toContain('team');
    // Byte for byte: the same message minus the team line and the note.
    const { team_note: _n, ...rest } = j;
    expect(without).toBe(JSON.stringify({ ...rest, chat: rest.chat.filter((m) => m.from !== 'team') }));
  });

  it('the system prompts do not change and stay within 4,000 characters', () => {
    expect(chatSystemPromptFor(true)).not.toContain(TEAM_NOTE);
    expect(chatSystemPromptFor(false)).not.toContain('team_note');
    expect(chatSystemPromptFor(true).length).toBeLessThanOrEqual(4000);
    expect(LEXY_SYSTEM_PROMPT).not.toContain('team_note');
  });

  it('Lexy: the same note only with a team line', () => {
    const lexyBase = { job: { title: 'Inside Sales Associate', description: '' }, inviteStatus: 'not_booked' as const, approvedAnswers: [] };
    const withTeam = JSON.parse(buildLexyUserPrompt({ ...lexyBase, chat: [{ from: 'team', text: SIGNED }, { from: 'candidate', text: 'ok' }] })!);
    expect(withTeam.team_note).toBe(TEAM_NOTE);
    expect(withTeam.chat[0]).toEqual({ from: 'team', text: 'Hi {name}, your call is at 4 pm.' });
    const without = buildLexyUserPrompt({ ...lexyBase, chat: [{ from: 'candidate', text: 'ok' }] })!;
    expect(without).not.toContain('team_note');
  });

  it('both workers map a claim\'s "team" item to the team, never to the bot', () => {
    const chat = [{ from: 'team' as const, kind: 'text', text: SIGNED }, { from: 'candidate' as const, kind: 'text', text: 'ok' }];
    const christy = historyForModel({ thread_id: 't', lane: 'warm', state: 'notice_sent', claimed_at: 'x', job_title: 'J', job_description: '', deferrals_left: 2, chat } as never);
    expect(christy[0]).toEqual({ from: 'team', text: SIGNED });
    expect(christy.some((m) => m.from === 'christy')).toBe(false);
    const lexy = lexyHistoryForModel({ thread_id: 't', invite_id: 'i', claimed_at: 'x', job_title: 'J', job_description: '', invite_status: 'not_booked', approved_answers: [], chat } as never);
    expect(lexy[0]).toEqual({ from: 'team', text: SIGNED });
    expect(lexy.some((m) => m.from === 'lexy')).toBe(false);
  });
});
