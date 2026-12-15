/**
 * Request 2A — the thin-call scorecard backfill:
 *   POST /api/integrations/ashby/mission-control/scorecards/thin-backfill
 *
 * Admin only. The body is exactly { dryRun, scope, limit? }. The list is the
 * 0201 function (here an injected reader); each listed row runs, one at a time,
 * through the live path's scorecard seam (here an injected enqueue). A dry run
 * writes nothing; the switch off answers 409 and lists nothing; more than 200
 * rows answers 409; a read failure (also before 0201 is applied) is a clean
 * 500. Answers and audit rows carry counts only: no id of any kind. A repeat
 * run after a confirm lists nothing, because a link with a card is never
 * listed again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createAshbyMissionControlRouter, type AshbyMissionControlDeps } from '../routes/ashby-mission-control.js';
import { getAuditSink, setAuditSink, type AuditEntry } from '../lib/audit.js';
import {
  countThinBackfillRows,
  parseThinBackfillRows,
  readThinBackfillRows,
  runThinBackfill,
  THIN_BACKFILL_MAX_ROWS,
  type ThinBackfillRow,
} from '../integrations/ashby/thin-scorecard-backfill.js';
import { parseYamlDocument, validateSchema, type YMap } from './support/openapi-schema.js';

const SPEC = parseYamlDocument(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../openapi/openapi.yaml'), 'utf8'));
const OPERATION = ((SPEC.paths as YMap)['/api/integrations/ashby/mission-control/scorecards/thin-backfill'] as YMap).post as YMap;
const schemaFor = (status: string) =>
  ((((OPERATION.responses as YMap)[status] as YMap).content as YMap)['application/json'] as YMap).schema;

const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SWITCH = 'ASHBY_THIN_SCORECARDS_ENABLED';

afterEach(() => vi.unstubAllEnvs());

function id(kind: number, n: number): string {
  return `7b2b000${kind}-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/** n made-up rows: the first `paused` on paused mappings (0201 lists those first), then enabled. */
function rows(n: number, paused = 0): ThinBackfillRow[] {
  return Array.from({ length: n }, (_, i) => ({
    applicationLinkId: id(1, i + 1),
    sessionId: id(2, i + 1),
    mappingStatus: i < paused ? 'paused' as const : 'enabled' as const,
    recommendation: (['reject', 'hold', 'advance'] as const)[i % 3],
    inAiStage: i % 2 === 0,
    answeredNone: i % 4 === 0,
  }));
}

/**
 * The list and the seam over one in-memory world: a link that got an
 * operation (`inserted`) is never listed again, as 0201 excludes any link with
 * a scorecard_write.
 */
function world(initial: ThinBackfillRow[], seam: (row: ThinBackfillRow, opts: { dryRun?: boolean; allowPausedMapping?: boolean }) => string = (_r, o) => (o.dryRun ? 'would_enqueue' : 'inserted')) {
  const carded = new Set<string>();
  const calls: Array<{ link: string; session: string; opts: unknown; actor: string }> = [];
  const readRows = vi.fn(async (includePaused: boolean, limit: number) =>
    initial.filter((r) => !carded.has(r.applicationLinkId) && (includePaused || r.mappingStatus === 'enabled')).slice(0, limit));
  const enqueueFor = vi.fn((actor: string) => async (link: string, session: string, opts: { dryRun?: boolean; allowPausedMapping?: boolean }) => {
    calls.push({ link, session, opts, actor });
    const row = initial.find((r) => r.applicationLinkId === link)!;
    const status = seam(row, opts);
    if (status === 'inserted') carded.add(link);
    return { status };
  });
  return { readRows, enqueueFor, calls, carded };
}

function appWith(role: string | null, deps: AshbyMissionControlDeps, userId: string | null = ADMIN_ID) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (role) (req as unknown as { authUser: unknown }).authUser = { id: userId, appRole: role };
    next();
  });
  app.use('/mc', createAshbyMissionControlRouter({ store: {} as never, probeReader: null, ...deps }));
  return app;
}

async function withAudits<T>(fn: (entries: AuditEntry[]) => Promise<T>, failing = false): Promise<T> {
  const entries: AuditEntry[] = [];
  const previous = getAuditSink();
  setAuditSink(async (entry) => {
    if (failing) throw new Error('sink down');
    entries.push(entry);
  });
  try { return await fn(entries); } finally { setAuditSink(previous); }
}

const post = (app: express.Express, body: unknown) => request(app).post('/mc/scorecards/thin-backfill').send(body as object);

// ═══════════════════════════════════════════════════════════════════════
describe('admin only', () => {
  it.each(['interviewer', 'viewer', 'recruiter'])('%s is refused, and nothing is read or enqueued', async (role) => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(3));
    const app = appWith(role, { thinBackfill: w });
    expect((await post(app, { dryRun: true, scope: 'all' })).status).toBe(403);
    expect((await post(app, { dryRun: false, scope: 'all' })).status).toBe(403);
    expect(w.readRows).not.toHaveBeenCalled();
    expect(w.enqueueFor).not.toHaveBeenCalled();
  });

  it('an unauthenticated request is refused', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(3));
    expect((await post(appWith(null, { thinBackfill: w }), { dryRun: false, scope: 'all' })).status).toBe(403);
    expect(w.readRows).not.toHaveBeenCalled();
  });

  it('an admin with no user id is refused', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(3));
    expect((await post(appWith('admin', { thinBackfill: w }, null), { dryRun: true, scope: 'all' })).status).toBe(403);
    expect(w.readRows).not.toHaveBeenCalled();
  });
});

describe('the body is exactly { dryRun, scope, limit? }', () => {
  it.each([
    ['empty', {}],
    ['no scope', { dryRun: true }],
    ['no dryRun', { scope: 'all' }],
    ['dryRun a string', { dryRun: 'true', scope: 'all' }],
    ['an unknown scope', { dryRun: true, scope: 'paused' }],
    ['an extra key', { dryRun: true, scope: 'all', force: true }],
    ['an id smuggled in', { dryRun: true, scope: 'all', applicationLinkId: id(1, 1) }],
    ['limit 0', { dryRun: true, scope: 'all', limit: 0 }],
    ['limit 201', { dryRun: true, scope: 'all', limit: 201 }],
    ['limit a fraction', { dryRun: true, scope: 'all', limit: 1.5 }],
    ['limit a string', { dryRun: true, scope: 'all', limit: '1' }],
    ['limit null', { dryRun: true, scope: 'all', limit: null }],
    ['an array', [{ dryRun: true, scope: 'all' }]],
  ])('%s is 400, and nothing is read', async (_label, body) => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(3));
    const res = await post(appWith('admin', { thinBackfill: w }), body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: 'invalid_thin_backfill_request' });
    expect(w.readRows).not.toHaveBeenCalled();
  });
});

describe('refusals before anything runs', () => {
  it.each([undefined, 'false', 'TRUE'])('the switch at %s answers 409 thin_scorecards_off and lists nothing', async (value) => {
    if (value === undefined) vi.stubEnv(SWITCH, undefined as unknown as string);
    else vi.stubEnv(SWITCH, value);
    const w = world(rows(3));
    const res = await post(appWith('admin', { thinBackfill: w }), { dryRun: true, scope: 'all' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'thin_scorecards_off' });
    expect(w.readRows).not.toHaveBeenCalled();
  });

  it('asks the list for one row more than it may run, and refuses more than 200 with 409 too_many', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(THIN_BACKFILL_MAX_ROWS + 5));
    const res = await withAudits(async () => post(appWith('admin', { thinBackfill: w }), { dryRun: false, scope: 'all', limit: 1 }));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'too_many', max: 200 });
    expect(w.readRows).toHaveBeenCalledWith(true, 201);
    expect(w.enqueueFor).not.toHaveBeenCalled();
  });

  it('exactly 200 rows is not too many', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(THIN_BACKFILL_MAX_ROWS));
    const res = await withAudits(async () => post(appWith('admin', { thinBackfill: w }), { dryRun: true, scope: 'all' }));
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual({ would_enqueue: 200 });
  });

  it('a read failure (0201 not applied yet) is a clean 500 that never echoes the database', async () => {
    vi.stubEnv(SWITCH, 'true');
    const readRows = vi.fn(async () => { throw new Error('PGRST202 Could not find the function screening_v2.ashby_thin_scorecard_backfill_rows'); });
    const enqueueFor = vi.fn();
    const res = await post(appWith('admin', { thinBackfill: { readRows, enqueueFor } }), { dryRun: true, scope: 'all' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'mission_control_read_error' });
    expect(JSON.stringify(res.body)).not.toMatch(/PGRST|function|screening_v2/);
    expect(enqueueFor).not.toHaveBeenCalled();
  });
});

describe('the dry run', () => {
  it('runs every row through the seam with dryRun, writes nothing, and answers counts only', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(5, 2));
    const out = await withAudits(async (audits) => {
      const res = await post(appWith('admin', { thinBackfill: w }), { dryRun: true, scope: 'all' });
      return { res, audits };
    });
    expect(out.res.status).toBe(200);
    expect(validateSchema(out.res.body, schemaFor('200'), SPEC)).toEqual([]);
    expect(out.res.body).toEqual({
      ok: true, dryRun: true, scope: 'all', limit: null,
      listed: { rows: 5, byMappingStatus: { enabled: 3, paused: 2 }, byVerdict: { advance: 1, hold: 2, reject: 2 }, inAiStage: 3, answeredNone: 2 },
      processed: { rows: 5, byMappingStatus: { enabled: 3, paused: 2 }, byVerdict: { advance: 1, hold: 2, reject: 2 }, inAiStage: 3, answeredNone: 2 },
      results: { would_enqueue: 5 },
    });
    expect(w.calls.map((c) => c.opts)).toEqual(Array(5).fill({ dryRun: true, allowPausedMapping: true }));
    expect(w.carded.size).toBe(0);
    expect(w.enqueueFor).toHaveBeenCalledWith(ADMIN_ID);
    // One audit row, a read, counts only.
    expect(out.audits).toHaveLength(1);
    expect(out.audits[0].event).toBe('resource.read');
    expect(out.audits[0].metadata).toMatchObject({
      resource: 'ashby_thin_scorecard_backfill', phase: 'start', dry_run: true, scope: 'all', limit: null,
      listed_rows: 5, listed_paused: 2, listed_enabled: 3, listed_reject: 2, listed_answered_none: 2, processed_rows: 5,
    });
    expect(JSON.stringify(out.res.body)).not.toMatch(UUID_RE);
    expect(JSON.stringify(out.audits)).not.toMatch(/7b2b000/);
  });

  it('scope enabled lists enabled mappings only and never admits a paused one', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(5, 2));
    const res = await withAudits(async () => post(appWith('admin', { thinBackfill: w }), { dryRun: true, scope: 'enabled' }));
    expect(res.status).toBe(200);
    expect(w.readRows).toHaveBeenCalledWith(false, 201);
    expect(res.body.listed.rows).toBe(3);
    expect(res.body.listed.byMappingStatus).toEqual({ enabled: 3, paused: 0 });
    expect(w.calls.every((c) => (c.opts as { allowPausedMapping: boolean }).allowPausedMapping === false)).toBe(true);
  });

  it('a dry run with the audit sink down answers 500 and runs nothing', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(3));
    const res = await withAudits(async () => post(appWith('admin', { thinBackfill: w }), { dryRun: true, scope: 'all' }), true);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'mission_control_read_error' });
    expect(w.calls).toHaveLength(0);
  });
});

describe('the confirm: a canary of one, then the rest, then nothing', () => {
  it('limit 1 writes the first listed row only (paused first, oldest first, as 0201 orders them)', async () => {
    vi.stubEnv(SWITCH, 'true');
    const all = rows(4, 2);
    const w = world(all);
    const out = await withAudits(async (audits) => {
      const res = await post(appWith('admin', { thinBackfill: w }), { dryRun: false, scope: 'all', limit: 1 });
      return { res, audits };
    });
    expect(out.res.status).toBe(200);
    expect(validateSchema(out.res.body, schemaFor('200'), SPEC)).toEqual([]);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]).toMatchObject({ link: all[0].applicationLinkId, session: all[0].sessionId, actor: ADMIN_ID, opts: { dryRun: false, allowPausedMapping: true } });
    expect(out.res.body.listed.rows).toBe(4);
    expect(out.res.body.processed).toMatchObject({ rows: 1, byMappingStatus: { enabled: 0, paused: 1 } });
    expect(out.res.body.results).toEqual({ inserted: 1 });
    expect(out.res.body.limit).toBe(1);
    // Two audit rows: before (fail-closed) and after, both counts only.
    expect(out.audits.map((a) => [a.event, (a.metadata as { phase: string }).phase])).toEqual([
      ['resource.update', 'start'], ['resource.update', 'done'],
    ]);
    expect((out.audits[1].metadata as { results: unknown }).results).toEqual({ inserted: 1 });
    expect(JSON.stringify(out.audits)).not.toMatch(/7b2b000/);
    expect(JSON.stringify(out.res.body)).not.toMatch(UUID_RE);
  });

  it('then the rest, and a repeat lists nothing and enqueues nothing', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(6, 3));
    const app = appWith('admin', { thinBackfill: w });
    await withAudits(async () => {
      expect((await post(app, { dryRun: false, scope: 'all', limit: 1 })).body.results).toEqual({ inserted: 1 });
      const rest = await post(app, { dryRun: false, scope: 'all' });
      expect(rest.body.listed.rows).toBe(5);
      expect(rest.body.results).toEqual({ inserted: 5 });
      const again = await post(app, { dryRun: false, scope: 'all' });
      expect(again.status).toBe(200);
      expect(again.body.listed.rows).toBe(0);
      expect(again.body.processed.rows).toBe(0);
      expect(again.body.results).toEqual({});
      const dry = await post(app, { dryRun: true, scope: 'all' });
      expect(dry.body.listed.rows).toBe(0);
    });
    expect(w.calls).toHaveLength(6);
    expect(new Set(w.calls.map((c) => c.link)).size).toBe(6);
  });

  it('counts each refusal by its code, and a throw on one row does not stop the others', async () => {
    vi.stubEnv(SWITCH, 'true');
    const all = rows(4);
    const w = world(all, (row) => {
      if (row === all[1]) return 'mapping_inactive';
      if (row === all[2]) throw new Error(`ashby_scorecard_enqueue_error ${row.applicationLinkId}`);
      return 'inserted';
    });
    const res = await withAudits(async () => post(appWith('admin', { thinBackfill: w }), { dryRun: false, scope: 'all' }));
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual({ inserted: 2, mapping_inactive: 1, enqueue_error: 1 });
    expect(JSON.stringify(res.body)).not.toMatch(UUID_RE);
  });

  it('with the audit sink down a confirm answers 500 and enqueues nothing', async () => {
    vi.stubEnv(SWITCH, 'true');
    const w = world(rows(3));
    const res = await withAudits(async () => post(appWith('admin', { thinBackfill: w }), { dryRun: false, scope: 'all' }), true);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'mission_control_action_error' });
    expect(w.calls).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
describe('thin-scorecard-backfill module', () => {
  const raw = (over: Record<string, unknown> = {}) => ({
    application_link_id: id(1, 1), session_id: id(2, 1), mapping_status: 'paused', recommendation: 'reject',
    in_ai_stage: true, answered_none: false, ...over,
  });

  it('parses the 0201 rows', () => {
    expect(parseThinBackfillRows([raw()])).toEqual([{
      applicationLinkId: id(1, 1), sessionId: id(2, 1), mappingStatus: 'paused', recommendation: 'reject', inAiStage: true, answeredNone: false,
    }]);
    expect(parseThinBackfillRows([])).toEqual([]);
  });

  it.each([
    ['not an array', { rows: [] }],
    ['a bad link id', [raw({ application_link_id: 'link-1' })]],
    ['no session', [raw({ session_id: null })]],
    ['a drift mapping', [raw({ mapping_status: 'drift' })]],
    ['no verdict', [raw({ recommendation: null })]],
    ['human_review', [raw({ recommendation: 'human_review' })]],
  ])('refuses %s with a fixed code, never the row', (_label, data) => {
    expect(() => parseThinBackfillRows(data)).toThrow(/^ashby_thin_backfill_read_error$/);
  });

  it('reads through the 0201 function with its two arguments, and hides a database error', async () => {
    const rpc = vi.fn(async () => ({ data: [raw()], error: null }));
    expect(await readThinBackfillRows({ rpc }, true, 201)).toHaveLength(1);
    expect(rpc).toHaveBeenCalledWith('ashby_thin_scorecard_backfill_rows', { p_include_paused: true, p_limit: 201 });
    const broken = vi.fn(async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }));
    await expect(readThinBackfillRows({ rpc: broken }, false, 1)).rejects.toThrow(/^ashby_thin_backfill_read_error$/);
  });

  it('counts by mapping status, by verdict, in Hello Christy and answered none', () => {
    expect(countThinBackfillRows(rows(6, 1))).toEqual({
      rows: 6, byMappingStatus: { enabled: 5, paused: 1 }, byVerdict: { advance: 2, hold: 2, reject: 2 }, inAiStage: 3, answeredNone: 2,
    });
    expect(countThinBackfillRows([])).toEqual({
      rows: 0, byMappingStatus: { enabled: 0, paused: 0 }, byVerdict: { advance: 0, hold: 0, reject: 0 }, inAiStage: 0, answeredNone: 0,
    });
  });

  it('runs one row at a time, in order, and never lets a status code carry free text', async () => {
    let active = 0;
    let most = 0;
    const order: string[] = [];
    const results = await runThinBackfill(rows(3), async (link) => {
      active += 1; most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 1));
      order.push(link);
      active -= 1;
      return { status: link === id(1, 3) ? 'Some Free Text' : 'inserted' };
    }, { dryRun: false, allowPausedMapping: true });
    expect(most).toBe(1);
    expect(order).toEqual([id(1, 1), id(1, 2), id(1, 3)]);
    expect({ ...results }).toEqual({ inserted: 2, unknown_status: 1 });
  });
});
