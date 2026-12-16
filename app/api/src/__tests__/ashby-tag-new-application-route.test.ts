/**
 * 0212 — the Christy tag backfill for people already waiting on a newer application:
 *   POST /api/integrations/ashby/mission-control/tags/new-application-backfill
 *
 * Admin only. The body is exactly { dryRun, scope, limit? }. The list is the 0212 function (here an
 * injected reader); each listed row runs, one at a time, through the live path's tag seam (here an
 * injected enqueue). A dry run enqueues nothing; either switch off answers 409 and lists nothing; more
 * than 200 rows answers 409; a read failure (also before 0212 is applied) is a clean 500. Answers and
 * audit rows carry counts only.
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
  countHoldReleaseRows,
  countNewApplicationBackfillRows,
  parseHoldReleaseRows,
  readHoldReleaseRows,
  releaseHoldThrough,
  runHoldRelease,
  type HoldReleaseRow,
  NEW_APPLICATION_BACKFILL_MAX_ROWS,
  parseNewApplicationBackfillRows,
  readNewApplicationBackfillRows,
  runNewApplicationBackfill,
  type NewApplicationBackfillRow,
} from '../integrations/ashby/new-application-tag-backfill.js';
import { parseYamlDocument, validateSchema, type YMap } from './support/openapi-schema.js';

const SPEC = parseYamlDocument(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../openapi/openapi.yaml'), 'utf8'));
const OPERATION = ((SPEC.paths as YMap)['/api/integrations/ashby/mission-control/tags/new-application-backfill'] as YMap).post as YMap;
const schemaFor = (status: string) =>
  ((((OPERATION.responses as YMap)[status] as YMap).content as YMap)['application/json'] as YMap).schema;

const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function switches(tags = 'true', clear = 'true', phone = 'true') {
  vi.stubEnv('ASHBY_RECOMMENDATION_TAGS_ENABLED', tags);
  vi.stubEnv('ASHBY_TAG_CLEAR_ON_NEW_APPLICATION', clear);
  vi.stubEnv('PHONE_SCREENING_ENABLED', phone);
}
afterEach(() => vi.unstubAllEnvs());

function id(n: number): string {
  return `7c2c0001-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/** n made-up rows: the first `paused` on paused mappings (0212 lists those first), then enabled. */
function rows(n: number, paused = 0): NewApplicationBackfillRow[] {
  return Array.from({ length: n }, (_, i) => ({
    applicationLinkId: id(i + 1),
    mappingStatus: i < paused ? 'paused' as const : 'enabled' as const,
    oldResult: (['reject', 'select', 'borderline', 'not_interested', 'no_verdict'] as const)[i % 5],
    alreadyEnqueued: false,
  }));
}

function hid(n: number): string {
  return `7c2c0002-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/** Holds: `releasable` with no reason, then one of each skip reason (0212 lists releasable first). */
function holdRows(releasable: number): HoldReleaseRow[] {
  const skips = ['same_job_duplicate', 'application_closed', 'job_not_live', 'not_active_in_hello_christy'] as const;
  return [
    ...Array.from({ length: releasable }, (_, i) => ({ engagementId: hid(i + 1), applicationLinkId: hid(100 + i), skipReason: null })),
    ...skips.map((r, i) => ({ engagementId: hid(50 + i), applicationLinkId: hid(150 + i), skipReason: r })),
  ];
}

/** The list and the seam over one world: an enqueued link is listed again, flagged and `duplicate`. */
function world(initial: NewApplicationBackfillRow[], seam?: (row: NewApplicationBackfillRow) => string,
               holds: HoldReleaseRow[] = holdRows(2)) {
  const releasedSet = new Set<string>();
  const releases: Array<{ eng: string; actor: string }> = [];
  const readHoldRows = vi.fn(async (limit: number) => holds.filter((h) => !releasedSet.has(h.engagementId)).slice(0, limit));
  const releaseFor = vi.fn((actor: string) => async (eng: string) => {
    releases.push({ eng, actor });
    if (releasedSet.has(eng)) return { status: 'not_held' };
    releasedSet.add(eng);
    return { status: 'ok', prerequisiteStatus: 'scheduled_next_window' };
  });
  const enqueued = new Set<string>();
  const calls: Array<{ link: string; opts: unknown; actor: string }> = [];
  const readRows = vi.fn(async (includePaused: boolean, limit: number) =>
    initial
      .filter((r) => includePaused || r.mappingStatus === 'enabled')
      .map((r) => ({ ...r, alreadyEnqueued: enqueued.has(r.applicationLinkId) }))
      .slice(0, limit));
  const enqueueFor = vi.fn((actor: string) => async (link: string, opts: { dryRun?: boolean; allowPausedMapping?: boolean }) => {
    calls.push({ link, opts, actor });
    const row = initial.find((r) => r.applicationLinkId === link)!;
    if (seam) return { status: seam(row) };
    if (enqueued.has(link)) return { status: 'duplicate' };
    if (opts.dryRun) return { status: 'would_enqueue' };
    enqueued.add(link);
    return { status: 'inserted' };
  });
  return { readRows, enqueueFor, readHoldRows, releaseFor, calls, enqueued, releases, releasedSet };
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

const post = (app: express.Express, body: unknown) => request(app).post('/mc/tags/new-application-backfill').send(body as object);

describe('admin only', () => {
  it.each(['interviewer', 'viewer', 'recruiter'])('%s is refused, and nothing is read or enqueued', async (role) => {
    switches();
    const w = world(rows(3));
    const app = appWith(role, { newApplicationBackfill: w });
    expect((await post(app, { dryRun: true, scope: 'all' })).status).toBe(403);
    expect((await post(app, { dryRun: false, scope: 'all' })).status).toBe(403);
    expect(w.readRows).not.toHaveBeenCalled();
    expect(w.enqueueFor).not.toHaveBeenCalled();
  });

  it('unauthenticated, or an admin with no user id, is refused', async () => {
    switches();
    const w = world(rows(3));
    expect((await post(appWith(null, { newApplicationBackfill: w }), { dryRun: true, scope: 'all' })).status).toBe(403);
    expect((await post(appWith('admin', { newApplicationBackfill: w }, null), { dryRun: true, scope: 'all' })).status).toBe(403);
    expect(w.readRows).not.toHaveBeenCalled();
  });
});

describe('the body and the switches', () => {
  it.each([
    ['empty', {}],
    ['no scope', { dryRun: true }],
    ['dryRun a string', { dryRun: 'true', scope: 'all' }],
    ['an unknown scope', { dryRun: true, scope: 'paused' }],
    ['an extra key', { dryRun: true, scope: 'all', force: true }],
    ['limit 0', { dryRun: true, scope: 'all', limit: 0 }],
    ['limit 201', { dryRun: true, scope: 'all', limit: 201 }],
    ['an array', [{ dryRun: true, scope: 'all' }]],
  ])('%s is 400, and nothing is read', async (_label, body) => {
    switches();
    const w = world(rows(3));
    const res = await post(appWith('admin', { newApplicationBackfill: w }), body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: 'invalid_new_application_backfill_request' });
    expect(w.readRows).not.toHaveBeenCalled();
  });

  it.each([
    ['false', 'true', 'recommendation_tags_off'],
    ['true', 'false', 'tag_clear_off'],
    ['true', '', 'tag_clear_off'],
  ])('tags %s / clear %j answers 409 %s and lists nothing', async (tags, clear, error) => {
    switches(tags, clear);
    const w = world(rows(3));
    const res = await post(appWith('admin', { newApplicationBackfill: w }), { dryRun: true, scope: 'all' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error });
    expect(w.readRows).not.toHaveBeenCalled();
  });

  it('more than 200 rows: 409 too_many, nothing runs', async () => {
    switches();
    const w = world(rows(NEW_APPLICATION_BACKFILL_MAX_ROWS + 3));
    const res = await withAudits(async () => post(appWith('admin', { newApplicationBackfill: w }), { dryRun: false, scope: 'all', limit: 1 }));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'too_many', max: 200 });
    expect(w.readRows).toHaveBeenCalledWith(true, 201);
    expect(w.enqueueFor).not.toHaveBeenCalled();
  });

  it('a read failure (0212 not applied yet) is a clean 500', async () => {
    switches();
    const readRows = vi.fn(async () => { throw new Error('PGRST202 screening_v2.ashby_new_application_tag_backfill_rows'); });
    const enqueueFor = vi.fn();
    const res = await post(appWith('admin', {
      newApplicationBackfill: { readRows, enqueueFor, readHoldRows: vi.fn(async () => []), releaseFor: vi.fn() },
    }), { dryRun: true, scope: 'all' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'mission_control_read_error' });
    expect(enqueueFor).not.toHaveBeenCalled();
  });
});

const SKIP0 = { same_job_duplicate: 0, application_closed: 0, job_not_live: 0, not_active_in_hello_christy: 0 };
const SKIP1 = { same_job_duplicate: 1, application_closed: 1, job_not_live: 1, not_active_in_hello_christy: 1 };

describe('the dry run writes nothing', () => {
  it('runs every row through both seams with dryRun, answers counts only, one read audit row', async () => {
    switches();
    const w = world(rows(5, 2));
    const out = await withAudits(async (audits) => ({
      res: await post(appWith('admin', { newApplicationBackfill: w }), { dryRun: true, scope: 'all' }),
      audits,
    }));
    expect(out.res.status).toBe(200);
    expect(validateSchema(out.res.body, schemaFor('200'), SPEC)).toEqual([]);
    const counts = {
      rows: 5, byMappingStatus: { enabled: 3, paused: 2 },
      byOldResult: { select: 1, borderline: 1, reject: 1, no_verdict: 1, not_interested: 1 }, alreadyEnqueued: 0,
    };
    expect(out.res.body).toEqual({
      ok: true, dryRun: true, scope: 'all', limit: null,
      tags: { listed: counts, processed: counts, results: { would_enqueue: 5 } },
      holds: {
        listed: { rows: 6, releasable: 2, skipped: SKIP1 },
        processed: 2, results: { would_release: 2 }, afterRelease: {},
      },
      summary: {
        tag_enqueued: 5, holds_released: 2,
        skipped: {
          hold_same_job_duplicate: 1, hold_application_closed: 1, hold_job_not_live: 1, hold_not_active_in_hello_christy: 1,
        },
      },
    });
    expect(w.enqueued.size).toBe(0);
    expect(w.releases).toEqual([]);
    expect(w.calls.map((c) => c.opts)).toEqual(Array(5).fill({ dryRun: true, allowPausedMapping: true }));
    expect(w.enqueueFor).toHaveBeenCalledWith(ADMIN_ID);
    expect(w.readHoldRows).toHaveBeenCalledWith(201);
    expect(out.audits).toHaveLength(1);
    expect(out.audits[0].event).toBe('resource.read');
    expect(out.audits[0].metadata).toMatchObject({
      resource: 'ashby_new_application_tag_backfill', phase: 'start', dry_run: true, listed_rows: 5, listed_paused: 2,
      listed_holds: 6, listed_releasable: 2, listed_skip_same_job_duplicate: 1, processed_releases: 2,
    });
    expect(JSON.stringify(out.res.body)).not.toMatch(UUID_RE);
    expect(JSON.stringify(out.audits)).not.toMatch(/7c2c000[12]/);
  });

  it('scope enabled reads enabled mappings only and never admits a paused one', async () => {
    switches();
    const w = world(rows(5, 2));
    const res = await withAudits(async () => post(appWith('admin', { newApplicationBackfill: w }), { dryRun: true, scope: 'enabled' }));
    expect(w.readRows).toHaveBeenCalledWith(false, 201);
    expect(res.body.tags.listed.rows).toBe(3);
    expect(w.calls.every((c) => (c.opts as { allowPausedMapping: boolean }).allowPausedMapping === false)).toBe(true);
  });
});

describe('the real run: a canary of one of each, then the rest, then nothing new', () => {
  it('limit 1 enqueues one tag and releases one hold; then the rest; a repeat enqueues and releases nothing', async () => {
    switches();
    const all = rows(4, 1);
    const w = world(all, undefined, holdRows(3));
    const app = appWith('admin', { newApplicationBackfill: w });
    await withAudits(async (audits) => {
      const canary = await post(app, { dryRun: false, scope: 'all', limit: 1 });
      expect(canary.status).toBe(200);
      expect(validateSchema(canary.body, schemaFor('200'), SPEC)).toEqual([]);
      expect(canary.body.tags.results).toEqual({ inserted: 1 });
      expect(canary.body.tags.processed).toMatchObject({ rows: 1, byMappingStatus: { enabled: 0, paused: 1 } });
      expect(canary.body.holds).toMatchObject({ processed: 1, results: { released: 1 }, afterRelease: { scheduled_next_window: 1 } });
      expect(canary.body.summary).toMatchObject({ tag_enqueued: 1, holds_released: 1 });
      expect(w.calls[0]).toMatchObject({ link: all[0].applicationLinkId, actor: ADMIN_ID, opts: { dryRun: false, allowPausedMapping: true } });
      expect(w.releases).toEqual([{ eng: hid(1), actor: ADMIN_ID }]);
      expect(audits.map((a) => [a.event, (a.metadata as { phase: string }).phase])).toEqual([
        ['resource.update', 'start'], ['resource.update', 'done'],
      ]);
      expect((audits[1].metadata as { hold_results: unknown }).hold_results).toEqual({ released: 1 });
      const rest = await post(app, { dryRun: false, scope: 'all' });
      expect(rest.body.tags.listed.alreadyEnqueued).toBe(1);
      expect(rest.body.tags.results).toEqual({ duplicate: 1, inserted: 3 });
      expect(rest.body.holds.listed).toEqual({ rows: 6, releasable: 2, skipped: SKIP1 });
      expect(rest.body.holds.results).toEqual({ released: 2 });
      expect(rest.body.summary).toEqual({
        tag_enqueued: 3, holds_released: 2,
        skipped: {
          tag_duplicate: 1, hold_same_job_duplicate: 1, hold_application_closed: 1, hold_job_not_live: 1,
          hold_not_active_in_hello_christy: 1,
        },
      });
      const again = await post(app, { dryRun: false, scope: 'all' });
      expect(again.body.tags.results).toEqual({ duplicate: 4 });
      expect(again.body.holds.listed.releasable).toBe(0);
      expect(again.body.holds.results).toEqual({});
      expect(JSON.stringify(audits)).not.toMatch(/7c2c000[12]/);
    });
    expect(w.enqueued.size).toBe(4);
    // Never a skipped hold, never twice.
    expect(w.releases.map((r) => r.eng).sort()).toEqual([hid(1), hid(2), hid(3)].sort());
  });

  it('with phone screening off nothing is released (the tags still run)', async () => {
    switches('true', 'true', 'false');
    const w = world(rows(2), undefined, holdRows(2));
    const res = await withAudits(async () => post(appWith('admin', { newApplicationBackfill: w }), { dryRun: false, scope: 'all' }));
    expect(res.body.tags.results).toEqual({ inserted: 2 });
    expect(res.body.holds.results).toEqual({ phone_screening_off: 2 });
    expect(res.body.summary.holds_released).toBe(0);
    expect(res.body.summary.skipped.hold_phone_screening_off).toBe(2);
    expect(w.releases).toEqual([]);
  });

  it('counts each refusal by its code; a throw on one row does not stop the others', async () => {
    switches();
    const all = rows(4);
    const w = world(all, (row) => {
      if (row === all[1]) return 'not_superseded';
      if (row === all[2]) throw new Error(`boom ${row.applicationLinkId}`);
      return 'inserted';
    }, holdRows(0));
    const res = await withAudits(async () => post(appWith('admin', { newApplicationBackfill: w }), { dryRun: false, scope: 'all' }));
    expect(res.body.tags.results).toEqual({ inserted: 2, not_superseded: 1, enqueue_error: 1 });
    expect(res.body.holds.listed.skipped).toEqual(SKIP1);
    expect(JSON.stringify(res.body)).not.toMatch(UUID_RE);
  });

  it('more than 200 holds: 409 too_many, nothing runs', async () => {
    switches();
    const w = world(rows(1), undefined, holdRows(201));
    const res = await withAudits(async () => post(appWith('admin', { newApplicationBackfill: w }), { dryRun: false, scope: 'all' }));
    expect(res.status).toBe(409);
    expect(w.enqueueFor).not.toHaveBeenCalled();
    expect(w.releaseFor).not.toHaveBeenCalled();
  });

  it('with the audit sink down: 500 and nothing enqueued or released', async () => {
    switches();
    const w = world(rows(3));
    const res = await withAudits(async () => post(appWith('admin', { newApplicationBackfill: w }), { dryRun: false, scope: 'all' }), true);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'mission_control_action_error' });
    expect(w.calls).toHaveLength(0);
    expect(w.releases).toHaveLength(0);
  });
});

describe('the hold release module', () => {
  const raw = (over: Record<string, unknown> = {}) => ({
    engagement_id: hid(1), application_link_id: hid(2), skip_reason: null, ...over,
  });
  it('parses the 0212 hold rows', () => {
    expect(parseHoldReleaseRows([raw(), raw({ skip_reason: 'job_not_live' })])).toEqual([
      { engagementId: hid(1), applicationLinkId: hid(2), skipReason: null },
      { engagementId: hid(1), applicationLinkId: hid(2), skipReason: 'job_not_live' },
    ]);
    expect(() => parseHoldReleaseRows([raw({ skip_reason: 'maybe' })])).toThrow('ashby_hold_release_read_error');
    expect(() => parseHoldReleaseRows([raw({ engagement_id: 'x' })])).toThrow('ashby_hold_release_read_error');
    expect(() => parseHoldReleaseRows(null)).toThrow('ashby_hold_release_read_error');
    expect(countHoldReleaseRows([])).toEqual({ rows: 0, releasable: 0, skipped: SKIP0 });
  });
  it('reads the list and releases through 0114 with the admin id, hiding database errors', async () => {
    const rpc = vi.fn(async (name: string) => (name === 'ashby_cross_job_hold_release_rows'
      ? { data: [raw()], error: null }
      : { data: { status: 'ok', prerequisite_status: 'eligible' }, error: null }));
    expect(await readHoldReleaseRows({ rpc }, 201)).toHaveLength(1);
    expect(rpc).toHaveBeenCalledWith('ashby_cross_job_hold_release_rows', { p_limit: 201 });
    expect(await releaseHoldThrough({ rpc }, ADMIN_ID)(hid(1))).toEqual({ status: 'ok', prerequisiteStatus: 'eligible' });
    expect(rpc).toHaveBeenLastCalledWith('release_phone_identity_hold', expect.objectContaining({
      p_engagement_id: hid(1), p_actor_id: ADMIN_ID,
    }));
    const bad = vi.fn(async () => ({ data: null, error: { message: 'detail' } }));
    await expect(readHoldReleaseRows({ rpc: bad }, 1)).rejects.toThrow('ashby_hold_release_read_error');
    await expect(releaseHoldThrough({ rpc: bad }, ADMIN_ID)(hid(1))).rejects.toThrow('ashby_hold_release_error');
  });
  it('runs only the releasable rows; a throw is release_error and the run goes on', async () => {
    const rowsIn = holdRows(3);
    let n = 0;
    const out = await runHoldRelease(rowsIn, async () => {
      n += 1;
      if (n === 2) throw new Error('down');
      return { status: n === 3 ? 'not_held' : 'ok', prerequisiteStatus: 'eligible' };
    }, { dryRun: false, phoneScreeningOn: true });
    expect(out).toEqual({ results: { released: 1, release_error: 1, not_held: 1 }, afterRelease: { eligible: 1 } });
  });
});

describe('new-application-tag-backfill module', () => {
  const raw = (over: Record<string, unknown> = {}) => ({
    application_link_id: id(1), mapping_status: 'paused', superseded_status: 'ok', recommendation: 'reject',
    already_enqueued: false, ...over,
  });

  it('parses the 0212 rows and maps the old result', () => {
    expect(parseNewApplicationBackfillRows([raw()])).toEqual([
      { applicationLinkId: id(1), mappingStatus: 'paused', oldResult: 'reject', alreadyEnqueued: false },
    ]);
    expect(parseNewApplicationBackfillRows([raw({ recommendation: 'advance' })])[0].oldResult).toBe('select');
    expect(parseNewApplicationBackfillRows([raw({ recommendation: 'hold' })])[0].oldResult).toBe('borderline');
    expect(parseNewApplicationBackfillRows([raw({ recommendation: null })])[0].oldResult).toBe('no_verdict');
    expect(parseNewApplicationBackfillRows([raw({ superseded_status: 'not_interested', recommendation: null })])[0].oldResult)
      .toBe('not_interested');
  });

  it.each([
    ['not a list', null],
    ['a bad id', [raw({ application_link_id: 'x' })]],
    ['a drift mapping', [raw({ mapping_status: 'drift' })]],
    ['an unknown superseded status', [raw({ superseded_status: 'no_assessment' })]],
    ['an unknown verdict', [raw({ recommendation: 'maybe' })]],
  ])('refuses %s with a fixed code', (_label, data) => {
    expect(() => parseNewApplicationBackfillRows(data)).toThrow('ashby_new_application_backfill_read_error');
  });

  it('reads the 0212 function with the scope and limit, and hides a database error', async () => {
    const rpc = vi.fn(async () => ({ data: [raw()], error: null }));
    expect(await readNewApplicationBackfillRows({ rpc }, true, 201)).toHaveLength(1);
    expect(rpc).toHaveBeenCalledWith('ashby_new_application_tag_backfill_rows', { p_include_paused: true, p_limit: 201 });
    const bad = vi.fn(async () => ({ data: null, error: { message: 'detail' } }));
    await expect(readNewApplicationBackfillRows({ rpc: bad }, false, 1)).rejects.toThrow('ashby_new_application_backfill_read_error');
  });

  it('counts and runs', async () => {
    expect(countNewApplicationBackfillRows([]).rows).toBe(0);
    const out = await runNewApplicationBackfill(rows(2), async () => ({ status: 'Not A Code!' }), { dryRun: true, allowPausedMapping: false });
    expect(out).toEqual({ unknown_status: 2 });
  });
});
