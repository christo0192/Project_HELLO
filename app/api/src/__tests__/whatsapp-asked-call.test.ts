/**
 * 0268: a candidate whose calls are over writes on WhatsApp and can have a call now or at a time they choose; the phone
 * rings only after our reply was sent. Here: the text pins of the migration, the turn's state and words, and the wake.
 * The behaviour on rows is S39 and S40 of app/supabase/tests/whatsapp_natural_assert.sql.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CALL_ASK_STATE, callAskStatus, TAP_RULE_ASK, tellsOfACall } from '../integrations/whatsapp/asked-call.js';
import { buildChatUserPrompt, callStatusFor, filterReply, mayPromiseCall, TAP_RULE, type ChatInput } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { christyCanDo } from '../integrations/whatsapp/natural-manners.js';
import { naturalChatState } from '../integrations/whatsapp/natural-turns.js';
import { renderReply } from '../integrations/whatsapp/render.js';
import { runSenderTick } from '../integrations/whatsapp/sender.js';
import type { WhatsappStore } from '../integrations/whatsapp/store.js';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0268_whatsapp_ask_for_call.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/\r\n/g, '\n');
const SQL = read(FILE);
const EARLIER = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < FILE).sort();

function bodyIn(sql: string, name: string): string | null {
  const start = sql.search(new RegExp(`create or replace function screening_v2\\.${name}\\s*\\(`));
  if (start === -1) return null;
  const end = sql.indexOf('\n$$;', start);
  return sql.slice(start, end + 4);
}
const newestBefore = (name: string): string => {
  for (const f of [...EARLIER].reverse()) {
    const b = bodyIn(read(f), name);
    if (b !== null) return b;
  }
  throw new Error(`${name} is new`);
};
/** Lines of `a` that `b` does not have (as often). */
function minus(a: string[], b: string[]): string[] {
  const left = [...b];
  return a.filter((l) => { const i = left.indexOf(l); if (i === -1) return true; left.splice(i, 1); return false; });
}
const lines = (s: string): string[] => s.split('\n').map((l) => l.trim());
/** What the new body changes outside its marked 0268 places: lines gone, and unmarked lines added. */
function changes(name: string): { gone: string[]; added: string[] } {
  const now = bodyIn(SQL, name)!;
  const unmarked = now.replace(/^\s*-- ▼ 0268[\s\S]*?-- ▲ 0268[^\n]*\n/gm, '');
  return { gone: minus(lines(newestBefore(name)), lines(now)), added: minus(lines(unmarked), lines(newestBefore(name))) };
}

describe('migration 0268: the phone side', () => {
  it('open_phone_inbound_cycle, phone_inbound_answer and request_phone_rescreen change the limit of three only', () => {
    const limit = 'if v_prev.cycle_number >= 3 then';
    expect(changes('open_phone_inbound_cycle')).toEqual({ gone: [limit], added: [] });
    expect(changes('phone_inbound_answer')).toEqual({ gone: ["and ((v_pick->>'cycle_number')::integer >= 3"], added: [] });
    expect(changes('request_phone_rescreen')).toEqual({ gone: [limit], added: [] });
    expect(bodyIn(SQL, 'open_phone_inbound_cycle')).toContain('if v_prev.cycle_number >= screening_v2.phone_cycle_max() then');
    expect(bodyIn(SQL, 'request_phone_rescreen')).toContain(
      'if screening_v2.phone_outbound_cycles(v_link.id) >= 3 or v_prev.cycle_number >= screening_v2.phone_cycle_max() then');
  });

  it('the team has three rounds, also when it takes over one that nothing dials: Re-screen and Call now', () => {
    expect(bodyIn(SQL, 'request_phone_rescreen')).toContain('if v_prev.inbound_only and screening_v2.phone_outbound_cycles(v_link.id) >= 3 then');
    expect(changes('partner_press_call_now')).toEqual({ gone: [], added: [] });
    const press = bodyIn(SQL, 'partner_press_call_now')!;
    expect(press).toContain('elsif v_eng.inbound_only and screening_v2.phone_outbound_cycles(v_link.id) >= 3 then');
    // both ways leave the same mark, the one phone_outbound_cycles and whatsapp_own_round read
    expect(press).toContain("'converted_inbound_only', true");
    for (const f of ['phone_outbound_cycles', 'whatsapp_own_round']) expect(bodyIn(SQL, f), f).toContain('converted_inbound_only');
  });

  it('admission and the due row change "one automatic call a day" only, and keep two a day', () => {
    expect(changes('admit_phone_attempt')).toEqual({ gone: ["if p_kind in ('initial','no_answer_retry') then"], added: ["if p_kind in ('initial','no_answer_retry')", 'then'] });
    expect(changes('phone_due_row_dialable')).toEqual({ gone: ["and (e.state <> 'eligible' or ("], added: ["and (e.state <> 'eligible'", 'or ('] });
    for (const f of ['admit_phone_attempt', 'phone_due_row_dialable']) {
      expect(bodyIn(SQL, f)).toMatch(/whatsapp_asked_call\([^)]*\) and screening_v2\.whatsapp_day_left\(/);
    }
    expect(bodyIn(SQL, 'whatsapp_day_left')).toContain("a.abandon_reason is distinct from 'infra_deferred')) < 2");
  });

  it('a waiting, marked round does not stop Lexy: the four checks gain that one condition', () => {
    const cond = "and not (e.inbound_only and e.state = 'eligible') /* 0268: marked, nothing dials it */ ";
    for (const f of ['r1_send_round', 'r1_meet_create_round_from_ashby', 'r1_meet_create_round_from_public', 'r1_meet_public_refusal']) {
      const { gone, added } = changes(f);
      expect({ gone: gone.length, added: added.length }, f).toEqual({ gone: 1, added: 1 });
      expect(added[0]).toContain(cond);
      expect(added[0]!.replace(cond, ''), f).toBe(gone[0]);
    }
  });

  it('the dialler looks again after one minute at a call that waits for our reply, and holds nothing else differently', () => {
    expect(changes('phone_route_admit')).toEqual({ gone: [], added: [
      '-- 0268: only our reply to their request is still on its way', "when v_gate = 'wa_sending' and screening_v2.whatsapp_natural_on() then p_now + interval '1 minute'"] });
    expect(changes('phone_whatsapp_gate')).toEqual({ gone: [], added: [] });
  });

  it('the stamp of a dial changes the ten minutes of "Call me now" and marks the calls of a round the chat opened', () => {
    expect(changes('stamp_phone_attempt_dial')).toEqual({
      gone: ['and t.tap_at > v_created - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes())'], added: [] });
    expect(bodyIn(SQL, 'stamp_phone_attempt_dial')).toContain("when screening_v2.whatsapp_own_round(v_eng_id) then 'wa_tap'");
  });

  it('the upper number of the check and of the functions is the same', () => {
    const max = /as \$\$ select (\d+) \$\$/.exec(bodyIn(SQL, 'phone_cycle_max') + '\n$$;')?.[1] ?? /select (\d+)/.exec(SQL.slice(SQL.indexOf('phone_cycle_max()')))?.[1];
    expect(SQL).toContain(`check (cycle_number between 1 and ${max})`);
  });

  it('every function is closed to the public roles, by name; two stay closed to the server too', () => {
    const closed = ['open_phone_inbound_cycle', 'r1_meet_public_refusal'];
    const names = [...SQL.matchAll(/^create or replace function screening_v2\.(\w+)/gm)].map((m) => m[1]!);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) {
      const own = closed.includes(n);
      expect(SQL, n).toMatch(new RegExp(`^revoke all on function screening_v2\\.${n}\\([^;]*\\) from public, anon, authenticated${own ? ', service_role' : ''};$`, 'm'));
      expect(new RegExp(`^grant execute on function screening_v2\\.${n}\\([^;]*\\) to service_role;$`, 'm').test(SQL), n).toBe(!own);
    }
  });
});

const SLOT = '202611031700';
const CODES = [
  'stop', 'late_yes', 'yes_in_hours', 'yes_out_of_hours', 'yes_soon', 'not_interested', 'tomorrow', 'no_more_deferrals', 'media', 'fallback',
  'confirm_stop', 'confirm_yes', 'confirm_no', 'confirm_tomorrow', 'tap_calling', 'tap_soon', 'tap_out_of_hours', 'tap_tomorrow', 'tap_booked',
  'tap_closed', 'tap_missed', 'tap_lapsed', 'nat_fb', 'nat_bye', 'nat_still', 'nat_done', 'nat_voice', 'nat_file', 'nat_other', 'nat_ack', 'nat_when',
  'nat_when_call', 'nat_none', 'nat_now', 'nat_call', 'nat_soft', 'bkcancelled',
  ...['bkask', 'bkok', 'bkmoved', 'bkhave', 'bktaken'].map((c) => `${c}_${SLOT}`),
];
/** "I'll call you", "calling you now": said with no "if you ...", "shall I" or "tap". */
const PROMISES = /\b(?:i'll|i will|we'll) (?:call|ring|try you)\b|\bcalling you\b|\b(?:call karungi|call kar rahi)\b/i;
const CONDITION = /\b(?:if|shall|unless|until|tap|agar|once|when you)\b/i;

describe('the replies that tell of a call', () => {
  it('are the same in the database and here', () => {
    const list = bodyIn(SQL, 'whatsapp_reply_tells')!;
    const names = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(10);
    for (const n of names) expect(tellsOfACall(n), n).toBe(true);
    expect(list).toContain("'^(bkok|bkmoved|bkhave|bktaken)_[0-9]{12}$'");
    for (const c of CODES) expect(tellsOfACall(c), c).toBe(names.includes(c) || /^(?:bkok|bkmoved|bkhave|bktaken)_\d{12}$/.test(c));
    for (const c of [null, undefined, '', 'chat', 'chat_tap', 'staff', 'bkok_', `xbkok_${SLOT}`]) expect(tellsOfACall(c)).toBe(false);
  });

  it('are the ones whose words promise a call without an "if", in English and in Hinglish', () => {
    for (const voice of ['en', 'hi'] as const) {
      for (const code of CODES) {
        const r = renderReply(code, null, null, { voice });
        if (r === null) continue;
        const said = r.body.split(/(?<=[.!?\n])\s+/).some((s) => PROMISES.test(s) && !CONDITION.test(s));
        if (said) expect(tellsOfACall(code), `${voice} ${code}: ${r.body}`).toBe(true);
      }
    }
  });
});

describe('the turn while a waiting round is open', () => {
  it('its state is call_ask; a database without 0268 stays call_ended', () => {
    const item = { natural: true, call: 'ended', state: 'asked' } as const;
    expect(naturalChatState({ ...item, ask: true })).toBe(CALL_ASK_STATE);
    expect(naturalChatState(item)).toBe('call_ended');
    expect(naturalChatState({ ...item, ask: false })).toBe('call_ended');
    expect(naturalChatState({ ...item, call: 'done', ask: true })).toBe('call_done');
    expect(naturalChatState({ ...item, natural: false, ask: true })).toBe('asked');
  });

  it('she is told that no call is planned and that they can have one: now only when it can go out now', () => {
    for (const lane of ['warm', 'cold'] as const) {
      expect(callStatusFor(lane, CALL_ASK_STATE, true)).toBe(callAskStatus(true));
      expect(callStatusFor(lane, CALL_ASK_STATE, false, true)).toBe(callAskStatus(false));
      expect(mayPromiseCall(lane, CALL_ASK_STATE)).toBe(false);
      expect(filterReply("Sure, I'll call you tomorrow.", { open: '09:00', close: '21:00' }, '', { lane, state: CALL_ASK_STATE, natural: true })).toBe('filter_call_promise');
    }
    expect(callAskStatus(true)).toContain('now or at a time they choose');
    expect(callAskStatus(false)).toContain('You cannot call right now');
    expect(christyCanDo({ role: true, state: CALL_ASK_STATE, book: true, booked: false, tap: true, askYes: false })).toEqual(
      ['tell them more about the role', 'set a time for the call', 'call them now']);
  });

  it('the Call me now rule never says that she calls anyway', () => {
    expect(TAP_RULE).toContain('whether or not they tap');
    expect(TAP_RULE_ASK).not.toContain('whether or not they tap');
    expect(TAP_RULE_ASK).toContain('never say or imply that you will call them anyway');
    expect(TAP_RULE_ASK.length).toBeLessThan(TAP_RULE.length);
  });

  it('that rule and that status reach the model, only in that state', () => {
    const prompt = (state: string) => JSON.parse(buildChatUserPrompt({
      job: { title: 'Sales Associate', description: 'Calls with professionals.' }, lane: 'warm', state, allowed: ['stop'], hours: { open: '09:00', close: '21:00' },
      chat: [{ from: 'candidate', text: 'when will you call' }], tap: true, book: true, natural: { timeOpen: false },
    } as ChatInput)!) as Record<string, unknown>;
    expect(prompt(CALL_ASK_STATE)).toMatchObject({ call_status: callAskStatus(true), call_now: TAP_RULE_ASK, buttons: ['Call me now'] });
    expect(prompt(CALL_ASK_STATE).can_do).toEqual(['tell them more about the role', 'set a time for the call', 'call them now']);
    expect(prompt('notice_sent').call_now).toBe(TAP_RULE);
  });

  it('the worker asks whether a call and a time can be offered; for ended calls it does not', async () => {
    const run = async (ask: boolean | undefined) => {
      const inputs: Record<string, unknown>[] = [];
      const tapOfferable = vi.fn(async () => true);
      const bookStatus = vi.fn(async () => ({ offerable: true, booked: false }));
      const item = {
        thread_id: 't', claimed_at: 'c', lane: 'warm', state: ask === true ? CALL_ASK_STATE : 'call_ended', job_title: 'Sales Associate', job_description: '', deferrals_left: 1,
        chat: [{ from: 'candidate', kind: 'text', text: 'hello' }], natural: true, call: 'ended', ...(ask === undefined ? {} : { ask }),
      };
      await runChatTick({
        store: {
          chatClaim: async () => ({ status: 'ok', items: [item] }), chatSettle: async () => ({ status: 'ok', sent: 'chat' }),
          chatSettleTap: async () => ({ status: 'ok' }), tapOfferable, bookStatus,
        } as unknown as WhatsappStore,
        dailyTurns: 30, tapEnabled: true, bookEnabled: true,
        propose: (async (i: Record<string, unknown>) => { inputs.push(i); return { kind: 'reply', text: 'Hello!' }; }) as never,
      });
      return { reads: tapOfferable.mock.calls.length + bookStatus.mock.calls.length, tap: inputs[0]!.tap === true, book: inputs[0]!.book === true };
    };
    expect(await run(true)).toEqual({ reads: 2, tap: true, book: true });
    expect(await run(false)).toEqual({ reads: 0, tap: false, book: false });
    expect(await run(undefined)).toEqual({ reads: 0, tap: false, book: false });
  });
});

describe('the dialler looks as soon as "I\'ll call you" was sent', () => {
  const tick = async (code: string, sent: boolean, status = 'ok') => {
    const order: string[] = [];
    await runSenderTick({
      store: {
        claim: async () => ({ status: 'ok', items: [{ message_id: 'm', thread_id: 't', purpose: 'reply', lane: 'warm', phone_e164: '+919999208001', reply_code: code, name: null, job_title: null, text: 'Hello.' }] }),
        settle: async (_m: string, s: string) => { order.push(s); return { status }; }, heartbeat: async () => ({ status: 'ok' }),
      } as unknown as WhatsappStore,
      client: { sendReply: async () => (sent ? { ok: true, messageId: 'wamid.unit' } : { ok: false, kind: 'transient', code: 'http_503' }) } as never,
      config: () => loadWhatsappConfig({ WHATSAPP_ENABLED: 'true' } as NodeJS.ProcessEnv),
      firstMessagesActive: () => false,
      onCallTold: () => { order.push('wake'); },
    });
    return order;
  };
  it('after the settle, never for another reply, a failed send or a refused settle', async () => {
    expect(await tick('tap_calling', true)).toEqual(['sent', 'wake']);
    expect(await tick(`bkok_${SLOT}`, true)).toEqual(['sent', 'wake']);
    expect(await tick('tap_missed', true)).toEqual(['sent']);
    expect(await tick('chat', true)).toEqual(['sent']);
    expect(await tick('tap_calling', false)).toEqual(['failed']);
    expect(await tick('tap_calling', true, 'superseded')).toEqual(['sent']);
  });
});
