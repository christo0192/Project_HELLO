/**
 * Static pins for migration 0148 (M037 S09): the staged consent notice release, shipped INACTIVE.
 *
 * Owner 2026-11-28: "25 min role play or more is fine." (the interview becomes about 35 minutes),
 * and on the notice change: "i spoke to the legal team and they approved on the consent  settings
 * so please procide". The SQL behaviour (admission while inactive, the paused selection, the
 * all-or-nothing rollout, the readiness inventory) is asserted in
 * app/supabase/tests/r1_staged_consent_assert.sql; this file pins the text.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { R1_STAGED_CONSENT_RELEASE } from '../lib/r1/staged-readiness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0148_r1_staged_consent.sql';
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const read = (file: string): string => lf(readFileSync(path.join(migrations, file), 'utf8'));
const M0148 = read(FILE);
const M0129 = read('0129_r1_consent_thirty_minutes.sql');
const numbered = readdirSync(migrations).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

const bodies = (sql: string): string[] =>
  [...sql.matchAll(/replace\(\$notice\$([\s\S]*?)\$notice\$, chr\(13\), ''\)/g)].map((m) => m[1]!);
const md5 = (text: string): string => createHash('md5').update(text, 'utf8').digest('hex');
const OLD_SENTENCE = 'speaks with you by voice for about 30 minutes.';
const NEW_SENTENCE = 'speaks with you by voice for about 35 minutes.';

describe('migration 0148: frame', () => {
  it('is the only 0148 migration, carries the _r1_ infix and follows 0147 (0145 stays M035\'s)', () => {
    expect(numbered.filter((name) => name.startsWith('0148_'))).toEqual([FILE]);
    expect(FILE).toMatch(/^0148_r1_[a-z0-9_]+\.sql$/);
    expect(numbered.indexOf(FILE)).toBeGreaterThan(numbered.indexOf('0147_r1_staged_capacity.sql'));
  });

  it('opens with a LOCAL lock_timeout, ends by reloading PostgREST, and keeps lines within 100 columns', () => {
    expect(M0148.startsWith("set local lock_timeout = '10s';\n")).toBe(true);
    expect(M0148.endsWith("notify pgrst, 'reload schema';\n")).toBe(true);
    expect(M0148.split('\n').filter((line) => line.length > 100)).toEqual([]);
    expect(M0148).not.toMatch(/\r/);
  });
});

describe('migration 0148: the release', () => {
  it('is the API\'s staged release and sorts after every release shipped before it and M035\'s reserved one', () => {
    expect(R1_STAGED_CONSENT_RELEASE).toBe('2026-12-02.1');
    expect(M0148.match(/^ {4}'2026-12-02\.1',$/gm)).toHaveLength(2);
    const earlier = new Set<string>(['2026-12-01.1']);
    for (const file of numbered.filter((f) => f < FILE)) {
      const sql = read(file);
      if (!/insert into screening_v2\.interview_round_consent_templates/.test(sql)) continue;
      for (const m of sql.matchAll(/^ {4}'(\d{4}-\d{2}-\d{2}\.\d+)',$/gm)) earlier.add(m[1]!);
    }
    expect(earlier.has('2026-10-16.1')).toBe(true);
    for (const version of earlier) expect(R1_STAGED_CONSENT_RELEASE > version, version).toBe(true);
  });

  it('ships both audiences INACTIVE, re-applies as a no-op, and keeps 0129\'s titles and keys', () => {
    const insert = M0148.slice(M0148.indexOf('insert into screening_v2.interview_round_consent_templates'),
      M0148.indexOf('on conflict (version, locale) do nothing;'));
    expect(insert.match(/^ {4}false$/gm)).toHaveLength(2);
    expect(insert).not.toMatch(/^ {4}true$/m);
    expect(M0148).toContain('on conflict (version, locale) do nothing;');
    for (const locale of ["'en-IN',", "'en-IN-x-staff',"]) expect(insert).toContain(`    ${locale}\n`);
    const titles = (sql: string) => [...sql.matchAll(/^ {4}'(AI interview[^']*)',$/gm)].map((m) => m[1]);
    expect(titles(insert)).toEqual(titles(M0129));
    const keys = '\'["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]\'::jsonb';
    expect(insert.split(keys)).toHaveLength(3);
  });

  it('each body is 0129\'s verbatim except the one length sentence, and matches the signed digest', () => {
    const now = bodies(M0148);
    const before = bodies(M0129);
    expect(now).toHaveLength(2);
    expect(before).toHaveLength(2);
    for (let i = 0; i < 2; i += 1) {
      expect(before[i]!.split(OLD_SENTENCE)).toHaveLength(2);
      expect(now[i]).toBe(before[i]!.replace(OLD_SENTENCE, NEW_SENTENCE));
      expect(now[i]).not.toMatch(/30 minutes/);
    }
    // 0129's own digests still match its bodies (so the extraction is the stored text) ...
    expect(before.map(md5)).toEqual(['6f950eeda8dc15b59f76be0179bf3227', 'defbb70680828d785179758cfd34606a']);
    // ... and 0148's verification block binds the sign-off to these two.
    expect(now.map(md5)).toEqual(['e8f74c283fd65622f5ab75a78294f8cf', '45a13ddf60e50ee654467370cd66ac65']);
    expect(M0148).toContain("v_candidate_md5 constant text := 'e8f74c283fd65622f5ab75a78294f8cf';");
    expect(M0148).toContain("v_staff_md5 constant text := '45a13ddf60e50ee654467370cd66ac65';");
  });
});

describe('migration 0148: an inactive newer release changes no "newest notice" rule (M035 re-check)', () => {
  it('every newest-notice subquery in every migration takes max(version) over ACTIVE rows only', () => {
    const rule = /max\(x\.version\)\s+from\s+screening_v2\.interview_round_consent_templates\s+x\b(\s+where\s+x\.is_active\b)?/g;
    const perFile = new Map<string, number>();
    for (const file of numbered) {
      for (const m of read(file).matchAll(rule)) {
        expect(m[1], `${file}: ${m[0]}`).toBeDefined();
        perFile.set(file, (perFile.get(file) ?? 0) + 1);
      }
    }
    // The public booking create, precheck, manage read and re-consent (0143), the Ashby create
    // (0142) and the latest admission and public refusal (0147) are all among them.
    for (const file of ['0142_r1_meet_bookings.sql', '0143_r1_meet_public_bookings.sql', '0147_r1_staged_capacity.sql']) {
      expect(perFile.get(file) ?? 0, file).toBeGreaterThan(0);
    }
    expect(perFile.get('0143_r1_meet_public_bookings.sql')).toBeGreaterThanOrEqual(5);
  });

  it('the API\'s newest-template read (readRoundConsent, the recheck) filters active rows too', () => {
    const consent = lf(readFileSync(path.resolve(here, '../lib/r1/consent.ts'), 'utf8'));
    const loader = consent.slice(consent.indexOf('export async function loadNewestTemplate'),
      consent.indexOf('/** A specific template'));
    expect(loader).toContain(".eq('is_active', true)");
    expect(loader).toContain(".order('version', { ascending: false })");
  });
});

describe('migration 0148: the selection, the rollout and readiness', () => {
  it('keeps the rows immutable except is_active, and only behind the selection\'s marker', () => {
    const trigger = M0148.slice(M0148.indexOf('create or replace function screening_v2.prevent_interview_round_consent_template_mutation()'),
      M0148.indexOf('-- §3.'));
    expect(trigger).toContain("current_setting('screening_v2.r1_consent_release_change', true)");
    expect(trigger).toContain("(to_jsonb(new) - 'is_active') = (to_jsonb(old) - 'is_active')");
    expect(trigger).toContain("tg_op = 'UPDATE'");
    expect(trigger).toContain("raise exception 'interview_round_consent_templates are immutable: % is not permitted', tg_op");
    // The marker is set only in r1_select_consent_release, and cleared at once.
    expect(M0148.match(/set_config\('screening_v2\.r1_consent_release_change', 'on', true\)/g)).toHaveLength(1);
    expect(M0148.match(/set_config\('screening_v2\.r1_consent_release_change', 'off', true\)/g)).toHaveLength(1);
  });

  it('selects only 2026-10-16.1 <-> 2026-12-02.1, under the settings lock, paused, with nothing live', () => {
    const fn = M0148.slice(M0148.indexOf('create or replace function screening_v2.r1_select_consent_release('),
      M0148.indexOf('-- §4.'));
    expect(fn).toContain("c_legacy constant text := '2026-10-16.1';");
    expect(fn).toContain(`c_staged constant text := '${R1_STAGED_CONSENT_RELEASE}';`);
    expect(fn).toContain('from screening_v2.r1_settings where singleton for update');
    for (const status of ['invalid_request', 'release_conflict', 'not_paused', 'sessions_live', 'meet_live', 'release_unavailable']) {
      expect(fn, status).toContain(`'${status}'`);
    }
    // Idempotent: the target already in force is answered before any guard.
    expect(fn.indexOf("'changed', false")).toBeLessThan(fn.indexOf("'not_paused'"));
  });

  it('rolls the hold and the notice together, all or nothing, through 0147\'s r1_set_admission_hold', () => {
    const fn = M0148.slice(M0148.indexOf('create or replace function screening_v2.r1_set_staged_rollout('),
      M0148.indexOf('-- §5.'));
    expect(fn).toContain('screening_v2.r1_set_admission_hold(');
    expect(fn).toContain('screening_v2.r1_select_consent_release(');
    expect(fn).toContain('exception when raise_exception then');
    expect(fn.indexOf('r1_set_admission_hold(')).toBeLessThan(fn.indexOf('r1_select_consent_release('));
  });

  it('grants: selection and rollout to no API role; readiness to service_role only', () => {
    expect(M0148).toMatch(/revoke all on function screening_v2\.r1_select_consent_release\(text, text, timestamptz\)\n {2}from public, anon, authenticated, service_role;/);
    expect(M0148).toMatch(/revoke all on function screening_v2\.r1_set_staged_rollout\(text, timestamptz\)\n {2}from public, anon, authenticated, service_role;/);
    expect(M0148).toMatch(/revoke all on function screening_v2\.r1_staged_readiness\(timestamptz\)\n {2}from public, anon, authenticated;/);
    expect(M0148).toContain('grant execute on function screening_v2.r1_staged_readiness(timestamptz) to service_role;');
    expect(M0148.match(/^grant /gm)).toHaveLength(1);
  });

  it('readiness reports counts only, and readiness means hold 85, bound 2490 s and the staged notice', () => {
    const fn = M0148.slice(M0148.indexOf('create or replace function screening_v2.r1_staged_readiness('),
      M0148.indexOf('comment on function screening_v2.r1_select_consent_release'));
    expect(fn).toContain('v_ready := v_hold = 85 and v_bound = 2490 and v_current = c_staged and v_staged_rows = 2;');
    expect(fn).toContain("c_slot interval := interval '45 minutes';");
    expect(fn).not.toMatch(/'id'|\.id\b\s*,|candidate_id|email|name/);
  });

  it('S09 review: the inventory counts every booking that can still run (blocked and unmatched too)', () => {
    const fn = M0148.slice(M0148.indexOf('create or replace function screening_v2.r1_staged_readiness('),
      M0148.indexOf('comment on function screening_v2.r1_select_consent_release'));
    // A booking blocked during the paused cutover (reason `paused`, `capacity_exhausted`,
    // `bot_cap_reached`, `slot_too_far`) or still unmatched is re-driven later, so a short slot or a
    // consent among them must be visible: only the four terminal statuses are left out.
    const open = "b.status not in ('completed', 'cancelled', 'failed', 'drained')";
    const shortSlots = fn.slice(fn.indexOf("'short_slots'"), fn.indexOf("'consent_not_on_staged_release'"));
    expect(shortSlots).toContain(open);
    expect(shortSlots).not.toMatch(/b\.status in \(/);
    const source = fn.slice(fn.indexOf('left join lateral'), fn.indexOf(') m on true'));
    expect(source).toContain(open);
  });

  it('S09 review: the inventory also counts pending consents ON the staged notice (the rollback)', () => {
    const fn = M0148.slice(M0148.indexOf('create or replace function screening_v2.r1_staged_readiness('),
      M0148.indexOf('comment on function screening_v2.r1_select_consent_release'));
    // Rolling back makes 2026-10-16.1 the notice in force again, so every pending consent given to
    // 2026-12-02.1 stops admitting: the paused rollback must see how many, by entry path.
    expect(fn).toContain("'consent_on_staged_release'");
    for (const key of ["'browser', count(*)", "'meet_ashby', count(*)", "'meet_public', count(*)", "'meet_unbooked', count(*)"]) {
      expect(fn.split(key).length - 1, key).toBe(2);
    }
  });
});
