/**
 * 0270 (a message after a missed booked call and after a call that got cut off): the static half. The behaviour on rows
 * is app/supabase/tests/whatsapp_call_followups_assert.sql.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { declarations, driftTokens, FILES, newest, read, supabaseDir } from './support/m065-migration.js';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import { renderReply } from '../integrations/whatsapp/render.js';

const AT = FILES.findIndex((f) => f.name === '0270_whatsapp_call_followups.sql');
const SQL = FILES[AT]!.sql;
const BLOCK = /^[ ]*-- ▼ 0270 call followups\n[\s\S]*?^[ ]*-- ▲ 0270 call followups\n/gm;
const code = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const NEW = ['whatsapp_call_followups_on', 'whatsapp_call_followup_code', 'whatsapp_call_followups'];
const REDECLARED = ['whatsapp_tap_followups', 'whatsapp_natural_kind', 'whatsapp_natural_open_ask'];

describe('0270: a message after a missed or cut-off call', () => {
  it('declares three functions and re-declares three, each its newest body plus one marked block', () => {
    expect([...SQL.matchAll(/^create or replace function screening_v2\.(\w+)\(/gm)].map((m) => m[1])).toEqual([...NEW, ...REDECLARED]);
    for (const fn of REDECLARED) {
      const body = declarations(SQL, fn)[0]!;
      expect(body.match(BLOCK), fn).toHaveLength(1);
      expect(body.replace(BLOCK, ''), fn).toBe(newest(FILES.slice(0, AT), fn).body);
      expect(newest(FILES, fn).body.match(BLOCK), `${fn}: keep the 0270 block in a later re-declaration`).toEqual(body.match(BLOCK));
    }
  });

  it('is off until somebody switches it on, and waits ten seconds at most for a lock', () => {
    const sql = code(SQL);
    expect(sql.trimStart().startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(sql).toContain('add column if not exists call_followups_on boolean not null default false');
    expect(sql).not.toMatch(/set\s+call_followups_on/i);
  });

  it('an error in it cannot stop the other follow-ups', () => {
    const [block] = declarations(SQL, 'whatsapp_tap_followups')[0]!.match(BLOCK)!;
    expect(code(block!)).toMatch(/^\s*begin\s+perform screening_v2\.whatsapp_call_followups\(p_now, v_lim\);\s+exception when others then\s+raise warning/);
  });

  it('two senders: a held thread is passed by, and what to say is read again once the thread is ours', () => {
    const body = code(declarations(SQL, 'whatsapp_call_followups')[0]!);
    expect(body).toMatch(/for update of t skip locked\s+loop\s+begin\s+v_code := screening_v2\.whatsapp_call_followup_code\(r\.id, p_now\);\s+continue when v_code is null;/);
    expect(body).not.toMatch(/language plpgsql\s+stable/);      // a stable function would read the old rows
  });

  it('every code it can queue has a text with the Call me now button', () => {
    const codes = [...code(declarations(SQL, 'whatsapp_call_followup_code')[0]!).matchAll(/v_code\s*:= '(\w+)'/g)].map((m) => m[1]!);
    expect(codes).toEqual(['tap_missed', 'call_cut_off']);
    for (const c of codes) expect(renderReply(c, null), c).toMatchObject({ kind: 'buttons', buttons: [{ choice: 'now' }] });
  });

  it('the words of its assertions are what the API makes of them', () => {
    const items = [...read(path.join(supabaseDir, 'tests', 'whatsapp_call_followups_assert.sql')).matchAll(/^ {4}(?:union all )?select '(\{"text".*\})'$/gm)].map((m) => JSON.parse(m[1]!));
    expect(items.length).toBeGreaterThan(10);
    for (const item of items) {
      const message = { id: 'm', from: '919800000001', timestamp: '1796623200', type: 'text', text: { body: item.text } };
      const body = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '1' }, messages: [message] } }] }] };
      expect(parseWebhook(body, '1', { nowIso: '2026-12-07T06:00:00.000Z', excludePhoneParsing: false }, true).messages[0], item.text).toMatchObject(item);
    }
  });

  it('service_role only, checked on production, and its assertions run in CI', () => {
    const tokens = driftTokens();
    for (const fn of [...NEW, ...REDECLARED]) expect(tokens(fn).some((t) => declarations(SQL, fn)[0]!.includes(t)), fn).toBe(true);
    for (const fn of [...NEW, 'whatsapp_tap_followups']) {
      expect(SQL, fn).toMatch(new RegExp(`revoke all on function screening_v2\\.${fn}\\([^)]*\\) from public, anon, authenticated;`));
      expect(SQL, fn).toMatch(new RegExp(`grant execute on function screening_v2\\.${fn}\\([^)]*\\) to service_role;`));
    }
    expect(read(path.resolve(supabaseDir, '../../scripts/supabase-test.sh'))).toMatch(/bash scripts\/test-whatsapp-call-followups\.sh 2>&1/);
    expect(read(path.join(supabaseDir, 'tests', 'whatsapp_call_followups_assert.sql')).trimEnd()).toMatch(/rollback;$/);
  });
});
