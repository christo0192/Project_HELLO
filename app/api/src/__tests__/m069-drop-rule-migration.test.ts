/**
 * 0269 (no call straight back after a hang-up in the interview): the static half. The behaviour is proved in
 * app/supabase/tests/m069_drop_rule_assert.sql, two things at one moment by scripts/test-m069-drop-rule.sh race.
 *
 * Every re-declared function is the body before it, byte for byte, plus blocks marked `-- ▼ 0269 drop rule`. A line a
 * block replaces stands in it as `-- was: <line>`.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { declarations, driftTokens, FILES, newest, read, supabaseDir } from './support/m065-migration.js';

const AT = FILES.findIndex((f) => f.name.endsWith('_phone_no_quick_redial.sql'));
const SQL = FILES[AT]!.sql;
const BLOCK = /^[ ]*-- ▼ 0269 drop rule\n([\s\S]*?)^[ ]*-- ▲ 0269 drop rule\n/gm;
const was = (block: string): string => (block.match(/^[ ]*-- was: .*\n/gm) ?? []).map((l) => l.replace(/^[ ]*-- was: /, '')).join('');
const without = (body: string): string => body.replace(BLOCK, (_all, block: string) => was(block));
const code = (sql: string): string => sql.replace(/--[^\n]*/g, '');

const HELPERS = [
  'phone_drop_quick_percent', 'phone_drop_position', 'phone_cycle_auto_dials', 'phone_drop_earlier',
  'phone_drop_session_held', 'phone_drop_recording_waits', 'phone_session_gate_stale', 'phone_drop_wait', 'phone_drop_over',
];
/** Called where an answer is written: with the last one, no call follows any more. */
const WRITER = 'phone_drop_nothing_left';
const REDECLARED = [
  'phone_attempt_score_suppression', 'phone_session_callback_leg', 'get_phone_assessment_state',
  'finalize_phone_partial_sessions', 'sweep_phone_stranded_recordings', 'work_probe_phone',
  'reclaim_phone_attempt_leases', 'apply_phone_event',
  'confirm_candidate_voice_callback', 'schedule_phone_appointment', 'phone_callback_press', 'stamp_phone_attempt_dial', 'whatsapp_tap_press',
  'whatsapp_tap_followups',
  'whatsapp_book_check', 'whatsapp_natural_ack_code', 'commit_phone_question_boundary',
  'commit_phone_question_boundary_with_coverage',
];
/** Declared by the migration of the chat's "call me", which may land before or after this one. */
const OPTIONAL = ['whatsapp_now_fits'].filter((fn) => FILES.slice(0, AT).some((f) => declarations(f.sql, fn).length > 0));
const ALL = [...REDECLARED, ...OPTIONAL];
const declared = [...SQL.matchAll(/^create or replace function screening_v2\.(\w+)\(/gm)].map((m) => m[1]!);

describe('0269: no call straight back', () => {
  it('declares its ten helpers and re-declares these functions, each once', () => {
    expect([...declared].sort()).toEqual([...HELPERS, WRITER, ...ALL].sort());
  });

  it.each(ALL)('%s is the body before it plus marked blocks', (fn) => {
    const body = declarations(SQL, fn)[0]!;
    expect(body.match(BLOCK)?.length ?? 0).toBeGreaterThan(0);
    expect(without(body)).toBe(newest(FILES.slice(0, AT), fn).body);
  });

  it.each(ALL)('%s keeps its blocks in a later re-declaration', (fn) => {
    const now = newest(FILES, fn);
    expect(now.body.match(BLOCK), `${fn} in ${now.name}: re-declare from the body with the 0269 blocks`)
      .toEqual(declarations(SQL, fn)[0]!.match(BLOCK));
  });

  it('is off until somebody sets the share, and waits ten seconds at most for a lock', () => {
    const sql = code(SQL);
    expect(sql.trimStart().startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(sql).toMatch(/add column if not exists drop_quick_percent integer/);
    expect(sql).not.toMatch(/drop_quick_percent integer[^,;]*default/i);
    expect(sql).not.toMatch(/set\s+drop_quick_percent/i);
    expect(sql.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('the helpers only read: stable, a fixed search path, no lock, service_role only', () => {
    for (const fn of HELPERS) {
      const body = declarations(SQL, fn)[0]!;
      expect(body, fn).toMatch(/language sql\nstable\nsecurity definer\nset search_path = pg_catalog, screening_v2\nas/);
      expect(code(body), fn).not.toMatch(/\b(insert|update|delete)\b|\bfor (no key )?(update|share)\b/i);
    }
    // The one that writes is called with the session locked, and every other path takes the engagement first: it may not wait.
    const writer = code(declarations(SQL, WRITER)[0]!);
    expect(writer).toMatch(/security definer\nset search_path = pg_catalog, screening_v2\nas/);
    expect(writer.match(/\bfor update\b/g)).toHaveLength(1);
    expect(writer).toMatch(/from screening_v2\.phone_engagements e\b[^;]*for update skip locked;/);
    for (const fn of declared) {
      expect(SQL, fn).toMatch(new RegExp(`revoke all on function screening_v2\\.${fn}\\([^)]*\\)\\s+from public, anon, authenticated`));
      const granted = new RegExp(`grant execute on function screening_v2\\.${fn}\\([^)]*\\)\\s+to service_role;`).test(SQL);
      // The key press is called by phone_callback_digits only (0257).
      expect(granted, fn).toBe(fn !== 'phone_callback_press');
    }
  });

  it('every write in a block names its rows', () => {
    const writes = ALL.flatMap((fn) => [...declarations(SQL, fn)[0]!.matchAll(BLOCK)])
      .flatMap((m) => code(m[1]!).match(/\b(update|delete from) screening_v2\.[^;]*;/g) ?? []);
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w).toMatch(/\bwhere\b/);
  });

  it('is checked on production, and its assertions and races run in CI', () => {
    const tokens = driftTokens();
    for (const fn of ALL) expect(tokens(fn), fn).toContain('0269 drop');
    for (const fn of [...HELPERS, WRITER]) expect(tokens(fn).some((token) => declarations(SQL, fn)[0]!.includes(token)), fn).toBe(true);
    const suite = read(path.resolve(supabaseDir, '../../scripts/supabase-test.sh'));
    expect(suite).toMatch(/bash scripts\/test-m069-drop-rule\.sh 2>&1/);
    expect(suite).toMatch(/bash scripts\/test-m069-drop-rule\.sh race 2>&1/);
    expect(read(path.join(supabaseDir, 'tests', 'm069_drop_rule_assert.sql')).trimEnd()).toMatch(/rollback;$/);
  });
});
