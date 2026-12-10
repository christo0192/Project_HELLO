/**
 * Migration 0172 (M044 S01, dark): `r1_meet_bookings.staff_trial` and `video_source`, and
 * `r1_meet_set_bot` with a last `p_video_source`. Text-level pins: the function is 0142's VERBATIM
 * except the two places marked `-- 0172`, nothing else of the table changes, no row is written, and
 * the real-SQL proof (section T5 of app/supabase/tests/r1_meet_bookings_assert.sql, run by
 * scripts/test-r1-meet.sh inside scripts/supabase-test.sh, the Supabase CI job) stays wired in.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const lf = (s: string): string => s.replace(/\r\n/g, '\n');
const read = (rel: string): string => lf(readFileSync(path.join(repo, rel), 'utf8'));
const MIGRATIONS = 'app/supabase/migrations';

const raw = read(`${MIGRATIONS}/0172_r1_meet_integrity_s01.sql`);
/** Comment lines removed, whitespace collapsed. */
const code = raw.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim();
const lc = code.toLowerCase();
const raw0142 = read(`${MIGRATIONS}/0142_r1_meet_bookings.sql`);

/** The text of one `create or replace function` up to and including its closing `$$;`. */
function functionText(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return sql.slice(start, sql.indexOf('$$;', start) + 3);
}

/** The two places 0172 marks, exactly as 0172 writes them. */
const MARKED: ReadonlyArray<readonly [string, string]> = [
  [
    '  p_now timestamptz default now()\n)',
    '  p_now timestamptz default now(),\n'
      + '  -- 0172: what the attached bot records (read by attach only; null = not said, as before 0172).\n'
      + '  p_video_source text default null\n)',
  ],
  [
    '           set recall_bot_id = p_recall_bot_id,\n',
    '           set recall_bot_id = p_recall_bot_id,\n'
      + '               -- 0172: every attach writes it, so it always describes the bot last attached.\n'
      + '               video_source = p_video_source,\n',
  ],
];

describe('0172: the file', () => {
  it('is the one 0172, right after 0171', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS));
    expect(files.filter((name) => name.startsWith('0172_'))).toEqual(['0172_r1_meet_integrity_s01.sql']);
    expect(files.filter((name) => name.startsWith('0171_'))).toHaveLength(1);
    expect(raw.startsWith('-- 0172 (M044 S01')).toBe(true);
  });

  it('sets a short lock timeout before anything else', () => {
    expect(code.startsWith("set local lock_timeout = '3s';")).toBe(true);
  });

  it('writes no row, adds no trigger, index, policy or table grant (outside the function body)', () => {
    const flatBody = functionText(raw, 'r1_meet_set_bot').replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();
    expect(lc.split(flatBody), 'the body is found once in the flattened file').toHaveLength(2);
    const outside = lc.split(flatBody).join(' ');
    expect(outside).not.toMatch(/\binsert into\b|\bdelete from\b|\bupdate screening_v2\./);
    expect(outside).not.toMatch(/\bcreate (unique )?index\b|\bcreate trigger\b|\bcreate policy\b|\bcreate table\b/);
    expect(outside).not.toMatch(/\bgrant [a-z, ]+ on screening_v2\.r1_meet_bookings\b|\brevoke [a-z ]+ on screening_v2\.r1_meet_bookings\b/);
    expect(outside).not.toMatch(/\bdrop (table|column|constraint|trigger|index)\b/);
  });
});

describe('0172: the two columns', () => {
  it('staff_trial: boolean, not null, default false (a catalog change, no rewrite)', () => {
    expect(code).toContain(
      'alter table screening_v2.r1_meet_bookings add column if not exists staff_trial boolean not null default false;',
    );
  });

  it("video_source: text, null allowed, closed to 'speaker' and 'candidate' by its named CHECK", () => {
    expect(code).toContain(
      'alter table screening_v2.r1_meet_bookings add column if not exists video_source text '
        + "constraint chk_r1_meet_bookings_video_source check (video_source in ('speaker', 'candidate'));",
    );
  });

  it('both are commented', () => {
    expect(code).toContain('comment on column screening_v2.r1_meet_bookings.staff_trial is');
    expect(code).toContain('comment on column screening_v2.r1_meet_bookings.video_source is');
  });

  it('exactly these two columns are added', () => {
    expect([...code.matchAll(/add column if not exists ([a-z_]+) /g)].map((m) => m[1])).toEqual(['staff_trial', 'video_source']);
  });
});

describe('0172: r1_meet_set_bot', () => {
  const body0172 = functionText(raw, 'r1_meet_set_bot');
  const body0142 = functionText(raw0142, 'r1_meet_set_bot');

  it("is 0142's function verbatim except the two places marked -- 0172", () => {
    let expected = body0142;
    for (const [from, to] of MARKED) {
      expect(expected.split(from), from).toHaveLength(2);
      expected = expected.replace(from, to);
    }
    expect(body0172).toBe(expected);
    expect(body0172.match(/-- 0172/g)).toHaveLength(MARKED.length);
  });

  it("drops 0142's six-argument function first, then creates the seven-argument one", () => {
    const drop = 'drop function if exists screening_v2.r1_meet_set_bot(uuid, text, integer, integer, uuid, timestamptz);';
    expect(code).toContain(drop);
    expect(code.indexOf(drop)).toBeLessThan(code.indexOf('create or replace function screening_v2.r1_meet_set_bot('));
    expect(lc.match(/\bdrop function\b/g)).toHaveLength(1);
    expect(lc.match(/\bcreate or replace function\b/g)).toHaveLength(1);
  });

  it('keeps the posture: security definer, pinned search_path, service_role only, commented', () => {
    const sig = 'screening_v2.r1_meet_set_bot(uuid, text, integer, integer, uuid, timestamptz, text)';
    expect(body0172).toContain('security definer\nset search_path = pg_catalog, screening_v2\n');
    expect(code).toContain(`revoke all on function ${sig} from public, anon, authenticated;`);
    expect(code).toContain(`grant execute on function ${sig} to service_role;`);
    expect(code).toContain(`comment on function ${sig} is`);
    expect(lc.match(/\bgrant execute on function\b/g)).toHaveLength(1);
  });

  it('the catalog comment keeps 0142\'s answer list word for word', () => {
    const comment = (sql: string, sig: string): string => {
      const flat = sql.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ');
      const match = new RegExp(String.raw`comment on function screening_v2\.${sig.replace(/[()]/g, '\\$&')} is ((?:'(?:[^']|'')*' ?)+);`).exec(flat);
      expect(match, sig).not.toBeNull();
      return [...match![1]!.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!).join('');
    };
    const answers = (text: string) => text.slice(text.indexOf('Answers '), text.indexOf(', with the current version'));
    const now = comment(raw, 'r1_meet_set_bot(uuid, text, integer, integer, uuid, timestamptz, text)');
    const then = comment(raw0142, 'r1_meet_set_bot(uuid, text, integer, integer, uuid, timestamptz)');
    expect(answers(now)).toBe(answers(then));
    expect(now).toContain('0172: attach also stores p_video_source');
  });
});

describe('0172: the real-SQL proof stays wired', () => {
  const suite = read('app/supabase/tests/r1_meet_bookings_assert.sql');
  const t5 = suite.slice(suite.indexOf('-- T5. 0172 (M044 S01)'));

  it('the bookings suite (run by scripts/test-r1-meet.sh in scripts/supabase-test.sh) has the T5 section', () => {
    expect(suite).toContain('-- T5. 0172 (M044 S01)');
    expect(read('scripts/test-r1-meet.sh')).toContain('< "$TESTS/r1_meet_bookings_assert.sql"');
    expect(read('scripts/supabase-test.sh')).toContain('bash scripts/test-r1-meet.sh');
    expect(suite.trimEnd().endsWith('rollback;')).toBe(true);
  });

  it('proves attach with and without p_video_source, duplicate, replace, the CHECK and the staff-trial guard', () => {
    for (const label of [
      "T5 attach with p_video_source candidate: ok, stored with the bot",
      'T5 the same bot again: duplicate, video_source unchanged',
      'T5 replace: a new generation; video_source kept until the next attach',
      'T5 attach without p_video_source (an older API): ok, video_source null',
      'T5 attach with an unknown p_video_source is refused (23514)',
      'T5 a booking holding a bot is not unmarked',
      'T5 one r1_meet_set_bot, with seven arguments',
    ]) {
      expect(t5, label).toContain(label);
    }
  });

  it('the staff-trial guard the suite proves is the one the API sends', () => {
    expect(t5).toContain("status in ('pending', 'unmatched_application', 'unmapped_scheduler', 'blocked')");
    expect(t5).toContain('recall_bot_id is null');
  });
});
