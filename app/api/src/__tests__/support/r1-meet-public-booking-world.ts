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

/** A one-shot failure/late-answer seam around the existing Google fake, never a live transport. */
export type PublicWorldGoogleScript = Error | ((request: GoogleTransportRequest,
  next: () => Promise<GoogleTransportResponse>) => Promise<GoogleTransportResponse>);

export function createR1MeetPublicBookingWorld() {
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
  const scripts = new Map<string, (FakeAnswer | Error)[]>();
  const client = { from: db.client.from.bind(db.client), rpc: async (name: string, args: Record<string, unknown>) => {
    const script = scripts.get(name);
    if (script?.length) {
      db.calls.push({ kind: 'rpc', name, args: structuredClone(args) }); timeline.push(`db:${name.replace(/^r1_meet_/, '')}`);
      const result = script.shift()!;
      if (result instanceof Error) throw result;
      return structuredClone(result);
    }
    return db.client.rpc(name, args);
  } } as unknown as typeof db.client;
  const store = createR1MeetPublicStore(client);
  const calendar = createR1MeetCalendarStore(client);
  const candidateId = fixtureId(), applicationId = fixtureId(), personId = fixtureId(), mappingId = fixtureId(), staffId = fixtureId();
  const typed = { name: 'Typed Visitor Marker', email: 'typed-visitor@example.invalid', phone: '+919876543210' };
  const onFile = { name: 'Ashby Person Marker', email: 'on-file-person@example.invalid', phone: '+919123456789' };
  db.seedCandidate({ id: candidateId, name: onFile.name, email: onFile.email, phone_e164: onFile.phone, decision_use_blocked_at: null });
  const link = db.linkApplication(applicationId, candidateId);
  Object.assign(link, { external_candidate_id: personId, job_mapping_id: mappingId });
  db.tables.ashby_job_mappings.push({ id: mappingId, external_job_id: 'world-job', status: 'enabled', archived_at: null });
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
    transport: googleTransport });
  const recallFake = createFakeRecall({ now: () => new Date(epoch) });
  const recall = createRecallClient({ apiKey: FAKE_RECALL_API_KEY, transport: async (req) => {
    timeline.push(`recall:${req.method}`); return recallFake.transport(req);
  } });
  const ashbyCalls: { operation: string; body: Record<string, unknown> }[] = [];
  const applications = new Map<string, unknown>([[applicationId, { id: applicationId, status: 'Active', candidate: { id: personId }, job: { id: 'world-job' } }]]);
  const people = new Map<string, unknown>([[personId, { id: personId, name: onFile.name, primaryEmailAddress: { value: onFile.email },
    emailAddresses: [{ value: onFile.email }], phoneNumbers: [{ value: onFile.phone }], applicationIds: [applicationId], doNotContact: false, fraudStatus: null }]]);
  const ashbyScripts = new Map<string, unknown[]>();
  const ashby = new AshbyClient({ apiKey: 'world-' + 'a'.repeat(32), maxAttempts: 1, timeoutMs: 5000, sleep,
    transport: async (req) => {
      const operation = new URL(req.url).pathname.slice(1), body = JSON.parse(req.body) as Record<string, unknown>;
      timeline.push(`ashby:${operation}`); ashbyCalls.push({ operation, body });
      const scripted = ashbyScripts.get(operation);
      let result: unknown;
      if (scripted?.length) { result = scripted.shift(); if (result instanceof Error) throw result; }
      else if (operation === 'application.info') result = applications.get(String(body.applicationId));
      else if (operation === 'candidate.info') result = people.get(String(body.id));
      else if (operation === 'candidate.search') result = [...people.values()];
      else throw new Error('world_unsupported_ashby_operation');
      if (result === undefined) throw new Error('world_missing_ashby_fixture');
      return { status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ success: true, results: result, moreDataAvailable: false }) };
    } });
  const queue: unknown[] = [];
  return {
    now, monotonicNow, advance, sleep, sleeps, source, timeline, db, client, store, calendar, log, logs, audits,
    google, googleFake, googleTransport, recall, recallFake, ashby, ashbyCalls, applications, people, template, typed, onFile,
    candidateId, applicationId, personId, mappingId, staffId, createInput,
    scriptRpc(name: string, ...answers: (FakeAnswer | Error)[]) { scripts.set(name, answers); },
    scriptAshby(operation: string, ...results: unknown[]) { ashbyScripts.set(operation, results); },
    scriptGoogle(method: GoogleTransportRequest['method'], path: string, ...answers: PublicWorldGoogleScript[]) {
      googleScripts.set(`${method}:${path}`, answers);
    },
    audit: async (entry: unknown) => { audits.push(structuredClone(entry)); }, queue,
    enqueue: async (spec: Parameters<typeof db.enqueue>[0]) => { timeline.push('queue:enqueue'); queue.push(structuredClone(spec)); db.enqueue(spec); },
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
