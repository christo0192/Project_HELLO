/**
 * Structured Lexy bots, slice S4: the OpenAPI contract (design v3 section 9: S4 owns
 * openapi.yaml; acceptance 9.1 S4 "OpenAPI both directions, counts, negative control").
 *
 *   1. Every route of design 3.2 is documented, and the app mounts it; under the two new
 *      prefixes nothing else is documented or mounted (both directions, exact counts), with a
 *      negative control proving the comparison goes red.
 *   2. S4 also documents the optional fields S6 and S7 add to existing answers (3.5) and the
 *      `/api/me` flag; the flag validates against the documented schema when present AND absent.
 *   3. The role-play routes' documented shapes are unchanged: every R1 and /api/me operation in
 *      the pre-S4 document (support/r1-bots-roleplay-openapi-baseline.json, generated from
 *      openapi.yaml at main + S2) is still there and still accepts everything it accepted
 *      (no new required field, no removed status, no narrowed enum or type). A control proves the
 *      walker catches each kind of break.
 *
 * The route inventory is read from the real app (createApp) by walking the Express router stack,
 * as contract-openapi.test.ts does. Path parameter NAMES are not compared (`{id}` = `{botId}`).
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../lib/supabase.js', async () => {
  const { botsDb } = await import('./support/r1-bots-fake-db.js');
  return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
});

import { createApp } from '../app.js';
import { mockAuthGetUser } from '../lib/auth.js';
import { parseYamlDocument, validateSchema, type YMap } from './support/openapi-schema.js';
import { ADMIN, JWT } from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES (the design does not fix these; align with the builder here, once)
//
//  O1. The paths are exactly design 3.2's; parameter names are free.
//  O2. Each documented operation lists the answers design 3.2 names (DOCUMENTED_STATUSES).
//  O3. The optional fields of 3.5 and 3.4 are mentioned in the existing operations' documents
//      (in a schema or a description): rounds `bot`, queue `bot_name`, review `structured`, send
//      `r1_bot_id`, status `interview_mode`, context `structured_v1` and `r1_structured_worker_missing`.
//  O4. The builder routes are staff routes (never `security: []`); the ledger route is a worker
//      route documented like /api/internal/r1/context.
// ═════════════════════════════════════════════════════════════════════════════════════════════

const here = dirname(fileURLToPath(import.meta.url));
const spec = parseYamlDocument(readFileSync(resolve(here, '../../openapi/openapi.yaml'), 'utf8'));
const baseline = JSON.parse(readFileSync(resolve(here, 'support/r1-bots-roleplay-openapi-baseline.json'), 'utf8')) as { paths: Record<string, YMap> };

/** Design 3.2, every new operation (21). */
const DESIGN_OPS = [
  'GET /api/r1-bots',
  'POST /api/r1-bots',
  'GET /api/r1-bots/{}',
  'PUT /api/r1-bots/{}/draft',
  'POST /api/r1-bots/{}/publish',
  'POST /api/r1-bots/{}/discard',
  'POST /api/r1-bots/{}/status',
  'POST /api/r1-bots/{}/archive',
  'POST /api/r1-bots/{}/duplicate',
  'POST /api/r1-bots/{}/generate/question',
  'POST /api/r1-bots/{}/generate/levels',
  'GET /api/r1-bots/{}/jobs',
  'POST /api/r1-bots/{}/jobs',
  'GET /api/r1-bots/jobs/{}/booked',
  'DELETE /api/r1-bots/{}/jobs/{}',
  'GET /api/r1-bots/job-options',
  'GET /api/r1-bots/{}/history',
  'GET /api/r1-bots/{}/calibration',
  'POST /api/r1-bots/{}/calibration/preview',
  'GET /api/r1-bots/suggest',
  'POST /api/internal/r1/structured/ledger',
].sort();

const DOCUMENTED_STATUSES: Record<string, string[]> = {
  'POST /api/r1-bots': ['201'],
  'PUT /api/r1-bots/{}/draft': ['200', '409'],
  'POST /api/r1-bots/{}/publish': ['200', '409'],
  'POST /api/r1-bots/{}/status': ['409'],
  'POST /api/r1-bots/{}/archive': ['409'],
  'POST /api/r1-bots/{}/duplicate': ['201'],
  'POST /api/r1-bots/{}/generate/question': ['200', '429', '502'],
  'POST /api/r1-bots/{}/generate/levels': ['200', '429', '502'],
  'POST /api/r1-bots/{}/jobs': ['201', '409'],
  'POST /api/internal/r1/structured/ledger': ['200', '201', '400', '409'],
};

const PREFIXES = ['/api/r1-bots', '/api/internal/r1/structured'];
const norm = (path: string) => path.replace(/\{[^}]*\}/g, '{}');
const inScope = (op: string) => PREFIXES.some((p) => op.split(' ')[1] === p || op.split(' ')[1]!.startsWith(`${p}/`));

function documentedOps(doc: YMap): Map<string, { path: string; method: string; op: YMap }> {
  const out = new Map<string, { path: string; method: string; op: YMap }>();
  for (const [path, item] of Object.entries(doc.paths as YMap)) {
    for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
      const op = (item as YMap)[method];
      if (op && typeof op === 'object') out.set(`${method.toUpperCase()} ${norm(path)}`, { path, method, op: op as YMap });
    }
  }
  return out;
}

/** The app's routes, from the Express router stack (as contract-openapi.test.ts reads them). */
function appRoutes(): Set<string> {
  const app = createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', authDeps: { getUser: mockAuthGetUser(ADMIN, JWT) }, auditSinkOverride: async () => {} });
  const routes = new Set<string>();
  const normalizePath = (p: string) => norm(p.replace(/:([A-Za-z0-9_]+)/g, '{$1}')).replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  const mountPath = (source: string) => {
    let s = source.startsWith('^') ? source.slice(1) : source;
    const marker = String.raw`\/?(?=\/|$)`;
    if (s.endsWith(marker)) s = s.slice(0, -marker.length);
    return s.replace(/\$\s*$/, '').replace(/\\\//g, '/');
  };
  const walk = (stack: unknown[], base: string) => {
    for (const layer of stack as Array<Record<string, any>>) {
      if (!layer) continue;
      if (layer.route) {
        for (const m of Object.keys(layer.route.methods).filter((x) => x !== '_all')) routes.add(`${m.toUpperCase()} ${normalizePath(base + layer.route.path)}`);
      } else if (layer.name === 'router' && layer.handle && Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack, base + mountPath(layer.regexp?.source ?? ''));
      }
    }
  };
  walk((app as any)._router?.stack ?? [], '');
  return routes;
}

function diff(doc: YMap, routes: Set<string>) {
  const documented = [...documentedOps(doc).keys()].filter(inScope).sort();
  const mounted = [...routes].filter(inScope).sort();
  return {
    undocumentedDesign: DESIGN_OPS.filter((op) => !documented.includes(op)),
    documentedNotDesign: documented.filter((op) => !DESIGN_OPS.includes(op)),
    unmountedDesign: DESIGN_OPS.filter((op) => !mounted.includes(op)),
    mountedNotDesign: mounted.filter((op) => !DESIGN_OPS.includes(op)),
    documentedNotMounted: documented.filter((op) => !mounted.includes(op)),
    mountedNotDocumented: mounted.filter((op) => !documented.includes(op)),
  };
}
const CLEAN = { undocumentedDesign: [], documentedNotDesign: [], unmountedDesign: [], mountedNotDesign: [], documentedNotMounted: [], mountedNotDocumented: [] };

describe('the new routes, both directions (design 3.2)', () => {
  const routes = appRoutes();

  it('every design route is documented and mounted, and nothing else under the new prefixes', () => {
    expect(diff(spec, routes)).toEqual(CLEAN);
  });

  it('counts: 21 operations, 20 of them builder routes and one worker route', () => {
    const documented = [...documentedOps(spec).keys()].filter(inScope);
    expect(documented).toHaveLength(21);
    expect(documented.filter((op) => op.includes('/api/r1-bots'))).toHaveLength(20);
    expect([...routes].filter(inScope)).toHaveLength(21);
    expect(new Set(DESIGN_OPS.map((op) => op.split(' ')[1])).size).toBe(19);
  });

  it('negative control: a documented route removed, or a stray one added, turns the comparison red', () => {
    const removed = structuredClone(spec);
    const draftKey = Object.keys(removed.paths as YMap).find((p) => norm(p) === '/api/r1-bots/{}/draft');
    const draftItem = draftKey ? (removed.paths as YMap)[draftKey] as YMap : undefined;
    if (draftItem) delete draftItem.put;
    expect(diff(removed, routes).undocumentedDesign).toContain('PUT /api/r1-bots/{}/draft');

    const added = structuredClone(spec);
    (added.paths as YMap)['/api/r1-bots/{id}/export'] = { get: { responses: { '200': { description: 'x' } } } };
    expect(diff(added, routes).documentedNotDesign).toContain('GET /api/r1-bots/{}/export');

    const stray = new Set([...routes, 'POST /api/r1-bots/{}/delete']);
    expect(diff(spec, stray).mountedNotDesign).toContain('POST /api/r1-bots/{}/delete');
  });

  it.each(Object.entries(DOCUMENTED_STATUSES))('%s documents the answers the design names', (key, statuses) => {
    const entry = documentedOps(spec).get(key);
    expect(entry, `${key} is not documented`).toBeDefined();
    const responses = Object.keys((entry!.op.responses ?? {}) as YMap);
    for (const status of statuses) expect(responses, `${key} lacks ${status}`).toContain(status);
  });

  it('the builder routes are staff routes; the ledger route is documented like the worker context route', () => {
    const ops = documentedOps(spec);
    for (const key of DESIGN_OPS.filter((op) => op.includes('/api/r1-bots'))) {
      const op = ops.get(key)?.op;
      expect(op?.security, `${key} must not be public`).not.toEqual([]);
    }
    const ledger = ops.get('POST /api/internal/r1/structured/ledger')?.op;
    const context = ops.get('POST /api/internal/r1/context')?.op;
    expect(ledger).toBeDefined();
    expect(ledger?.security ?? null).toEqual(context?.security ?? null);
  });
});

describe('the optional fields S6 and S7 add are documented now (design 3.4, 3.5)', () => {
  const ops = documentedOps(spec);
  const text = (key: string) => JSON.stringify(ops.get(key)?.op ?? null);

  it.each([
    ['GET /api/candidates/{}/interview-rounds', /\bbot\b/],
    ['POST /api/candidates/{}/interview-rounds', /\br1_bot_id\b/],
    ['GET /api/interview-rounds', /\bbot_name\b/],
    // Today's review document already says "structured evidence"; the new block is a `structured` key.
    ['GET /api/interview-rounds/{}/review', /"structured"\s*:|\bstructured (block|result|interview|bot)/],
    ['POST /api/r1/status', /\binterview_mode\b/],
    ['POST /api/internal/r1/context', /\bstructured_v1\b/],
    ['POST /api/internal/r1/context', /\br1_structured_worker_missing\b/],
  ])('%s mentions %s', (key, pattern) => {
    expect(ops.get(key), `${key} is not documented`).toBeDefined();
    expect(text(key)).toMatch(pattern);
    // ...and the pre-S4 document did not, so this is S4's addition.
    const old = Object.entries(baseline.paths).find(([p]) => norm(p) === key.split(' ')[1]);
    expect(JSON.stringify(old?.[1] ?? null)).not.toMatch(pattern);
  });

  it('/api/me: lexy_bots is an optional true-only flag; the answer validates with it and without it', () => {
    const schema = ((((ops.get('GET /api/me')?.op.responses as YMap)['200'] as YMap).content as YMap)['application/json'] as YMap).schema;
    const base = { userId: ADMIN.id, email: ADMIN.email, role: 'admin', active: true, legacyBrowserScreeningEnabled: true, principal: 'staff' };
    expect(validateSchema(base, schema, spec)).toEqual([]);
    expect(validateSchema({ ...base, lexy_bots: true }, schema, spec)).toEqual([]);
    expect(validateSchema({ ...base, lexy_bots: false }, schema, spec).length).toBeGreaterThan(0);
    expect(((schema as YMap).required as string[] | undefined) ?? []).not.toContain('lexy_bots');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Role-play documents: still there, still accepting everything they accepted.
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Node = Record<string, any>;

function resolveRefs(node: any, seen: string[] = []): any {
  if (Array.isArray(node)) return node.map((n) => resolveRefs(n, seen));
  if (node === null || typeof node !== 'object') return node;
  if (typeof node.$ref === 'string') {
    const name = node.$ref.replace('#/components/schemas/', '');
    if (seen.includes(name)) return { $cycle: name };
    return resolveRefs(((spec.components as YMap).schemas as YMap)[name], [...seen, name]);
  }
  const out: Node = {};
  for (const [k, v] of Object.entries(node)) out[k] = resolveRefs(v, seen);
  return out;
}

function flatten(schema: any): any {
  if (!schema || typeof schema !== 'object' || !Array.isArray(schema.allOf)) return schema;
  const merged: Node = { ...schema, properties: { ...(schema.properties ?? {}) }, required: [...(schema.required ?? [])] };
  delete merged.allOf;
  for (const part of schema.allOf.map(flatten)) {
    if (!part || typeof part !== 'object') continue;
    Object.assign(merged.properties, part.properties ?? {});
    merged.required.push(...(part.required ?? []));
    for (const key of ['type', 'nullable', 'additionalProperties', 'enum', 'format']) if (part[key] !== undefined && merged[key] === undefined) merged[key] = part[key];
  }
  return merged;
}

/** Problems where `now` would refuse a value `old` accepted. */
function schemaProblems(oldS: any, nowS: any, path: string, out: string[]): void {
  if (oldS === undefined || oldS === null || typeof oldS !== 'object' || oldS.$cycle) return; // unparsed flow mapping or cycle
  if (nowS === undefined || nowS === null) { out.push(`${path}: schema removed`); return; }
  if (typeof nowS !== 'object') return;
  const o = flatten(oldS);
  const n = flatten(nowS);
  if (o.type !== undefined && n.type !== undefined && o.type !== n.type) out.push(`${path}: type ${o.type} -> ${n.type}`);
  if (o.nullable === true && n.nullable !== true) out.push(`${path}: no longer nullable`);
  if (Array.isArray(n.enum)) {
    if (!Array.isArray(o.enum)) out.push(`${path}: enum added`);
    else for (const value of o.enum) if (!n.enum.includes(value)) out.push(`${path}: enum lost ${JSON.stringify(value)}`);
  }
  if (n.format !== undefined && n.format !== o.format) out.push(`${path}: format ${o.format} -> ${n.format}`);
  if (n.pattern !== undefined && n.pattern !== o.pattern) out.push(`${path}: pattern changed`);
  const oldRequired: string[] = o.required ?? [];
  for (const key of (n.required ?? []) as string[]) if (!oldRequired.includes(key)) out.push(`${path}: ${key} is newly required`);
  const oldProps: Node = o.properties ?? {};
  const nowProps: Node = n.properties ?? {};
  for (const [key, value] of Object.entries(oldProps)) {
    if (key in nowProps) schemaProblems(value, nowProps[key], `${path}.${key}`, out);
    else if (n.additionalProperties === false) out.push(`${path}: ${key} removed under additionalProperties false`);
  }
  if (o.additionalProperties !== false && n.additionalProperties === false && !o.properties) out.push(`${path}: closed to extra properties`);
  if (o.items !== undefined) schemaProblems(o.items, n.items, `${path}[]`, out);
}

function operationProblems(oldOp: Node, nowOp: Node | undefined, where: string, out: string[]): void {
  if (!nowOp) { out.push(`${where}: operation removed`); return; }
  const key = (p: Node) => `${p.in}:${p.name}`;
  const oldParams: Node[] = (oldOp.parameters ?? []).filter((p: unknown) => p && typeof p === 'object');
  const nowParams: Node[] = (nowOp.parameters ?? []).filter((p: unknown) => p && typeof p === 'object');
  for (const p of oldParams) {
    const match = nowParams.find((q) => key(q) === key(p));
    if (!match) { out.push(`${where}: parameter ${key(p)} removed`); continue; }
    if (match.required === true && p.required !== true) out.push(`${where}: parameter ${key(p)} newly required`);
    schemaProblems(p.schema, match.schema, `${where} param ${key(p)}`, out);
  }
  for (const q of nowParams) if (q.required === true && !oldParams.some((p) => key(p) === key(q))) out.push(`${where}: new required parameter ${key(q)}`);
  if (oldOp.requestBody && typeof oldOp.requestBody === 'object') {
    const nowBody = nowOp.requestBody;
    if (!nowBody || typeof nowBody !== 'object') out.push(`${where}: request body removed`);
    else for (const [type, media] of Object.entries((oldOp.requestBody.content ?? {}) as Node)) {
      schemaProblems((media as Node)?.schema, ((nowBody.content ?? {}) as Node)[type]?.schema, `${where} body ${type}`, out);
    }
  } else if (nowOp.requestBody && typeof nowOp.requestBody === 'object' && nowOp.requestBody.required === true) {
    out.push(`${where}: a required request body was added`);
  }
  for (const [status, response] of Object.entries((oldOp.responses ?? {}) as Node)) {
    const nowResponse = ((nowOp.responses ?? {}) as Node)[status];
    if (nowResponse === undefined) { out.push(`${where}: response ${status} removed`); continue; }
    if (!response || typeof response !== 'object') continue;
    for (const [type, media] of Object.entries((response.content ?? {}) as Node)) {
      schemaProblems((media as Node)?.schema, (nowResponse?.content ?? {})[type]?.schema, `${where} ${status} ${type}`, out);
    }
  }
}

describe('the role-play routes\' documented shapes are unchanged (backward compatible)', () => {
  it('CONTROL: the walker catches each kind of break, and allows an added optional field', () => {
    const old = { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'string', enum: ['x', 'y'] }, b: { type: 'integer', nullable: true } } };
    const problems = (now: unknown) => { const out: string[] = []; schemaProblems(old, now, '$', out); return out; };
    expect(problems({ ...old, properties: { ...old.properties, c: { type: 'string' } } })).toEqual([]);
    expect(problems({ ...old, required: ['a', 'c'], properties: { ...old.properties, c: { type: 'string' } } })).toEqual(['$: c is newly required']);
    expect(problems({ ...old, properties: { a: old.properties.a } })).toEqual(['$: b removed under additionalProperties false']);
    expect(problems({ ...old, properties: { ...old.properties, a: { type: 'string', enum: ['x'] } } })).toEqual(['$.a: enum lost "y"']);
    expect(problems({ ...old, properties: { ...old.properties, b: { type: 'integer' } } })).toEqual(['$.b: no longer nullable']);
    expect(problems({ ...old, properties: { ...old.properties, b: { type: 'string', nullable: true } } })).toEqual(['$.b: type integer -> string']);
    const ops: string[] = [];
    operationProblems({ responses: { '200': {}, '409': {} } }, { responses: { '200': {} } }, 'op', ops);
    operationProblems({ responses: {} }, undefined, 'gone', ops);
    expect(ops).toEqual(['op: response 409 removed', 'gone: operation removed']);
  });

  it('the baseline covers the role-play and /api/me operations', () => {
    const keys = Object.keys(baseline.paths);
    expect(keys.length).toBeGreaterThanOrEqual(60);
    for (const must of ['/api/internal/r1/context', '/api/candidates/{id}/interview-rounds', '/api/r1/status', '/api/r1/attempts', '/api/me', '/api/interview-rounds/{id}/review']) {
      expect(keys).toContain(must);
    }
  });

  it('every baseline operation is still documented and accepts everything it accepted', () => {
    const problems: string[] = [];
    const now = spec.paths as YMap;
    for (const [path, item] of Object.entries(baseline.paths)) {
      const nowItem = now[path] as YMap | undefined;
      for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
        const oldOp = (item as Node)[method];
        if (!oldOp) continue;
        operationProblems(oldOp, nowItem ? resolveRefs((nowItem as Node)[method]) : undefined, `${method.toUpperCase()} ${path}`, problems);
      }
    }
    expect(problems).toEqual([]);
  });
});
