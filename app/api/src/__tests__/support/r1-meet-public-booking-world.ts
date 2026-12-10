/** Deterministic S06 world. All three vendors have injected transports; never uses live data. */
import { AshbyClient } from '../../integrations/ashby/client.js';
import { createR1MeetGoogle } from '../../integrations/google/client.js';
import type { GoogleTransport, GoogleTransportRequest, GoogleTransportResponse } from '../../integrations/google/http.js';
import { createRecallClient } from '../../integrations/recall/client.js';
import { createR1MeetPublicStore, type R1PublicCreateInput } from '../../lib/r1/meet/public/store.js';
import { createR1MeetCalendarStore } from '../../lib/r1/meet/public/calendar-store.js';
import type { R1MeetLog, R1MeetLogMeta } from '../../lib/r1/meet/recall-actions.js';
import { createR1MeetFakeDb, type FakeAnswer } from './r1-meet-fake-db.js';
import { createFakeGoogle, FAKE_GOOGLE_CLIENT_ID, FAKE_GOOGLE_CLIENT_SECRET, FAKE_GOOGLE_REFRESH_TOKEN } from './google-fake.js';
import { createFakeRecall, FAKE_RECALL_API_KEY } from './recall-fake.js';
import { fixtureId, MEET_URL } from './r1-meet-harness.js';
import type { R1MeetPublicConfig } from '../../lib/r1/meet/config.js';
import { mintR1MeetGridToken } from '../../lib/r1/meet/public/tokens.js';
import { r1MeetManageTokenDigest } from '../../lib/r1/meet/public/manage-token.js';
import { createR1MeetStore } from '../../lib/r1/meet/runtime-store.js';
import { r1MeetAshbyClientLogger } from '../../lib/r1/meet/feedback-ashby.js';
import { r1MeetGoogleClientLogger } from '../../lib/r1/meet/calendar-sync.js';
import { r1MeetRecallClientLogger } from '../../lib/r1/meet/recall-actions.js';
import type { RecallTransportRequest, RecallTransportResponse } from '../../integrations/recall/client.js';

/** A one-shot failure/late-answer seam around the existing Google fake, never a live transport. */
export type PublicWorldGoogleScript = Error | ((request: GoogleTransportRequest,
  next: () => Promise<GoogleTransportResponse>) => Promise<GoogleTransportResponse>);
export type PublicWorldRecallScript = Error | ((request: RecallTransportRequest,
  next: () => Promise<RecallTransportResponse>) => Promise<RecallTransportResponse>);

export interface R1MeetPublicBookingWorldOptions {
  /**
   * Attach the production vendor-client loggers (r1MeetAshbyClientLogger, r1MeetGoogleClientLogger,
   * r1MeetRecallClientLogger) over this log, as the real route wiring does, so a privacy scan sees
   * every vendor line the route would emit (S06-T6-2). Omitted: the clients log nothing.
   */
  readonly vendorLog?: R1MeetLog;
}

export function createR1MeetPublicBookingWorld(options: R1MeetPublicBookingWorldOptions = {}) {
  const vendorLog = options.vendorLog;
  let epoch = Date.parse('2030-01-01T03:00:00.000Z');
  let monotonic = 0;
  const timeline: string[] = [], sleeps: number[] = [], audits: unknown[] = [];
  const logs: { level: string; meta: R1MeetLogMeta }[] = [];
  const source: NodeJS.ProcessEnv = {};
  source['WORKER_CONTEXT_SECRET'] = 'world-' + 'w'.repeat(40);
  const now = () => epoch, monotonicNow = () => monotonic;
  const advance = (ms: number) => {
    if (!Number.isFinite(ms) || ms < 0) throw new Error('world_invalid_advance');
    epoch += ms; monotonic += ms;
  };
  const sleep = async (ms: number) => { sleeps.push(ms); advance(ms); };
  const log: R1MeetLog = Object.fromEntries(['info', 'warn', 'error'].map((level) => [level,
    (meta: R1MeetLogMeta) => logs.push({ level, meta: structuredClone(meta) }),
  ])) as unknown as R1MeetLog;
  const db = createR1MeetFakeDb({ now, timeline, publicTriggers: true });
  type RpcScript = FakeAnswer | Error | ((args: Record<string, any>, next: () => Promise<FakeAnswer>) => Promise<FakeAnswer>);
  const scripts = new Map<string, RpcScript[]>();
  // S12's read/import RPCs are modelled here, without extending the runtime fake's default world.
  const stages: Record<string, any>[] = [];
  (db.tables as unknown as Record<string, unknown>).ashby_stage_catalog = stages;
  const same = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
  const held = (ids: Set<unknown>) => db.tables.data_subject_requests.some((r) => ids.has(r.candidate_id)
    && ['correct', 'restrict', 'delete'].includes(r.request_type) && ['pending', 'in_progress', 'fulfilled'].includes(r.request_status));
  const completed = (ids: Set<unknown>) => db.tables.interview_rounds.some((r) => ids.has(r.candidate_id)
    && r.kind === 'sales_r1' && (r.status === 'completed' || r.attempts_counted > 0));
  const personCandidates = (person: unknown) => new Set(db.tables.ashby_application_links
    .filter((l) => l.provider === 'ashby' && same(l.external_candidate_id, person)).map((l) => l.candidate_id));
  const s12 = async (name: string, a: Record<string, any>): Promise<FakeAnswer> => {
    if (!['r1_meet_public_local_rows', 'r1_meet_public_person_r1_check', 'r1_meet_public_import_application',
      'r1_meet_public_person_check', 'r1_meet_public_import_person_application', 'r1_meet_public_person_state'].includes(name)) return db.client.rpc(name, a);
    db.calls.push({ kind: 'rpc', name, args: structuredClone(a) }); timeline.push(`db:${name.replace(/^r1_meet_/, '')}`);
    const ok = (data: unknown): FakeAnswer => ({ data, error: null });
    const no = (code: string) => ok({ status: 'refused', code });
    if (name === 'r1_meet_public_local_rows') {
      const rows: Record<string, unknown>[] = [];
      for (const c of [...db.tables.candidates].sort((x, y) => x.id.localeCompare(y.id))) {
        const email = a.p_email !== null && c.email?.trim().toLowerCase() === a.p_email;
        const phone = a.p_phone !== null && c.phone_e164 === a.p_phone;
        if (!email && !phone) continue;
        const links = db.tables.ashby_application_links.filter((l) => l.provider === 'ashby' && l.candidate_id === c.id);
        for (const l of links.length ? links : [null]) rows.push({ candidate_id: c.id,
          matched_by: email && phone ? 'both' : email ? 'email' : 'phone', application_id: l?.external_application_id ?? null,
          ashby_candidate_id: l?.external_candidate_id ?? null, link_terminal: l === null || l.terminal_state !== null,
          mapping_enabled: l !== null && db.tables.ashby_job_mappings.some((m) => m.id === l.job_mapping_id && m.status === 'enabled' && m.archived_at === null),
          dsar_hold: held(new Set([c.id])), decision_blocked: c.decision_use_blocked_at !== null });
      }
      return ok({ status: 'ok', rows: rows.slice(0, a.p_limit) });
    }
    // 0154 §3: the person-wide gate over the pool, no candidate and no application.
    if (name === 'r1_meet_public_person_state') {
      const pool = a.p_ashby_candidate_ids as string[];
      if (!Array.isArray(pool) || pool.length < 1 || pool.length > 200) return ok({ status: 'invalid_request', field: 'ashby_candidate_ids' });
      const mine = new Set<unknown>();
      for (const person of pool) for (const c of personCandidates(person)) if (c !== null) mine.add(c);
      const nowMs = Date.parse(a.p_now);
      if (held(mine) || db.tables.ashby_application_links.some((l) => pool.some((p) => same(l.external_candidate_id, p))
        && l.terminal_reason === 'subject_erasure')) return no('dsar_hold');
      if (db.tables.candidates.some((c) => mine.has(c.id) && c.decision_use_blocked_at != null)) return no('candidate_ineligible');
      const LIVE = ['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'];
      const reusable = (r: Record<string, any>) => (r.channel ?? 'browser') === 'meet' && ['invited', 'in_progress'].includes(r.status)
        && Date.parse(r.expires_at) > nowMs && (r.starts_used ?? 0) < 3 && (r.attempts_counted ?? 0) < (r.attempts_allowed ?? 2)
        && !db.tables.call_sessions.some((x) => x.interview_round_id === r.id && ['created', 'waiting', 'in_progress'].includes(x.status))
        && !db.tables.r1_meet_bookings.some((b) => b.round_id === r.id && !['completed', 'cancelled', 'failed', 'drained'].includes(b.status));
      if (db.tables.r1_meet_bookings.some((b) => mine.has(b.candidate_id) && LIVE.includes(b.status))
        || db.tables.interview_rounds.some((r) => mine.has(r.candidate_id) && r.kind === 'sales_r1'
          && (r.status === 'in_progress' || (r.status === 'invited' && Date.parse(r.expires_at) > nowMs)) && !reusable(r))) return no('already_booked');
      for (const c of mine) {
        if (completed(new Set([c])) && !db.tables.interview_rounds.some((r) => r.candidate_id === c && r.kind === 'sales_r1' && reusable(r))) {
          return no('r1_completed');
        }
      }
      return ok({ status: 'eligible' });
    }
    const link = db.tables.ashby_application_links.find((l) => l.provider === 'ashby' && l.external_application_id === a.p_ashby_application_id);
    if (name === 'r1_meet_public_person_r1_check') {
      if (!link || link.candidate_id !== a.p_candidate_id) return no('application_unknown');
      const others = personCandidates(link.external_candidate_id); others.delete(a.p_candidate_id);
      return completed(others) ? no('r1_completed') : ok({ status: 'eligible' });
    }
    // 0151 §3: the whole person (the pool plus the link's own Ashby candidate id).
    if (name === 'r1_meet_public_person_check') {
      if (!link || link.candidate_id !== a.p_candidate_id) return no('application_unknown');
      const mine = new Set<unknown>([a.p_candidate_id]);
      for (const person of [...(a.p_ashby_candidate_ids as string[]), link.external_candidate_id]) {
        if (typeof person === 'string') for (const c of personCandidates(person)) mine.add(c);
      }
      if (held(mine) || db.tables.ashby_application_links.some((l) => mine.has(l.candidate_id) && l.terminal_reason === 'subject_erasure')) return no('dsar_hold');
      if (db.tables.candidates.some((c) => mine.has(c.id) && c.decision_use_blocked_at != null)) return no('candidate_ineligible');
      const others = new Set(mine); others.delete(a.p_candidate_id); others.delete(null);
      const nowMs = Date.parse(a.p_now);
      if (db.tables.r1_meet_bookings.some((b) => others.has(b.candidate_id)
        && ['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'].includes(b.status))
        || db.tables.interview_rounds.some((r) => others.has(r.candidate_id) && r.kind === 'sales_r1'
          && (r.status === 'in_progress' || (r.status === 'invited' && Date.parse(r.expires_at) > nowMs)))) return no('already_booked');
      return completed(others) ? no('r1_completed') : ok({ status: 'eligible' });
    }
    const ids = personCandidates(a.p_ashby_candidate_id);
    // 0151 §2: the holds and one R1 per person read every record of the pool.
    for (const person of (a.p_ashby_candidate_ids as string[] | undefined) ?? []) for (const c of personCandidates(person)) ids.add(c);
    if (link) ids.add(link.candidate_id);
    if (held(ids)) return no('dsar_hold');
    if (db.tables.candidates.some((c) => ids.has(c.id) && c.decision_use_blocked_at !== null)) return no('candidate_ineligible');
    if (link?.terminal_state != null) return no('application_terminal');
    if (link && link.candidate_id === null) return no('link_unbound');
    if (link) return ok({ status: 'exists', candidate_id: link.candidate_id, application_link_id: link.id });
    // 0154 §4: one R1 per Ashby person has its own code.
    if (completed(ids)) return no('r1_completed');
    const mapping = db.tables.ashby_job_mappings.find((m) => m.provider === 'ashby' && m.external_job_id === a.p_ashby_job_id && m.status === 'enabled' && m.archived_at === null);
    if (!mapping) return no('mapping_unavailable');
    const shell = db.seedCandidate({ id: fixtureId(), name: a.p_name, email: a.p_email, phone_e164: a.p_phone_e164,
      phone_raw: null, phone_valid: false, decision_use_blocked_at: null, created_at: a.p_now, updated_at: a.p_now });
    const imported = db.linkApplication(a.p_ashby_application_id, shell.id);
    Object.assign(imported, { id: fixtureId(), external_candidate_id: a.p_ashby_candidate_id, job_mapping_id: mapping.id,
      external_job_id: a.p_ashby_job_id, external_stage_id: a.p_ashby_stage_id, intake_type: 'r1_public_booking' });
    return ok({ status: 'imported', candidate_id: shell.id, application_link_id: imported.id });
  };
  const client = { from: db.client.from.bind(db.client), rpc: async (name: string, args: Record<string, unknown>) => {
    const script = scripts.get(name);
    if (script?.length) {
      db.calls.push({ kind: 'rpc', name, args: structuredClone(args) }); timeline.push(`db:${name.replace(/^r1_meet_/, '')}`);
      const result = script.shift()!;
      if (result instanceof Error) throw result;
      if (typeof result === 'function') return result(args, () => s12(name, args));
      return structuredClone(result);
    }
    return s12(name, args);
  } } as unknown as typeof db.client;
  const store = createR1MeetPublicStore(client);
  const calendar = createR1MeetCalendarStore(client);
  const candidateId = fixtureId(), applicationId = fixtureId(), personId = fixtureId(), mappingId = fixtureId(), staffId = fixtureId();
  const typed = { name: 'Typed Visitor Marker', email: 'typed-visitor@example.invalid', phone: '+919876543210' };
  const onFile = { name: 'Ashby Person Marker', email: 'on-file-person@example.invalid', phone: '+919123456789' };
  db.seedCandidate({ id: candidateId, name: onFile.name, email: onFile.email, phone_e164: onFile.phone, decision_use_blocked_at: null });
  const link = db.linkApplication(applicationId, candidateId);
  Object.assign(link, { id: fixtureId(), external_candidate_id: personId, job_mapping_id: mappingId });
  db.tables.ashby_job_mappings.push({ id: mappingId, provider: 'ashby', external_job_id: 'world-job', status: 'enabled', archived_at: null });
  const template = { id: fixtureId(), version: '2030-01', locale: 'en-IN', title: 'R1 consent notice', body_md: 'World notice copy.', required_consents: ['ai_interview'], is_active: true };
  db.tables.interview_round_consent_templates.push(template);
  db.users.add(staffId);
  const createInput = (): R1PublicCreateInput => ({
    bookingId: fixtureId(), requestId: fixtureId(), candidateId, applicationId, meetUrl: MEET_URL,
    startAt: new Date(epoch + 3 * 3600000).toISOString(), endAt: new Date(epoch + 3 * 3600000 + 45 * 60000).toISOString(),
    createdBy: staffId, slotSeats: 2, publicDayLimit: 20, botDayLimit: 20, objectiveProfile: 'r1_dex_sales', expiryGraceSec: 7200,
    consent: { template_version: template.version, consents: [...template.required_consents], in_india: true, ip_prefix: '192.0.2.0/24', user_agent: 'world-browser' }, nowIso: new Date(epoch).toISOString(),
  });
  const googleFake = createFakeGoogle({ now, dexEmail: 'lexy@world.example.invalid' });
  const googleScripts = new Map<string, PublicWorldGoogleScript[]>();
  const googleTransport: GoogleTransport = async (req) => {
    const path = new URL(req.url).pathname;
    timeline.push(`google:${req.method}:${path}`);
    const script = googleScripts.get(`${req.method}:${path}`)?.shift();
    if (script instanceof Error) throw script;
    return script === undefined ? googleFake.transport(req) : script(req, () => googleFake.transport(req));
  };
  const google = createR1MeetGoogle({ settings: { authMode: 'oauth_refresh', dexEmail: 'lexy@world.example.invalid',
    clientId: FAKE_GOOGLE_CLIENT_ID, clientSecret: FAKE_GOOGLE_CLIENT_SECRET, refreshToken: FAKE_GOOGLE_REFRESH_TOKEN }, meetMode: 'calendar', now,
    transport: googleTransport, ...(vendorLog ? { logger: r1MeetGoogleClientLogger(vendorLog) } : {}) });
  const recallFake = createFakeRecall({ now: () => new Date(epoch) });
  const recallScripts = new Map<string, PublicWorldRecallScript[]>();
  const recall = createRecallClient({ apiKey: FAKE_RECALL_API_KEY, ...(vendorLog ? { logger: r1MeetRecallClientLogger(vendorLog) } : {}), transport: async (req) => {
    timeline.push(`recall:${req.method}`);
    const script = recallScripts.get(req.method)?.shift();
    if (script instanceof Error) throw script;
    return script === undefined ? recallFake.transport(req) : script(req, () => recallFake.transport(req));
  } });
  const ashbyCalls: { operation: string; body: Record<string, unknown> }[] = [];
  const applications = new Map<string, unknown>([[applicationId, { id: applicationId, status: 'Active', candidate: { id: personId }, job: { id: 'world-job' } }]]);
  const people = new Map<string, unknown>([[personId, { id: personId, name: onFile.name, primaryEmailAddress: { value: onFile.email },
    emailAddresses: [{ value: onFile.email }, { value: typed.email }], phoneNumbers: [{ value: onFile.phone }], applicationIds: [applicationId], doNotContact: false, fraudStatus: null }]]);
  const ashbyScripts = new Map<string, unknown[]>();
  // candidate.search answers moreDataAvailable from this switch (0153: a full page with more behind it).
  let searchMoreData = false;
  const ashby = new AshbyClient({ apiKey: 'world-' + 'a'.repeat(32), maxAttempts: 1, timeoutMs: 5000, sleep,
    ...(vendorLog ? { logger: r1MeetAshbyClientLogger(vendorLog) } : {}),
    transport: async (req) => {
      const operation = new URL(req.url).pathname.slice(1), body = JSON.parse(req.body) as Record<string, unknown>;
      timeline.push(`ashby:${operation}`); ashbyCalls.push({ operation, body });
      const scripted = ashbyScripts.get(operation);
      let result: unknown;
      if (scripted?.length) { result = scripted.shift(); if (result instanceof Error) throw result;
        if (typeof result === 'function') result = await result(body); }
      else if (operation === 'application.info') result = applications.get(String(body.applicationId));
      else if (operation === 'candidate.info') result = people.get(String(body.id));
      else if (operation === 'candidate.search') result = [...people.values()];
      else throw new Error('world_unsupported_ashby_operation');
      if (result === undefined) throw new Error('world_missing_ashby_fixture');
      return { status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ success: true, results: result,
        moreDataAvailable: operation === 'candidate.search' ? searchMoreData : false }) };
    } });
  const queue: unknown[] = [];
  const queueScripts: (Error | (() => Promise<void>))[] = [];
  const runtime = createR1MeetStore(client);
  const seedManaged = async (withBot = false) => {
    const input = createInput();
    const result = await store.create(input);
    if (result.status !== 'booked') throw new Error('world_seed_failed');
    const token = Buffer.alloc(32, 17).toString('base64url');
    const digest = r1MeetManageTokenDigest(token, source)!;
    await calendar.setManageDigest({ bookingId: input.bookingId, digest, nowIso: new Date(epoch).toISOString() });
    let botId: string | null = null;
    if (withBot) {
      const bot = await recall.createBot({ meeting_url: input.meetUrl, join_at: new Date(Date.parse(input.startAt) - 120000).toISOString() },
        { idempotencyKey: `world-manage-${input.bookingId}` });
      botId = bot.id;
      await runtime.setBot({ bookingId: input.bookingId, action: 'attach', expectedVersion: result.version,
        expectedKeyAttempt: result.key_attempt, recallBotId: botId, videoSource: 'speaker', nowIso: new Date(epoch).toISOString() });
    }
    const row = db.booking(input.bookingId)!;
    db.calls.length = 0; timeline.length = 0; recallFake.calls.length = 0;
    return { input, row, token, digest, botId };
  };
  const publicConfig: Extract<R1MeetPublicConfig, { status: 'on' }> = {
    status: 'on', google: { authMode: 'oauth_refresh', dexEmail: 'lexy@world.example.invalid',
      clientId: FAKE_GOOGLE_CLIENT_ID, clientSecret: FAKE_GOOGLE_CLIENT_SECRET, refreshToken: FAKE_GOOGLE_REFRESH_TOKEN },
    meetMode: 'calendar', botMode: 'guest', serviceUserId: staffId, dailyBotCap: 20,
    bookPageUrl: 'https://world.example.invalid/book', managePageUrl: 'https://world.example.invalid/book/manage',
    maxMoves: 3, manageCutoffMinutes: 30, requireR1Stage: false, calendarRetentionDays: 30, preSlotRecheck: true,
    slot: { slotMinutes: 45, stepMinutes: 30, firstStartMinuteIst: 540, lastStartMinuteIst: 1230,
      isoWeekdays: [1, 2, 3, 4, 5, 6, 7], closedDates: [], minNoticeMinutes: 60, horizonDays: 7,
      slotCapacity: 2, browserHeadroom: 0, publicDailyCap: 20 },
  };
  const bookBody = () => ({ ...typed, request_id: fixtureId(), slot_start: '2030-01-01T06:00:00.000Z',
    grid_token: mintR1MeetGridToken(epoch - 3500, source)!, website: '',
    consent: { template_version: template.version, consents: [...template.required_consents], in_india: true } });
  return {
    now, monotonicNow, advance, sleep, sleeps, source, timeline, db, client, store, calendar, log, logs, audits,
    google, googleFake, googleTransport, recall, recallFake, ashby, ashbyCalls, applications, people, template, typed, onFile,
    candidateId, applicationId, personId, mappingId, staffId, createInput, stages, publicConfig, bookBody, runtime, seedManaged,
    scriptRpc(name: string, ...answers: RpcScript[]) { scripts.set(name, answers); },
    scriptAshby(operation: string, ...results: unknown[]) { ashbyScripts.set(operation, results); },
    setSearchMoreData(value: boolean) { searchMoreData = value; },
    scriptGoogle(method: GoogleTransportRequest['method'], path: string, ...answers: PublicWorldGoogleScript[]) {
      googleScripts.set(`${method}:${path}`, answers);
    },
    scriptRecall(method: string, ...answers: PublicWorldRecallScript[]) { recallScripts.set(method, answers); },
    scriptQueue(...answers: (Error | (() => Promise<void>))[]) { queueScripts.push(...answers); },
    audit: async (entry: unknown) => { audits.push(structuredClone(entry)); }, queue,
    enqueue: async (spec: Parameters<typeof db.enqueue>[0]) => {
      timeline.push('queue:enqueue'); queue.push(structuredClone(spec));
      const script = queueScripts.shift();
      if (script instanceof Error) throw script;
      if (script) await script();
      db.enqueue(spec);
    },
    /** Explicit lifetime: each test restores the tripwire in finally/afterEach. */
    installNetworkTripwire() {
      const previous = globalThis.fetch;
      let hits = 0;
      globalThis.fetch = async () => { hits++; throw new Error('world_network_forbidden'); };
      return { hits: () => hits, restore() { globalThis.fetch = previous; } };
    },
  };
}
export type R1MeetPublicBookingWorld = ReturnType<typeof createR1MeetPublicBookingWorld>;
