/**
 * 0215: Christy reads 1,500 characters of the job description.
 *
 * Static pins: 0215 is 0070's get_phone_assessment_state BYTE FOR BYTE apart from one marked line
 * (strip the 0215 comment and swap 1500 back to 900 and the body is 0070's), it changes nothing
 * else, the production drift check knows it, and PHONE_JD_MAX_CHARS is the same number in the
 * SQL, the API, the editor and the phone worker. By execution: phone_jd_1500_assert.sql.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHONE_JD_MAX_CHARS } from '../lib/phone-jd.js';
import { PHONE_MIGRATIONS, functionBody } from './support/phone-migration.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const MIGRATIONS = path.join(REPO, 'app/supabase/migrations');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const M0215 = read('app/supabase/migrations/0215_phone_jd_1500.sql');
const M0070 = read('app/supabase/migrations/0070_phone_gate_free_resume_context.sql');

const MARKED =
  "    -- 0215: PHONE_JD_MAX_CHARS. left() counts characters, the same unit the editor,\n" +
  "    -- the API and the phone worker count, so nothing is cut again downstream.\n" +
  "    'role_focus', left(v_role.jd, 1500),\n";
const ORIGINAL = "    'role_focus', left(v_role.jd, 900),\n";
const FROM = 'create or replace function screening_v2.get_phone_assessment_state(';

describe('0215 placement and shape', () => {
  it('is the only 0215 and the newest get_phone_assessment_state body', () => {
    const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0215_'))).toEqual(['0215_phone_jd_1500.sql']);
    const later = files.filter((f) => f > '0215_phone_jd_1500.sql');
    // 0269 is this body plus one marked block (m069-drop-rule-migration.test.ts).
    for (const f of later.filter((x) => x !== '0269_phone_no_quick_redial.sql')) expect(read(`app/supabase/migrations/${f}`), f).not.toContain(FROM);
    // 0246 (WhatsApp call booking) re-declares schedule_phone_appointment and the appointment source CHECK, so it sits first.
    // 0252 (M064, the rejection rule) re-declares apply_phone_event, so it sits first.
    // 0254 (the opt-out said before consent) re-declares apply_phone_event, so it sits third.
    // 0255 (the put-back of a booked call) re-declares abandon_phone_attempt_infra, so it sits second.
    // 0256 (a candidate calls in) re-declares eight phone bodies plus marked blocks, so it sits first.
    // 0265 and 0266 (a caller's own time) re-declare schedule_phone_appointment and confirm_candidate_voice_callback from
    // 0257 plus marked blocks, so they sit first.
    // 0268 (a call the candidate asks for on WhatsApp) re-declares admit, the due row and the re-screen with marked places, so it sits first.
    // 0269 (no call straight back after a hang-up) re-declares several of these bodies plus marked blocks, so it sits first.
    expect(PHONE_MIGRATIONS[0].name).toBe('0269');
    expect(PHONE_MIGRATIONS[1].name).toBe('0268');
    expect(PHONE_MIGRATIONS[2].name).toBe('0266');
    expect(PHONE_MIGRATIONS[3].name).toBe('0265');
    expect(PHONE_MIGRATIONS[4].name).toBe('0257');
    expect(PHONE_MIGRATIONS[5].name).toBe('0256');
    expect(PHONE_MIGRATIONS[6].name).toBe('0255');
    expect(PHONE_MIGRATIONS[7].name).toBe('0254');
    expect(PHONE_MIGRATIONS[8].name).toBe('0252');
    expect(PHONE_MIGRATIONS[9].name).toBe('0246');
    expect(PHONE_MIGRATIONS[10].name).toBe('0215');
    expect(functionBody('get_phone_assessment_state')).toContain('left(v_role.jd, 1500)');
  });

  it('is 0070 verbatim apart from the one marked line', () => {
    expect(M0215.split(MARKED).length - 1).toBe(1);
    const lifted = M0215.slice(M0215.indexOf(FROM)).replace(MARKED, ORIGINAL);
    expect(lifted).toBe(M0070.slice(M0070.indexOf(FROM)));
  });

  it('declares one function, keeps it service_role only, and touches no table', () => {
    expect([...M0215.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1])).toEqual([
      'get_phone_assessment_state',
    ]);
    expect(M0215).not.toMatch(/\b(?:alter|create|drop)\s+(?:table|index|view|trigger|policy)\b/i);
    expect(M0215).not.toMatch(/\bdelete\s+from\b|\bupdate\s+screening_v2\.|\binsert\s+into\b/i);
    expect(M0215).toContain("set local lock_timeout = '10s';");
    expect(M0215).toContain('revoke all on function screening_v2.get_phone_assessment_state(uuid)\n  from public, anon, authenticated;');
    expect(M0215).toContain('grant execute on function screening_v2.get_phone_assessment_state(uuid)\n  to service_role;');
    expect(M0215).toContain('set search_path = pg_catalog, screening_v2');
  });

  it('the production drift check pins the new body, and the SQL suite runs its assertions', () => {
    expect(read('scripts/verify-prod-function-drift.sh')).toContain(
      '"screening_v2.get_phone_assessment_state(uuid)|left(v_role.jd, 1500)"',
    );
    expect(read('scripts/supabase-test.sh')).toContain('< app/supabase/tests/phone_jd_1500_assert.sql');
  });
});

describe('PHONE_JD_MAX_CHARS is one number in every layer', () => {
  it('SQL, API, editor and phone worker agree on 1,500', () => {
    expect(PHONE_JD_MAX_CHARS).toBe(1500);
    expect(M0215).toContain(`left(v_role.jd, ${PHONE_JD_MAX_CHARS})`);
    expect(read('app/web/src/lib/phone-jd.ts')).toContain(`export const PHONE_JD_MAX_CHARS = ${PHONE_JD_MAX_CHARS};`);
    const py = read('app/voice-livekit/phone.py');
    expect(py).toMatch(new RegExp(`^PHONE_JD_MAX_CHARS = ${PHONE_JD_MAX_CHARS}$`, 'm'));
    // The worker reads it through the constant at both cuts, and the builder takes it as a keyword
    // whose default (900) is the browser lane's.
    expect(py).toContain('str(role_focus)[:PHONE_JD_MAX_CHARS]');
    const agent = read('app/voice-livekit/agent.py');
    expect(agent).toContain('[:phone.PHONE_JD_MAX_CHARS],\n        role_focus_max_chars=phone.PHONE_JD_MAX_CHARS,');
    expect(read('app/voice-livekit/prompting.py')).toContain('role_focus_max_chars: int = 900,');
  });
});
