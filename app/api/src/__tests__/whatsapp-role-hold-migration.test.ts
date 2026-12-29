/**
 * 0272: two new functions and whatsapp_natural_pick with one hunk. What they do in a conversation is in
 * whatsapp-indep-undo.test.ts, on the whole migration chain.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../supabase/migrations');
const SQL = readFileSync(path.join(DIR, '0272_whatsapp_role_hold.sql'), 'utf8').replace(/\r\n/g, '\n');
const ARGS = 'screening_v2.whatsapp_natural_role_hold(uuid, timestamptz, timestamptz)';

const OLD = readFileSync(path.join(DIR, '0271_whatsapp_jobs_cancel.sql'), 'utf8').replace(/\r\n/g, '\n');
const bodyIn = (sql: string, fn: string): string => {
  const at = sql.indexOf(`create or replace function screening_v2.${fn}(`);
  return sql.slice(at, sql.indexOf('\n$$;', at) + 4);
};
const LEAVE = 'screening_v2.whatsapp_natural_leave(text, uuid, jsonb, text, timestamptz, boolean, boolean, timestamptz)';
const PICK = 'screening_v2.whatsapp_natural_pick(text, uuid, text, jsonb, text, timestamptz, boolean, boolean, timestamptz)';

describe('0272', () => {
  it('declares these functions and no other one, and changes no table', () => {
    expect([...SQL.matchAll(/create or replace function screening_v2\.([a-z_]+)\(/g)].map((m) => m[1]))
      .toEqual(['whatsapp_natural_role_hold', 'whatsapp_natural_leave', 'whatsapp_natural_pick']);
    expect(SQL).not.toMatch(/^\s*(?:alter|create table|drop|truncate)\b/im);
  });
  it('whatsapp_natural_pick is the one of 0271 and one hunk', () => {
    const now = bodyIn(SQL, 'whatsapp_natural_pick');
    expect(now).toContain('-- ▼ 0272 leave pick');
    expect(now.replace(/ {2}-- ▼ 0272 leave pick\n[\s\S]*? {2}-- ▲ 0272 leave pick\n/, '')).toBe(bodyIn(OLD, 'whatsapp_natural_pick'));
  });
  it('closed to the browser roles, open to the service', () => {
    for (const fn of [ARGS, LEAVE, PICK]) {
      expect(SQL).toContain(`revoke all on function ${fn} from public, anon, authenticated;`);
      expect(SQL).toContain(`grant execute on function ${fn} to service_role;`);
    }
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
  it('acts only while natural chat is on; the hold only for the turn that is being written, and it writes no more than the mark for the team', () => {
    const hold = bodyIn(SQL, 'whatsapp_natural_role_hold');
    expect(hold).toContain('not screening_v2.whatsapp_natural_on()');
    expect(bodyIn(SQL, 'whatsapp_natural_leave')).toContain('if not screening_v2.whatsapp_natural_on()');
    expect(hold).toContain('v_thr.chat_claimed_at is distinct from p_claimed_at');
    expect(hold.match(/^\s*(?:update|insert|delete)\b.*$/gm)).toEqual([
      '  update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;']);
  });
});
