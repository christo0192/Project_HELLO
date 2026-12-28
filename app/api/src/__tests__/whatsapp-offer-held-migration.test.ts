/**
 * 0267: the chat offers "Call me now" only while a call can go out. Text pins: whatsapp_tap_open is 0230's
 * whatsapp_tap_offerable, and the bodies it re-declares are the newest earlier ones with the named lines changed and
 * nothing else.
 * The behaviour on rows is S38 of app/supabase/tests/whatsapp_natural_assert.sql.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0267_whatsapp_call_offer_held.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/\r\n/g, '\n');
const SQL = read(FILE);
const OLD = read('0230_whatsapp_tap_to_call.sql');

function bodyIn(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  const end = sql.indexOf('\n$$;\n', start);
  if (start === -1 || end === -1) throw new Error(`${name} not declared`);
  return sql.slice(start, end + 5);
}
/** One exact replacement; the text must stand there once. */
function swap(body: string, from: string, to: string): string {
  if (body.split(from).length !== 2) throw new Error(`not once: ${from}`);
  return body.replace(from, () => to);
}

describe('migration 0267: the offer and the hold on dialling', () => {
  it('declares these six functions and no table', () => {
    expect([...SQL.matchAll(/^create or replace function screening_v2\.(\w+)\(/gm)].map((m) => m[1])).toEqual([
      'whatsapp_tap_open', 'whatsapp_tap_offerable', 'whatsapp_tap_followups', 'whatsapp_chat_settle_tap',
      'whatsapp_natural_again', 'whatsapp_yes_reply_code',
    ]);
    expect(SQL).not.toMatch(/^\s*(?:alter|create|drop) table/im);
  });

  it('each re-declared body was the newest before this file', () => {
    const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < FILE).sort();
    for (const [name, from] of [['whatsapp_tap_offerable', '0230'], ['whatsapp_tap_followups', '0230'], ['whatsapp_chat_settle_tap', '0230'],
      ['whatsapp_natural_again', '0260'], ['whatsapp_yes_reply_code', '0216']] as const) {
      expect(files.filter((f) => read(f).includes(`create or replace function screening_v2.${name}(`)).at(-1)?.slice(0, 4), name).toBe(from);
    }
  });

  it('whatsapp_tap_open is the old whatsapp_tap_offerable; the new one adds the hold a tap is decided by', () => {
    expect(bodyIn(SQL, 'whatsapp_tap_open')).toBe(swap(bodyIn(OLD, 'whatsapp_tap_offerable'), 'whatsapp_tap_offerable(', 'whatsapp_tap_open('));
    expect(bodyIn(SQL, 'whatsapp_tap_offerable')).toContain(
      'select screening_v2.whatsapp_tap_open(p_thread_id, p_now) and not screening_v2.whatsapp_warm_hold(p_now);');
    expect(bodyIn(read('0230_whatsapp_tap_to_call.sql'), 'whatsapp_tap_press')).toContain('elsif screening_v2.whatsapp_warm_hold(p_now) then\n        v_out := \'soon\';');
  });

  it('the follow-ups still answer a tap that lapsed under a halt or at night', () => {
    expect(bodyIn(SQL, 'whatsapp_tap_followups')).toBe(swap(bodyIn(OLD, 'whatsapp_tap_followups'), 'whatsapp_tap_offerable(r.id, p_now)', 'whatsapp_tap_open(r.id, p_now)'));
  });

  it('the settle names the hold as the reason, and reads it once', () => {
    let want = swap(bodyIn(OLD, 'whatsapp_chat_settle_tap'),
      "      return jsonb_build_object('status', 'no_offer', 'reason', 'off', 'tap', false);\n",
      "      return jsonb_build_object('status', 'no_offer', 'tap', false, 'reason',\n"
      + "        case when screening_v2.whatsapp_tap_open(p_thread_id, p_now) then 'held' else 'off' end);\n");
    want = swap(want, '     and screening_v2.whatsapp_tap_offerable(p_thread_id, p_now)\n', '     and screening_v2.whatsapp_tap_open(p_thread_id, p_now)\n');
    expect(bodyIn(SQL, 'whatsapp_chat_settle_tap')).toBe(want);
  });

  it('"call me" under the hold: "as soon as I can" in place of the question; a Yes: "soon", not "shortly"', () => {
    expect(bodyIn(SQL, 'whatsapp_natural_again')).toBe(swap(bodyIn(read('0260_whatsapp_natural_chat.sql'), 'whatsapp_natural_again'),
      "     and screening_v2.whatsapp_tap_offerable(p_thread_id, p_now) then\n    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_now', p_now);\n",
      '     and screening_v2.whatsapp_tap_open(p_thread_id, p_now) then\n    if not screening_v2.whatsapp_warm_hold(p_now) then\n'
      + "      return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_now', p_now);\n    end if;\n"
      + '    -- 0267: that answer stands right above, less than a minute old: not the same line twice\n'
      + '    if exists (select 1 from screening_v2.whatsapp_messages m\n'
      + "                where m.thread_id = p_thread_id and m.reply_code = 'tap_soon' and m.status not in ('failed', 'skipped')\n"
      + "                  and m.created_at > p_now - interval '1 minute') then\n      return 'nat_said';\n    end if;\n"
      + "    return screening_v2.whatsapp_natural_say(p_thread_id, 'tap_soon', p_now);\n"));
    expect(bodyIn(SQL, 'whatsapp_yes_reply_code')).toBe(swap(bodyIn(read('0216_whatsapp.sql'), 'whatsapp_yes_reply_code'),
      'whatsapp_row_ready(p_engagement_id, p_now, false)\n',
      'whatsapp_row_ready(p_engagement_id, p_now, false)\n         and not screening_v2.whatsapp_warm_hold(p_now)\n'));
  });

  it('the new function is closed to the browser', () => {
    expect(SQL).toContain('revoke all on function screening_v2.whatsapp_tap_open(uuid, timestamptz) from public, anon, authenticated;');
    expect(SQL).toContain('grant execute on function screening_v2.whatsapp_tap_open(uuid, timestamptz) to service_role;');
  });
});
