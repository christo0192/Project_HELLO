/**
 * M042 part B slice S1: static pins on migration 0166 and its SQL harness.
 *
 * Every vitest suite mocks Supabase; the functions execute only in CI
 * (scripts/test-ashby-partner.sh runs app/supabase/tests/ashby_partner_b_assert.sql). These pins
 * keep the file inside the rulings (C:\tmp\m042\design-b-rulings.md) between runs: additive and
 * partner-only (R7: no object outside the partner tables is created, altered or replaced), no
 * trigger of any kind (R4), the house default grant revoked before each narrow grant, every
 * function SECURITY DEFINER with a pinned search_path and executable by service_role only, the
 * erasure keys (R1), the invitation address instead of an email HMAC (R2), the two queues (R3),
 * and the store's RPC arguments matching the functions' parameters.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const MIG_DIR = 'app/supabase/migrations';
const FILE = '0166_hiku_partner_invitations.sql';
const sql = read(`${MIG_DIR}/${FILE}`);
/** SQL with `--` comments removed, so a pin never matches prose. */
const code = sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');

const OLD_TABLES = ['partner_connections', 'partner_api_keys', 'partner_assessment_types', 'partner_assessments', 'partner_request_log'];
const NEW_TABLES = ['partner_mail_outbox', 'partner_mail_suppressions'];
const PARTNER_TABLES = [...OLD_TABLES, ...NEW_TABLES];

/** Every function of 0166 and its exact argument types (the signature its grants name). */
const FUNCTIONS: Record<string, string> = {
  partner_assessment_closed_code: 'uuid, timestamptz',
  partner_start_r1_invitation: 'uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz',
  partner_r1_bookable: 'uuid, text, timestamptz',
  partner_r1_invitation_match: 'uuid, integer, text, timestamptz',
  partner_r1_person_check: 'uuid, timestamptz',
  partner_mail_claim: 'uuid, timestamptz',
  partner_mail_settle: 'uuid, text, text, text, text, timestamptz',
  partner_mail_resend: 'uuid, uuid, boolean, timestamptz',
  partner_expire_invitations: 'timestamptz, integer',
  partner_reconcile_book_assessments: 'timestamptz, integer',
  partner_assessment_view: 'uuid, uuid',
};

function fnHead(name: string): string {
  const start = code.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return code.slice(start, code.indexOf(' as $$', start));
}

function fnBody(name: string): string {
  const start = code.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return code.slice(start, code.indexOf('\n$$;', start));
}

describe('0166 placement', () => {
  it('is the next migration after part A and unique', () => {
    const files = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0166_'))).toEqual([FILE]);
    expect(files.indexOf(FILE)).toBe(files.indexOf('0165_ashby_partner_foundation.sql') + 1);
  });
});

describe('0166 is additive and partner-only (R7)', () => {
  it('creates only the two mail tables and alters only partner tables', () => {
    const created = [...code.matchAll(/create table if not exists screening_v2\.(\w+)/g)].map((m) => m[1]);
    expect(created.sort()).toEqual([...NEW_TABLES].sort());
    const altered = [...code.matchAll(/alter table (?:if exists )?(?:only )?screening_v2\.(\w+)/g)].map((m) => m[1]!);
    expect(altered.length).toBeGreaterThan(0);
    for (const t of altered) expect(PARTNER_TABLES, t).toContain(t);
  });

  it('every index, comment and grant is on a partner table or a partner function', () => {
    for (const m of code.matchAll(/create (?:unique )?index if not exists \w+\s+on screening_v2\.(\w+)/g)) {
      expect(PARTNER_TABLES, m[0]).toContain(m[1]);
    }
    for (const m of code.matchAll(/comment on (table|column|function) screening_v2\.(\w+)/g)) {
      expect(m[2]!.startsWith('partner_'), m[0]).toBe(true);
    }
    for (const m of code.matchAll(/(?:grant|revoke) [a-z, ]+ on (?:function )?screening_v2\.(\w+)/g)) {
      expect(m[1]!.startsWith('partner_'), m[0]).toBe(true);
    }
  });

  it('declares exactly its own partner functions, and replaces nothing that exists', () => {
    const fns = [...code.matchAll(/create or replace function screening_v2\.(\w+)/g)].map((m) => m[1]).sort();
    expect(fns).toEqual(Object.keys(FUNCTIONS).sort());
    const earlier = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql') && f < FILE)
      .map((f) => read(`${MIG_DIR}/${f}`)).join('\n');
    for (const fn of Object.keys(FUNCTIONS)) {
      expect(earlier, `${fn} must be new`).not.toContain(`function screening_v2.${fn}(`);
    }
  });

  it('adds no trigger of any kind (R4), no policy, and drops nothing but its own constraint swaps', () => {
    expect(code).not.toMatch(/\btrigger\b/i);
    expect(code).not.toMatch(/create policy|alter policy/);
    expect(code).not.toMatch(/drop (table|function|policy|index|column|trigger|view|schema)/);
    const drops = [...code.matchAll(/alter table screening_v2\.(\w+) drop constraint if exists (\w+);/g)];
    expect(drops.map((m) => m[2]).sort()).toEqual([
      'chk_partner_assessments_book_invite',
      'chk_partner_assessments_home_no_invite',
      'chk_partner_assessments_r1_round',
      'chk_partner_connections_key_shape',
      'partner_assessments_candidate_id_fkey',
      'partner_assessments_interview_round_id_fkey',
    ]);
    // every dropped constraint is re-added in the same file, then validated
    for (const m of drops) {
      const add = code.search(new RegExp(`add constraint ${m[2]}\\s`));
      expect(add, m[2]).toBeGreaterThan(code.indexOf(m[0]));
      expect(code.indexOf(`validate constraint ${m[2]};`), m[2]).toBeGreaterThan(add);
    }
    expect(code.match(/drop constraint/g)).toHaveLength(drops.length);
  });

  it('writes no row outside the partner tables except job_queue jobs and new partner candidates', () => {
    const inserted = new Set([...code.matchAll(/insert into screening_v2\.(\w+)/g)].map((m) => m[1]));
    expect([...inserted].sort()).toEqual(['candidates', 'job_queue', 'partner_assessments', 'partner_mail_outbox']);
    const updated = new Set([...code.matchAll(/\bupdate screening_v2\.(\w+)/g)].map((m) => m[1]));
    expect([...updated].sort()).toEqual(['partner_assessments', 'partner_mail_outbox']);
    expect(code).not.toMatch(/delete from screening_v2\./);
  });

  it('keeps the browser start\'s grant (its revoke belongs to slice S3) and leaves the Meet functions alone', () => {
    expect(code).not.toMatch(/partner_start_r1_assessment/);
    expect(code).not.toMatch(/function screening_v2\.r1_/);
    expect(code).not.toMatch(/r1_meet_public_refusal|r1_meet_public_local_rows/);
  });

  it('puts no foreign key on r1_meet_bookings (a key would add triggers to that table, R4)', () => {
    expect(code).not.toMatch(/references screening_v2\.r1_meet_bookings/);
    expect(code).toMatch(/add column if not exists booking_id uuid,/);
  });
});

describe('0166 rulings', () => {
  it('R1: the partner row goes with its candidate and its round; the outbox with its assessment', () => {
    expect(code).toContain('add constraint partner_assessments_candidate_id_fkey\n  foreign key (candidate_id) references screening_v2.candidates(id) on delete cascade not valid;');
    expect(code).toContain('add constraint partner_assessments_interview_round_id_fkey\n  foreign key (interview_round_id) references screening_v2.interview_rounds(id) on delete cascade not valid;');
    expect(code).toMatch(/assessment_id\s+uuid not null references screening_v2\.partner_assessments\(id\) on delete cascade,/);
    // the names dropped are the default names of 0165's inline keys
    const partA = read(`${MIG_DIR}/0165_ashby_partner_foundation.sql`);
    expect(partA).toMatch(/candidate_id\s+uuid not null references screening_v2\.candidates\(id\) on delete restrict,/);
    expect(partA).toMatch(/interview_round_id\s+uuid references screening_v2\.interview_rounds\(id\) on delete restrict,/);
    expect(partA).not.toMatch(/constraint \w+ foreign key/);
  });

  it('R2: the invitation address is stored on the assessment; the only HMAC is the suppression\'s', () => {
    expect(code).toMatch(/add column if not exists invite_email text/);
    const hmacUses = [...code.matchAll(/\bemail_hmac\b/g)].length;
    const suppressions = code.slice(code.indexOf('create table if not exists screening_v2.partner_mail_suppressions'));
    expect(hmacUses).toBe([...suppressions.matchAll(/\bemail_hmac\b/g)].length);
    expect(fnHead('partner_start_r1_invitation')).toContain('p_invite_email');
    expect(fnHead('partner_start_r1_invitation')).toContain('p_suppression_hmacs        text[]');
    expect(fnHead('partner_start_r1_invitation')).not.toContain('p_email_hmac');
    expect(fnBody('partner_r1_invitation_match')).toContain('v_a.invite_email is distinct from p_invite_email');
  });

  it('R3: mail jobs on ashby-partner-mail, update jobs on ashby-partner-update, nothing on one shared queue', () => {
    const queues = [...code.matchAll(/insert into screening_v2\.job_queue \(name, payload, dedup_key, max_attempts\)\s+(?:values|select) \('([a-z-]+)'/g)]
      .map((m) => m[1]);
    expect(queues.length).toBe(code.match(/insert into screening_v2\.job_queue/g)!.length);
    expect(new Set(queues)).toEqual(new Set(['ashby-partner-mail', 'ashby-partner-update']));
    expect(code).not.toMatch(/'ashby-partner',/);
    expect(code.match(/'ashby-partner:mail:' \|\| v_outbox::text, 6\)/g)).toHaveLength(2);
    expect(code.match(/'ashby-partner:update:' \|\| [a-z_.0-9]+::text, 8\)/g)!.length).toBe(queues.filter((q) => q === 'ashby-partner-update').length);
  });

  it('R4: partner_r1_bookable reads a live booking directly, never booking_id', () => {
    const body = fnBody('partner_r1_bookable');
    expect(body).toContain('from screening_v2.r1_meet_bookings b');
    expect(body).not.toContain('booking_id');
  });

  it('R4: the reconcile pass is a round-robin: least recently reconciled first, every scanned row stamped', () => {
    expect(code).toMatch(/add column if not exists reconciled_at timestamptz,/);
    const body = fnBody('partner_reconcile_book_assessments');
    expect(body).toContain('order by a.reconciled_at asc nulls first, a.id\n     limit p_limit\n     for update skip locked');
    expect(body).not.toMatch(/order by a\.updated_at/);
    // the stamp comes first in the loop, before the no-booking `continue`, and never touches updated_at
    const stamp = body.indexOf('update screening_v2.partner_assessments set reconciled_at = p_now where id = v_a.id;');
    expect(stamp).toBeGreaterThan(body.indexOf('loop'));
    expect(stamp).toBeLessThan(body.indexOf('continue;'));
    expect(body.match(/updated_at = p_now/g)).toHaveLength(1);
    // the index serves that order for /book rows; the updated_at-only index is gone
    expect(code).toMatch(/create index if not exists idx_partner_assessments_book_reconcile\s+on screening_v2\.partner_assessments \(reconciled_at asc nulls first, id\)\s+include \(state, updated_at\)\s+where channel = 'book';/);
    expect(code).not.toContain('idx_partner_assessments_book_updated');
  });

  it('R5: no India attestation is read by the /book start', () => {
    expect(fnBody('partner_start_r1_invitation')).not.toMatch(/india/);
  });

  it('the home branch runs the existing precheck, and capacity_exhausted is not a start refusal', () => {
    const body = fnBody('partner_start_r1_invitation');
    expect(body).toContain('screening_v2.r1_meet_public_precheck(v_candidate, p_external_application_id, p_now)');
    expect(body).toContain("(v_check ->> 'code') is distinct from 'capacity_exhausted'");
    expect(body).not.toContain('r1_send_round');
  });
});

describe('0166 posture', () => {
  it.each(NEW_TABLES)('%s: RLS on, nothing for public/anon/authenticated, the house default revoked before the narrow grant', (t) => {
    expect(code).toContain(`alter table screening_v2.${t} enable row level security;`);
    expect(code).toContain(`revoke all on screening_v2.${t} from public, anon, authenticated;`);
    const revoke = code.indexOf(`revoke all on screening_v2.${t} from service_role;`);
    const grants = [...code.matchAll(new RegExp(`grant ([a-z, ]+) on screening_v2\\.${t} to (\\w+);`, 'g'))];
    expect(revoke).toBeGreaterThan(-1);
    expect(grants).toHaveLength(1);
    expect(grants[0]![2]).toBe('service_role');
    expect(code.indexOf(grants[0]![0])).toBeGreaterThan(revoke);
  });

  it('the outbox is select/insert/update (no delete), the suppressions select/insert/delete (no update)', () => {
    expect(code).toContain('grant select, insert, update on screening_v2.partner_mail_outbox to service_role;');
    expect(code).toContain('grant select, insert, delete on screening_v2.partner_mail_suppressions to service_role;');
  });

  it('grants nothing to anon, authenticated or public anywhere', () => {
    expect(code).not.toMatch(/grant [^;]* to [^;]*\b(anon|authenticated|public)\b/);
  });

  it.each(Object.entries(FUNCTIONS))('%s: SECURITY DEFINER, search_path pinned, service_role only, signature as granted', (fn, sig) => {
    const head = fnHead(fn);
    expect(head).toMatch(/language (plpgsql|sql)(?: stable)? security definer set search_path = pg_catalog, screening_v2$/);
    const types = [...head.slice(head.indexOf('(') + 1, head.lastIndexOf(') returns')).matchAll(/\bp_\w+\s+([a-z\[\]]+)/g)]
      .map((m) => m[1]).join(', ');
    expect(types).toBe(sig);
    expect(code).toContain(`revoke all on function screening_v2.${fn}(${sig})\n  from public, anon, authenticated;`);
    expect(code).toContain(`grant execute on function screening_v2.${fn}(${sig})\n  to service_role;`);
  });
});

describe('the store passes exactly each function\'s parameters', () => {
  const store = read('app/api/src/integrations/ashby-partner/store.ts');
  it.each(Object.keys(FUNCTIONS).filter((fn) => fn !== 'partner_assessment_closed_code'))('%s', (fn) => {
    const head = fnHead(fn);
    const params = [...head.matchAll(/\b(p_\w+)\s+(?:uuid|text\[\]|text|timestamptz|boolean|integer)/g)].map((m) => m[1]).sort();
    const at = store.indexOf(`'${fn}'`);
    expect(at, fn).toBeGreaterThan(-1);
    const call = store.slice(at, store.indexOf('}', at));
    const keys = [...call.matchAll(/\b(p_\w+):/g)].map((m) => m[1]).sort();
    expect(keys).toEqual(params);
  });

  it('the internal helper has no store method', () => {
    expect(store).not.toContain("'partner_assessment_closed_code'");
  });
});

describe('the SQL harness runs in CI', () => {
  it('test-ashby-partner.sh runs the part B assertions after part A\'s and before the committed race fixtures', () => {
    const script = read('scripts/test-ashby-partner.sh');
    const a = script.indexOf('< "$TESTS/ashby_partner_assert.sql"');
    const b = script.indexOf('< "$TESTS/ashby_partner_b_assert.sql"');
    const race = script.indexOf('< "$TESTS/ashby_partner_race_setup.sql"');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(race).toBeGreaterThan(b);
    expect(read('scripts/supabase-test.sh')).toContain('bash scripts/test-ashby-partner.sh');
  });

  it('the assert file covers every section, the ruling cases, and is rolled back', () => {
    const assert = read('app/supabase/tests/ashby_partner_b_assert.sql');
    for (const label of ["'S ", "'P ", "'H ", "'B ", "'Q ", "'O ", "'M ", "'R ", "'I ", "'C ", "'V ", "'E ", "'K ", "'D ", "'F "]) {
      expect(assert, label).toContain(label);
    }
    for (const must of [
      'H a replayed start writes no second outbox row and no second job',
      'H the mail job lands on ashby-partner-mail',
      'C a second pass with nothing changed is a no-op',
      'I bookable is TRUE for an expired invitation that has a live booking',
      'I bookable is FALSE for an expired invitation whose booking was cancelled',
      'D deleting the candidate succeeds and removes its assessment, outbox rows, round and booking',
      'P no trigger on interview_rounds or r1_meet_bookings calls a partner function',
      'F run 2 scans 2 OTHER invitations (none twice before all were seen once)',
      'F a second pass with nothing changed queues nothing and leaves updated_at alone',
    ]) {
      expect(assert, must).toContain(must);
    }
    expect(assert.trimStart().startsWith('-- M042 part B')).toBe(true);
    expect(assert).toMatch(/\nbegin;\n/);
    expect(assert.trimEnd().endsWith('rollback;')).toBe(true);
    expect(assert).not.toMatch(/\bcommit;/);
  });
});
