/**
 * 0208 contract between the routing TypeScript and the SQL it calls.
 *
 * 1. Every RPC the routing code calls (routing-lanes.ts, routes/ashby-phone-routing.ts and the
 *    Ashby runtime / orchestration / workflow stores, roles.ts) is declared by a migration, every
 *    argument name it sends is a parameter of that function, and every parameter it does not send
 *    has a default. Every column those files select from a routing table exists.
 * 2. The REAL answers of phone_routing_state(), ashby_cold_lanes() and phone_routing_overview(),
 *    printed on PGlite by app/supabase/tests/phone_routing_assert.sql (FIXTURE block) and saved in
 *    fixtures/phone-routing-pglite.json, go through the API's own parsers.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

import { parseColdLaneRows, parseRoutingControl } from '../integrations/ashby/routing-lanes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..');
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const lf = (t: string): string => t.replace(/\r\n/g, '\n');
const stripSqlComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const ALL_SQL = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
  .map((f) => stripSqlComments(lf(readFileSync(path.join(MIGRATIONS, f), 'utf8'))));
const FIXTURE = JSON.parse(readFileSync(path.join(here, 'fixtures/phone-routing-pglite.json'), 'utf8')) as {
  phone_routing_state: unknown;
  ashby_cold_lanes: unknown[];
  phone_routing_overview: Record<string, unknown>;
};

const FILES = [
  'integrations/ashby/routing-lanes.ts',
  'routes/ashby-phone-routing.ts',
  'integrations/ashby/orchestration.ts',
  'integrations/ashby/runtime.ts',
  'integrations/ashby/workflow-stores.ts',
  'routes/roles.ts',
];
const ROUTING_RPCS = new Set([
  'ashby_cold_lanes', 'phone_routing_state', 'phone_route_role_for_link', 'block_ashby_link_routing',
  'set_phone_routing_switch', 'set_ashby_mapping_lanes', 'arm_phone_routing_test', 'end_phone_routing_test',
  'phone_routing_overview',
]);
const ROUTING_TABLES = new Set([
  'ashby_application_links', 'ashby_job_mappings', 'phone_routing_control', 'phone_routing_test_passes',
  'phone_routing_events', 'roles',
]);

const source = (f: string): string => lf(readFileSync(path.join(SRC, f), 'utf8'));

/** The newest declaration's parameters: name and whether it has a default. */
function params(fn: string): Array<{ name: string; hasDefault: boolean }> | null {
  let found: string | null = null;
  const head = `create or replace function screening_v2.${fn}(`;
  for (const sql of ALL_SQL) {
    let at = sql.indexOf(head);
    while (at !== -1) {
      const open = at + head.length;
      let depth = 1;
      let i = open;
      while (depth > 0 && i < sql.length) {
        if (sql[i] === '(') depth += 1;
        if (sql[i] === ')') depth -= 1;
        i += 1;
      }
      found = sql.slice(open, i - 1);
      at = sql.indexOf(head, i);
    }
  }
  if (found === null) return null;
  return found.split(',').map((p) => p.trim()).filter((p) => p !== '').map((p) => ({
    name: p.split(/\s+/)[0],
    hasDefault: /\bdefault\b/i.test(p),
  }));
}

/** Columns of a table across every migration: create table bodies and add column clauses. */
function columns(table: string): Set<string> {
  const out = new Set<string>();
  for (const sql of ALL_SQL) {
    const create = new RegExp(`create table (?:if not exists )?screening_v2\\.${table} \\(([\\s\\S]*?)\\n\\);`, 'g');
    for (const m of sql.matchAll(create)) {
      for (const line of m[1].split('\n')) {
        const col = /^\s+([a-z_][a-z0-9_]*)\s+[a-z]/.exec(line)?.[1];
        if (col && col !== 'constraint') out.add(col);
      }
    }
    const alter = new RegExp(`alter table (?:only )?screening_v2\\.${table}\\b([^;]*);`, 'g');
    for (const m of sql.matchAll(alter)) {
      for (const c of m[1].matchAll(/add column (?:if not exists )?([a-z_][a-z0-9_]*)/g)) out.add(c[1]);
    }
  }
  return out;
}

interface RpcUse { file: string; name: string; args: string[] }
function rpcUses(): RpcUse[] {
  const out: RpcUse[] = [];
  for (const file of FILES) {
    const text = source(file);
    for (const m of text.matchAll(/\.?rpc\(\s*'([a-z_]+)'\s*(?:,\s*\{([^}]*)\})?/g)) {
      out.push({ file, name: m[1], args: [...(m[2] ?? '').matchAll(/\b(p_[a-z_]+)\s*:/g)].map((a) => a[1]) });
    }
  }
  return out.filter((u) => ROUTING_RPCS.has(u.name));
}

describe('0208 contract: what the routing TypeScript calls exists, with those arguments', () => {
  const uses = rpcUses();

  it('finds the routing calls (a control against a silent regex)', () => {
    const names = new Set(uses.map((u) => u.name));
    for (const n of ['ashby_cold_lanes', 'phone_routing_state', 'phone_route_role_for_link', 'block_ashby_link_routing']) {
      expect(names.has(n), n).toBe(true);
    }
  });

  it.each(rpcUses().map((u) => [`${u.file}: ${u.name}(${u.args.join(', ')})`, u] as const))('%s', (_l, use) => {
    const declared = params(use.name);
    expect(declared, `${use.name} is not declared by any migration`).not.toBeNull();
    const names = new Set(declared!.map((p) => p.name));
    for (const a of use.args) expect(names.has(a), `${use.name} has no parameter ${a}`).toBe(true);
    for (const p of declared!) {
      if (!use.args.includes(p.name)) expect(p.hasDefault, `${use.name}: ${p.name} is not sent and has no default`).toBe(true);
    }
  });

  it('every RPC of the A/B contract is declared, service_role only', () => {
    const routing = lf(readFileSync(path.join(MIGRATIONS, '0208_phone_routing_lanes.sql'), 'utf8'));
    for (const fn of ROUTING_RPCS) {
      expect(params(fn), fn).not.toBeNull();
      expect(routing).toMatch(new RegExp(`grant execute on function screening_v2\\.${fn}\\([^)]*\\) to service_role;`));
      expect(routing).toMatch(new RegExp(`revoke all on function screening_v2\\.${fn}\\([^)]*\\) from public, anon, authenticated;`));
    }
  });

  it('every column selected from a routing table exists', () => {
    let checked = 0;
    for (const file of FILES) {
      const text = source(file);
      for (const m of text.matchAll(/\.from\('([a-z_]+)'\)\s*\.select\('([^']*)'\)/g)) {
        if (!ROUTING_TABLES.has(m[1])) continue;
        const cols = columns(m[1]);
        // A PostgREST embed (`table ( a, b )`) names another table's columns: left out here.
        for (const raw of m[2].replace(/[a-z_]+\s*\([^)]*\)/g, '').split(',')) {
          const col = raw.trim();
          if (!/^[a-z_][a-z0-9_]*$/.test(col)) continue; // embeds and aliases are not plain columns
          expect(cols.has(col), `${file}: ${m[1]}.${col}`).toBe(true);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(5);
    // The lane columns roles.ts filters on with `.or(...)`.
    for (const c of ['cold_role_id', 'warm_role_id']) expect(columns('ashby_job_mappings').has(c)).toBe(true);
    for (const c of ['call_lane', 'routing_block', 'routing_blocked_at']) expect(columns('ashby_application_links').has(c)).toBe(true);
  });

  it('nothing reads the control table directly (it goes through phone_routing_state)', () => {
    for (const file of FILES) expect(source(file), file).not.toMatch(/from\('phone_routing_control'\)/);
  });
});

describe('0208 contract: the real PGlite answers through the API parsers', () => {
  it('phone_routing_state() -> parseRoutingControl', () => {
    const control = parseRoutingControl(FIXTURE.phone_routing_state);
    expect(control).not.toBeNull();
    expect(control!.newLeadStageIds).toEqual(['rt-new-lead']);
    expect(control!.goLiveAt).toBe((FIXTURE.phone_routing_state as { go_live_at: string }).go_live_at);
    expect(Date.parse(control!.goLiveAt!)).not.toBeNaN();
  });

  it('ashby_cold_lanes() -> parseColdLaneRows: every row survives with every field', () => {
    const lanes = parseColdLaneRows(FIXTURE.ashby_cold_lanes);
    expect(lanes).toHaveLength(FIXTURE.ashby_cold_lanes.length);
    expect(lanes.length).toBeGreaterThan(0);
    const raw = FIXTURE.ashby_cold_lanes[0] as Record<string, unknown>;
    expect(lanes[0]).toEqual({
      mappingId: raw.mapping_id,
      externalJobId: raw.external_job_id,
      stageIds: raw.stage_ids,
      fenceAt: raw.fence_at,
      open: true,
      testCandidateIds: [],
      configVersion: raw.config_version,
      activationEpoch: raw.activation_epoch,
      conflictSince: raw.conflict_since,
    });
  });

  it('phone_routing_overview() has the contract shape the panel reads', () => {
    const o = FIXTURE.phone_routing_overview as {
      status: string; control: Record<string, unknown>; jobs: Array<Record<string, unknown>>; tests: unknown[];
    };
    expect(o.status).toBe('ok');
    for (const k of ['version', 'new_lead_stage_ids', 'go_live_at', 'cold', 'warm']) expect(o.control, k).toHaveProperty(k);
    for (const lane of ['cold', 'warm']) {
      for (const k of ['on', 'on_at', 'first_on_at']) expect(o.control[lane], `${lane}.${k}`).toHaveProperty(k);
    }
    expect(o.jobs.length).toBeGreaterThan(0);
    for (const k of ['mapping_id', 'external_job_id', 'label', 'status', 'main_role_id', 'cold', 'warm',
      'queued_hello_christy', 'queued_new_lead']) expect(o.jobs[0], k).toHaveProperty(k);
    for (const k of ['role_id', 'own', 'ok', 'reason']) expect(o.jobs[0].cold, k).toHaveProperty(k);
    expect(Array.isArray(o.tests)).toBe(true);
    expect(JSON.stringify(o)).not.toMatch(/@|\+91/);
  });
});
