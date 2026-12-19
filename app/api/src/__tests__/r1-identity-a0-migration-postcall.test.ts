/**
 * Lexy identity speaks, packet A0, tested independently of its builder: migration 0224 (rules P1, P2)
 * over its text, the after-call relabel (P6) and the missing-audio log line (P7). Specification:
 * C:/tmp/lexy-vision/identity-speaks/design-v2.md, A0 test list items 7, 10 and 11. The production
 * migration role is NOT a superuser (local PGlite is, and proves nothing about it): the text must
 * need table ownership only.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalizeR1PostCallCoverage } from '../lib/r1/meet/integrity/postcall.js';
import type { R1IntegrityJobsStore, R1IntegrityReconcileFlag } from '../lib/r1/meet/integrity/jobs-store.js';
import { R1_INTEGRITY_UTTERANCE_BOT_KINDS } from '../lib/r1/meet/integrity/utterances-store.js';
import { runR1MeetVideoFetch } from '../lib/r1/recording/meet-video.js';
import { SESSION, T0 } from './support/r1-meet-video-world.js';
import { AUDIO_KEY, WATCH_SECRET, createCandidateLaneWorld } from './support/r1-candidate-lane-world.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const read = (rel: string): string => readFileSync(path.join(repo, rel), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = 'app/supabase/migrations';
const FILE = '0224_r1_identity_speaks.sql';
const normalise = (sql: string): string => sql.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();
const code = normalise(read(`${MIGRATIONS}/${FILE}`));

/** Contract 0.7 and rule P1, typed in: the 14 kinds. */
const KINDS_0224 = [
  'face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped',
  'second_person_ask', 'step_out', 'candidate_held', 'scene_answer', 'compliment',
  'identity_first', 'identity_repeat', 'identity_ack',
];

/** Every quoted word of every `kind in (...)` list of a migration's text. */
function kindLists(sql: string): string[][] {
  return [...sql.matchAll(/\bkind in \(([^)]*)\)/g)].map((m) => [...m[1]!.matchAll(/'([a-z_]+)'/g)].map((k) => k[1]!));
}

describe('7. migration 0224 over its text (A0 rules P1, P2; test 7)', () => {
  it('is the one 0224, an `_r1_` file', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
    expect(files.filter((name) => name.startsWith('0224_'))).toEqual([FILE]);
    expect(FILE).toMatch(/_r1_/);
  });

  it('sets a 10 s lock timeout first and reloads the schema cache last', () => {
    expect(code.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(code.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('drops the kind constraint if it exists (both names), THEN adds the full 14-kind list, unguarded so it always runs', () => {
    const dropNamed = 'alter table screening_v2.r1_integrity_utterances drop constraint if exists chk_r1_integrity_utterances_kind;';
    const dropInline = 'alter table screening_v2.r1_integrity_utterances drop constraint if exists r1_integrity_utterances_kind_check;';
    const add = 'alter table screening_v2.r1_integrity_utterances add constraint chk_r1_integrity_utterances_kind check (kind in (';
    expect(code).toContain(dropNamed);
    expect(code).toContain(dropInline);
    expect(code).toContain(add);
    expect(code.indexOf(dropNamed)).toBeLessThan(code.indexOf(add));
    expect(code.indexOf(dropInline)).toBeLessThan(code.indexOf(add));
    // the swap is not inside a guard that would skip it when 0221's constraint exists
    expect(code.slice(0, code.indexOf(add))).not.toMatch(/\bdo \$\$/);
    // exactly two drops, both of the kind check, both `if exists`
    expect([...code.matchAll(/drop constraint ([a-z ]*?)([a-z0-9_]+);/g)].map((m) => `${m[1]}${m[2]}`))
      .toEqual(['if exists chk_r1_integrity_utterances_kind', 'if exists r1_integrity_utterances_kind_check']);
    const lists = kindLists(code);
    expect(lists).toHaveLength(1);
    expect(lists[0]).toEqual(KINDS_0224);
    expect(new Set(lists[0]).size).toBe(14);
  });

  it('is safe on existing rows: the list is a superset of every kind 0219 and 0221 ever allowed', () => {
    const before = new Set([
      ...kindLists(normalise(read(`${MIGRATIONS}/0219_r1_integrity_utterances.sql`))).flat(),
      ...kindLists(normalise(read(`${MIGRATIONS}/0221_r1_lexy_scene_notes.sql`))).flat(),
    ]);
    expect(before.size).toBeGreaterThanOrEqual(11);
    for (const kind of before) expect(KINDS_0224, kind).toContain(kind);
    // the API's bot kinds plus the one candidate kind are exactly the database's list
    expect([...R1_INTEGRITY_UTTERANCE_BOT_KINDS, 'candidate_held'].sort()).toEqual([...KINDS_0224].sort());
    // nothing writes, deletes or rewrites rows; nothing is marked NOT VALID (the ADD validates)
    expect(code).not.toMatch(/\b(insert into|update screening_v2|delete from|truncate)\b/);
    expect(code).not.toContain('not valid');
  });

  it('leaves the speaker/kind pairing, the note_id, subject and compliment checks, and the erase untouched', () => {
    for (const name of ['chk_r1_integrity_utterances_speaker_kind', 'chk_r1_integrity_utterances_note_id',
      'chk_r1_integrity_utterances_subject', 'chk_r1_integrity_utterances_compliment']) {
      expect(code).not.toContain(name);
    }
    expect(code).not.toContain('erase_r1_integrity_rows');
    expect(code).not.toMatch(/create (or replace )?function/);
    expect(code).not.toMatch(/create trigger|drop trigger/);
  });

  it('adds identity_stats jsonb if missing, with its named check (an object of at most 4,096 bytes as text) added only if absent', () => {
    expect(code).toContain('alter table screening_v2.r1_integrity_health add column if not exists identity_stats jsonb;');
    expect(code).toContain("if not exists ( select 1 from pg_catalog.pg_constraint where conrelid = 'screening_v2.r1_integrity_health'::regclass and conname = 'chk_r1_integrity_health_identity_stats' ) then alter table screening_v2.r1_integrity_health add constraint chk_r1_integrity_health_identity_stats check (");
    expect(code).toContain("identity_stats is null or (jsonb_typeof(identity_stats) = 'object' and octet_length(identity_stats::text) <= 4096)");
    expect(code).not.toMatch(/identity_stats jsonb not null/);
    expect(code).not.toMatch(/\bdefault\b/);
  });

  it('needs table ownership only: no security definer, no grant or revoke, no role, no superuser-only statement, no extra SET', () => {
    expect(code).not.toContain('security definer');
    expect(code).not.toMatch(/\b(grant|revoke)\b/);
    expect(code).not.toMatch(/\b(create|alter|drop) role\b|\bset role\b|\bset session authorization\b/);
    expect(code).not.toMatch(/\balter system\b|\bcreate extension\b|\bevent trigger\b|\bowner to\b|\bsuperuser\b/);
    expect(code).not.toMatch(/session_replication_role|disable trigger|\bcopy\b|pg_read_file|lo_import|\bload\b/);
    expect(code).not.toMatch(/\balter (database|schema|default privileges)\b|\bcreate policy\b|\bdisable row level security\b/);
    expect([...code.matchAll(/\bset (local )?[a-z_.]+ (=|to)/g)].map((m) => m[0])).toEqual(['set local lock_timeout =']);
    // touches only the two tables of the design
    expect([...code.matchAll(/alter table screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]).every((t) => ['r1_integrity_utterances', 'r1_integrity_health'].includes(t!))).toBe(true);
    expect(code).not.toMatch(/transcript_turns\b|screening_v2\.phone_/);
    expect(code).not.toMatch(/drop (table|column|function|index|policy|view)/);
  });

  it('re-runs safely: every statement is if-exists / if-not-exists or a guarded do block', () => {
    const statements = code.split(/;(?![^$]*\$\$)/).map((s) => s.trim()).filter((s) => s.length > 0);
    for (const statement of statements) {
      if (statement.startsWith('alter table') && statement.includes('add constraint chk_r1_integrity_utterances_kind')) continue; // preceded by its drop if exists
      if (statement.startsWith('set local') || statement.startsWith('notify') || statement.startsWith('comment on')) continue;
      expect(statement, statement.slice(0, 80)).toMatch(/if exists|if not exists|^do \$\$/);
    }
  });
});

// ── P6: the relabel ─────────────────────────────────────────────────────────────────────────────

const START = Date.parse('2026-12-18T10:00:00.000Z');
const SPEECH_GATED = ['speech_without_lip_movement', 'head_turned_while_speaking', 'eyes_away_while_speaking'];
const OTHER_VIDEO = ['face_absent', 'faces_multiple', 'still_face_in_view', 'face_mismatch', 'identity_after_rejoin'];
const AUDIO_RULES = ['voice_mismatch', 'other_participant_speech'];

function flagsOf(rules: readonly string[], status: 'none' | 'pending' = 'pending'): R1IntegrityReconcileFlag[] {
  return rules.map((ruleId, i) => ({
    id: `f-${ruleId}`, flag8: `${i}`.padStart(8, 'a'), origin: 'live' as const, detectionId: `d${i}`, ruleId: ruleId as never,
    startedAt: new Date(START + 60_000 + i * 1000).toISOString(), endedAt: new Date(START + 70_000 + i * 1000).toISOString(),
    postCallDetectionId: null, postCallStatus: status,
  }));
}

function jobsWith(flags: R1IntegrityReconcileFlag[]) {
  const set: Record<string, string> = {};
  const jobs = {
    sessionFlags: async () => flags,
    setPostCallStatus: async (id: string, from: readonly string[], to: string) => {
      const flag = flags.find((f) => f.id === id)!;
      if (!from.includes(flag.postCallStatus)) return false;
      set[flag.ruleId] = to;
      return true;
    },
  } as unknown as R1IntegrityJobsStore;
  return { jobs, set };
}
const done = (audioS: number, videoS = 1500) => ({ done: true as const, videoS, audioS, videoStartMs: START, audioStartMs: START });

describe('7b. the real-SQL proof of 0224 (I14 of r1_integrity_assert.sql, run by the Supabase CI job)', () => {
  const sql = read('app/supabase/tests/r1_integrity_assert.sql');
  const i14 = sql.slice(sql.indexOf('-- I14. 0224 identity speaks'));

  it('has an I14 section after I13, inside the one rolled-back transaction', () => {
    expect(sql).toContain('-- I14. 0224 identity speaks');
    expect(sql.indexOf('-- I14. 0224')).toBeGreaterThan(sql.indexOf('-- I13. 0221'));
    expect(sql.trimEnd().endsWith('rollback;')).toBe(true);
    expect(sql.indexOf('-- I14. 0224')).toBeLessThan(sql.lastIndexOf('rollback;'));
  });

  it('asserts what the coordinator asked: the three kinds stored, a bogus kind refused, 4096 accepted / 4097 refused, non-objects refused, null accepted', () => {
    for (const label of [
      'I14 an identity_first row is stored', 'I14 an identity_repeat row is stored', 'I14 an identity_ack row is stored',
      'I14 an unknown kind is refused by the kind CHECK',
      'I14 the fixtures are exactly 4096 and 4097 bytes as identity_stats::text',
      'I14 an object of exactly 4096 bytes is accepted on insert', 'I14 an object of 4097 bytes is refused on insert',
      'I14 an object of 4097 bytes is refused on update', 'I14 identity_stats that is not an object is refused: ',
      'I14 a row without identity_stats is accepted (null)', 'I14 an empty object and a SQL null are accepted on update',
    ]) expect(i14, label).toContain(`'${label}`);
    expect(i14).toContain("repeat('x', 4085)");
    expect(i14).toContain("repeat('x', 4086)");
    expect(i14).toContain("array['[1, 2]', '\"voice\"', '42', 'true', 'null']");
  });
});

describe('10. the after-call relabel (A0 rule P6, test 10)', () => {
  it('audio 0 with the video covering the window: the three speech-gated rules are not_covered; the other video rules unchanged', async () => {
    const { jobs, set } = jobsWith(flagsOf([...SPEECH_GATED, ...OTHER_VIDEO]));
    const counts = await finalizeR1PostCallCoverage(jobs, { sessionId: SESSION, withVideo: true }, done(0));
    for (const rule of SPEECH_GATED) expect(set[rule], rule).toBe('not_covered');
    for (const rule of OTHER_VIDEO) expect(set[rule], rule).toBe('not_confirmed');
    expect(counts).toEqual({ notConfirmed: OTHER_VIDEO.length, notCovered: SPEECH_GATED.length });
  });

  it('audio > 0: today\'s labels (every covered video rule not_confirmed)', async () => {
    const { jobs, set } = jobsWith(flagsOf([...SPEECH_GATED, ...OTHER_VIDEO]));
    await finalizeR1PostCallCoverage(jobs, { sessionId: SESSION, withVideo: true }, done(1500));
    for (const rule of [...SPEECH_GATED, ...OTHER_VIDEO]) expect(set[rule], rule).toBe('not_confirmed');
  });

  it('voice_mismatch with audio 0 is not_covered, as today; the audio rules with audio are not_confirmed', async () => {
    const zero = jobsWith(flagsOf(AUDIO_RULES));
    await finalizeR1PostCallCoverage(zero.jobs, { sessionId: SESSION, withVideo: true }, done(0));
    for (const rule of AUDIO_RULES) expect(zero.set[rule], rule).toBe('not_covered');
    const some = jobsWith(flagsOf(AUDIO_RULES));
    await finalizeR1PostCallCoverage(some.jobs, { sessionId: SESSION, withVideo: true }, done(1500));
    for (const rule of AUDIO_RULES) expect(some.set[rule], rule).toBe('not_confirmed');
  });

  it('a window past the video coverage stays not_covered with audio; a job without video leaves every video rule not_covered', async () => {
    const late = flagsOf(SPEECH_GATED).map((f) => ({ ...f, startedAt: new Date(START + 2_000_000).toISOString(), endedAt: new Date(START + 2_010_000).toISOString() }));
    const a = jobsWith(late);
    await finalizeR1PostCallCoverage(a.jobs, { sessionId: SESSION, withVideo: true }, done(1500));
    for (const rule of SPEECH_GATED) expect(a.set[rule]).toBe('not_covered');
    const b = jobsWith(flagsOf([...SPEECH_GATED, ...OTHER_VIDEO]));
    await finalizeR1PostCallCoverage(b.jobs, { sessionId: SESSION, withVideo: false }, done(1500));
    for (const rule of [...SPEECH_GATED, ...OTHER_VIDEO]) expect(b.set[rule]).toBe('not_covered');
  });

  it('a non-number audio length counts as no audio; a failed pass is not_covered for every rule, as today', async () => {
    const a = jobsWith(flagsOf([...SPEECH_GATED, 'face_absent']));
    await finalizeR1PostCallCoverage(a.jobs, { sessionId: SESSION, withVideo: true }, done(Number.NaN));
    for (const rule of SPEECH_GATED) expect(a.set[rule]).toBe('not_covered');
    expect(a.set.face_absent).toBe('not_confirmed');
    const b = jobsWith(flagsOf([...SPEECH_GATED, ...OTHER_VIDEO, ...AUDIO_RULES]));
    await finalizeR1PostCallCoverage(b.jobs, { sessionId: SESSION, withVideo: true }, { done: false });
    expect(new Set(Object.values(b.set))).toEqual(new Set(['not_covered']));
  });

  it('both reconciled states move (none and pending); post-call flags and settled flags are never touched', async () => {
    const flags = [...flagsOf(['speech_without_lip_movement'], 'none'), ...flagsOf(['eyes_away_while_speaking'], 'pending')];
    flags.push({ ...flagsOf(['head_turned_while_speaking'])[0]!, origin: 'post_call' });
    flags.push({ ...flagsOf(['face_absent'])[0]!, postCallStatus: 'confirmed' });
    const { jobs, set } = jobsWith(flags);
    await finalizeR1PostCallCoverage(jobs, { sessionId: SESSION, withVideo: true }, done(0));
    expect(set).toEqual({ speech_without_lip_movement: 'not_covered', eyes_away_while_speaking: 'not_covered' });
  });
});

// ── P7 (and P6 end to end): the lane ────────────────────────────────────────────────────────────

const metas = (w: { logs: Array<{ level: string; meta: Record<string, unknown> }> }, category: string) =>
  w.logs.filter((l) => l.meta.error_category === category);

describe('11. postcall_audio_missing (A0 rule P7, test 11) and the relabel through the lane', () => {
  function speechFlags(w: ReturnType<typeof createCandidateLaneWorld>): void {
    w.flags.push(
      { id: 'f-1', flag8: 'aaaaaaaa', origin: 'live', detectionId: 'd1', ruleId: 'speech_without_lip_movement', startedAt: new Date(T0 + 60_000).toISOString(),
        endedAt: new Date(T0 + 70_000).toISOString(), postCallDetectionId: null, postCallStatus: 'none' },
      { id: 'f-2', flag8: 'bbbbbbbb', origin: 'live', detectionId: 'd2', ruleId: 'face_absent', startedAt: new Date(T0 + 80_000).toISOString(),
        endedAt: new Date(T0 + 90_000).toISOString(), postCallDetectionId: null, postCallStatus: 'none' },
    );
  }

  it('a job started with video and no worker audio logs one closed warn (no id, time, key or URL); the speech-gated flag ends not_covered', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    w.recording.value = { ...w.recording.value!, status: 'failed', audioKey: null };
    speechFlags(w);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.watcher.postcallBodies[0]!.audio_url).toBeNull();
    const lines = metas(w, 'postcall_audio_missing');
    expect(lines).toHaveLength(1);
    expect(w.logs.find((l) => l.meta.error_category === 'postcall_audio_missing')!.level).toBe('warn');
    for (const line of lines) {
      for (const [key, value] of Object.entries(line.meta)) {
        expect(['error_category', 'error_type']).toContain(key);
        expect(String(value)).toMatch(/^[a-z_]+$/);
      }
    }
    const text = JSON.stringify(lines);
    for (const secret of [SESSION, AUDIO_KEY, WATCH_SECRET, 'http', 'X-Amz', '2026-']) expect(text).not.toContain(secret);
    // polling the running job never logs it again; the pass ends with no audio
    w.watcher.postcallResult.coverage.audioS = 0;
    w.watcher.postcallScript.push('running');
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.postcallScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('already_ready');
    expect(metas(w, 'postcall_audio_missing')).toHaveLength(1);
    expect(w.flags.map((f) => [f.ruleId, f.postCallStatus])).toEqual([['speech_without_lip_movement', 'not_covered'], ['face_absent', 'not_confirmed']]);
  });

  it('once per job: each retried job of the same attempt with no audio logs it once', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    w.recording.value = { ...w.recording.value!, status: 'failed', audioKey: null };
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.postcallScript.push('failed');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_retry');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.jobs).toHaveLength(2);
    expect(metas(w, 'postcall_audio_missing')).toHaveLength(2);
  });

  it('with the worker audio, or with no video at all, it is never logged', async () => {
    const withAudio = createCandidateLaneWorld({ integrity: 'on' });
    expect((await runR1MeetVideoFetch(withAudio.deps, SESSION)).code).toBe('postcall_running');
    expect(withAudio.watcher.postcallBodies[0]!.audio_url).not.toBeNull();
    expect(metas(withAudio, 'postcall_audio_missing')).toEqual([]);
    const speaker = createCandidateLaneWorld({ integrity: 'on', videoSource: 'speaker' });
    expect((await runR1MeetVideoFetch(speaker.deps, SESSION)).code).toBe('postcall_running');
    expect(speaker.jobs[0]!.withVideo).toBe(false);
    expect(metas(speaker, 'postcall_audio_missing')).toEqual([]);
  });
});
