/**
 * The fake HIKU API: one table row per endpoint in `src/api.ts`.
 *
 * WHY A TABLE AND NOT A CATCH-ALL. A permissive `**` → `[]` stub renders
 * every page "successfully" and hides exactly the bugs this harness exists to
 * find: a page that silently shows an empty state because it called an
 * endpoint nobody mocked. Here a request that matches no row is answered 500
 * with the method and path in the body, recorded, and fails the test (see
 * harness.ts). Adding an endpoint to the app therefore means adding a row
 * here — which is the point.
 *
 * Reads come from the per-page `Dataset`; writes return the typed success the
 * real route returns and, where it is cheap and visible, mutate the dataset so
 * a reload shows the change. No write ever reaches anything real: the API
 * origin is an `.invalid` host (see env.ts).
 *
 * Row ORDER matters only where a static segment could also match a `:param`
 * (e.g. `/api/candidates/summary` must precede `/api/candidates/:id`).
 */

import type {
  AshbyManualInviteResponse,
  AshbyMcHealthResponse,
  Assessment,
  CandidatesSummary,
  Note,
  PhoneAppointmentWriteResponse,
  PhoneCalendarResponse,
  PhoneHaltClearResponse,
  PhoneHaltResponse,
  PhoneHealthResponse,
  PhoneSlotsResponse,
  Recommendation,
  Role,
  RoleDraftJob,
  RoleScorecardMetric,
  ScorecardMetricDraft,
  Session,
  ScorecardMetricTemplate,
} from '../../src/types';
import type { R1RecordingPlayback, R1SettingsResponse, R1UsageResponse } from '../../src/lib/r1-types';
import type { LiveKitUsageResponse } from '../../src/lib/livekitUsage';
import type { AshbyStageMilestone } from '../../src/lib/ashby-stages';
import { R1_MEET_BOOKING_STATUSES } from '../../src/lib/r1-meet-bookings-types';
import type { R1MeetBooking, R1MeetBookingsBody } from '../../src/lib/r1-meet-bookings-types';
import { ADMIN_USER_ID, PHONE_WINDOW, R1_CANDIDATE_ID, R1_ROUND_ID, SCOPED_REVIEW_LINK_ID, SEEK_ATTEMPT_IDS, SEEK_LEGLESS_SESSION_ID, STAR_CANDIDATE_ID, funnelSummary, phoneSlots, type Dataset } from './data';
import { FROZEN_NOW_MS } from './env';
import { impactCandidates, impactSummary } from './impact';
import { candidateListServerRoutes, notificationIntents, r1ReviewNext } from './candidate-list-server';
import { candidateGroupOf } from '../../src/components/talent/candidate-group';
import { candidateStatusKeyOf } from '../../src/components/talent/status-key';
import { fixtureDef } from './rubric';
import { hikuRoutes } from './hiku';
import { whatsappRoutes } from './whatsapp';
import { bucketRoutes } from './buckets';
import { botKnowledgeRoutes } from './bot-knowledge';
import { lexyBotRoutes } from './lexy-bots';
import { priorityAssistantRoutes } from './ta-pending-agent';

export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  /** Parsed JSON body, or null for no body / multipart. */
  body: Record<string, unknown> | null;
}

export interface MockResponse {
  status: number;
  json?: unknown;
  text?: string;
  contentType?: string;
}

type Handler = (req: MockRequest, db: Dataset) => MockResponse;

const ok = (json: unknown): MockResponse => ({ status: 200, json });
const created = (json: unknown): MockResponse => ({ status: 201, json });
const notFound = (what: string): MockResponse => ({ status: 404, json: { error: `not_found: ${what}` } });

/** The queue, by the API's own rules (lib/r1/queue.ts): the views, the hidden dry runs, one page. */
function r1QueuePage(query: URLSearchParams, search: string, db: Dataset): MockResponse {
  const view = query.get('view') ?? 'to-review';
  const sort = query.get('sort') ?? (view === 'to-review' ? 'oldest' : 'newest');
  const size = Number(query.get('page_size') ?? 25);
  const settled = (write: string | null) => write === 'advanced' || write === 'rejected' || write === 'pending_reject_cancelled';
  // 0171: with marks on, To review and Reviewed follow a person's mark (lib/r1/queue.ts); off, the read before.
  const marks = db.reviewMarks.enabled;
  const inView = (round: Dataset['r1']['queue'][number], which: string) => {
    const open = round.status === 'invited' || round.status === 'in_progress';
    const lapsed = open && Date.parse(round.expires_at ?? '') <= FROZEN_NOW_MS;
    if (which === 'in-progress') return open && !lapsed;
    if (which === 'all') return true;
    const finished = round.status === 'completed' || ((round.status === 'expired' || round.status === 'cancelled' || lapsed) && round.attempts_counted > 0);
    if (round.scores_withheld || !finished) return false;
    if (marks) return which === 'reviewed' ? round.id in db.reviewMarks.r1 : !(round.id in db.reviewMarks.r1);
    return which === 'reviewed' ? settled(round.status_write) : !settled(round.status_write);
  };
  const visible = db.r1.queue.filter((round) => query.get('dry_runs') === 'include' || !round.is_staff_dry_run);
  const rows = visible
    .filter((round) => (round.candidate_name ?? '').toLowerCase().includes(search))
    .filter((round) => inView(round, view))
    .sort((a, b) => a.created_at.localeCompare(b.created_at) * (sort === 'oldest' ? 1 : -1))
    .map((round) => (marks ? { ...round, review_mark: reviewMarkOf(db.reviewMarks.r1[round.id]) } : round));
  const page = Math.min(Number(query.get('page') ?? 1), Math.max(1, Math.ceil(rows.length / size)));
  // A search reads no count (counts: null), as the API does.
  const counts = marks && search !== ''
    ? null
    : marks
    ? Object.fromEntries(['to-review', 'in-progress', 'reviewed', 'all'].map((which) => [which, visible.filter((round) => inView(round, which)).length]))
    : undefined;
  return ok({ view, sort, page, page_size: size, total: rows.length, rounds: rows.slice((page - 1) * size, page * size), r1_deployed: db.r1.deployed, ...(marks ? { counts } : {}) });
}

/** A list row's mark: who and when, without the R1 attempt facts the review page alone carries. */
function reviewMarkOf(mark: { reviewed_at: string; reviewed_by: string } | undefined) {
  return mark ? { reviewed_at: mark.reviewed_at, reviewed_by: mark.reviewed_by } : null;
}

/**
 * 0183: a candidate list row's `rubric`, as the API reads it: the per-metric ratings of the latest phone
 * assessment, mapped by configMetricId within that assessment's own scorecard version, with the role
 * that owns the version; null for a v1 or five-point assessment, or none. A row that carries its own
 * `rubric` (a test's made-up cohort) keeps it.
 */
function rubricOf(db: Dataset, candidate: Dataset['candidates'][number]) {
  if (candidate.rubric !== undefined) return candidate.rubric;
  const latest = db.candidateDetail(candidate.id)?.assessments?.[0] as
    | { schema_version?: number; score_scale_max?: number; scorecard_version_id?: string | null; metric_results?: Array<{ configMetricId: string; score: number | null }> }
    | undefined;
  if (!latest || latest.schema_version !== 2 || latest.score_scale_max !== 4 || !Array.isArray(latest.metric_results)) return null;
  const card = Object.values(db.roleScorecards).find((v) => v.id === latest.scorecard_version_id);
  if (!card) return null;
  const ratings: Record<string, [1 | 2 | 3 | 4 | null, string]> = {};
  for (const r of latest.metric_results) {
    const metric = card.metrics.find((m) => m.id === r.configMetricId);
    if (metric) {
      const level = r.score === 1 || r.score === 2 || r.score === 3 || r.score === 4 ? r.score : null;
      ratings[metric.key] = [level, fixtureDef(metric.instruction, metric.rubric)];
    }
  }
  return { role_id: card.roleId, ratings };
}

/** 0183: a job's `rubric_metrics`, from its role's scorecard (the fixture keeps one version per role). */
function rubricMetricsOf(db: Dataset, roleId: string | null) {
  const card = roleId ? db.roleScorecards[roleId] : undefined;
  if (!card) return [];
  return [...card.metrics]
    .sort((a, b) => a.displayOrder - b.displayOrder)
    .map((m) => ({ key: m.key, name: m.name, weight_pct: m.weightBps / 100, retired: false, def: fixtureDef(m.instruction, m.rubric) }));
}

/**
 * 0171: a candidate list row's review state, from the latest phone screening that has a scorecard. The
 * fixture's rows carry `latest_score` when scored; the session is the candidate's newest completed phone one.
 */
function phoneReviewFields(db: Dataset, candidate: Dataset['candidates'][number]) {
  const detail = db.candidateDetail(candidate.id);
  const latest = detail?.sessions.find((session) => session.status === 'completed' && session.interview_round_id == null);
  const scored = candidate.latest_score != null || candidate.latest_recommendation != null;
  if (!latest || !scored || (candidate as { decision_use_blocked_at?: string | null }).decision_use_blocked_at) return { review_state: null, reviewed_at: null, reviewed_by: null };
  const mark = db.reviewMarks.phone[latest.id];
  return mark
    ? { review_state: 'reviewed' as const, reviewed_at: mark.reviewed_at, reviewed_by: mark.reviewed_by }
    : { review_state: 'not_reviewed' as const, reviewed_at: null, reviewed_by: null };
}

/*
 * Meet bookings (M034 S10), by the API's own rules (app/api/src/routes/r1-meet-bookings.ts and
 * lib/r1/meet/bookings-read.ts). The query is checked first: an unknown or repeated parameter, a status
 * outside the twelve, an instant without its zone, a `from` not before `to`, a limit outside 1 to 100 or a
 * cursor it did not write is a 400 `invalid_query`. Then a server with Meet off answers the empty off body
 * and reads nothing. Otherwise: status, `from` (inclusive) and `to` (exclusive) on the slot start,
 * earliest first and then by id, 50 rows unless asked, and an opaque keyset cursor after the last row.
 * The rows go out as stored, so a spec can slip in a field the API never sends and see the page drop it.
 */
const MEET_QUERY_KEYS: ReadonlySet<string> = new Set(['status', 'from', 'to', 'limit', 'cursor']);
const MEET_STATUSES: ReadonlySet<string> = new Set(R1_MEET_BOOKING_STATUSES);
const MEET_ZONED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const MEET_BOOKING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEET_INVALID_QUERY: MockResponse = { status: 400, json: { error: 'invalid_query' } };

/** The funnel summary's answer to role_id AND job_id: the API's validation 400. */
const FUNNEL_BREAKDOWN_WITH_JOB: MockResponse = {
  status: 400,
  json: {
    error: {
      type: 'validation_error',
      message: 'Query parameter validation failed',
      details: [{ field: 'breakdown', code: 'custom', message: 'the role breakdown reads the role rollup; it cannot be combined with job_id' }],
    },
  },
};

const FUNNEL_BOTH_FILTERS: MockResponse = {
  status: 400,
  json: {
    error: {
      type: 'validation_error',
      message: 'Query parameter validation failed',
      details: [{ field: 'job_id', code: 'custom', message: 'filter by role_id or by job_id, not both' }],
    },
  },
};

/** An absent parameter is null; one that is not a zoned instant is undefined; else its canonical form. */
function meetInstant(value: string | null): string | null | undefined {
  if (value === null) return null;
  const ms = MEET_ZONED_INSTANT.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** The API's cursor: base64url of `{"s":<start, canonical>,"i":<id, lower case>}`. */
export function meetBookingsCursor(row: Pick<R1MeetBooking, 'start_at' | 'id'>): string {
  const position = { s: new Date(row.start_at).toISOString(), i: row.id.toLowerCase() };
  return Buffer.from(JSON.stringify(position), 'utf8').toString('base64url');
}

/** The position a cursor names, or null when it is not exactly one `meetBookingsCursor` writes. */
function readMeetCursor(value: string): { startMs: number; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { s?: unknown; i?: unknown };
    if (typeof parsed.s !== 'string' || typeof parsed.i !== 'string') return null;
    if (meetBookingsCursor({ start_at: parsed.s, id: parsed.i }) !== value) return null;
    return { startMs: Date.parse(parsed.s), id: parsed.i };
  } catch {
    return null;
  }
}

function r1MeetBookingsPage(query: URLSearchParams, db: Dataset): MockResponse {
  const keys = [...query.keys()];
  if (keys.some((key) => !MEET_QUERY_KEYS.has(key)) || new Set(keys).size !== keys.length) return MEET_INVALID_QUERY;
  const status = query.get('status');
  if (status !== null && !MEET_STATUSES.has(status)) return MEET_INVALID_QUERY;
  const from = meetInstant(query.get('from'));
  const to = meetInstant(query.get('to'));
  if (from === undefined || to === undefined) return MEET_INVALID_QUERY;
  if (from !== null && to !== null && Date.parse(from) >= Date.parse(to)) return MEET_INVALID_QUERY;
  const rawLimit = query.get('limit');
  if (rawLimit !== null && (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || Number(rawLimit) > 100)) return MEET_INVALID_QUERY;
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  const rawCursor = query.get('cursor');
  const cursor = rawCursor === null ? null : readMeetCursor(rawCursor);
  if (rawCursor !== null && cursor === null) return MEET_INVALID_QUERY;

  if (!db.r1.meet.enabled) return ok({ meet_enabled: false, bookings: [], next_cursor: null } satisfies R1MeetBookingsBody);

  const startOf = (row: R1MeetBooking) => Date.parse(row.start_at);
  const idOf = (row: R1MeetBooking) => row.id.toLowerCase();
  const rows = db.r1.meet.bookings
    .filter((row) => status === null || row.status === status)
    .filter((row) => from === null || startOf(row) >= Date.parse(from))
    .filter((row) => to === null || startOf(row) < Date.parse(to))
    .filter((row) => cursor === null || startOf(row) > cursor.startMs || (startOf(row) === cursor.startMs && idOf(row) > cursor.id))
    .sort((a, b) => startOf(a) - startOf(b) || (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0));
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > limit && last !== undefined ? meetBookingsCursor(last) : null;
  return ok({ meet_enabled: true, bookings: page, next_cursor: nextCursor } satisfies R1MeetBookingsBody);
}

const nowIso = () => new Date(FROZEN_NOW_MS).toISOString();
let seq = 1;
/** Ids minted by write handlers; distinct from every seeded id prefix. */
const mintId = () => `e2e00000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;

/**
 * A 0.2 s silent WAV as a data URI. Recording "downloads" point here so a
 * test that presses Play gets a real, playable, fully offline media element.
 */
const SILENT_WAV = (() => {
  const samples = 1600;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return `data:audio/wav;base64,${buf.toString('base64')}`;
})();

/**
 * A 130 s silent WAV (8 kHz, 8-bit), long enough for the click-to-seek e2e
 * to land a playhead at a turn offset (the short clip would clamp every seek
 * to 0.2 s). Served only for the seek fixtures' recordings.
 */
const LONG_SILENT_WAV = (() => {
  const samples = 8000 * 130;
  const buf = Buffer.alloc(44 + samples, 128);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples, 40);
  return `data:audio/wav;base64,${buf.toString('base64')}`;
})();

/**
 * What the R1 recording mint serves by default: the long silent WAV, declared as a type every
 * Chromium build can decode (`video/webm` for a recording with video, `audio/wav` for audio only), so
 * the e2e proves the player's wiring without depending on H.264 (a CI runner may not decode it; the
 * real file is checked by hand, R1-REC E4). `expires_in_sec` is the API's default.
 */
function r1PlayableMint(has_video: boolean | null | undefined): Partial<R1RecordingPlayback> {
  return has_video === false
    ? { url: LONG_SILENT_WAV, content_type: 'audio/wav', expires_in_sec: 300 }
    : { url: LONG_SILENT_WAV, content_type: 'video/webm', expires_in_sec: 300 };
}

function summaryOf(db: Dataset): CandidatesSummary {
  const assessed = db.candidates.filter((c) => c.latest_score != null);
  const dist: Record<Recommendation, number> = { advance: 0, hold: 0, reject: 0 };
  for (const c of assessed) if (c.latest_recommendation) dist[c.latest_recommendation] += 1;
  return {
    assessed_count: assessed.length,
    average_score: assessed.length ? Math.round(assessed.reduce((s, c) => s + (c.latest_score ?? 0), 0) / assessed.length) : null,
    recommendation_distribution: dist,
  };
}

function phoneWrite(engagementState = 'scheduled'): PhoneAppointmentWriteResponse {
  return { ok: true, appointment_id: mintId(), version: 1, engagement_state: engagementState, prereqs_pending: false, superseded_appointment_id: null };
}

/**
 * R1 (WebRTC sales role-play). Off by default, as in production: the candidate
 * card then shows its disabled state and the rounds list is empty, so no
 * candidate page claims a round that no dataset row backs. The settings and
 * usage answers are typed against the wire types, so a drift fails `tsc`.
 */
const R1_JOIN_URL = `https://hello.e2e.invalid/candidate/r1#${'e'.repeat(64)}`;
const R1_SETTINGS: R1SettingsResponse = {
  enabled: false,
  paused: false,
  auto_status_enabled: false,
  monthly_cap_minutes: 4000,
  pause_line_minutes: 4000,
  admission_hold_minutes: 55,
  advance_threshold: 65,
  hold_threshold: 45,
  livekit_target: 'cloud',
  dashboard_minutes: 0,
  dashboard_read_at: null,
  updated_at: '2026-09-01T00:00:00.000Z',
  runtime: { enabled: true, status: 'enabled' },
};
/** The LiveKit Cloud usage answer (0232) for the frozen clock's month: both meters below the 70% line. */
const LIVEKIT_USAGE: LiveKitUsageResponse = {
  state: 'ok',
  month_start: `${new Date(FROZEN_NOW_MS).toISOString().slice(0, 7)}-01`,
  computed_at: new Date(FROZEN_NOW_MS).toISOString(),
  plan_label: 'ship',
  warn_percent: 70,
  alert_percent: 90,
  level: 'ok',
  worst_meter: 'sip',
  webrtc: { used_minutes: 5113, phone_minutes: 5113, browser_minutes: 0, allowance_minutes: 150000, percent: 3.4, projected_percent: 6.7 },
  sip: { used_minutes: 2942, allowance_minutes: 5000, percent: 58.8, projected_percent: 115.5 },
  cloud_calls: 4583,
  live_calls: 0,
  startup_seconds: 19,
};

const R1_USAGE: R1UsageResponse = {
  month_start: '2026-09-01',
  monthly_cap_minutes: 4000,
  pause_line_minutes: 4000,
  hold_minutes: 55,
  dashboard_minutes: 0,
  dashboard_read_at: null,
  minutes_reserved: 0,
  minutes_used: 0,
  starts_admitted: 0,
  r1_minutes: 0,
  phone_minutes: 1500,
  legacy_browser_minutes: 0,
  estimated_minutes: 1725,
  ledger_since_minutes: 0,
  guard_minutes: 1725,
  committed_minutes: 1725,
  sends_left: 41,
  runtime: { enabled: true, status: 'enabled' },
};

/** Proportional re-spread of the other metrics' weights so the total stays 10 000 bps. */
function redistribute(metrics: RoleScorecardMetric[], editedId: string, newWeight: number): RoleScorecardMetric[] {
  const others = metrics.filter((m) => m.id !== editedId);
  const remaining = 10_000 - newWeight;
  const otherTotal = others.reduce((s, m) => s + m.weightBps, 0) || 1;
  let assigned = 0;
  return metrics.map((m, i) => {
    if (m.id === editedId) return { ...m, weightBps: newWeight };
    const isLastOther = others[others.length - 1]?.id === m.id;
    const w = isLastOther ? remaining - assigned : Math.round((m.weightBps / otherTotal) * remaining);
    assigned += isLastOther ? 0 : w;
    return { ...m, weightBps: w, displayOrder: i };
  });
}

const ASHBY = '/api/integrations/ashby/mission-control';

/** The default each fixture stage returns to when its label is cleared (the API's rules). */
const STAGE_DEFAULTS: Readonly<Record<string, AshbyStageMilestone>> = {
  'Hello Christy': 'christy', R1: 'r1', R2: 'r2', R3: 'r3', R4: 'r4', R5: 'r5',
  'Reference Check': 'reference', Offer: 'offer', Archived: 'archived', Hired: 'hired',
};

/**
 * A session as a route that reads `call_sessions` sends it. The word count and the recorded and
 * connected roll-ups are computed for GET /api/candidates/:id alone, and no column holds them, so a
 * fixture that returned them from anywhere else would hide a screen that reads them from the wrong row.
 */
function bareSessionRow(session: Session): Session {
  const row = { ...session };
  delete row.candidate_words;
  delete row.recorded_total_sec;
  delete row.recorded_legs;
  delete row.recorded_unknown_legs;
  delete row.connected_complete;
  delete row.connected_total_sec;
  delete row.connected_unobserved_legs;
  delete row.connected_detected_legs;
  delete row.connected_open_legs;
  return row;
}

/**
 * The legacy list's rows: `ashby_job_status` is the status of the Ashby job mapping the candidate's
 * application link points at. The fixture has one mapping per mapped role and links each candidate to
 * their role's mapping; unmapped roles (and role-less candidates) have no link, so null.
 * `ashby_job_id` is that same mapping's id (the Candidates job filter).
 */
/**
 * Where a fixture candidate's application stands in Ashby (the API works it out from the stage
 * catalog): everyone else is in or before Hello Christy, and a stored `advanced` is past Hello Christy and
 * before Reference Check. One hired (Reference Check or later, owner's C1), and one archived before any
 * verdict (Disconnected, "Archived before screening").
 */
const ASHBY_POSITION_BY_NAME: Readonly<Record<string, 'hired' | 'advanced' | 'archived'>> = {
  'Karthik Subramanian': 'hired',
  'Harsh Vora': 'archived',
};

/** Leads imported from New Lead (0218): cold. Every other candidate with a role is warm (Hello Christy). */
const COLD_LEADS: ReadonlySet<string> = new Set(['Harsh Vora', 'Aditya Ghosh', 'Wei Zhang']);

/**
 * The group fields every list row carries (2026-12-16): `group`, `group_sub`, and `scorecard_at` (when
 * Christy scored the shown recommendation: four hours after the candidate was added, here), and the lead
 * type (`lead_lane`, 0218). A test can play an API older than them (`db.noGroups`): the fields are then
 * left off every row.
 */
export function groupFieldsOf(db: Dataset, c: Dataset['candidates'][number]): Record<string, unknown> {
  if ((db as { noGroups?: boolean }).noGroups) return {};
  const position = (c.name && ASHBY_POSITION_BY_NAME[c.name]) || (c.status === 'advanced' ? 'advanced' : 'christy_or_before');
  const { group, sub } = candidateGroupOf({
    status: c.status,
    status_key: candidateStatusKeyOf(c),
    latest_recommendation: c.latest_recommendation ?? null,
    ashby_position: position,
  });
  const created = Date.parse(c.created_at);
  return {
    group,
    group_sub: sub,
    scorecard_at: c.latest_recommendation && Number.isFinite(created) ? new Date(created + 4 * 3_600_000).toISOString() : null,
    lead_lane: c.name && COLD_LEADS.has(c.name) ? 'cold' : c.role_id ? 'warm' : null,
  };
}

function legacyListRows(db: Dataset, roleId: string | null): Dataset['candidates'] {
  const rows = roleId ? db.candidates.filter((c) => c.role_id === roleId) : db.candidates;
  const mappingOf = (roleKey: string | null) => db.ashby.mappings.find((m) => m.roleId === roleKey) ?? null;
  return rows.map((c) => {
    const mapping = c.role_id ? mappingOf(c.role_id) : null;
    const { rubric: _own, ...row } = c;
    return {
      ...row,
      ashby_job_status: mapping?.status ?? null,
      ashby_job_id: mapping?.id ?? null,
      ...(db.reviewMarks.enabled ? phoneReviewFields(db, c) : {}),
      ...groupFieldsOf(db, c),
      // A test can make the ratings read fail: then the field is off every row, as the API leaves it.
      ...((db as { rubricReadFails?: boolean }).rubricReadFails ? {} : { rubric: rubricOf(db, c) }),
    } as Dataset['candidates'][number];
  });
}

/** [METHOD, pattern, handler]. `:name` matches exactly one path segment. */
const ROUTES: Array<[string, string, Handler]> = [
  // ── Platform + identity ────────────────────────────────────────────
  ['GET', '/api/health', () => ok({ ok: true })],
  ['GET', '/api/status', (_r, db) => ok(db.status)],
  ['GET', '/api/me', (_r, db) => ok(db.me)],

  // ── Roles + Ask Hiku drafting ─────────────────────────────────────
  // Every row carries `has_ashby_mapping`, derived the way the API derives
  // it (M008): true iff a live (non-archived) mapping names the role, in any
  // status. Archive REMOVES a fixture mapping, so `db.ashby.mappings` is the
  // non-archived set. The seed maps backend (enabled), data (paused) and
  // frontend (drift); sre, support and qa have none, so the role filters
  // must list three roles and hide three.
  ['GET', '/api/roles', (_r, db) => {
    const mapped = new Set(db.ashby.mappings.map((m) => m.roleId).filter(Boolean));
    // `ashby_mapping_statuses`: the distinct, sorted statuses of the role's
    // non-archived mappings (drives the Candidates Active / Paused scope).
    const statusesOf = (roleId: string) =>
      [...new Set(db.ashby.mappings.filter((m) => m.roleId === roleId).map((m) => m.status))].sort();
    return ok(
      db.roles.map((role) => ({
        ...role,
        has_ashby_mapping: mapped.has(role.id),
        ashby_mapping_statuses: statusesOf(role.id),
      })),
    );
  }],
  ['POST', '/api/roles', ({ body }, db) => {
    // 0168: like the API, an agent is created with the interest check off unless it is sent.
    const role = { interest_check: false, bot_type: null, ...(body as unknown as Role), id: mintId(), is_active: true, created_at: nowIso() };
    db.roles.unshift(role);
    return created(role);
  }],
  ['GET', '/api/roles/draft', () => ok({ active: null })],
  ['POST', '/api/roles/draft', ({ body }) => ok({ id: mintId(), job_role: String(body?.job_role ?? ''), status: 'running', phase: { phase: 'drafting', attempt: 1, maxAttempts: 3 }, draft: null, attempts: 1, repaired: [], error_reason: null, error_message: null, max_attempts: 3, created_at: nowIso() } satisfies RoleDraftJob)],
  ['GET', '/api/roles/draft/:id', ({ params }, db) => {
    const sample = db.roles[0];
    return ok({ id: params.id, job_role: sample.title, status: 'succeeded', phase: null, draft: { jd: sample.jd, required_skills: sample.required_skills, screening_template: sample.screening_template }, attempts: 1, repaired: [], error_reason: null, error_message: null, max_attempts: 3, created_at: nowIso() } satisfies RoleDraftJob);
  }],
  ['POST', '/api/roles/draft/:id/cancel', () => ok({ cancelled: true })],
  ['POST', '/api/roles/questions/rephrase', ({ body }) => ok({ question: `Could you tell me ${String(body?.question ?? '').replace(/[?.!]+$/, '').toLowerCase()}?` })],
  // "Shorten with Ask Hiku": a stand-in rewrite, whole sentences only, never past 1,300 characters.
  ['POST', '/api/roles/jd/shorten', ({ body }) => {
    const sentences = String(body?.jd ?? '').replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+/g) ?? [];
    let jd = '';
    for (const s of sentences) {
      if (jd.length + s.length > 1300) break;
      jd += s;
    }
    return ok({ jd: jd.trim() || 'Role: as described.' });
  }],
  // The auto question parts line under each saved question: the stub world has
  // none worked out, which the editor shows as nothing at all.
  ['GET', '/api/roles/:id/question-parts', ({ params }, db) => (
    db.roles.some((r) => r.id === params.id) ? ok({ questions: [] }) : notFound('role')
  )],
  ['GET', '/api/roles/:id', ({ params }, db) => {
    const role = db.roles.find((r) => r.id === params.id);
    return role ? ok(role) : notFound('role');
  }],
  ['PUT', '/api/roles/:id', ({ params, body }, db) => {
    const role = db.roles.find((r) => r.id === params.id);
    if (!role) return notFound('role');
    Object.assign(role, body);
    return ok(role);
  }],
  ['DELETE', '/api/roles/:id', ({ params }, db) => {
    const role = db.roles.find((r) => r.id === params.id);
    if (!role) return notFound('role');
    const candidates = db.candidates.filter((c) => c.role_id === role.id).length;
    if (candidates === 0) {
      db.roles = db.roles.filter((r) => r.id !== role.id);
      return ok({ outcome: 'deleted' });
    }
    role.is_active = false;
    return ok({ outcome: 'archived', candidates, sessions: candidates });
  }],

  // ── Candidates ─────────────────────────────────────────────────────
  ['POST', '/api/resumes', (_r, db) => {
    const candidate = { ...db.candidates[0], id: mintId(), name: 'Uploaded Candidate', email: 'uploaded.candidate@example.com', status: 'new', created_at: nowIso(), latest_score: null, latest_recommendation: null };
    db.candidates.unshift(candidate);
    return created({ candidate, resume: { id: mintId(), candidate_id: candidate.id, created_at: nowIso() }, phone: { raw: '(202) 555-0199', e164: '+12025550199', valid: true } });
  }],
  ['GET', '/api/candidates/summary', (_r, db) => ok(summaryOf(db))],
  ['GET', '/api/candidates', ({ query }, db) => ok(legacyListRows(db, query.get('role_id')))],
  // M045 S11: the server-side list (404 unless `db.me.serverCandidateList`), from the same rows.
  // Before `/api/candidates/:id`, as the API mounts them.
  ...candidateListServerRoutes(legacyListRows, rubricMetricsOf),
  // The Candidates job filter: every non-archived mapping (archive REMOVES a
  // fixture mapping), four fields each.
  ['GET', '/api/candidates/ashby-jobs', (_r, db) => ok({
    jobs: db.ashby.mappings.map((m) => ({
      id: m.id,
      name: m.label?.trim() || null,
      status: m.status,
      role_id: m.roleId || null,
      rubric_metrics: rubricMetricsOf(db, m.roleId || null),
    })),
  })],
  ['GET', '/api/candidates/:id', ({ params }, db) => {
    const detail = db.candidateDetail(params.id);
    if (!detail) return notFound('candidate');
    if (!db.reviewMarks.enabled) return ok(detail);
    return ok({ ...detail, sessions: detail.sessions.map((session) => ({ ...session, review_mark: db.reviewMarks.phone[session.id] ?? null })) });
  }],
  ['POST', '/api/candidates/:id/phone-call', () => ok({ ok: true, status: 'requested' })],
  ['GET', '/api/candidates/:id/phone-cycles', ({ params }, db) => {
    const c = db.candidates.find((x) => x.id === params.id);
    if (!c) return notFound('candidate');
    const cycles = db.phoneCycles(c);
    return ok({ ok: true, enabled: true, cycles, current_cycle: cycles[0]?.cycle_number ?? null });
  }],
  ['POST', '/api/candidates/:id/phone-appointments', () => ok(phoneWrite())],
  ['PATCH', '/api/candidates/:id/phone-appointments/:appointmentId', () => ok(phoneWrite())],
  ['DELETE', '/api/candidates/:id/phone-appointments/:appointmentId', ({ params }) => ok({ ok: true, appointment_id: params.appointmentId, version: 3, already_cancelled: false })],
  ['POST', '/api/candidates/:id/phone-rescreens', () => ok({ ok: true, status: 'ok', cycle_number: 2 })],
  ['POST', '/api/candidates/:id/phone-number-verification', () => ok({ ok: true })],
  ['GET', '/api/candidates/:id/phone-attempts', ({ params, query }, db) => {
    const c = db.candidates.find((x) => x.id === params.id);
    if (!c) return notFound('candidate');
    // M013 S02: `session_id` lists only that session's legs, OLDEST first.
    const sessionId = query.get('session_id');
    const attempts = sessionId
      ? db.phoneAttempts(c).filter((a) => a.session_ref === sessionId).reverse()
      : db.phoneAttempts(c);
    return ok({ attempts, next_cursor: null });
  }],
  ['GET', '/api/candidates/:id/ashby-workflow', ({ params }, db) => ok({ ok: true, workflow: db.ashbyWorkflowFor(params.id) })],
  // M050: with WhatsApp switched off every candidate answers an empty list, and the page shows no panel.
  ['GET', '/api/candidates/:id/whatsapp', () => ok({ threads: [] })],
  // Ask Hiku's review of a candidate: with no stored review every candidate answers `none`, and the page shows no panel.
  ['GET', '/api/candidates/:id/hiku-review', () => ok({ state: 'none' })],

  // ── Screening sessions, recordings, assessment ─────────────────────
  ['POST', '/api/screening/start', () => ok({ session_id: mintId(), message: 'Hello! Could you walk me through your current role?', done: false })],
  ['POST', '/api/screening/:id/turn', () => ok({ message: 'Thank you. What is your notice period?', done: false, assessment: null })],
  ['GET', '/api/screening/:id', ({ params }, db) => {
    // The real route is interviewer and up (`screening.ts`); the harness is signed in as an admin unless
    // a test changes `db.me.role`, and a viewer is refused the transcript exactly as the API refuses it.
    if (db.me.role === 'viewer') return { status: 403, json: { error: 'Insufficient permissions' } };
    const detail = db.sessionDetails[params.id];
    return detail ? ok({ ...detail, session: bareSessionRow(detail.session) }) : notFound('session');
  }],
  ['POST', '/api/assess/:id', ({ params }, db) => {
    const assessment: Assessment | null = db.sessionDetails[params.id]?.assessment ?? null;
    return assessment ? ok(assessment) : notFound('assessment');
  }],
  ['GET', '/api/recordings/attempts/:id/download', ({ params }) => ok({ url: SEEK_ATTEMPT_IDS.includes(params.id) ? LONG_SILENT_WAV : SILENT_WAV, content_type: 'audio/wav' })],
  // The legless seek session plays the long clip, so a seek lands where it was asked to.
  ['GET', '/api/recordings/:id/download', ({ params }) => ok({ url: params.id === SEEK_LEGLESS_SESSION_ID ? LONG_SILENT_WAV : SILENT_WAV, content_type: 'audio/wav' })],

  // ── LiveKit browser screening (candidate + recruiter "call now") ───
  ['POST', '/api/livekit/start', () => ok({ session_id: mintId(), room_name: 'e2e-room', url: 'ws://livekit.e2e.invalid' })],
  ['POST', '/api/livekit/invite', () => ok({ token: 'e2e-invite-token', expires_at: new Date(FROZEN_NOW_MS + 86_400_000).toISOString() })],
  ['POST', '/api/livekit/exchange', () => ok({ status: 'preparing' })],
  ['POST', '/api/livekit/preflight', () => ok({ url: 'ws://livekit.e2e.invalid', livekit_token: 'e2e-livekit-token', expires_at: new Date(FROZEN_NOW_MS + 600_000).toISOString(), policy_version: 'voice-v1' })],
  ['POST', '/api/livekit/:id/complete', () => ok({ status: 'completed', recording_status: 'ready' })],
  ['POST', '/api/livekit/:id/recording', () => ok({ ok: true, object_key: 'e2e/recording.webm', sha256: '0'.repeat(64) })],

  // ── Consent (recruiter-side + candidate pre-join) ──────────────────
  ['POST', '/api/consent/submit', ({ body }) => ok({ id: mintId(), candidate_id: String(body?.candidate_id ?? ''), status: 'granted', consents: body?.consents ?? [], version: 'v3', created_at: nowIso() })],
  ['POST', '/api/consent/check', () => ok({ ok: true, missing: [] })],
  ['POST', '/api/consent/withdraw', () => ok({ id: mintId(), status: 'withdrawn', updated_at: nowIso() })],
  ['GET', '/api/consent/templates', () => ok([{ id: mintId(), version: 'v3', locale: 'en-IN', title: 'Screening privacy notice', body_md: '# Screening privacy notice\n\nThis synthetic notice exists only in the offline test harness.', required_consents: ['ai_interview', 'recording'], is_active: true }])],
  ['GET', '/api/consent/:id/status', ({ params }) => ok({ candidate_id: params.id, has_consent: true, has_ai_consent: true, has_recording_consent: true, latest_consent: { id: mintId(), status: 'granted', consents: ['ai_interview', 'recording'], version: 'v3', created_at: nowIso() } })],
  ['POST', '/api/candidate-consent/status', () => ok({ has_consent: false, template_version: 'v3', locale: 'en-IN', required_consents: ['ai_interview', 'recording'], role_title: 'Senior Backend Engineer' })],
  ['GET', '/api/candidate-consent/template', () => ok({ version: 'v3', locale: 'en-IN', title: 'Before your screening', body_md: 'This synthetic consent text exists only in the offline test harness.', required_consents: ['ai_interview', 'recording'] })],
  ['POST', '/api/candidate-consent/submit', ({ body }) => ok({ id: mintId(), status: body?.status ?? 'granted', consents: body?.consents ?? [], template_version: 'v3', locale: 'en-IN', created_at: nowIso() })],

  // ── Notes, status transitions, notifications, export, appeals ──────
  ['GET', '/api/notes', ({ query }, db) => ok({ notes: db.notes.filter((n) => n.candidate_id === query.get('candidate_id')) })],
  ['GET', '/api/notes/rounds/:id', ({ params }, db) => ok({ notes: db.notes.filter((n) => n.round_id === params.id) })],
  // 0171: one phone screening's notes (its session, no round), and the review marks.
  ['GET', '/api/notes/sessions/:id', ({ params }, db) => ok({ notes: db.notes.filter((n) => n.session_id === params.id && !n.round_id) })],
  ['PUT', '/api/review-marks/phone/:id', ({ params }, db) => {
    db.reviewMarks.phone[params.id] ??= { reviewed_at: nowIso(), reviewed_by: ADMIN_USER_ID };
    return ok({ review_mark: db.reviewMarks.phone[params.id] });
  }],
  ['DELETE', '/api/review-marks/phone/:id', ({ params }, db) => {
    delete db.reviewMarks.phone[params.id];
    return ok({ review_mark: null });
  }],
  ['PUT', '/api/review-marks/r1/:id', ({ params }, db) => {
    const attempts = db.r1.review.attempts.filter((attempt) => attempt.counted);
    db.reviewMarks.r1[params.id] ??= { reviewed_at: nowIso(), reviewed_by: ADMIN_USER_ID, attempt_session_id: attempts.at(-1)?.session_id ?? null, stale: false };
    return ok({ review_mark: db.reviewMarks.r1[params.id] });
  }],
  ['DELETE', '/api/review-marks/r1/:id', ({ params }, db) => {
    delete db.reviewMarks.r1[params.id];
    return ok({ review_mark: null });
  }],
  ['POST', '/api/notes', ({ body }, db) => {
    const note: Note = {
      id: mintId(), candidate_id: String(body?.candidate_id ?? ''), author_id: ADMIN_USER_ID, note: String(body?.note ?? ''), created_at: nowIso(),
      round_id: (body?.round_id as string | undefined) ?? null, session_id: (body?.session_id as string | undefined) ?? null, media_ms: (body?.media_ms as number | undefined) ?? null,
    };
    db.notes.push(note);
    return created(note);
  }],
  ['POST', '/api/notes/:id/status', ({ params, body }, db) => {
    const c = db.candidates.find((x) => x.id === params.id);
    if (!c) return notFound('candidate');
    const from = c.status;
    c.status = String(body?.status ?? from);
    return ok({ ok: true, from, to: c.status });
  }],
  // M045 S11: in server mode each intent carries `candidate_name` (the API's notifications route).
  ['GET', '/api/notifications', (_r, db) => ok({ intents: notificationIntents(db) })],
  // The stakeholder report is built in the browser; this only audits that it was (counts, no content).
  ['POST', '/api/export/:id/report-audit', () => ({ status: 204 })],
  ['GET', '/api/appeals', ({ query }, db) => ok({ appeals: db.appeals.filter((a) => a.candidate_id === query.get('candidate_id')) })],
  ['POST', '/api/appeals/grants', () => ok({ appeal_grant_token: 'e2e-appeal-grant', expires_at: new Date(FROZEN_NOW_MS + 72 * 3_600_000).toISOString() })],
  ['POST', '/api/appeals', () => ok({ ok: true, appeal_id: mintId() })],
  ['POST', '/api/appeals/:id/review', () => ok({ ok: true })],

  // ── Admin (Mission Control) ────────────────────────────────────────
  ['GET', '/api/admin/members', (_r, db) => ok(db.members)],
  ['PATCH', '/api/admin/members/:id', () => ok({ ok: true })],
  ['POST', '/api/admin/maintenance', ({ body }, db) => {
    const enabled = body?.enabled === true;
    db.status = { ...db.status, status: enabled ? 'maintenance' : 'ok', maintenance: { enabled, reason: enabled ? String(body?.reason ?? '') : null, updated_at: nowIso() } };
    return ok({ ok: true, enabled });
  }],
  ['POST', '/api/admin/sessions/:id/override', ({ params }, db) => ok({ ok: true, prior_status: db.adminSessions.find((s) => s.id === params.id)?.status ?? null })],
  ['GET', '/api/admin/audit', ({ query }, db) => {
    const limit = Number(query.get('limit') ?? 50);
    const offset = Number(query.get('offset') ?? 0);
    return ok({ audit: db.audit.slice(offset, offset + limit) });
  }],
  ['GET', '/api/admin/sessions', ({ query }, db) => {
    const status = query.get('status');
    return ok({ sessions: status ? db.adminSessions.filter((s) => s.status === status) : db.adminSessions, truncated: db.adminSessionsTruncated === true });
  }],
  ['GET', '/api/admin/quotas', (_r, db) => ok({ policies: db.quotas })],
  ['POST', '/api/admin/quotas', () => ok({ ok: true, id: mintId(), created: true })],
  ['PATCH', '/api/admin/quotas/:id', ({ params }) => ok({ ok: true, id: params.id })],
  // role_id OR job_id (an Ashby job mapping id, 0162); both together is the
  // API's validation 400. The answer states the filter it applied.
  // breakdown=role (M045 S6): by_role carries each role's totals exactly as a
  // role_id read answers them, so the Pipeline-by-role bars match the
  // per-role path. Not with job_id (the API's 400).
  ['GET', '/api/funnel/summary', ({ query }, db) => {
    if (query.get('role_id') && query.get('job_id')) return FUNNEL_BOTH_FILTERS;
    if (query.get('breakdown') === 'role' && query.get('job_id')) return FUNNEL_BREAKDOWN_WITH_JOB;
    const summary = funnelSummary(query.get('from'), query.get('to'), query.get('role_id'), true, query.get('job_id'));
    if (query.get('breakdown') !== 'role') return ok(summary);
    const roleIds = query.get('role_id') ? [query.get('role_id') as string] : db.roles.map((r) => r.id);
    return ok({
      ...summary,
      by_role: [...roleIds].sort().map((role_id) => ({
        role_id,
        totals: funnelSummary(query.get('from'), query.get('to'), role_id, true).totals,
      })),
    });
  }],
  ['GET', '/api/admin/funnel/summary', ({ query }) => (query.get('role_id') && query.get('job_id')
    ? FUNNEL_BOTH_FILTERS
    : ok(funnelSummary(query.get('from'), query.get('to'), query.get('role_id'), false, query.get('job_id'))))],
  ['GET', '/api/admin/funnel/failures', (_r, db) => ok(db.funnelFailures)],
  ['GET', '/api/admin/funnel/candidates', ({ query }, db) => {
    const limit = Number(query.get('limit') ?? 50);
    const offset = Number(query.get('offset') ?? 0);
    return ok({ candidates: db.funnelCandidates.slice(offset, offset + limit), limit, offset });
  }],
  ['POST', '/api/admin/funnel/refresh', () => ok({ ok: true, result: { refreshed_days: 30 } })],
  ['GET', '/api/admin/allowlist', (_r, db) => ok({ entries: db.allowlist })],
  ['POST', '/api/admin/allowlist', ({ body }, db) => {
    const id = mintId();
    db.allowlist.push({ id, email: String(body?.email ?? ''), role: (body?.role as 'viewer') ?? 'viewer', active: true, linked_user_id: null, linked_at: null });
    return ok({ ok: true, id });
  }],
  ['PATCH', '/api/admin/allowlist/:id', ({ params, body }, db) => {
    const entry = db.allowlist.find((e) => e.id === params.id);
    if (!entry) return notFound('allowlist entry');
    Object.assign(entry, body);
    return ok({ ok: true });
  }],

  // ── R1 (WebRTC sales role-play) ────────────────────────────────────
  ['GET', '/api/interview-rounds/availability', () => ok({ state: 'disabled', hold_minutes: 55 })],
  // Meet bookings (M034 S10): before every `:id` row, as the API mounts them. `db.r1.meet` holds the state.
  ['GET', '/api/interview-rounds/meet-bookings', ({ query }, db) => r1MeetBookingsPage(query, db)],
  ['GET', '/api/interview-rounds/meet-bookings/:id', ({ params }, db) => {
    if (!MEET_BOOKING_ID.test(params.id)) return { status: 400, json: { error: 'invalid_id' } };
    const booking = db.r1.meet.enabled ? db.r1.meet.bookings.find((row) => row.id.toLowerCase() === params.id.toLowerCase()) : undefined;
    return booking ? ok(booking) : { status: 404, json: { error: 'not_found' } };
  }],
  // M045 S11: "Next not reviewed" over the R1 list's query (404 unless the server list is on).
  ['GET', '/api/interview-rounds/review-next', ({ query }, db) => r1ReviewNext(query, db, (read, data) => r1QueuePage(read, '', data))],
  // A name goes in no URL, so a `q` is refused here as the API refuses it, and a search is a POST's body.
  ['GET', '/api/interview-rounds', ({ query }, db) => (query.has('q') ? { status: 400, json: { error: 'invalid_query' } } : r1QueuePage(query, '', db))],
  ['POST', '/api/interview-rounds/search', ({ query, body }, db) => r1QueuePage(query, String(body?.q ?? '').toLowerCase(), db)],
  // Only the R1 candidate has rounds (R1-REC); everyone else's list is empty, as before.
  ['GET', '/api/candidates/:id/interview-rounds', ({ params }, db) => ok({ rounds: params.id === R1_CANDIDATE_ID ? db.r1.rounds : (db.r1.otherRounds[params.id] ?? []) })],
  // The recording mint (R1-REC): always 200 with a `state` for the expected conditions; a link only
  // for ready/partial. `db.r1.mints[session]` queues what the link fields are, call by call.
  ['GET', '/api/interview-rounds/:id/recording', ({ params, query }, db) => {
    const sessionId = query.get('session_id') ?? '';
    const round = db.r1.rounds.find((r) => r.id === params.id);
    const attempt = round?.attempts?.find((a) => a.session_id === sessionId);
    if (!round || !attempt) return notFound('recording');
    const summary = attempt.recording;
    if (summary.state !== 'ready' && summary.state !== 'partial') return ok(summary);
    const queue = db.r1.mints[sessionId];
    const queued = queue && queue.length > 0 ? (queue.length > 1 ? queue.shift()! : queue[0]) : null;
    return ok({ ...summary, ...(queued ?? r1PlayableMint(summary.has_video)) } satisfies R1RecordingPlayback);
  }],
  ['GET', '/api/interview-rounds/:id/review', ({ params }, db) => {
    if (params.id !== R1_ROUND_ID) return notFound('round');
    if (!db.reviewMarks.enabled) return ok(db.r1.review);
    return ok({ ...db.r1.review, round: { ...db.r1.review.round, review_mark: db.reviewMarks.r1[params.id] ?? null } });
  }],
  // M044: the round's integrity observations (staff only). Nothing observed, as in production while the
  // integrity switch is off: the review draws no Integrity tab. The unit suites cover the tab itself.
  ['GET', '/api/interview-rounds/:id/integrity', ({ params }) => ok({ round_id: params.id, can_review: true, attempts: [] })],
  ['POST', '/api/interview-rounds/:id/cancel-pending-reject', (_r, db) => {
    db.r1.review.round = { ...db.r1.review.round, status_write: 'pending_reject_cancelled', pending_reject_until: null };
    return ok({ ok: true, auto_status_disabled: false });
  }],
  ['POST', '/api/candidates/:id/interview-rounds', () => created({ id: mintId(), status: 'invited', expires_at: new Date(FROZEN_NOW_MS + 72 * 3_600_000).toISOString(), join_url: R1_JOIN_URL })],
  ['POST', '/api/interview-rounds/:id/cancel', () => ok({ ok: true })],
  ['POST', '/api/interview-rounds/:id/reissue', ({ params }) => ok({ id: params.id, join_url: R1_JOIN_URL })],
  ['POST', '/api/interview-rounds/:id/grant-retake', () => ok({ ok: true })],
  ['GET', '/api/admin/r1/settings', () => ok(R1_SETTINGS)],
  ['PUT', '/api/admin/r1/settings', ({ body }) => ok({ ...R1_SETTINGS, ...body, runtime: undefined })],
  ['GET', '/api/admin/r1/usage', () => ok(R1_USAGE)],
  // 0232: LiveKit Cloud usage, below the 70% line on both meters, so the shell says nothing and the
  // Mission Control card shows its figures.
  ['GET', '/api/admin/livekit-usage', () => ok(LIVEKIT_USAGE)],

  // ── Ashby Mission Control ──────────────────────────────────────────
  // The one question of the "Ashby import is delayed" line on the Dashboard and Candidates pages.
  ['GET', `${ASHBY}/intake`, () => ok({ ok: true, delayed: false })],
  // M045 S1w: the health Mission Control's Ashby sync line reads. The fixture's sync is OK and
  // last succeeded four minutes before the frozen clock (the fields of an API with M045 S1).
  ['GET', `${ASHBY}/health`, () => ok({
    ok: true,
    status: 'healthy',
    reasons: [],
    backlogError: false,
    backlog: {
      reconcileNoProgressRuns: 0,
      reconcileLastSuccessAt: new Date(FROZEN_NOW_MS - 4 * 60_000).toISOString(),
      reconcileBlockedCode: null,
      reconcileBlockedSince: null,
      reconcileNextRetryAt: null,
      reconcileStalledSince: null,
      reconcileStalledReason: null,
      reconcileSyncDegraded: false,
    },
    thresholds: { reconcileNoProgressRuns: 3 },
  } satisfies AshbyMcHealthResponse)],
  ['GET', `${ASHBY}/mappings`, (_r, db) => ok({
    ok: true,
    mappings: db.ashby.mappings,
    truncated: db.ashby.mappingsTruncated === true,
    ...(db.ashby.mappedJobIds ? { mappedJobIds: db.ashby.mappedJobIds } : {}),
  })],
  ['POST', `${ASHBY}/mappings`, ({ body }, db) => {
    const id = mintId();
    db.ashby.mappings.push({ id, externalJobId: String(body?.external_job_id ?? ''), status: 'paused', statusReason: null, deliveryMode: String(body?.delivery_mode ?? 'email'), hasAiStage: true, hasTaStage: true, label: (body?.label as string | null) ?? null, roleId: String(body?.role_id ?? ''), kind: 'screening', updatedAt: nowIso() });
    return ok({ ok: true, id, status: 'paused' });
  }],
  // 0152: an AI Interview mapping: no role, no stages, live at once.
  ['POST', `${ASHBY}/mappings/interview`, ({ body }, db) => {
    const id = mintId();
    db.ashby.mappings.push({ id, externalJobId: String(body?.external_job_id ?? ''), status: 'enabled', statusReason: null, deliveryMode: 'manual', hasAiStage: false, hasTaStage: false, label: (body?.label as string | null) ?? null, roleId: null, kind: 'r1_interview', updatedAt: nowIso() });
    return { status: 201, json: { ok: true, id, status: 'enabled', kind: 'r1_interview' } };
  }],
  ['POST', `${ASHBY}/mappings/:id/pause`, ({ params }, db) => {
    const m = db.ashby.mappings.find((x) => x.id === params.id);
    if (m) m.status = 'paused';
    return ok({ ok: true, status: 'paused' });
  }],
  ['POST', `${ASHBY}/mappings/:id/resume`, ({ params }, db) => {
    const m = db.ashby.mappings.find((x) => x.id === params.id);
    if (m) m.status = 'enabled';
    return ok({ ok: true, status: 'enabled' });
  }],
  ['POST', `${ASHBY}/mappings/:id/archive`, ({ params }, db) => {
    db.ashby.mappings = db.ashby.mappings.filter((x) => x.id !== params.id);
    return ok({ ok: true });
  }],
  ['POST', `${ASHBY}/mappings/:id/backlog/preview`, ({ params }, db) => {
    const m = db.ashby.mappings.find((x) => x.id === params.id);
    if (!m) return notFound('mapping');
    return ok({ ok: true, preview: { runId: mintId(), mappingId: m.id, externalJobId: m.externalJobId, stageId: 'e2e-stage-ai-screening', expectedCount: 14, cap: 200, expiresAt: new Date(FROZEN_NOW_MS + 15 * 60_000).toISOString(), configVersion: 3, activationEpoch: 2 } });
  }],
  ['POST', `${ASHBY}/mappings/:id/backlog/confirm`, ({ body }) => ok({ ok: true, status: 'queued', run_id: String(body?.run_id ?? ''), queued_count: Number(body?.expected_count ?? 0) })],
  ['GET', `${ASHBY}/mappings/:id/scorecard-binding`, (_r, db) => ok(db.ashby.bindingPreview)],
  // ── 0208 Calling rules ────────────────────────────────────────────
  ['GET', `${ASHBY}/routing`, (_r, db) => ok(db.ashby.routing)],
  ['POST', `${ASHBY}/routing/switch`, ({ body }, db) => {
    const r = db.ashby.routing;
    if (Number(body?.expected_version) !== r.control.version) return { status: 409, json: { ok: false, error: 'version_conflict' } };
    const lane = body?.lane === 'warm' ? 'warm' : 'cold';
    const at = new Date(FROZEN_NOW_MS).toISOString();
    const s = r.control[lane];
    s.on = body?.on === true;
    if (s.on) { s.on_at = at; s.first_on_at ??= at; }
    r.control.version += 1;
    return ok({ ok: true, status: 'ok', version: r.control.version });
  }],
  ['POST', `${ASHBY}/mappings/:id/lanes`, ({ params, body }, db) => {
    const job = db.ashby.routing.jobs.find((j) => j.mapping_id === params.id);
    if (!job) return { status: 404, json: { ok: false, error: 'not_found' } };
    for (const lane of ['cold', 'warm'] as const) {
      const id = (body as Record<string, unknown> | undefined)?.[`${lane}_role_id`];
      job[lane] = typeof id === 'string'
        ? { role_id: id, own: true, ok: job.status === 'enabled', reason: job.status === 'enabled' ? null : 'job_not_live' }
        : { role_id: null, own: false, ok: false, reason: job.status === 'enabled' ? 'no_agent' : 'job_not_live' };
    }
    return ok({ ok: true, status: 'ok', mapping_id: params.id });
  }],
  ['POST', `${ASHBY}/routing/tests`, ({ body }, db) => {
    const id = mintId();
    const expires = new Date(FROZEN_NOW_MS + 2 * 3_600_000).toISOString();
    db.ashby.routing.tests.push({ id, mapping_id: String(body?.mapping_id), lane: body?.lane === 'warm' ? 'warm' : 'cold', expires_at: expires });
    return ok({ ok: true, test: { status: 'ok', pass_id: id, expires_at: expires }, check: 'not_in_stage', candidate_name: 'Test Candidate' });
  }],
  ['POST', `${ASHBY}/routing/tests/:id/check`, () => ok({ ok: true, check: 'found_in_stage', candidate_name: 'Test Candidate' })],
  ['POST', `${ASHBY}/routing/tests/:id/end`, ({ params }, db) => {
    db.ashby.routing.tests = db.ashby.routing.tests.filter((t) => t.id !== params.id);
    return ok({ ok: true, status: 'ok' });
  }],
  ['GET', `${ASHBY}/workflows`, (_r, db) => ok({ ok: true, workflows: db.ashby.workflows, truncated: db.ashby.workflowsTruncated === true })],
  ['POST', `${ASHBY}/workflows/:id/cancel`, () => ok({ ok: true, status: 'cancelled', cancelled_operations: 1, cancelled_ingestion: 0 })],
  ['POST', `${ASHBY}/workflows/:id/invite`, () => ok({ ok: true, invite_id: mintId(), join_url: 'https://hello.example.com/candidate/join#invite=e2e-one-time-token', expires_at: new Date(FROZEN_NOW_MS + 24 * 3_600_000).toISOString(), ttl_hours: 24, revoked_invites: 0 } satisfies AshbyManualInviteResponse)],
  ['GET', `${ASHBY}/jobs`, (_r, db) => ok({ ok: true, jobs: db.ashby.jobs, truncated: false, withheld: db.ashby.withheld })],
  ['GET', `${ASHBY}/jobs/:jobId/feedback-form`, (_r, db) => ok({ ok: true, forms: [db.ashby.feedbackForm], empty: false, truncated: false })],
  ['POST', `${ASHBY}/operations/:id/retry`, () => ok({ ok: true, status: 'pending' })],
  // The stage catalogue (M031). The API's rules, kept small: a refresh fills an
  // unread catalogue and never overwrites a label; "Not labelled" (null) puts a
  // stage back on its default.
  ['GET', `${ASHBY}/stage-catalog`, (_r, db) => ok({
    ok: true,
    stages: db.ashby.stagesRead ? db.ashby.stages : [],
    enabledMappings: db.ashby.mappings.filter((m) => m.status === 'enabled').length,
    unreadMappings: db.ashby.stagesRead ? 0 : db.ashby.mappings.filter((m) => m.status === 'enabled').length,
    truncated: false,
  })],
  ['POST', `${ASHBY}/stage-catalog/refresh`, (_r, db) => {
    const enabled = db.ashby.mappings.filter((m) => m.status === 'enabled').length;
    const first = !db.ashby.stagesRead;
    db.ashby.stagesRead = true;
    const seen = enabled > 0 ? db.ashby.stages.length : 0;
    return ok({
      ok: true,
      refresh: {
        mappings: { enabled, truncated: false },
        jobs: { attempted: enabled, read: enabled, failed: 0, notTried: 0 },
        failures: [],
        stages: {
          seen,
          inserted: first ? seen : 0,
          updated: first ? 0 : seen,
          defaulted: first ? db.ashby.stages.filter((s) => s.milestoneSource === 'default').length : 0,
          redefaulted: 0,
          leftPlan: 0,
        },
        deadlineHit: false,
      },
    });
  }],
  ['PATCH', `${ASHBY}/stage-catalog/:stageId`, ({ params, body }, db) => {
    const stage = db.ashby.stages.find((s) => s.id === params.stageId);
    if (!stage) return { status: 404, json: { ok: false, error: 'not_found' } };
    const milestone = body?.milestone;
    if (milestone === null) {
      const fallback = STAGE_DEFAULTS[stage.title ?? ''] ?? null;
      stage.milestone = fallback;
      stage.milestoneSource = fallback ? 'default' : null;
    } else {
      stage.milestone = milestone as typeof stage.milestone;
      stage.milestoneSource = 'admin';
    }
    return ok({ ok: true, stage });
  }],

  // ── Ashby candidate-scoped review (opaque application link) ────────
  ['GET', '/api/integrations/ashby/review/:linkId', ({ params }, db) => {
    const detail = params.linkId === SCOPED_REVIEW_LINK_ID ? db.candidateDetail(STAR_CANDIDATE_ID) : null;
    return detail ? ok({ ...detail, sessions: detail.sessions.map(bareSessionRow) }) : notFound('application link');
  }],
  ['GET', '/api/integrations/ashby/review/:linkId/notes', ({ params }, db) => ok({ notes: params.linkId === SCOPED_REVIEW_LINK_ID ? db.notes.filter((n) => n.candidate_id === STAR_CANDIDATE_ID) : [] })],
  ['GET', '/api/integrations/ashby/review/:linkId/workflow', ({ params }, db) => ok({ ok: true, workflow: params.linkId === SCOPED_REVIEW_LINK_ID ? db.ashbyWorkflowFor(STAR_CANDIDATE_ID) : null })],

  // ── Phone calendar ─────────────────────────────────────────────────
  ['GET', '/api/phone/calendar', ({ query }, db) => {
    const from = Date.parse(query.get('from') ?? '');
    const to = Date.parse(query.get('to') ?? '');
    const appointments = db.appointments.filter((a) => {
      const t = Date.parse(a.starts_at);
      return t >= from && t < to;
    });
    return ok({ ok: true, enabled: true, range: { from: query.get('from') ?? '', to: query.get('to') ?? '' }, window: PHONE_WINDOW, count: appointments.length, truncated: false, appointments } satisfies PhoneCalendarResponse);
  }],
  ['GET', '/api/phone/calendar/slots', ({ query }, db) => {
    const date = query.get('date') ?? '';
    const slots = phoneSlots(date, db.appointments);
    return ok({ ok: true, enabled: true, date, window: PHONE_WINDOW, slot_seconds: 1800, max_concurrent: 2, booked_total: slots.reduce((s, x) => s + x.booked, 0), occupancy_truncated: false, slots } satisfies PhoneSlotsResponse);
  }],
  ['POST', '/api/phone/appointments', () => ok(phoneWrite())],
  ['PATCH', '/api/phone/appointments/:id', () => ok(phoneWrite())],
  ['DELETE', '/api/phone/appointments/:id', ({ params }) => ok({ ok: true, appointment_id: params.id, version: 3, already_cancelled: false })],
  // Mission Control's halt control. Dialling is live in the fixture, so the
  // control shows its resting "pause" state; the writes echo a clean toggle.
  ['GET', '/api/phone/health', () => ok({ ok: true, enabled: true, status: 'ok', reasons: [], admission: { control_present: true, halted: false, halt_reason: null } } satisfies PhoneHealthResponse)],
  // M045: the shell's light halt read. Production has no such route yet, so it answers 404 here as
  // there, and the shell reads `/api/phone/health` above (one e2e case overrides it with a 200).
  ['GET', '/api/phone/halt-state', () => notFound('route')],
  ['POST', '/api/phone/halt', () => ok({ ok: true, halted: true, already_halted: false, reason: 'operator_pause', requested_reason: 'operator_pause' } satisfies PhoneHaltResponse)],
  ['POST', '/api/phone/halt/clear', () => ok({ ok: true, halted: false, was_halted: true, previous_reason: 'operator_pause' } satisfies PhoneHaltClearResponse)],

  // ── Business impact (M031 API contract) ────────────────────────────
  // Both reads are computed from one invented set of applications (impact.ts), so a count and the
  // list behind it agree. `db.impact` reaches every state the page has.
  ['GET', '/api/impact/summary', ({ query }, db) => impactSummary(query, db.impact)],
  ['GET', '/api/impact/candidates', ({ query }, db) => impactCandidates(query, db.impact)],

  // ── Ask Hiku chat (M047, design 8.4; hiku.ts) ──────────────────────
  ...hikuRoutes(),
  // M052: the staff WhatsApp page.
  ...whatsappRoutes(),
  // Candidate buckets: both reads answer 404 until a spec enables them (buckets.ts).
  ...bucketRoutes(),
  // M059: the Candidates page asks whether the TA-pending Priority assistant is on. Off by default, so the page
  // draws nothing of it and every existing spec keeps today's Candidates page; priority-assistant.e2e.ts arms it.
  ...priorityAssistantRoutes(),
  // M057: Bot knowledge. `GET /api/bot-knowledge/overview` answers `{armed: false}` by default (the admin
  // shell reads it), so every existing spec keeps today's sidebar; bot-knowledge.e2e.ts arms it per page.
  ...botKnowledgeRoutes(),
  // Structured Lexy interview bots: every `/api/r1-bots` row answers 404 `not_enabled` and `/api/me` has no
  // `lexy_bots` until a spec arms it per page (lexy-bots.ts), so every existing spec keeps today's pages.
  ...lexyBotRoutes(),

  // ── Scorecards: metric library ("Scorebar") + role scorecards ──────
  ['GET', '/api/scorecards/metrics', (_r, db) => ok(db.metrics)],
  ['POST', '/api/scorecards/metrics/draft', ({ body }) => {
    const name = String(body?.name ?? 'this metric').toLowerCase();
    return ok({
      default_instruction: `Look for specific, first-hand evidence of ${name} in the answers.`,
      rubric: { 1: 'No relevant evidence.', 2: 'A general claim without an example.', 3: 'One specific example.', 4: 'Several specific examples with outcomes.' },
    } satisfies ScorecardMetricDraft);
  }],
  ['POST', '/api/scorecards/metrics', ({ body }, db) => {
    const name = String(body?.name ?? 'New metric');
    const metric: ScorecardMetricTemplate = { id: mintId(), key: String(body?.key ?? name.toLowerCase().replace(/[^a-z0-9]+/g, '_')), name, description: (body?.description as string | null) ?? null, default_instruction: String(body?.default_instruction ?? ''), rubric: body?.rubric as ScorecardMetricTemplate['rubric'], archived_at: null, version: 1, created_at: nowIso(), updated_at: nowIso(), created_by: ADMIN_USER_ID };
    db.metrics.push(metric);
    return created(metric);
  }],
  ['PATCH', '/api/scorecards/metrics/:id', ({ params, body }, db) => {
    const metric = db.metrics.find((m) => m.id === params.id);
    if (!metric) return notFound('metric');
    Object.assign(metric, body, { version: metric.version + 1, updated_at: nowIso() });
    return ok(metric);
  }],
  ['POST', '/api/scorecards/metrics/:id/archive', ({ params }, db) => {
    const metric = db.metrics.find((m) => m.id === params.id);
    if (!metric) return notFound('metric');
    db.metrics = db.metrics.filter((m) => m.id !== params.id);
    return ok({ ...metric, archived_at: nowIso() });
  }],
  ['GET', '/api/scorecards/roles/:roleId/scorecard', ({ params }, db) => ok({ scorecard: db.roleScorecards[params.roleId] ?? null })],
  ['PUT', '/api/scorecards/roles/:roleId/scorecard', ({ params }, db) => ok({ scorecard: db.roleScorecards[params.roleId] ?? null })],
  ['POST', '/api/scorecards/roles/:roleId/scorecard/redistribute', ({ body }) => {
    const metrics = (body?.metrics ?? []) as RoleScorecardMetric[];
    return ok({ metrics: redistribute(metrics, String(body?.editedMetricId ?? ''), Number(body?.newWeightBps ?? 0)) });
  }],
];

interface CompiledRoute {
  method: string;
  pattern: string;
  regex: RegExp;
  keys: string[];
  handler: Handler;
}

const COMPILED: CompiledRoute[] = ROUTES.map(([method, pattern, handler]) => {
  const keys: string[] = [];
  const source = pattern
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      keys.push(segment.slice(1));
      return '([^/]+)';
    })
    .join('/');
  return { method, pattern, regex: new RegExp(`^${source}$`), keys, handler };
});

/** Every `METHOD pattern` the router answers — handy when reporting a gap. */
export const KNOWN_ENDPOINTS = COMPILED.map((r) => `${r.method} ${r.pattern}`);

/**
 * Resolve one request. `null` means "no row matches": the caller must treat
 * that as a harness gap, never as an empty success.
 */
export function routeApi(method: string, url: URL, body: Record<string, unknown> | null, db: Dataset): MockResponse | null {
  for (const route of COMPILED) {
    if (route.method !== method) continue;
    const match = route.regex.exec(url.pathname);
    if (!match) continue;
    const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(match[i + 1])]));
    return route.handler({ method, path: url.pathname, query: url.searchParams, params, body }, db);
  }
  return null;
}
