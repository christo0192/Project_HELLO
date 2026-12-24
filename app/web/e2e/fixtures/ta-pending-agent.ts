/**
 * The TA-pending Priority assistant (M059) for the e2e router, by the shapes in src/lib/ta-pending-agent-types.ts.
 *
 * DEFAULT: `GET /api/ta-pending-agent` answers `enabled: false`, so the Candidates page draws nothing of it and
 * every existing spec keeps today's page. `armPriorityAssistant(db)` turns it on for one page's dataset only
 * (priority-assistant.e2e.ts). A request is answered with a finished sort straight away. Every name is invented.
 */
import type { TaPendingAgentRun } from '../../src/lib/ta-pending-agent-types';
import type { Dataset } from './data';

interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  body: Record<string, unknown> | null;
}
interface MockResponse {
  status: number;
  json?: unknown;
}
type Handler = (req: MockRequest, db: Dataset) => MockResponse;

const ok = (json: unknown): MockResponse => ({ status: 200, json });

export const PA_RUN = '5c000000-0000-4000-8000-000000000001';

interface PaState {
  armed: boolean;
  pending: number;
  runs: Map<string, TaPendingAgentRun>;
  /** The request bodies, for a spec to read. */
  requests: string[];
}

const STATES = new WeakMap<Dataset, PaState>();

function stateOf(db: Dataset): PaState {
  let s = STATES.get(db);
  if (!s) {
    s = { armed: false, pending: 0, runs: new Map(), requests: [] };
    STATES.set(db, s);
  }
  return s;
}

/** Switch the assistant on for this dataset, with `pending` TA-pending candidates. */
export function armPriorityAssistant(db: Dataset, options: { pending?: number } = {}): void {
  const s = stateOf(db);
  s.armed = true;
  s.pending = options.pending ?? 128;
}

export function paRequests(db: Dataset): readonly string[] {
  return stateOf(db).requests;
}

function finished(request: string, total: number): TaPendingAgentRun {
  const stamp = '23 Dec 14:32';
  return {
    run_id: PA_RUN,
    status: 'done',
    request,
    title: 'Real B2C sales first',
    accent_lens: false,
    accent_note: null,
    filters_applied: [{ label: 'Job', value: 'Sales Program Advisor US' }],
    total,
    done: total,
    result: {
      buckets: [
        { band: 'high', bucket_id: '5c000000-0000-4000-8000-000000000101', name: `High · Real B2C sales first · ${stamp}`, count: 21 },
        { band: 'medium', bucket_id: '5c000000-0000-4000-8000-000000000102', name: `Medium · Real B2C sales first · ${stamp}`, count: 64 },
        { band: 'low', bucket_id: '5c000000-0000-4000-8000-000000000103', name: `Low · Real B2C sales first · ${stamp}`, count: 27 },
      ],
      left_out: { no_transcript: 3, model_failed: 1, over_cap: 12 },
      overrode_ai: 9,
      rows: [
        {
          candidate_id: 'pa-c1',
          name: 'Meera Iyer',
          band: 'high',
          reason: 'Sold insurance door to door for two years and named her monthly target.',
          ai_recommendation: 'borderline',
          overrode_ai: true,
        },
        {
          candidate_id: 'pa-c2',
          name: 'Rahul Verma',
          band: 'low',
          reason: 'Only inbound support so far, no selling on the call.',
          ai_recommendation: 'borderline',
          overrode_ai: false,
        },
      ],
      note: null,
    },
  };
}

export function priorityAssistantRoutes(): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/ta-pending-agent', (_r, db) => {
      const s = stateOf(db);
      return ok({ enabled: s.armed, pending: s.armed ? s.pending : 0, running_run_id: null, accent: 'off' });
    }],
    ['POST', '/api/ta-pending-agent/runs', ({ body }, db) => {
      const s = stateOf(db);
      if (!s.armed) return { status: 404, json: { error: 'not_found' } };
      const request = typeof body?.request === 'string' ? body.request : '';
      s.requests.push(request);
      s.runs.set(PA_RUN, finished(request, Math.min(s.pending, 150)));
      return { status: 202, json: { run_id: PA_RUN } };
    }],
    ['GET', '/api/ta-pending-agent/runs/:id', ({ params }, db) => {
      const run = stateOf(db).runs.get(params.id);
      return run ? ok(run) : { status: 404, json: { error: 'not_found' } };
    }],
    ['POST', '/api/ta-pending-agent/runs/:id/cancel', () => ok({ ok: true })],
  ];
}
