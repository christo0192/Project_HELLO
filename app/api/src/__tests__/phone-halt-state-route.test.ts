/**
 * M045 S5a — `GET /api/phone/halt-state`: the halt switch for the app shell,
 * from `phone_due_gate` (0186), with no audit row.
 *
 * What is pinned here:
 *   * the role floor is `/health`'s (interviewer and up; viewer and no user
 *     refused; 401 before the router in the real app);
 *   * the shape is exactly `{ ok, enabled, admission }` with `admission`
 *     `{ control_present, halted, halt_reason }` or null;
 *   * it AGREES with `/health` field for field (`enabled`, `admission`) for
 *     every control-row state: clear, each halt reason, missing, and both
 *     reads unreadable; and with the screening flag off;
 *   * it writes NO audit row (and `/health` still writes its one);
 *   * disabled, it does no database work at all.
 *
 * The SQL side of the agreement (`phone_due_gate` against `phone_backlog` on
 * real Postgres, for every control-row and test-gate state) is
 * `app/supabase/tests/m045_phone_due_assert.sql`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createApp } from '../app.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { getAuditSink, setAuditSink, type AuditEntry } from '../lib/audit.js';
import { createPhoneApiRouter, type PhoneApiDeps } from '../routes/phone.js';
import type { PhoneStores } from '../lib/phone-screening/index.js';
import {
  createPhoneDueRpcReader,
  parsePhoneDueGate,
  type PhoneDueGateAnswer,
} from '../lib/phone-runtime/due-read.js';

const NOW = new Date('2026-08-23T18:31:00Z');
const ENABLED: NodeJS.ProcessEnv = { PHONE_SCREENING_ENABLED: 'true' };
const DISABLED: NodeJS.ProcessEnv = {};

/** One state of the `phone_control` singleton, as both reads report it. */
interface ControlState {
  readonly label: string;
  readonly controlPresent: boolean;
  readonly halted: boolean;
  readonly haltReason: string | null;
}

/** Every state the switch can be in. A missing row reads halted, halt_unreadable (0042). */
const CONTROL_STATES: readonly ControlState[] = [
  { label: 'clear', controlPresent: true, halted: false, haltReason: null },
  ...['operator_pause', 'provider_incident', 'cost_control', 'legal_hold', 'emergency_stop']
    .map((reason) => ({ label: reason, controlPresent: true, halted: true, haltReason: reason })),
  { label: 'missing', controlPresent: false, halted: true, haltReason: 'halt_unreadable' },
];

function backlogFor(state: ControlState) {
  return {
    status: 'ok' as const,
    admission: {
      controlPresent: state.controlPresent,
      halted: state.halted,
      haltReason: state.haltReason,
    },
    engagementsByState: { eligible: 1 },
    attempts: { live: 0, liveWithUnexpiredLease: 0, maxConcurrent: 10, oldestLiveAgeSeconds: 0 },
    appointments: { live: 0, overdue: 0 },
    events: {
      ignoredLast24h: 0,
      unknownAttemptLast24h: 0,
      staleEpochLast24h: 0,
      terminalLast24h: 0,
      unexpectedEventLast24h: 0,
    },
    windowOpen: true,
    istDate: '2026-08-24',
  };
}

function gateFor(state: ControlState): PhoneDueGateAnswer {
  return {
    controlPresent: state.controlPresent,
    halted: state.halted,
    haltReason: state.haltReason,
    testGate: null,
  };
}

/** Stores that answer only `backlog`; anything else would be a surprise here. */
function storesWith(backlog: () => Promise<unknown>): PhoneStores {
  return new Proxy({} as PhoneStores, {
    get(_t, prop: string) {
      if (prop === 'backlog') return backlog;
      if (prop === 'then') return undefined;
      return () => { throw new Error(`unexpected store call: ${prop}`); };
    },
  });
}

function appWith(role: string | null, deps: PhoneApiDeps = {}, env = ENABLED) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (role) {
      (req as unknown as { authUser: unknown }).authUser = {
        id: '66666666-6666-4666-8666-666666666666',
        appRole: role,
      };
    }
    next();
  });
  app.use('/api/phone', createPhoneApiRouter({ configSource: env, now: () => NOW, ...deps }));
  return app;
}

let originalSink: ReturnType<typeof getAuditSink>;
let audited: AuditEntry[];

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  originalSink = getAuditSink();
  audited = [];
  setAuditSink((entry) => {
    audited.push(entry);
  });
});

afterEach(() => {
  setAuditSink(originalSink);
});

describe('GET /api/phone/halt-state: roles', () => {
  const deps = (): PhoneApiDeps => ({
    stores: storesWith(async () => backlogFor(CONTROL_STATES[0]!)),
    dueGate: async () => gateFor(CONTROL_STATES[0]!),
  });

  it('interviewers and admins may read it, as they may read /health', async () => {
    for (const role of ['interviewer', 'admin']) {
      const res = await request(appWith(role, deps())).get('/api/phone/halt-state');
      expect(res.status, role).toBe(200);
    }
  });

  it('a viewer and a request with no user are refused, as on /health', async () => {
    for (const path of ['/api/phone/halt-state', '/api/phone/health']) {
      const viewer = await request(appWith('viewer', deps())).get(path);
      expect(viewer.status, path).toBe(403);
      expect(viewer.body.error.type).toBe('authorization_error');
      expect((await request(appWith(null, deps())).get(path)).status, path).toBe(403);
    }
  });

  it('the real app answers 401 without a bearer token, before the router', async () => {
    const app = createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173' });
    const res = await request(app).get('/api/phone/halt-state');
    expect(res.status).toBe(401);
    expect(res.body.error.type).toBe('authentication_error');
  });
});

describe('GET /api/phone/halt-state: shape, agreement with /health, no audit', () => {
  it('answers exactly { ok, enabled, admission } and never the test gate', async () => {
    const res = await request(appWith('interviewer', {
      stores: storesWith(async () => backlogFor(CONTROL_STATES[1]!)),
      dueGate: async () => ({
        ...gateFor(CONTROL_STATES[1]!),
        testGate: {
          id: '00000000-0000-0000-0000-000000000000',
          candidateId: '00000000-0000-0000-0000-000000000000',
          engagementId: '00000000-0000-0000-0000-000000000000',
          expiresAt: '2026-08-23T19:00:00.000Z',
        },
      }),
    })).get('/api/phone/halt-state');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      enabled: true,
      admission: { control_present: true, halted: true, halt_reason: 'operator_pause' },
    });
    expect(Object.keys(res.body).sort()).toEqual(['admission', 'enabled', 'ok']);
    expect(Object.keys(res.body.admission).sort()).toEqual(['control_present', 'halt_reason', 'halted']);
  });

  for (const state of CONTROL_STATES) {
    it(`agrees with /health for the control state "${state.label}"`, async () => {
      const app = appWith('interviewer', {
        stores: storesWith(async () => backlogFor(state)),
        dueGate: async () => gateFor(state),
      });
      const health = await request(app).get('/api/phone/health');
      const halt = await request(app).get('/api/phone/halt-state');
      expect(health.status).toBe(200);
      expect(halt.status).toBe(200);
      expect(halt.body.enabled).toBe(health.body.enabled);
      expect(halt.body.admission).toEqual(health.body.admission);
      expect(halt.body.admission).toEqual({
        control_present: state.controlPresent,
        halted: state.halted,
        halt_reason: state.haltReason,
      });
    });
  }

  it('agrees with /health when the switch cannot be read: admission null, enabled true', async () => {
    const app = appWith('interviewer', {
      stores: storesWith(async () => { throw new Error('phone_backlog_error'); }),
      dueGate: async () => { throw new Error('phone_runtime_due_gate_error'); },
    });
    const health = await request(app).get('/api/phone/health');
    const halt = await request(app).get('/api/phone/halt-state');
    expect(halt.status).toBe(200);
    expect(halt.body).toEqual({ ok: true, enabled: true, admission: null });
    expect(health.body.enabled).toBe(true);
    expect(health.body.admission).toBeNull();
  });

  it('agrees with /health when phone screening is off, and touches no store at all', async () => {
    let reads = 0;
    const app = appWith('interviewer', {
      stores: storesWith(async () => { reads += 1; return backlogFor(CONTROL_STATES[0]!); }),
      dueGate: async () => { reads += 1; return gateFor(CONTROL_STATES[0]!); },
    }, DISABLED);
    const health = await request(app).get('/api/phone/health');
    const halt = await request(app).get('/api/phone/halt-state');
    expect(halt.body).toEqual({ ok: true, enabled: false, admission: null });
    expect(halt.body.enabled).toBe(health.body.enabled);
    expect(halt.body.admission).toEqual(health.body.admission);
    expect(reads).toBe(0);
  });

  it('writes NO audit row; /health still writes its one', async () => {
    const app = appWith('interviewer', {
      stores: storesWith(async () => backlogFor(CONTROL_STATES[0]!)),
      dueGate: async () => gateFor(CONTROL_STATES[0]!),
    });
    await request(app).get('/api/phone/halt-state');
    await request(app).get('/api/phone/halt-state');
    expect(audited).toEqual([]);
    await request(app).get('/api/phone/health');
    expect(audited.map((a) => a.event)).toEqual(['resource.read']);
  });

  it('reads the gate once per request and nothing from the backlog', async () => {
    let backlogReads = 0;
    let gateReads = 0;
    const app = appWith('interviewer', {
      stores: storesWith(async () => { backlogReads += 1; return backlogFor(CONTROL_STATES[0]!); }),
      dueGate: async () => { gateReads += 1; return gateFor(CONTROL_STATES[0]!); },
    });
    await request(app).get('/api/phone/halt-state');
    expect(gateReads).toBe(1);
    expect(backlogReads).toBe(0);
  });
});

describe('the production gate reader behind the route', () => {
  it('calls phone_due_gate with p_now only, and reads its answer fail-closed', async () => {
    const calls: Array<[string, unknown]> = [];
    const client = {
      rpc: async (name: string, args: unknown) => {
        calls.push([name, args]);
        return {
          data: {
            status: 'ok',
            admission: { control_present: true, halted: false, halt_reason: null },
            test_gate: null,
          },
          error: null,
        };
      },
    };
    const reader = createPhoneDueRpcReader(client as never);
    await expect(reader.dueGate({ now: NOW })).resolves.toEqual({
      controlPresent: true, halted: false, haltReason: null, testGate: null,
    });
    expect(calls).toEqual([['phone_due_gate', { p_now: NOW.toISOString() }]]);
  });

  it('an answer it cannot read throws (the route then answers admission null)', () => {
    for (const bad of [
      null, 'x', [], { status: 'error' }, { status: 'ok' },
      { status: 'ok', admission: {}, test_gate: { id: 'g' } },
    ]) {
      expect(() => parsePhoneDueGate(bad), JSON.stringify(bad)).toThrow('phone_runtime_due_gate_error');
    }
    // Missing switch fields read as unreadable: not present, halted.
    expect(parsePhoneDueGate({ status: 'ok', admission: {}, test_gate: null })).toEqual({
      controlPresent: false, halted: true, haltReason: null, testGate: null,
    });
  });
});
