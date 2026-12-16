/**
 * M042 part B slice S3b: static pins on migration 0211 (who sends the invitation mail) and its SQL harness.
 *
 * Every vitest suite mocks Supabase; the SQL executes only in CI (scripts/test-ashby-partner.sh runs
 * app/supabase/tests/ashby_partner_s3b_assert.sql). These pins keep the file to what it claims:
 *
 *   - two additive columns (partner_connections.invite_mail_by, partner_assessments.invite_mail_by),
 *     NOT NULL default 'hiku', each with its value check and its home-only check; nothing else is
 *     altered, no trigger, table, view or policy (R4, R7);
 *   - partner_start_r1_invitation and partner_assessment_view as 0166 VERBATIM except marked hunks
 *     (`-- ▼ 0211 <tag>` ... `-- ▲ 0211 <tag>`): stripping them and putting back the 0166 lines the
 *     replacing hunks stand for must give 0166's body byte for byte (LF-normalised), so a silent edit
 *     anywhere else in a lifted body (a reordered guard, a dropped refusal, a changed cap) fails here;
 *   - what the hunks say ('ashby' only on a home row, 'hiku' without HMACs answers mail_unavailable,
 *     no outbox row or mail job and no suppression check in 'ashby', the mode stored and answered);
 *   - the 0165-0167 posture, the store's RPC arguments, the harness order.
 *
 * WHAT THIS FILE CANNOT DO is prove behaviour: the SQL assert file does, in CI (and in PGlite locally).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const MIG_DIR = 'app/supabase/migrations';
const FILE = '0211_hiku_invite_mail_by.sql';
const sql = read(`${MIG_DIR}/${FILE}`);
const M0166 = read(`${MIG_DIR}/0166_hiku_partner_invitations.sql`);
/** SQL with `--` comments removed, so a pin never matches prose (no literal here contains `--`). */
const code = sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');

const START_SIG = 'uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz';
const VIEW_SIG = 'uuid, uuid';

/** One `create or replace function screening_v2.<name>(` from its header to its own `\n$$;\n`. */
function declaration(text: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = text.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (text.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = text.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return text.slice(start, end + '\n$$;\n'.length);
}

const HUNK_RE = /^[ \t]*-- ▼ 0211 ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0211 ([^\n]+)\n/gm;

/**
 * The 0166 text each REPLACING hunk stands for. A tag not listed is a pure insertion (stands for
 * nothing). Kept here, beside the pin, so a reviewer sees every changed 0166 line in one place.
 */
const REPLACED: Readonly<Record<string, string>> = {
  'empty hmacs': '     or p_suppression_hmacs is null or cardinality(p_suppression_hmacs) not between 1 and 2\n',
  'replay mode': "        return jsonb_build_object('status', 'replay', 'assessment_id', v_live.id);\n",
  suppression: '  if exists (select 1 from screening_v2.partner_mail_suppressions s\n',
  'store mode': '      invite_id, invite_generation, invite_expires_at, invite_email, created_at, updated_at)\n',
  'store mode value': '      p_now, p_now);\n',
  'answer mode': "    'outbox_id', v_outbox,\n",
  'view assessment mode': "      'created_at', v_a.created_at, 'updated_at', v_a.updated_at),\n",
  'view connection mode': "      'updates_paused', v_conn.updates_paused),\n",
};

/** Remove every marked 0211 hunk, putting back what a replacing hunk stands for. */
function restore(body: string): { residue: string; tags: string[]; hunks: Record<string, string> } {
  const tags: string[] = [];
  const hunks: Record<string, string> = {};
  const residue = body.replace(HUNK_RE, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    hunks[open] = inner;
    return REPLACED[open] ?? '';
  });
  if (/▼ 0211|▲ 0211/.test(residue)) throw new Error('unbalanced 0211 hunk marker');
  return { residue, tags, hunks };
}

const START = restore(declaration(sql, 'partner_start_r1_invitation'));
const VIEW = restore(declaration(sql, 'partner_assessment_view'));

describe('0211 placement', () => {
  it('owns its number alone and comes after 0210 (S6), the migration it builds on', () => {
    const files = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0211_'))).toEqual([FILE]);
    expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('0210_hiku_ashby_updates.sql'));
    expect(files.indexOf('0210_hiku_ashby_updates.sql')).toBeGreaterThan(-1);
  });
});

describe('0211 is partner-only (R4, R7)', () => {
  it('no trigger, table, view, policy, type or index; no drop but the constraint swaps; no DML', () => {
    expect(code).not.toMatch(/\btrigger\b/i);
    expect(code).not.toMatch(/create (table|view|materialized view|policy|type|schema|unique index|index)/);
    expect([...code.matchAll(/\bdrop\b[^;]*/g)].map((m) => m[0])).toEqual([
      'drop constraint if exists chk_partner_connections_invite_mail_home',
      'drop constraint if exists chk_partner_assessments_invite_mail_home',
    ]);
    const topLevel = code.replace(/\$\$[\s\S]*?\$\$/g, '$$$$');
    expect(topLevel).not.toMatch(/^\s*(insert|update|delete|truncate)\b/im);
  });

  it('alters only partner_connections and partner_assessments, adding only invite_mail_by', () => {
    expect([...code.matchAll(/alter table screening_v2\.(\w+)/g)].map((m) => m[1])).toEqual([
      'partner_connections', 'partner_connections', 'partner_connections', 'partner_connections',
      'partner_assessments', 'partner_assessments', 'partner_assessments', 'partner_assessments',
    ]);
    expect([...code.matchAll(/add column if not exists (\w+)/g)].map((m) => m[1])).toEqual(['invite_mail_by', 'invite_mail_by']);
  });

  it('both columns: text NOT NULL default hiku, only hiku or ashby; ashby only on a home row', () => {
    const flat = code.replace(/\s+/g, ' ');
    expect(flat).toContain("alter table screening_v2.partner_connections add column if not exists invite_mail_by text not null default 'hiku' "
      + "constraint chk_partner_connections_invite_mail_by check (invite_mail_by in ('hiku', 'ashby'));");
    expect(flat).toContain('alter table screening_v2.partner_connections add constraint chk_partner_connections_invite_mail_home check ( '
      + "invite_mail_by <> 'ashby' or is_home) not valid;");
    expect(flat).toContain('alter table screening_v2.partner_connections validate constraint chk_partner_connections_invite_mail_home;');
    expect(flat).toContain("alter table screening_v2.partner_assessments add column if not exists invite_mail_by text not null default 'hiku' "
      + "constraint chk_partner_assessments_invite_mail_by check (invite_mail_by in ('hiku', 'ashby'));");
    expect(flat).toContain('alter table screening_v2.partner_assessments add constraint chk_partner_assessments_invite_mail_home check ( '
      + "invite_mail_by <> 'ashby' or (origin = 'home_link' and channel = 'book')) not valid;");
    expect(flat).toContain('alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_invite_mail_home;');
  });

  it('declares exactly the two lifted partner functions, once each', () => {
    expect([...code.matchAll(/create or replace function screening_v2\.(\w+)/g)].map((m) => m[1]))
      .toEqual(['partner_start_r1_invitation', 'partner_assessment_view']);
  });
});

describe('0211 lifts 0166 verbatim apart from marked hunks', () => {
  it('partner_start_r1_invitation: the residue with the replaced lines put back IS 0166\'s body', () => {
    expect(START.residue).toBe(declaration(M0166, 'partner_start_r1_invitation'));
  });

  it('partner_assessment_view: the residue with the replaced lines put back IS 0166\'s body', () => {
    expect(VIEW.residue).toBe(declaration(M0166, 'partner_assessment_view'));
  });

  it('carries exactly these hunks, in this order', () => {
    expect(START.tags).toEqual([
      'mode declare', 'empty hmacs', 'mode', 'replay mode', 'suppression', 'store mode', 'store mode value',
      'hiku mail only', 'hiku mail only end', 'answer mode',
    ]);
    expect(VIEW.tags).toEqual(['view assessment mode', 'view connection mode']);
  });

  it('the hunks: an empty array is well formed; the mode from the LOCKED row, home only; hiku without HMACs writes nothing', () => {
    const h = START.hunks;
    expect(h['mode declare']).toBe('  v_mail_by    text;\n');
    expect(h['empty hmacs']).toBe('     or p_suppression_hmacs is null or cardinality(p_suppression_hmacs) not between 0 and 2\n');
    const mode = h.mode!.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(mode).toBe([
      "  v_mail_by := case when v_conn.invite_mail_by = 'ashby' and v_conn.is_home then 'ashby' else 'hiku' end;",
      "  if v_mail_by = 'hiku' and cardinality(p_suppression_hmacs) = 0 then",
      "    return jsonb_build_object('status', 'mail_unavailable');",
      '  end if;',
      '',
    ].join('\n'));
    // The mode is read right after the connection row is locked, before any guard can write.
    const body = declaration(sql, 'partner_start_r1_invitation');
    const lock = body.indexOf('from screening_v2.partner_connections where id = p_connection_id for update;');
    expect(lock).toBeGreaterThan(-1);
    expect(body.indexOf('-- ▼ 0211 mode\n')).toBeGreaterThan(lock);
    expect(body.indexOf('-- ▼ 0211 mode\n')).toBeLessThan(body.indexOf('  -- 1\n'));
  });

  it('the hunks: replay answers the stored mode; suppression only in hiku; the mode stored; mail only in hiku; the answer', () => {
    const h = START.hunks;
    expect(h['replay mode']).toContain("'invite_mail_by', v_live.invite_mail_by);");
    expect(h.suppression).toBe("  if v_mail_by = 'hiku' and exists (select 1 from screening_v2.partner_mail_suppressions s\n");
    expect(h['store mode']).toContain('invite_email, invite_mail_by, created_at');
    expect(h['store mode value']).toBe('      v_mail_by, p_now, p_now);\n');
    expect(h['hiku mail only']).toContain("    if v_mail_by = 'hiku' then\n");
    expect(h['hiku mail only end']).toBe('    end if;\n');
    expect(h['answer mode']).toBe("    'outbox_id', case when v_mail_by = 'hiku' then v_outbox end,\n    'invite_mail_by', v_mail_by,\n");
    // Both writes of the mail sit between the two hiku-only hunks.
    const body = declaration(sql, 'partner_start_r1_invitation');
    const open = body.indexOf('-- ▲ 0211 hiku mail only\n');
    const close = body.indexOf('-- ▼ 0211 hiku mail only end\n');
    const outbox = body.indexOf('insert into screening_v2.partner_mail_outbox');
    const job = body.indexOf("values ('ashby-partner-mail'");
    expect(open).toBeLessThan(outbox);
    expect(outbox).toBeLessThan(job);
    expect(job).toBeLessThan(close);
    expect(body.match(/insert into screening_v2\.partner_mail_outbox/g)).toHaveLength(1);
    expect(body.match(/insert into screening_v2\.job_queue/g)).toHaveLength(1);
  });

  it('the view hunks add the mode to the assessment and the connection objects only', () => {
    expect(VIEW.hunks['view assessment mode']).toContain("'invite_mail_by', v_a.invite_mail_by),");
    expect(VIEW.hunks['view connection mode']).toContain("'invite_mail_by', v_conn.invite_mail_by),");
  });

  it('no 0211 body returns an address or a name', () => {
    for (const body of [declaration(code, 'partner_start_r1_invitation'), declaration(code, 'partner_assessment_view')]) {
      const answers = [...body.matchAll(/jsonb_build_object\(([^;]*)/g)].map((m) => m[1]).join('\n');
      expect(answers).not.toMatch(/'invite_email'|'email'|'name'|candidate_name|candidate_email/);
    }
  });
});

describe('0211 posture', () => {
  it('SECURITY DEFINER, search_path pinned, executable by service_role only', () => {
    for (const [name, args] of [['partner_start_r1_invitation', START_SIG], ['partner_assessment_view', VIEW_SIG]] as const) {
      const b = declaration(sql, name);
      expect(b, name).toMatch(/\) returns jsonb\nlanguage plpgsql (stable )?security definer set search_path = pg_catalog, screening_v2 as \$\$/);
      expect(code).toContain(`revoke all on function screening_v2.${name}(${args})\n  from public, anon, authenticated;`);
      expect(code).toContain(`grant execute on function screening_v2.${name}(${args})\n  to service_role;`);
    }
    expect(code).not.toMatch(/grant [^;]* to [^;]*\b(anon|authenticated|public)\b/);
  });
});

describe('the store', () => {
  const store = read('app/api/src/integrations/ashby-partner/store.ts');
  it('passes exactly the parameters of partner_start_r1_invitation', () => {
    const at = store.indexOf("'partner_start_r1_invitation'");
    expect(at).toBeGreaterThan(-1);
    const call = store.slice(at, store.indexOf('}', at));
    const head = declaration(sql, 'partner_start_r1_invitation');
    const params = [...head.slice(0, head.indexOf(') returns')).matchAll(/\b(p_\w+)\s+[a-z]+/g)].map((m) => m[1]).sort();
    expect([...call.matchAll(/\b(p_\w+):/g)].map((m) => m[1]).sort()).toEqual(params);
  });

  it('reads the mode with the connection in the key lookup', () => {
    expect(store).toContain('connection:partner_connections(id,status,products,invite_mail_by)');
  });
});

describe('the SQL harness runs in CI', () => {
  it('test-ashby-partner.sh runs the S3b assertions after S6 and before the race', () => {
    const script = read('scripts/test-ashby-partner.sh');
    const s6 = script.indexOf('< "$TESTS/ashby_partner_s6_assert.sql"');
    const s3b = script.indexOf('< "$TESTS/ashby_partner_s3b_assert.sql"');
    const race = script.indexOf('< "$TESTS/ashby_partner_race_setup.sql"');
    expect(s6).toBeGreaterThan(-1);
    expect(s3b).toBeGreaterThan(s6);
    expect(race).toBeGreaterThan(s3b);
  });

  it('the assert file covers every section and is rolled back', () => {
    const assert = read('app/supabase/tests/ashby_partner_s3b_assert.sql');
    for (const label of ["'S ", "'P ", "'C ", "'A ", "'R ", "'H ", "'Q ", "'M ", "'V ", "'Z "]) expect(assert, label).toContain(label);
    expect(assert.trimStart().startsWith('-- M042 part B slice S3b')).toBe(true);
    expect(assert).toMatch(/\nbegin;\n/);
    expect(assert.trimEnd().endsWith('rollback;')).toBe(true);
    expect(assert).not.toMatch(/\bcommit;/);
  });
});
