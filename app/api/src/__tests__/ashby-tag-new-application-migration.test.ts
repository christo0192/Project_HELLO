/**
 * 0212 (one person on a new job: the Christy tag and the duplicate hold): structural pins.
 *
 * ensure_ashby_phone_engagement is the 0208 body BYTE FOR BYTE plus exactly two blocks marked
 * `0212 same job`; ashby_candidate_tag_verdict is the 0168 body BYTE FOR BYTE plus exactly three
 * blocks marked `0212 new application`; every other function is new, service-role only, security
 * definer with a pinned search_path; nothing else is created; the drift script covers the two
 * re-declared bodies and the three new entry points. The behaviour is proven on real Postgres by
 * app/supabase/tests/ashby_tag_new_application_assert.sql.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { functionBody, withoutInboundBlocks } from './support/phone-migration.js';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const M0168 = read('../../../supabase/migrations/0168_phone_interest_check.sql');
const M0208 = read('../../../supabase/migrations/0208_phone_routing_lanes.sql');
const M0212 = read('../../../supabase/migrations/0212_ashby_tag_new_application.sql');
const DRIFT = read('../../../../scripts/verify-prod-function-drift.sh');
const CODE = M0212.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

function fn(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  const end = sql.indexOf('$$;', start);
  if (start === -1 || end === -1) throw new Error(`${name} missing`);
  return sql.slice(start, end + 3);
}

const TAG_HUNK = /[ ]*-- ▼ 0212 new application[\s\S]*?-- ▲ 0212 new application\n\n?/g;
const JOB_HUNK = /[ ]*-- ▼ 0212 same job[\s\S]*?-- ▲ 0212 same job\n/g;

describe('0212 ensure_ashby_phone_engagement: the duplicate hold needs the SAME Ashby job', () => {
  const lifted = fn(M0212, 'ensure_ashby_phone_engagement');

  it('is the 0208 body plus exactly two marked blocks', () => {
    expect(lifted.match(/-- ▼ 0212 same job/g)).toHaveLength(2);
    expect(lifted.replace(JOB_HUNK, '')).toBe(fn(M0208, 'ensure_ashby_phone_engagement'));
  });

  it('each block adds only the same-job test on the blocking engagement\'s application, inside the hold', () => {
    const blocks = lifted.match(/-- ▼ 0212 same job[\s\S]*?-- ▲ 0212 same job/g)!;
    for (const b of blocks) {
      const code = b.split('\n').filter((l) => !l.trim().startsWith('--')).map((l) => l.trim()).filter(Boolean);
      expect(code).toEqual(['and screening_v2.ashby_links_same_job(o.application_link_id, v_link.id)']);
    }
    // Inside the 0114 hold, one per branch (the 0114 text, the 0208 role family).
    const hold = lifted.slice(lifted.indexOf('-- ▼ 0114 C8-b duplicate hold'), lifted.indexOf('-- ▲ 0114 C8-b duplicate hold'));
    expect(hold.match(/-- ▼ 0212 same job/g)).toHaveLength(2);
    expect(hold.indexOf('-- ▼ 0208 role family else')).toBeGreaterThan(hold.indexOf('-- ▼ 0212 same job'));
    expect(hold.lastIndexOf('-- ▼ 0212 same job')).toBeGreaterThan(hold.indexOf('-- ▼ 0208 role family else'));
  });

  it('is the body the support extractors resolve, with the 0130 grants', () => {
    // 0256 (a candidate calls in) re-declares it from here plus two marked blocks.
    expect(withoutInboundBlocks(functionBody('ensure_ashby_phone_engagement'))).toBe(lifted.slice(0, lifted.lastIndexOf('\n$$;')));
    expect(M0212).toContain('revoke all on function screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz)\n  from public, anon, authenticated;');
    expect(M0212).toContain('grant execute on function screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz)\n  to service_role;');
  });

  it('admit, the line guards, the release and the dial limit are not re-declared', () => {
    expect(CODE).not.toContain('function screening_v2.admit_phone_attempt(');
    expect(CODE).not.toContain('function screening_v2.release_phone_identity_hold(');
    expect(CODE).not.toContain('function screening_v2.phone_engagement_reached_dials(');
  });

  it('same job: the Ashby job id or the mapping, null-safe', () => {
    const same = fn(M0212, 'ashby_links_same_job');
    expect(same).toContain('a.external_job_id is not null and a.external_job_id = b.external_job_id');
    expect(same).toContain('a.job_mapping_id is not null and a.job_mapping_id = b.job_mapping_id');
  });
});

describe('0212 ashby_candidate_tag_verdict', () => {
  const lifted = fn(M0212, 'ashby_candidate_tag_verdict');

  it('is the 0168 body plus exactly three marked blocks', () => {
    expect(lifted.match(/-- ▼ 0212 new application/g)).toHaveLength(3);
    expect(lifted.replace(TAG_HUNK, '')).toBe(fn(M0168, 'ashby_candidate_tag_verdict'));
  });

  it('each block answers superseded_by_new_application with today\'s status alongside', () => {
    const blocks = lifted.match(/-- ▼ 0212 new application[\s\S]*?-- ▲ 0212 new application/g)!;
    expect(blocks[0]).toContain("'superseded_status', 'not_interested'");
    expect(blocks[0]).toContain('v_declined, null) then');
    expect(blocks[1]).toContain("'superseded_status', 'not_interested'");
    expect(blocks[2]).toContain("'superseded_status', 'ok'");
    expect(blocks[2]).toContain('v_assessment.created_at,\n       v_assessment.id) then');
    for (const key of ["'assessment_id'", "'recommendation'", "'evidence_grade'", "'assessment_created_at'"]) {
      expect(blocks[2]).toContain(key);
    }
    for (const b of blocks) {
      expect(b).toContain("'status', 'superseded_by_new_application'");
      expect(b).toContain('screening_v2.ashby_has_newer_application(');
    }
  });

  it('keeps its signature and grants', () => {
    expect(M0212).toContain('revoke all on function screening_v2.ashby_candidate_tag_verdict(uuid, text)\n  from public, anon, authenticated;');
    expect(M0212).toContain('grant execute on function screening_v2.ashby_candidate_tag_verdict(uuid, text)\n  to service_role;');
  });
});

describe('0212 which application supersedes', () => {
  it('a job new to the person at once; a job already applied to once admitted; terminal ones still count', () => {
    const newer = fn(M0212, 'ashby_has_newer_application');
    expect(newer).toContain('l.created_at > p_result_at');
    expect(newer).toContain('screening_v2.ashby_link_awaits_result(l.id)');
    expect(newer).toContain('and not screening_v2.ashby_links_same_job(l.id, v_result_link)');
    // The review's R5: no OTHER application of the person may share the job, not only the result's.
    expect(newer).toMatch(/and not exists \(\s+select 1\s+from screening_v2\.ashby_application_links o[\s\S]*?and o\.id <> l\.id[\s\S]*?and screening_v2\.ashby_links_same_job\(l\.id, o\.id\)\)\)/);
    expect(newer).toContain('or screening_v2.ashby_link_admitted_to_calling(l.id)');
    expect(newer).not.toContain('terminal_state');
    expect(newer).not.toContain('routing_block');
  });
  it('awaiting a result: a screening application, not public booking, not erased, no result of its own', () => {
    const awaits = fn(M0212, 'ashby_link_awaits_result');
    for (const t of ["m.mapping_kind = 'screening'", "l.intake_type <> 'r1_public_booking'",
      "l.terminal_reason is distinct from 'subject_erasure'", 'ashby_erased_application_links',
      'screening_v2.ashby_links_not_interested_at(array[l.id]) is null', 'screening_v2.assessments a']) {
      expect(awaits).toContain(t);
    }
    const admitted = fn(M0212, 'ashby_link_admitted_to_calling');
    // A routing-blocked link is never called, so it does not count as admitted (the review's SHOULD).
    expect(admitted).not.toContain('routing_block');
    expect(admitted).toContain("e.state <> 'pending_prereqs'");
    expect(admitted).toContain("(e.state <> 'cancelled' or e.last_attempt_at is not null)");
  });
});

describe('0212 the enqueue and the two lists', () => {
  const enqueue = fn(M0212, 'enqueue_ashby_new_application_tag');
  it('one key per link, through enqueue_ashby_operation, only when superseded', () => {
    expect(enqueue).toContain("'ashby:recommendation_tag:' || v_link.id::text || ':new_application'");
    expect(enqueue).toContain("v_verdict->>'status' is distinct from 'superseded_by_new_application'");
    expect(enqueue).toContain("v_link.id, 'recommendation_tag', v_key, null, null, p_actor_id");
    for (const code of ['blocked_terminal', 'not_screening', 'mapping_inactive', 'person_unknown', 'not_superseded', 'would_enqueue']) {
      expect(enqueue).toContain(`'${code}'`);
    }
    expect(enqueue).toMatch(/v_mapping\.status = 'enabled'\s+or \(coalesce\(p_include_paused, false\)\s+and v_mapping\.status = 'paused'\s+and v_mapping\.archived_at is null\)/);
  });
  it('the tag list uses the same rule and key, and writes nothing', () => {
    const list = fn(M0212, 'ashby_new_application_tag_backfill_rows');
    expect(list).toContain('screening_v2.ashby_link_awaits_result(l.id)');
    expect(list).toContain('screening_v2.ashby_candidate_tag_verdict(c.link_id, c.person)');
    expect(list).toContain("':new_application'");
    expect(list).not.toMatch(/\b(insert|update|delete)\b/i);
  });
  it('the hold list: every current hold, never a same-job one releasable, and it writes nothing', () => {
    const list = fn(M0212, 'ashby_cross_job_hold_release_rows');
    expect(list).toContain("e.state = 'pending_prereqs'");
    expect(list).toContain("e.state_reason = 'duplicate_application'");
    expect(list).toContain('phone_identity_hold_releases');
    // The same-job guard is the FIRST reason, so nothing else can make a same-job hold releasable.
    const order = ['same_job_duplicate', 'application_closed', 'job_not_live', 'not_active_in_hello_christy']
      .map((r) => list.indexOf(`'${r}'`));
    expect(order.every((p) => p > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(list).toContain("p.status is distinct from 'Active'");
    expect(list).toContain('p.current_stage_id is distinct from m.ai_screening_stage_id');
    expect(list).not.toMatch(/\b(insert|update|delete)\b/i);
    const guard = fn(M0212, 'phone_hold_same_job_blocker');
    expect(guard).toContain('array[m.role_id, m.cold_role_id, m.warm_role_id, v.role_id]');
    expect(guard).toContain('screening_v2.ashby_links_same_job(o.application_link_id, l.id)');
    expect(guard).toContain('where e.id = p_engagement_id), true)');
  });
});

describe('0212 posture', () => {
  const SIGS = [
    'ashby_links_same_job(uuid, uuid)',
    'ashby_link_awaits_result(uuid)',
    'ashby_link_admitted_to_calling(uuid)',
    'ashby_result_link(uuid[], uuid)',
    'ashby_has_newer_application(uuid[], uuid, uuid, text, timestamptz, uuid)',
    'phone_hold_same_job_blocker(uuid)',
    'ensure_ashby_phone_engagement(uuid, timestamptz)',
    'ashby_candidate_tag_verdict(uuid, text)',
    'enqueue_ashby_new_application_tag(uuid, uuid, boolean, boolean, timestamptz)',
    'ashby_new_application_tag_backfill_rows(boolean, integer)',
    'ashby_cross_job_hold_release_rows(integer)',
  ];
  it.each(SIGS)('%s: security definer, pinned search_path, service_role only', (sig) => {
    const body = fn(M0212, sig.slice(0, sig.indexOf('(')));
    expect(body).toContain('security definer');
    expect(body).toContain('set search_path = pg_catalog, screening_v2');
    expect(M0212).toContain(`revoke all on function screening_v2.${sig}\n  from public, anon, authenticated;`);
    expect(M0212).toContain(`grant execute on function screening_v2.${sig}\n  to service_role;`);
  });
  it('creates no table, index, trigger or policy and grants nothing to browser roles', () => {
    expect(CODE).not.toMatch(/create (unique )?index|create (or replace )?trigger|create table|create policy|alter table|drop /i);
    expect(CODE).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/);
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]))
      .toEqual(SIGS.map((s) => s.slice(0, s.indexOf('('))));
  });
  it('sets a lock timeout and reloads the schema cache', () => {
    expect(M0212).toContain("set local lock_timeout = '10s';");
    expect(M0212.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});

describe('verify-prod-function-drift.sh covers 0212', () => {
  const CHECKS = [
    ['screening_v2.ashby_candidate_tag_verdict(uuid,text)', 'superseded_by_new_application', 'ashby_candidate_tag_verdict'],
    ['screening_v2.enqueue_ashby_new_application_tag(uuid,uuid,boolean,boolean,timestamptz)', ':new_application', 'enqueue_ashby_new_application_tag'],
    ['screening_v2.ashby_new_application_tag_backfill_rows(boolean,integer)', 'ashby_candidate_tag_verdict', 'ashby_new_application_tag_backfill_rows'],
    ['screening_v2.ensure_ashby_phone_engagement(uuid,timestamptz)', 'ashby_links_same_job', 'ensure_ashby_phone_engagement'],
    ['screening_v2.ashby_cross_job_hold_release_rows(integer)', 'phone_hold_same_job_blocker', 'ashby_cross_job_hold_release_rows'],
  ] as const;
  it.each(CHECKS)('%s is listed on %s, a token its 0212 body carries outside comments', (sig, token, name) => {
    expect(DRIFT).toContain(`  "${sig}|${token}"\n`);
    expect(fn(CODE, name)).toContain(token);
  });
  it('no earlier body carries the new tokens, so a prod without 0212 fails', () => {
    expect(fn(M0168, 'ashby_candidate_tag_verdict')).not.toContain('superseded_by_new_application');
    expect(fn(M0208, 'ensure_ashby_phone_engagement')).not.toContain('ashby_links_same_job');
  });
  it('the earlier lines stay', () => {
    expect(DRIFT).toContain('"screening_v2.ashby_candidate_tag_verdict(uuid,text)|no_assessment"');
    expect(DRIFT).toContain('"screening_v2.ensure_ashby_phone_engagement(uuid,timestamptz)|phone_route_sync_agent"');
    expect(DRIFT).toContain('"screening_v2.ensure_ashby_phone_engagement(uuid,timestamptz)|phone_parsing"');
  });
});
