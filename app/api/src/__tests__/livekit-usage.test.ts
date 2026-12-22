/**
 * GET /api/admin/livekit-usage and its helpers (PR-1 spec, rules R-A1..R-A11).
 *
 * Supabase is mocked; the route is driven over HTTP the way the other admin
 * route tests drive theirs: R-A1 through the real app (createApp: its auth
 * middleware gives 401, the admin router's boundary 403), every other rule
 * through the admin router mounted where app.ts mounts it (/api/admin) with
 * the signed-in user injected.
 *
 * The answer is memoised for 60 s per month inside the module, so each test
 * loads the router afresh (vi.resetModules) and the clock is pinned with fake
 * Date timers. The browser lane is chosen the way production chooses it: the
 * existing resolver browserLiveKitEndpoint() reads BROWSER_LIVEKIT_TARGET
 * ('r1' in production; anything else means LiveKit Cloud).
 *
 * Fixture defaults (spec section 7): settings Ship 150,000 / 5,000, 70 / 90,
 * start-up 19 s; now = 2026-12-10T12:00:00Z unless a test says otherwise.
 * Rule ids are in the test names; cases the spec states without a rule are X-A.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseYamlDocument, resolveRef, validateSchema, type YMap } from './support/openapi-schema.js';

const mocks = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
vi.mock('../lib/supabase.js', () => ({
  supabase: { from: mocks.from, rpc: mocks.rpc, auth: { getUser: vi.fn() }, storage: { from: vi.fn() } },
  RESUME_BUCKET: 'resumes_v2',
}));

// Each test loads the router afresh (and R-A1 the whole app): the first load is slow.
vi.setConfig({ testTimeout: 60_000 });

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC = parseYamlDocument(readFileSync(resolve(HERE, '../../openapi/openapi.yaml'), 'utf8'));
const ROUTE = '/api/admin/livekit-usage';
const NOW = '2026-12-10T12:00:00.000Z';
const PG_DETAIL = 'pg-internal-detail-7f3a permission denied for table livekit_usage_settings';
const REASONS = ['settings_error', 'settings_missing', 'meter_error', 'meter_status', 'browser_error', 'bad_number'];

type Row = Record<string, unknown>;
interface Answer {
  data: unknown;
  error: unknown;
}

/** What the database answers. */
interface World {
  settings: Answer;
  meter: Answer | (() => Answer | Promise<Answer>);
  /** Rows of v_webrtc_minutes_estimate; filtered by the route's own eq('month_start', ...). */
  view: Row[];
  viewError: unknown;
}

const SHIP: Row = {
  plan_label: 'ship',
  webrtc_allowance_minutes: 150000,
  sip_allowance_minutes: 5000,
  warn_percent: 70,
  alert_percent: 90,
};

function meter(over: Partial<Record<'sip_seconds' | 'webrtc_seconds' | 'cloud_calls' | 'live_calls', number>> = {}, month = '2026-12-01'): Row {
  return {
    status: 'ok',
    month_start: month,
    startup_seconds: 19,
    sip_seconds: 0,
    webrtc_seconds: 0,
    cloud_calls: 0,
    live_calls: 0,
    ...over,
  };
}

function world(over: Partial<World> = {}): World {
  return {
    settings: { data: { ...SHIP }, error: null },
    meter: { data: meter(), error: null },
    view: [],
    viewError: null,
    ...over,
  };
}

interface FromCall {
  table: string;
  select: string | null;
  eqs: Array<[string, unknown]>;
}

let current: World;
let fromCalls: FromCall[];
let rpcCalls: Array<{ fn: string; args: Row }>;

/** A PostgREST double with the verbs the route uses; unknown tables answer an empty result. */
function query(table: string) {
  const call: FromCall = { table, select: null, eqs: [] };
  fromCalls.push(call);
  const settle = async (): Promise<Answer> => {
    if (table === 'livekit_usage_settings') {
      const s = current.settings;
      const ok = call.eqs.some(([k, v]) => k === 'singleton' && v === true);
      return s.error ? s : { data: ok ? s.data : null, error: null };
    }
    if (table === 'v_webrtc_minutes_estimate') {
      if (current.viewError) return { data: null, error: current.viewError };
      const rows = current.view.filter((r) => call.eqs.every(([k, v]) => r[k] === v));
      return { data: rows[0] ?? null, error: null };
    }
    return { data: null, error: null };
  };
  const q = {
    select: (cols?: string) => {
      call.select = cols ?? '*';
      return q;
    },
    eq: (k: string, v: unknown) => {
      call.eqs.push([k, v]);
      return q;
    },
    limit: () => q,
    maybeSingle: () => settle(),
    single: () => settle(),
    then: (res: (v: Answer) => unknown, rej?: (e: unknown) => unknown) => settle().then(res, rej),
  };
  return q;
}

function install(w: World) {
  current = w;
  mocks.from.mockImplementation((table: string) => query(table));
  mocks.rpc.mockImplementation(async (fn: string, args: Row) => {
    rpcCalls.push({ fn, args });
    if (fn !== 'livekit_cloud_phone_usage') return { data: null, error: { message: `unexpected rpc ${fn}` } };
    return typeof current.meter === 'function' ? current.meter() : current.meter;
  });
}

/** The admin router, loaded afresh (a new memo), mounted where app.ts mounts it. */
async function routerApp(role: 'admin' | 'interviewer' | 'viewer' = 'admin') {
  const { adminRouter } = await import('../routes/admin.js');
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = { id: 'user-admin-1', appRole: role, aal: 'aal2', active: true };
    next();
  });
  app.use('/api/admin', adminRouter);
  return app;
}

/** One request on a freshly loaded router (no memo from an earlier request), at `at`. */
async function get(w: World, at: string = NOW) {
  vi.resetModules();
  install(w);
  vi.setSystemTime(new Date(at));
  return request(await routerApp()).get(ROUTE);
}

const minutes = (m: number) => Math.round(m * 60);
/** Seconds for a SIP percent of 5,000 and a WebRTC percent of 150,000. */
const sipAt = (pct: number) => minutes((pct / 100) * 5000);
const webrtcAt = (pct: number) => minutes((pct / 100) * 150000);

// ── Log capture: console and the process streams (the route may log either way). ──
let logged: string[];
function captureLogs() {
  logged = [];
  const keep = (...args: unknown[]) => {
    logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation(keep);
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    keep(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    keep(String(chunk));
    return true;
  }) as typeof process.stderr.write);
}
const unavailableLines = () => logged.filter((l) => l.includes('livekit_usage_unavailable'));

const savedTarget = process.env.BROWSER_LIVEKIT_TARGET;

beforeEach(() => {
  vi.resetModules();
  mocks.from.mockReset();
  mocks.rpc.mockReset();
  fromCalls = [];
  rpcCalls = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  // Production: the browser runs on the R1 server, so the browser estimate is not read.
  process.env.BROWSER_LIVEKIT_TARGET = 'r1';
  captureLogs();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedTarget === undefined) delete process.env.BROWSER_LIVEKIT_TARGET;
  else process.env.BROWSER_LIVEKIT_TARGET = savedTarget;
});

// ════════════════════════════════════════════════════════════════════
// R-A1 access
// ════════════════════════════════════════════════════════════════════

describe('R-A1 admin only', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';

  async function realApp(appRole: 'admin' | 'interviewer' | 'viewer') {
    const { createApp } = await import('../app.js');
    const { mockAuthGetUser } = await import('../lib/auth.js');
    const { MemoryRateLimitStore, setRateLimitStore } = await import('../lib/rate-limit.js');
    const { setAuditSink } = await import('../lib/audit.js');
    setRateLimitStore(new MemoryRateLimitStore(1000));
    setAuditSink(() => {});
    const user = {
      id: `user-${appRole}-0000-0000-000000000001`,
      email: `${appRole}@example.com`,
      aal: 'aal2' as const,
      active: true,
      appRole,
      orgId: 'org-1',
    };
    return createApp({ authDeps: { getUser: mockAuthGetUser(user as never, JWT) } });
  }

  it('R-A1 interviewer -> 403, no session -> 401, admin -> 200; refused callers read nothing', async () => {
    install(world());
    const interviewer = await request(await realApp('interviewer')).get(ROUTE).set('Authorization', `Bearer ${JWT}`);
    expect(interviewer.status).toBe(403);
    const anonymous = await request(await realApp('admin')).get(ROUTE);
    expect(anonymous.status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(fromCalls.filter((c) => c.table === 'livekit_usage_settings')).toHaveLength(0);

    const admin = await request(await realApp('admin')).get(ROUTE).set('Authorization', `Bearer ${JWT}`);
    expect(admin.status).toBe(200);
    expect(admin.body.state).toBe('ok');
  });

  it('X-A1 a viewer is refused 403 and reads nothing', async () => {
    install(world());
    const viewer = await request(await realApp('viewer')).get(ROUTE).set('Authorization', `Bearer ${JWT}`);
    expect(viewer.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('X-A1 the admin router boundary itself refuses an interviewer (no route-local bypass)', async () => {
    install(world());
    const app = await routerApp('interviewer');
    const res = await request(app).get(ROUTE);
    expect(res.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════════════════════════════════════════
// The ok answer
// ════════════════════════════════════════════════════════════════════

describe('the ok answer', () => {
  it('X-A the spec example, field for field (Dec 22 09:00 UTC)', async () => {
    const res = await get(
      world({ meter: { data: meter({ sip_seconds: minutes(2942), webrtc_seconds: minutes(5113), cloud_calls: 4583, live_calls: 2 }), error: null } }),
      '2026-12-22T09:00:00.000Z',
    );
    expect(res.status).toBe(200);
    // projected = percent x (31 days / 21.375 days elapsed). SIP: 58.84 x 1.45029 = 85.3 (amendment A2).
    // Shown percents are rounded down (A1): 58.84 -> 58.8, 3.4087 -> 3.4.
    expect(res.body).toEqual({
      state: 'ok',
      month_start: '2026-12-01',
      computed_at: '2026-12-22T09:00:00.000Z',
      plan_label: 'ship',
      warn_percent: 70,
      alert_percent: 90,
      level: 'ok',
      worst_meter: 'sip',
      webrtc: {
        used_minutes: 5113,
        phone_minutes: 5113,
        browser_minutes: 0,
        allowance_minutes: 150000,
        percent: 3.4,
        projected_percent: 4.9,
      },
      sip: {
        used_minutes: 2942,
        allowance_minutes: 5000,
        percent: 58.8,
        projected_percent: 85.3,
      },
      cloud_calls: 4583,
      live_calls: 2,
      startup_seconds: 19,
    });
  });

  it('X-A asks the meter for the UTC month and the request instant, and reads the settings singleton', async () => {
    await get(world());
    expect(rpcCalls).toEqual([
      { fn: 'livekit_cloud_phone_usage', args: { p_month_start: '2026-12-01', p_now: NOW } },
    ]);
    const settings = fromCalls.filter((c) => c.table === 'livekit_usage_settings');
    expect(settings).toHaveLength(1);
    expect(settings[0]!.eqs).toEqual([['singleton', true]]);
    for (const col of ['plan_label', 'webrtc_allowance_minutes', 'sip_allowance_minutes', 'warn_percent', 'alert_percent']) {
      expect(settings[0]!.select).toContain(col);
    }
  });

  it('X-A used minutes are seconds / 60 rounded to one decimal', async () => {
    const res = await get(world({ meter: { data: meter({ sip_seconds: 209994, webrtc_seconds: 301 }), error: null } }));
    expect(res.body.sip.used_minutes).toBe(3499.9);
    expect(res.body.webrtc.used_minutes).toBe(5);
    expect(res.body.webrtc.phone_minutes).toBe(5);
  });

  it('X-A an empty month: zeros, level ok, worst meter sip (the tie rule)', async () => {
    const res = await get(world());
    expect(res.body.level).toBe('ok');
    expect(res.body.worst_meter).toBe('sip');
    expect(res.body.sip.percent).toBe(0);
    expect(res.body.webrtc.percent).toBe(0);
    expect(res.body.cloud_calls).toBe(0);
    expect(res.body.live_calls).toBe(0);
  });

  it('X-A the allowances, thresholds and plan come from the settings row (a downgrade to Build)', async () => {
    const res = await get(
      world({
        settings: {
          data: { plan_label: 'build', webrtc_allowance_minutes: 5000, sip_allowance_minutes: 1000, warn_percent: 60, alert_percent: 80 },
          error: null,
        },
        // SIP 650 of 1,000 = 65 % (warn at 60); WebRTC 2,000 of 5,000 = 40 %.
        meter: { data: meter({ sip_seconds: minutes(650), webrtc_seconds: minutes(2000) }), error: null },
      }),
    );
    expect(res.body.plan_label).toBe('build');
    expect(res.body.warn_percent).toBe(60);
    expect(res.body.alert_percent).toBe(80);
    expect(res.body.sip.allowance_minutes).toBe(1000);
    expect(res.body.webrtc.allowance_minutes).toBe(5000);
    expect(res.body.sip.percent).toBe(65);
    expect(res.body.webrtc.percent).toBe(40);
    expect(res.body.level).toBe('warn');
    expect(res.body.worst_meter).toBe('sip');
  });

  it('X-A an ok answer logs no unavailable line', async () => {
    await get(world({ meter: { data: meter({ sip_seconds: sipAt(50) }), error: null } }));
    expect(unavailableLines()).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════════════
// R-A2 .. R-A4 levels and the worst meter
// ════════════════════════════════════════════════════════════════════

describe('R-A2 the SIP thresholds', () => {
  it('R-A2 sip_seconds 210,000 (3,500 min) -> percent 70, warn, worst sip', async () => {
    const res = await get(world({ meter: { data: meter({ sip_seconds: 210000 }), error: null } }));
    expect(res.status).toBe(200);
    expect(res.body.sip.used_minutes).toBe(3500);
    expect(res.body.sip.allowance_minutes).toBe(5000);
    expect(res.body.sip.percent).toBe(70);
    expect(res.body.level).toBe('warn');
    expect(res.body.worst_meter).toBe('sip');
  });

  it('R-A2 3,499.9 min -> ok', async () => {
    const res = await get(world({ meter: { data: meter({ sip_seconds: 209994 }), error: null } }));
    expect(res.body.sip.used_minutes).toBe(3499.9);
    expect(res.body.level).toBe('ok');
  });

  it('R-A2 4,500 min -> alert', async () => {
    const res = await get(world({ meter: { data: meter({ sip_seconds: minutes(4500) }), error: null } }));
    expect(res.body.sip.percent).toBe(90);
    expect(res.body.level).toBe('alert');
    expect(res.body.worst_meter).toBe('sip');
  });

  it('R-A2 5,000 min -> over', async () => {
    const res = await get(world({ meter: { data: meter({ sip_seconds: minutes(5000) }), error: null } }));
    expect(res.body.sip.percent).toBe(100);
    expect(res.body.level).toBe('over');
  });

  it('R-A2 6,000 min -> over, percent 120', async () => {
    const res = await get(world({ meter: { data: meter({ sip_seconds: minutes(6000) }), error: null } }));
    expect(res.body.sip.percent).toBe(120);
    expect(res.body.sip.used_minutes).toBe(6000);
    expect(res.body.level).toBe('over');
  });

  it.each([
    ['A1 SIP 89.96 % -> percent 89.9 (rounded down), level warn', 4498, 89.9, 'warn'],
    ['A1 SIP 99.96 % -> percent 99.9 (rounded down), level alert', 4998, 99.9, 'alert'],
    ['A1 SIP exactly 70 % -> percent 70, level warn', 3500, 70, 'warn'],
    ['A1 SIP exactly 90 % -> percent 90, level alert', 4500, 90, 'alert'],
    ['A1 SIP exactly 100 % -> percent 100, level over', 5000, 100, 'over'],
    ['X-A1 SIP 100.02 % -> percent 100, level over', 5001, 100, 'over'],
    ['X-A1 SIP 69.998 % (3,499.9 min) -> percent 69.9, level ok', 3499.9, 69.9, 'ok'],
  ])('%s', async (_label, sipMinutes, shown, level) => {
    const res = await get(world({ meter: { data: meter({ sip_seconds: minutes(sipMinutes) }), error: null } }));
    expect(res.body.sip.percent).toBe(shown);
    expect(res.body.level).toBe(level);
  });
});

describe('R-A3 the higher meter decides', () => {
  it('R-A3 WebRTC 80 % and SIP 75 % -> warn, worst webrtc', async () => {
    const res = await get(world({ meter: { data: meter({ webrtc_seconds: webrtcAt(80), sip_seconds: sipAt(75) }), error: null } }));
    expect(res.body.webrtc.percent).toBe(80);
    expect(res.body.sip.percent).toBe(75);
    expect(res.body.level).toBe('warn');
    expect(res.body.worst_meter).toBe('webrtc');
  });

  it('R-A3 WebRTC 95 % and SIP 75 % -> alert, worst webrtc', async () => {
    const res = await get(world({ meter: { data: meter({ webrtc_seconds: webrtcAt(95), sip_seconds: sipAt(75) }), error: null } }));
    expect(res.body.level).toBe('alert');
    expect(res.body.worst_meter).toBe('webrtc');
  });

  it('R-A3 equal percents -> worst sip', async () => {
    const res = await get(world({ meter: { data: meter({ webrtc_seconds: webrtcAt(75), sip_seconds: sipAt(75) }), error: null } }));
    expect(res.body.webrtc.percent).toBe(75);
    expect(res.body.sip.percent).toBe(75);
    expect(res.body.level).toBe('warn');
    expect(res.body.worst_meter).toBe('sip');
  });

  it('X-A3 WebRTC over and SIP warn -> over, worst webrtc', async () => {
    const res = await get(world({ meter: { data: meter({ webrtc_seconds: webrtcAt(100), sip_seconds: sipAt(75) }), error: null } }));
    expect(res.body.level).toBe('over');
    expect(res.body.worst_meter).toBe('webrtc');
  });

  it('X-A3 WebRTC exactly 70 % alone -> warn, worst webrtc', async () => {
    const res = await get(world({ meter: { data: meter({ webrtc_seconds: webrtcAt(70) }), error: null } }));
    expect(res.body.webrtc.percent).toBe(70);
    expect(res.body.level).toBe('warn');
    expect(res.body.worst_meter).toBe('webrtc');
  });

  it('X-A3 the worst meter is chosen on unrounded percents (WebRTC 75.04 % beats SIP 75.0 %)', async () => {
    // WebRTC 112,560 / 150,000 = 75.04 % (shown 75, rounded down), SIP 3,750 / 5,000 = 75 %: not a tie.
    const res = await get(world({ meter: { data: meter({ webrtc_seconds: minutes(112560), sip_seconds: sipAt(75) }), error: null } }));
    expect(res.body.webrtc.percent).toBe(75);
    expect(res.body.sip.percent).toBe(75);
    expect(res.body.worst_meter).toBe('webrtc');
  });
});

describe('R-A4 the level uses the unrounded percent', () => {
  it('R-A4 SIP 69.96 % -> shown 69.9 (rounded down, A1), level ok', async () => {
    const res = await get(world({ meter: { data: meter({ sip_seconds: minutes(3498) }), error: null } }));
    expect(res.body.sip.percent).toBe(69.9);
    expect(res.body.level).toBe('ok');
    expect(res.body.worst_meter).toBe('sip');
  });

  it('X-A4 WebRTC 69.96 % -> shown 69.9, level ok as well', async () => {
    const res = await get(world({ meter: { data: meter({ webrtc_seconds: minutes(104940) }), error: null } }));
    expect(res.body.webrtc.percent).toBe(69.9);
    expect(res.body.level).toBe('ok');
    expect(res.body.worst_meter).toBe('webrtc');
  });
});

// ════════════════════════════════════════════════════════════════════
// R-A5 browser minutes
// ════════════════════════════════════════════════════════════════════

describe('R-A5 browser minutes count only when the browser runs on LiveKit Cloud', () => {
  const VIEW_ROW = { month_start: '2026-12-01', r1_minutes: 100, phone_minutes: 999, legacy_browser_minutes: 20, estimated_minutes: 1287 };

  it("R-A5 target 'r1' -> the view is not read, browser_minutes 0", async () => {
    process.env.BROWSER_LIVEKIT_TARGET = 'r1';
    const res = await get(world({ view: [VIEW_ROW], meter: { data: meter({ webrtc_seconds: minutes(5113) }), error: null } }));
    expect(fromCalls.map((c) => c.table)).not.toContain('v_webrtc_minutes_estimate');
    expect(res.body.webrtc.browser_minutes).toBe(0);
    expect(res.body.webrtc.phone_minutes).toBe(5113);
    expect(res.body.webrtc.used_minutes).toBe(5113);
  });

  it("R-A5 target 'cloud' with {r1_minutes: 100, legacy_browser_minutes: 20} -> browser_minutes 120 added to WebRTC", async () => {
    delete process.env.BROWSER_LIVEKIT_TARGET;
    const res = await get(world({ view: [VIEW_ROW], meter: { data: meter({ webrtc_seconds: minutes(5113) }), error: null } }));
    expect(res.body.webrtc.browser_minutes).toBe(120);
    expect(res.body.webrtc.phone_minutes).toBe(5113);
    expect(res.body.webrtc.used_minutes).toBe(5233);
    // The view's own phone_minutes is never used: the phone figure is the meter's.
    const view = fromCalls.filter((c) => c.table === 'v_webrtc_minutes_estimate');
    expect(view).toHaveLength(1);
    expect(view[0]!.eqs).toEqual([['month_start', '2026-12-01']]);
    expect(view[0]!.select).toContain('r1_minutes');
    expect(view[0]!.select).toContain('legacy_browser_minutes');
  });

  it('R-A5 target cloud, view row missing -> browser_minutes 0', async () => {
    delete process.env.BROWSER_LIVEKIT_TARGET;
    const res = await get(world({ view: [], meter: { data: meter({ webrtc_seconds: minutes(5113) }), error: null } }));
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('ok');
    expect(res.body.webrtc.browser_minutes).toBe(0);
    expect(res.body.webrtc.used_minutes).toBe(5113);
  });

  it("X-A5 a view row of another month is not used", async () => {
    delete process.env.BROWSER_LIVEKIT_TARGET;
    const res = await get(world({ view: [{ ...VIEW_ROW, month_start: '2026-11-01' }] }));
    expect(res.body.webrtc.browser_minutes).toBe(0);
  });

  it('X-A5 browser minutes count toward the WebRTC percent and level', async () => {
    delete process.env.BROWSER_LIVEKIT_TARGET;
    // 104,880 phone + 120 browser = 105,000 of 150,000 = 70 %.
    const res = await get(world({ view: [VIEW_ROW], meter: { data: meter({ webrtc_seconds: minutes(104880) }), error: null } }));
    expect(res.body.webrtc.used_minutes).toBe(105000);
    expect(res.body.webrtc.percent).toBe(70);
    expect(res.body.level).toBe('warn');
    expect(res.body.worst_meter).toBe('webrtc');
  });

  it("X-A5 an unrecognised target value is Cloud (the resolver's rule), so the view is read", async () => {
    process.env.BROWSER_LIVEKIT_TARGET = 'R1';
    const res = await get(world({ view: [VIEW_ROW] }));
    expect(res.body.webrtc.browser_minutes).toBe(120);
  });
});

// ════════════════════════════════════════════════════════════════════
// R-A6 projection
// ════════════════════════════════════════════════════════════════════

describe('R-A6 the month-end projection', () => {
  const forty = () => world({ meter: { data: meter({ sip_seconds: sipAt(40) }), error: null } });

  it('R-A6 now = 2026-12-01T10:00:00Z -> projected_percent null for both meters', async () => {
    const res = await get(forty(), '2026-12-01T10:00:00.000Z');
    expect(res.body.state).toBe('ok');
    expect(res.body.sip.projected_percent).toBeNull();
    expect(res.body.webrtc.projected_percent).toBeNull();
    expect(res.body.sip.percent).toBe(40);
  });

  it('X-A6 23 h 59 min into the month -> still null', async () => {
    const res = await get(forty(), '2026-12-01T23:59:00.000Z');
    expect(res.body.sip.projected_percent).toBeNull();
    expect(res.body.webrtc.projected_percent).toBeNull();
  });

  it('R-A6 now = 2026-12-02T00:00:00Z (24 h) -> a number (40 % x 31 = 1240.0)', async () => {
    const res = await get(forty(), '2026-12-02T00:00:00.000Z');
    expect(typeof res.body.sip.projected_percent).toBe('number');
    expect(res.body.sip.projected_percent).toBe(1240);
    expect(res.body.webrtc.projected_percent).toBe(0);
  });

  it('R-A6 now = 2026-12-16T12:00:00Z (15.5 of 31 days) and SIP 40 % -> 80.0', async () => {
    const res = await get(forty(), '2026-12-16T12:00:00.000Z');
    expect(res.body.sip.projected_percent).toBe(80);
  });

  it('X-A6 a 30-day month: 2026-11-16T00:00:00Z (15 of 30 days), SIP 40 % -> 80.0', async () => {
    const w = world({ meter: { data: meter({ sip_seconds: sipAt(40) }, '2026-11-01'), error: null } });
    const res = await get(w, '2026-11-16T00:00:00.000Z');
    expect(res.body.month_start).toBe('2026-11-01');
    expect(res.body.sip.projected_percent).toBe(80);
  });

  it('X-A6 February: 2027-02-15T00:00:00Z (14 of 28 days), SIP 40 % -> 80.0', async () => {
    const w = world({ meter: { data: meter({ sip_seconds: sipAt(40) }, '2027-02-01'), error: null } });
    const res = await get(w, '2027-02-15T00:00:00.000Z');
    expect(res.body.month_start).toBe('2027-02-01');
    expect(res.body.sip.projected_percent).toBe(80);
  });

  it('X-A6 the projection is rounded to one decimal (WebRTC 3.4087 % at Dec 22 09:00 -> 4.9)', async () => {
    const res = await get(world({ meter: { data: meter({ webrtc_seconds: minutes(5113) }), error: null } }), '2026-12-22T09:00:00.000Z');
    expect(res.body.webrtc.projected_percent).toBe(4.9);
  });
});

// ════════════════════════════════════════════════════════════════════
// R-A7 unavailable
// ════════════════════════════════════════════════════════════════════

describe('R-A7 any failed read answers 200 unavailable with a fixed reason', () => {
  const pgError = { message: PG_DETAIL, code: '42501', details: PG_DETAIL, hint: PG_DETAIL };

  async function expectUnavailable(w: World, reason: string) {
    const res = await get(w);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'unavailable', month_start: '2026-12-01', computed_at: NOW, reason });
    expect(res.text).not.toContain('pg-internal-detail-7f3a');
    expect(res.text).not.toContain('permission denied');
    expect(res.headers['cache-control']).toBe('no-store');
    // One log line with the fixed reason code, never the error text.
    const lines = unavailableLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`livekit_usage_unavailable reason=${reason}`);
    expect(logged.join('\n')).not.toContain('pg-internal-detail-7f3a');
    return res;
  }

  it('R-A7 settings read error -> settings_error', async () => {
    await expectUnavailable(world({ settings: { data: null, error: pgError } }), 'settings_error');
  });

  it('R-A7 settings row null -> settings_missing', async () => {
    await expectUnavailable(world({ settings: { data: null, error: null } }), 'settings_missing');
  });

  it('R-A7 RPC error -> meter_error', async () => {
    await expectUnavailable(world({ meter: { data: null, error: pgError } }), 'meter_error');
  });

  it('R-A7 RPC {"status":"settings_missing"} -> meter_status', async () => {
    await expectUnavailable(world({ meter: { data: { status: 'settings_missing' }, error: null } }), 'meter_status');
  });

  it('X-A7 RPC {"status":"invalid_request"} -> meter_status', async () => {
    await expectUnavailable(world({ meter: { data: { status: 'invalid_request' }, error: null } }), 'meter_status');
  });

  it('X-A7 RPC answering null with no error -> meter_status', async () => {
    await expectUnavailable(world({ meter: { data: null, error: null } }), 'meter_status');
  });

  it('R-A7 view error while the browser is on Cloud -> browser_error', async () => {
    delete process.env.BROWSER_LIVEKIT_TARGET;
    await expectUnavailable(world({ viewError: pgError }), 'browser_error');
  });

  it('X-A7 a view error while the browser is on R1 changes nothing (the view is not read)', async () => {
    process.env.BROWSER_LIVEKIT_TARGET = 'r1';
    const res = await get(world({ viewError: pgError }));
    expect(res.body.state).toBe('ok');
  });

  it.each([
    ['R-A7 NaN SIP seconds -> bad_number', () => world({ meter: { data: meter({ sip_seconds: Number.NaN }), error: null } })],
    ['X-A7 NaN WebRTC seconds -> bad_number', () => world({ meter: { data: meter({ webrtc_seconds: Number.NaN }), error: null } })],
    ['X-A7 infinite SIP seconds -> bad_number', () => world({ meter: { data: meter({ sip_seconds: Number.POSITIVE_INFINITY }), error: null } })],
    ['X-A7 a NaN allowance in the settings -> bad_number', () =>
      world({ settings: { data: { ...SHIP, sip_allowance_minutes: Number.NaN }, error: null } })],
  ])('%s', async (_label, make) => {
    await expectUnavailable(make(), 'bad_number');
  });

  it('X-A7 a NaN browser figure while the browser is on Cloud -> bad_number', async () => {
    delete process.env.BROWSER_LIVEKIT_TARGET;
    await expectUnavailable(
      world({ view: [{ month_start: '2026-12-01', r1_minutes: Number.NaN, legacy_browser_minutes: 0 }] }),
      'bad_number',
    );
  });

  it('X-A7 a thrown meter read is a read error too: 200 unavailable, meter_error, no message', async () => {
    const w = world({
      meter: () => {
        throw new Error(PG_DETAIL);
      },
    });
    await expectUnavailable(w, 'meter_error');
  });

  it('X-A7 every reason is one of the six fixed codes', () => {
    expect(new Set(REASONS).size).toBe(6);
  });
});

// ════════════════════════════════════════════════════════════════════
// R-A8 the 60 s memo
// ════════════════════════════════════════════════════════════════════

describe('R-A8 the 60 s memo, keyed by month', () => {
  it('R-A8 two requests within 60 s for the same month -> one RPC call, the same answer', async () => {
    install(world({ meter: { data: meter({ sip_seconds: sipAt(50) }), error: null } }));
    const app = await routerApp();
    vi.setSystemTime(new Date(NOW));
    const first = await request(app).get(ROUTE);
    vi.setSystemTime(new Date(Date.parse(NOW) + 30_000));
    const second = await request(app).get(ROUTE);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(fromCalls.filter((c) => c.table === 'livekit_usage_settings')).toHaveLength(1);
    // The memo is returned as it was computed.
    expect(second.body).toEqual(first.body);
    expect(second.body.computed_at).toBe(NOW);
    expect(second.headers['cache-control']).toBe('no-store');
  });

  it('R-A8 after 60 s -> a second call', async () => {
    install(world());
    const app = await routerApp();
    vi.setSystemTime(new Date(NOW));
    await request(app).get(ROUTE);
    vi.setSystemTime(new Date(Date.parse(NOW) + 61_000));
    const second = await request(app).get(ROUTE);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(second.body.computed_at).toBe(new Date(Date.parse(NOW) + 61_000).toISOString());
  });

  it('X-A8 the edge: 59.999 s still memoised, exactly 60 s is no longer younger than 60 s', async () => {
    install(world());
    const app = await routerApp();
    vi.setSystemTime(new Date(NOW));
    await request(app).get(ROUTE);
    vi.setSystemTime(new Date(Date.parse(NOW) + 59_999));
    await request(app).get(ROUTE);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(Date.parse(NOW) + 60_000));
    await request(app).get(ROUTE);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
  });

  it('R-A8 an unavailable answer is not memoised: the next request reads again', async () => {
    const w = world({ meter: { data: null, error: { message: PG_DETAIL } } });
    install(w);
    const app = await routerApp();
    const first = await request(app).get(ROUTE);
    expect(first.body.state).toBe('unavailable');
    current.meter = { data: meter({ sip_seconds: sipAt(10) }), error: null };
    vi.setSystemTime(new Date(Date.parse(NOW) + 1_000));
    const second = await request(app).get(ROUTE);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(second.body.state).toBe('ok');
    expect(second.body.sip.percent).toBe(10);
  });

  it('X-A8 an unavailable settings read is not memoised either', async () => {
    install(world({ settings: { data: null, error: null } }));
    const app = await routerApp();
    expect((await request(app).get(ROUTE)).body.reason).toBe('settings_missing');
    current.settings = { data: { ...SHIP }, error: null };
    const second = await request(app).get(ROUTE);
    expect(second.body.state).toBe('ok');
    expect(fromCalls.filter((c) => c.table === 'livekit_usage_settings')).toHaveLength(2);
  });

  it('R-A8 a month change inside 60 s -> a new read for the new month', async () => {
    install(world({ meter: () => ({ data: meter({}, String(rpcCalls[rpcCalls.length - 1]!.args.p_month_start)), error: null }) }));
    const app = await routerApp();
    vi.setSystemTime(new Date('2026-11-30T23:59:30.000Z'));
    const nov = await request(app).get(ROUTE);
    vi.setSystemTime(new Date('2026-12-01T00:00:10.000Z'));
    const dec = await request(app).get(ROUTE);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(rpcCalls.map((c) => c.args.p_month_start)).toEqual(['2026-11-01', '2026-12-01']);
    expect(nov.body.month_start).toBe('2026-11-01');
    expect(dec.body.month_start).toBe('2026-12-01');
    expect(dec.body.computed_at).toBe('2026-12-01T00:00:10.000Z');
  });
});

// ════════════════════════════════════════════════════════════════════
// R-A9 .. R-A11
// ════════════════════════════════════════════════════════════════════

describe('R-A9 the UTC month', () => {
  it('R-A9 now = 2026-11-30T20:00:00Z (01:30 IST on 1 Dec) -> month_start 2026-11-01', async () => {
    const res = await get(world({ meter: { data: meter({}, '2026-11-01'), error: null } }), '2026-11-30T20:00:00.000Z');
    expect(res.body.month_start).toBe('2026-11-01');
    expect(rpcCalls[0]!.args).toEqual({ p_month_start: '2026-11-01', p_now: '2026-11-30T20:00:00.000Z' });
  });

  it('R-A9 monthStartUtc follows UTC, not IST', async () => {
    const { monthStartUtc } = await import('../lib/livekit-usage.js');
    expect(monthStartUtc(new Date('2026-11-30T20:00:00.000Z'))).toBe('2026-11-01');
    expect(monthStartUtc(new Date('2026-11-30T18:30:00.000Z'))).toBe('2026-11-01');
    expect(monthStartUtc(new Date('2026-12-01T00:00:00.000Z'))).toBe('2026-12-01');
    expect(monthStartUtc(new Date('2026-12-31T23:59:59.999Z'))).toBe('2026-12-01');
    expect(monthStartUtc(new Date('2027-01-01T00:00:00.000Z'))).toBe('2027-01-01');
  });
});

describe('levelFor (pure)', () => {
  it.each([
    [0, 'ok'],
    [69.99, 'ok'],
    [70, 'warn'],
    [89.99, 'warn'],
    [90, 'alert'],
    [99.99, 'alert'],
    [100, 'over'],
    [120, 'over'],
  ])('X-A levelFor(%s, 70, 90) -> %s', async (percent, level) => {
    const { levelFor } = await import('../lib/livekit-usage.js');
    expect(levelFor(percent, 70, 90)).toBe(level);
  });

  it('X-A levelFor follows the thresholds it is given', async () => {
    const { levelFor } = await import('../lib/livekit-usage.js');
    expect(levelFor(55, 50, 60)).toBe('warn');
    expect(levelFor(60, 50, 60)).toBe('alert');
    expect(levelFor(49.9, 50, 60)).toBe('ok');
  });
});

describe('R-A10 no caching by the browser or a proxy', () => {
  it('R-A10 the ok answer carries Cache-Control: no-store', async () => {
    const res = await get(world());
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('R-A10 the unavailable answer carries Cache-Control: no-store', async () => {
    const res = await get(world({ settings: { data: null, error: null } }));
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('R-A11 the answer matches the OpenAPI document', () => {
  function documented(): unknown {
    const op = ((SPEC.paths as YMap)[ROUTE] as YMap | undefined)?.get as YMap | undefined;
    expect(op, `${ROUTE} must be documented`).toBeDefined();
    const content = ((op!.responses as YMap)['200'] as YMap).content as YMap;
    const schema = (content['application/json'] as YMap).schema as YMap;
    return typeof schema.$ref === 'string' ? resolveRef(schema.$ref, SPEC) : schema;
  }

  it('R-A11 one object schema: additionalProperties false, required [state, month_start, computed_at], no oneOf', () => {
    const schema = documented() as Record<string, unknown>;
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect([...(schema.required as string[])].sort()).toEqual(['computed_at', 'month_start', 'state']);
    expect(schema.oneOf).toBeUndefined();
    expect(schema.anyOf).toBeUndefined();
    const props = Object.keys(schema.properties as Record<string, unknown>).sort();
    expect(props).toEqual(
      [
        'alert_percent',
        'cloud_calls',
        'computed_at',
        'level',
        'live_calls',
        'month_start',
        'plan_label',
        'reason',
        'sip',
        'startup_seconds',
        'state',
        'warn_percent',
        'webrtc',
        'worst_meter',
      ].sort(),
    );
  });

  it('R-A11 the ok shape validates (with and without a projection, with browser minutes)', async () => {
    const schema = documented();
    const bodies: unknown[] = [];
    bodies.push((await get(world({ meter: { data: meter({ sip_seconds: sipAt(72), webrtc_seconds: webrtcAt(3) }), error: null } }))).body);
    bodies.push((await get(world(), '2026-12-01T10:00:00.000Z')).body);
    delete process.env.BROWSER_LIVEKIT_TARGET;
    bodies.push(
      (await get(world({ view: [{ month_start: '2026-12-01', r1_minutes: 100, legacy_browser_minutes: 20 }] }))).body,
    );
    for (const body of bodies) {
      expect((body as { state: string }).state).toBe('ok');
      expect(validateSchema(body, schema, SPEC)).toEqual([]);
    }
  });

  it('R-A11 the unavailable shape validates', async () => {
    const schema = documented();
    for (const w of [world({ settings: { data: null, error: null } }), world({ meter: { data: null, error: { message: 'x' } } })]) {
      const body = (await get(w)).body;
      expect(body.state).toBe('unavailable');
      expect(validateSchema(body, schema, SPEC)).toEqual([]);
    }
  });

  it('X-A11 the schema refuses a field it does not document (the check has teeth)', () => {
    const schema = documented();
    expect(
      validateSchema({ state: 'unavailable', month_start: '2026-12-01', computed_at: NOW, reason: 'meter_error', error: PG_DETAIL }, schema, SPEC)
        .length,
    ).toBeGreaterThan(0);
  });
});

// ════════════════════════════════════════════════════════════════════
// A7 one in-flight read per month on the server
// ════════════════════════════════════════════════════════════════════

/** A gate the meter waits on, opened by the test. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { opened, open };
}

/** Polls on real timers (only Date is faked) until `cond` holds. */
async function until(cond: () => boolean, label: string) {
  for (let i = 0; i < 500; i += 1) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Lets a request that is already sent reach the handler and park on the shared read. */
const settleTime = () => new Promise((r) => setTimeout(r, 300));

describe('A7 one read at a time per month', () => {
  it('A7 two calls at the same moment with an empty memo -> one RPC call, both get the same answer', async () => {
    vi.resetModules();
    const g = gate();
    install(
      world({
        meter: async () => {
          await g.opened;
          return { data: meter({ sip_seconds: sipAt(40) }), error: null };
        },
      }),
    );
    vi.setSystemTime(new Date(NOW));
    const app = await routerApp();
    const first = request(app).get(ROUTE).then((r) => r);
    const second = request(app).get(ROUTE).then((r) => r);
    await until(() => mocks.rpc.mock.calls.length >= 1, 'the first RPC call');
    await settleTime();
    g.open();
    const [a, b] = await Promise.all([first, second]);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.state).toBe('ok');
    expect(a.body.sip.percent).toBe(40);
    expect(b.body).toEqual(a.body);
  });

  it('A7 a shared read that ends unavailable is not kept: a call after it settles reads again', async () => {
    vi.resetModules();
    const g = gate();
    install(
      world({
        meter: async () => {
          await g.opened;
          return { data: null, error: { message: PG_DETAIL } };
        },
      }),
    );
    vi.setSystemTime(new Date(NOW));
    const app = await routerApp();
    const first = request(app).get(ROUTE).then((r) => r);
    const second = request(app).get(ROUTE).then((r) => r);
    await until(() => mocks.rpc.mock.calls.length >= 1, 'the first RPC call');
    await settleTime();
    g.open();
    const [a, b] = await Promise.all([first, second]);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(a.body).toMatchObject({ state: 'unavailable', reason: 'meter_error' });
    expect(b.body).toMatchObject({ state: 'unavailable', reason: 'meter_error' });

    current.meter = { data: meter({ sip_seconds: sipAt(10) }), error: null };
    vi.setSystemTime(new Date(Date.parse(NOW) + 1_000));
    const third = await request(app).get(ROUTE);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(third.body.state).toBe('ok');
    expect(third.body.sip.percent).toBe(10);
  });

  it('X-A7 an ok shared read is answered to both callers and then memoised (no third RPC within 60 s)', async () => {
    vi.resetModules();
    const g = gate();
    install(
      world({
        meter: async () => {
          await g.opened;
          return { data: meter({ sip_seconds: sipAt(40) }), error: null };
        },
      }),
    );
    vi.setSystemTime(new Date(NOW));
    const app = await routerApp();
    const first = request(app).get(ROUTE).then((r) => r);
    const second = request(app).get(ROUTE).then((r) => r);
    await until(() => mocks.rpc.mock.calls.length >= 1, 'the first RPC call');
    await settleTime();
    g.open();
    await Promise.all([first, second]);
    vi.setSystemTime(new Date(Date.parse(NOW) + 30_000));
    const third = await request(app).get(ROUTE);
    expect(third.body.sip.percent).toBe(40);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it('A7 a call for a different month does not join the first month\'s read', async () => {
    vi.resetModules();
    const g = gate();
    install(
      world({
        meter: async () => {
          const month = String(rpcCalls[rpcCalls.length - 1]?.args.p_month_start);
          await g.opened;
          return { data: meter({ sip_seconds: sipAt(month === '2027-01-01' ? 2 : 40) }, month), error: null };
        },
      }),
    );
    vi.setSystemTime(new Date('2026-12-31T23:59:50.000Z'));
    const app = await routerApp();
    const december = request(app).get(ROUTE).then((r) => r);
    await until(() => mocks.rpc.mock.calls.length >= 1, 'the December RPC call');
    vi.setSystemTime(new Date('2027-01-01T00:00:05.000Z'));
    const january = request(app).get(ROUTE).then((r) => r);
    await until(() => mocks.rpc.mock.calls.length >= 2, 'a separate January RPC call');
    g.open();
    const [dec, jan] = await Promise.all([december, january]);
    expect(rpcCalls.map((c) => c.args.p_month_start)).toEqual(['2026-12-01', '2027-01-01']);
    expect(dec.body.month_start).toBe('2026-12-01');
    expect(dec.body.sip.percent).toBe(40);
    expect(jan.body.month_start).toBe('2027-01-01');
    expect(jan.body.sip.percent).toBe(2);
  });
});
