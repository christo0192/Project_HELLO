/**
 * access-matrix-routes.ts: how access-matrix.test.ts calls each route.
 *
 * A route needs a case only when it takes a body, a query or a special record; path ids are filled in from
 * the path itself (`paramKind`), and the owners whose records it is called on from `ownersOf`.
 */
import { readFileSync } from 'node:fs';
import { taPendingAgentRuns } from '../../routes/ta-pending-agent.js';
import type { Run } from '../../lib/ta-pending-agent/engine.js';
import type { Row, RpcAnswers } from './access-matrix-db.js';
import { BOT_DRAFT, NOW, idOf, type Id, type Kind, type Owner } from './access-matrix-world.js';

export interface RouteCase {
  /** Path ids: a kind of seeded record, or `=text` for a literal. */
  params?: Record<string, Kind | string>;
  query?: Record<string, string> | ((id: Id) => Record<string, string>);
  body?: Record<string, unknown> | ((id: Id) => Record<string, unknown>);
  headers?: Record<string, string>;
  file?: { field: string; name: string; type: string; content: string; encoding?: 'base64' };
  owners?: readonly Owner[];
  /** Changes the seeded tables for this route only. */
  world?: (tables: Record<string, Row[]>, id: Id, owner: Owner) => void;
  /** Database function answers for this route only. */
  rpc?: RpcAnswers;
}

const BY_NAME: Record<string, Kind | string> = {
  candidateId: 'candidate', userId: 'user', appealId: 'appeal', dsarId: 'dsar', holdId: 'hold', flagId: 'flag', n: '=1', externalJobId: '=job-mine', stageId: '=stage-ai', roleId: 'role', sessionId: 'session', roundId: 'round', attemptId: 'attempt', messageId: 'reply', pictureId: 'picture', applicationLinkId: 'link', linkId: 'link',
  appointmentId: 'appointment', mappingId: 'mapping',
};
const BY_PREFIX: Array<[string, Kind]> = [
  ['/api/candidates', 'candidate'], ['/api/roles', 'role'], ['/api/interview-rounds/meet-bookings', 'booking'], ['/api/interview-rounds', 'round'],
  ['/api/r1-bots', 'bot'], ['/api/hiku/documents', 'document'], ['/api/screening', 'session'], ['/api/phone/engagements', 'engagement'], ['/api/phone/appointments', 'appointment'],
  ['/api/integrations/ashby/mission-control/mappings', 'mapping'], ['/api/integrations/ashby/mission-control/workflows', 'link'],
];
/** Which seeded record a path id stands for. */
export function paramKind(template: string, name: string): string {
  return BY_NAME[name] ?? BY_PREFIX.find(([p]) => name === 'id' && template.startsWith(p))?.[1] ?? 'thing';
}
/**
 * Routes the matrix does not drive, because a staff role is not what opens them. Every other registered
 * route must be driven; a new one that is neither fails the test.
 */
export const NOT_DRIVEN: ReadonlyArray<{ routes: RegExp; why: string }> = [
  { routes: /^\w+ \/api\/internal\//, why: 'a worker calls it with a shared secret' },
  { routes: /^\w+ \/api\/integrations\/(ashby\/webhook|livekit-phone|plivo|recall|whatsapp)\b/, why: 'an outside service calls it, checked by its signature or shared secret' },
  { routes: /^\w+ \/api\/integrations\/ashby-partner\//, why: 'Ashby calls it with a partner key' },
  { routes: /^\w+ \/api\/r1\//, why: 'the candidate opens it from an interview or booking link, or the meeting bot with its own ticket' },
  { routes: /^\w+ \/api\/candidate-consent\//, why: 'the candidate opens it from a link' },
  { routes: /^POST \/api\/livekit\/(exchange|preflight|grant\/recording|:sessionId\/complete)$/, why: 'the candidate opens it with a link token' },
  { routes: /^POST \/api\/livekit\/worker-context$/, why: 'a worker calls it with a shared secret' },
  { routes: /^POST \/api\/appeals$/, why: 'the candidate files it with a link token' },
  { routes: /^(GET \/api\/(health|status)|POST \/api\/csp-report)$/, why: 'open to everyone, signed in or not' },
];

/** Driven, but even an admin gets no 2xx: the answer it does give, and why that is right. */
export const ADMIN_REFUSED: Record<string, { status: number; why: string }> = {
  'GET /api/candidates/pick': { status: 400, why: 'refuses by design: the search text must travel in the body of the POST' },
};

const OWNED = ['mine', 'other', 'nobody'] as const;
const PRIVATE = ['own', 'other'] as const;
const START = '2026-12-23T06:00:00Z';
const END = '2026-12-23T06:30:00Z';
const RUBRIC = { 1: 'None', 2: 'Weak', 3: 'Good', 4: 'Strong' };
const ANSWER = { bot: 'both', job_mapping_id: null, question: 'Is it remote?', answer: 'It is in the office.' };

type World = NonNullable<RouteCase['world']>;
const sessionIs = (status: string): World => (t) => { for (const s of t.call_sessions!) s.status = status; };
const requestIs = (type: string): World => (t) => { for (const r of t.data_subject_requests!) r.request_type = type; };
const archivedAgents: World = (t) => { for (const a of t.hiku_user_agents!) a.archived_at = '2026-12-22T01:00:00.000Z'; };
/** A chat can be hidden only once every action confirmed in it has reported back. */
const actionsReported: World = (t) => { for (const a of t.hiku_pending_actions!) a.result = { ok: true }; };
const SOURCE_PRESS = (id: Id) => ({ waiting_version_id: id('entry', 'own'), expected_version: 1 });
const KNOWLEDGE = { bot: 'both', job_mapping_id: null, heading: 'other', question: null, body: 'The office has a canteen.' };

const PICTURE = readFileSync(new URL('../../../scripts/hiku-eval/fixtures/pictures/note-with-order.png', import.meta.url)).toString('base64');
/** In the caller's chat and in somebody else's: a rated reply, a document and a picture no message carries yet. */
const chatContents: World = (t, id) => {
  for (const o of ['own', 'other'] as const) {
    const chat = { conversation_id: id('thing', o), created_at: '2026-12-22T01:00:00.000Z' };
    const owner = t.hiku_conversations!.find((c) => c.id === chat.conversation_id)!.owner_id;
    t.hiku_messages!.push({ ...chat, id: id('reply', o), seq: 2, author: 'hiku', kind: 'text', body: 'Hello to you', card: null, turn_id: id('entry', o), client_message_id: null });
    (t.hiku_reply_ratings ??= []).push({
      ...chat, id: id('rating', o), user_id: owner, message_id: id('reply', o), message_seq: 2, turn_id: id('entry', o), rating: 'down', note: 'Too short',
      model_reported: 'model', engine: 'continuous', agent_id: null, agent_name: null, updated_at: chat.created_at,
    });
    (t.hiku_documents ??= []).push({
      ...chat, document_id: id('document', o), version: 1, owner_id: owner, title: 'One page', summary: 'A page', page: 'a4-portrait', width_px: null, height_px: null, html: '<p>Hello</p>', css: '',
    });
    (t.hiku_pictures ??= []).push({
      ...chat, id: id('picture', o), owner_id: owner, mime: 'image/png', bytes: 4, width: 1, height: 1, sha256: 'a', scan_status: 'clean', claimed_by: null, model_refused: false, data: '\\x89504e47',
      created_at: '2026-12-22T05:50:00.000Z',
    });
  }
};

const BOT_TOPIC = { topic: { title: 'Selling', kind: 'competency', requirements: 'Closes courses with working people.' }, section_goal: 'Learn how they sell.' };
/** Every candidate's interview was run and scored by the bot in hand, so whose rounds come back shows the scope. */
const scoredByBot: World = (t, id) => {
  const topic = BOT_DRAFT.script.core.sections[0]!.topics[0]!.id;
  for (const r of t.interview_rounds!) Object.assign(r, { r1_bot_id: id('bot'), r1_bot_version_id: id('botversion') });
  for (const a of t.assessments!.filter((row) => row.source === 'r1')) {
    a.raw = { r1: { outcome: 'scored', structured: {
      schema: 1, ratings: [{ topic_id: topic, level: 4, criteria: null, confirmed: false }], gate: { checks: [], must_have_topic_ids: [], live: null },
      ledger: { present: true, final: true, rated_part_reached: true, topics: [{ topic_id: topic, status: 'covered', block: 'core' }] }, reasons: [],
    } } };
  }
};

/** One Priority assistant run in memory, started by the owner of the chat of the same id. */
const priorityRun: World = (t, id) => {
  const userId = String(t.hiku_conversations!.find((c) => c.id === id('thing'))!.owner_id);
  const run: Run = {
    id: id('thing'), userId, scopeOwner: null, principal: { id: userId, appRole: 'interviewer' }, request: 'Sales first', status: 'reading', title: null, accentLens: false, lensActive: false, accentMode: 'none', accentNote: null,
    filtersApplied: [], total: 0, done: 0, result: null, error: null, startedAt: Date.parse(NOW), finishedAt: null, cancelled: false, finished: Promise.resolve(),
  };
  taPendingAgentRuns.clear();
  taPendingAgentRuns.add(run);
};
const PENDING = (['mine', 'other', 'nobody'] as const);

export const CASES: Record<string, RouteCase> = {
  // The Priority assistant on the Candidates page: a run is its starter's alone, for every role
  'GET /api/ta-pending-agent': { world: () => taPendingAgentRuns.clear() },
  'POST /api/ta-pending-agent/runs': {
    world: () => taPendingAgentRuns.clear(), body: { request: 'Put the ones who sold before first' },
    rpc: {
      candidate_list_page: { rows: PENDING.map((o) => ({ id: idOf('candidate', o), name: `Candidate ${o}`, latest_recommendation: 'advance', latest_score: 4, scorecard_at: NOW })), total: 3 },
      candidate_bucket_create: { ok: true, bucket: { id: idOf('thing', 'own') } },
    },
  },
  'GET /api/ta-pending-agent/runs/:id': { owners: PRIVATE, world: priorityRun },
  'POST /api/ta-pending-agent/runs/:id/cancel': { owners: PRIVATE, world: priorityRun },

  // Buckets
  'POST /api/buckets': { body: (id) => ({ name: 'Mine', candidate_ids: [id('candidate', 'mine'), id('candidate', 'other')] }) },
  'PATCH /api/buckets/:id': { body: { name: 'Renamed' } },
  'POST /api/buckets/:id/members': { body: (id) => ({ add: [id('candidate', 'mine'), id('candidate', 'other')] }) },
  'POST /api/buckets/:id/move': { body: (id) => ({ candidate_ids: [id('candidate', 'mine')], to: id('entry', 'own') }) },
  'POST /api/buckets/:id/shares': { body: { email: 'someone@dexity.com' } },
  'POST /api/buckets/:id/candidates/:candidateId/messages': { body: { mark: 'yes', body: 'Good one' } },
  'POST /api/bucket-notifications/seen': { body: { all: true } },

  // Administration
  'PATCH /api/admin/allowlist/:id': { body: { active: false } },
  'POST /api/admin/allowlist': { body: { email: 'new.person@dexity.com', role: 'viewer' } },
  'POST /api/admin/allowlist/:id/handover': { body: (id) => ({ to_entry_id: id('policy', 'own') }) },
  'PATCH /api/admin/members/:userId': { body: { role: 'viewer' } },
  'PATCH /api/admin/quotas/:id': { body: { scope: 'global', max_sessions: 5 } },
  'POST /api/admin/quotas': { body: { scope: 'global', max_sessions: 5 } },
  'POST /api/admin/maintenance': { body: { enabled: true, reason: 'Database work' } },
  'POST /api/admin/sessions/:sessionId/override': { owners: OWNED, body: { target_status: 'cancelled', reason: 'Stuck' } },
  'PUT /api/admin/r1/settings': { body: { paused: true } },

  // Appeals, consent and data requests
  'GET /api/appeals': { owners: OWNED, query: (id) => ({ candidate_id: id('candidate') }) },
  'POST /api/appeals/grants': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate'), session_id: id('session'), expires_in_hours: 24 }) },
  'POST /api/appeals/:appealId/review': { owners: OWNED, body: { to_status: 'under_review' } },
  'GET /api/consent/:candidateId/status': { owners: OWNED },
  'POST /api/consent/check': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate') }) },
  'POST /api/consent/submit': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate'), consents: ['ai_interview', 'recording'] }) },
  'POST /api/consent/withdraw': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate'), reason: 'Asked' }) },
  'POST /api/dsar': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate'), request_type: 'export' }) },
  'POST /api/dsar/:dsarId/correct': { owners: OWNED, world: requestIs('correct'), body: { corrections: [{ field: 'name', value: 'New Name' }] } },
  // A person with phone records or a stored file cannot be deleted yet, and one with a legal hold not at all (409):
  // this case asks who may delete, so its person has none of them.
  'POST /api/dsar/:dsarId/delete': {
    owners: OWNED,
    world: (t, id, owner) => {
      requestIs('delete')(t, id, owner);
      t.interview_round_recordings = [];
      t.phone_engagements = [];
      t.legal_holds = [];
      for (const s of t.call_sessions!) s.recording_object_key = null;
    },
  },
  'POST /api/dsar/:dsarId/fulfill': { owners: OWNED, body: { status: 'cancelled' } },
  'POST /api/dsar/legal-holds': { owners: OWNED, body: (id) => ({ entity_type: 'candidate', entity_id: id('candidate'), hold_reason: 'Case', hold_source: 'other' }) },
  'POST /api/dsar/legal-holds/:holdId/release': { owners: OWNED, body: { release_reason: 'Closed' } },
  'GET /api/dsar/legal-holds/check': { owners: OWNED, query: (id) => ({ entity_type: 'candidate', entity_id: id('candidate') }) },

  // Notes, export, impact
  'GET /api/notes': { owners: OWNED, query: (id) => ({ candidate_id: id('candidate') }) },
  'POST /api/notes': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate'), note: 'Strong closer' }) },
  'POST /api/notes/:candidateId/status': { owners: OWNED, body: { status: 'advanced' } },
  'POST /api/export/:candidateId/report-audit': { owners: OWNED, body: { format: 'html', planned_recordings: 1, transcript: true } },
  'GET /api/candidates/scored': { query: { from: '2026-12-01', to: '2026-12-22' } },
  'GET /api/candidates/review-next': { query: (id) => ({ current: id('candidate', 'mine') }) },
  'POST /api/candidates/review-next': { body: (id) => ({ current: id('candidate', 'mine') }) },
  'POST /api/candidates/pick': { body: { q: 'candidate' } },
  'GET /api/interview-rounds/:id/recording': { owners: OWNED, query: (id) => ({ session_id: id('r1session') }) },
  'GET /api/impact/candidates': { query: { step: 'came_in' } },
  'PUT /api/impact/exclusions/:mappingId': { owners: OWNED, body: { excluded: true } },

  // Agents and scorecards
  'POST /api/roles': { body: { title: 'New role', jd: 'Sell courses.', screening_template: [{ id: 'q1', question: 'Why do you want this job?', weight: 1 }] } },
  'DELETE /api/roles/:id': { owners: OWNED, world: (t) => { t.ashby_job_mappings = []; } },
  'POST /api/roles/:id/archive': { owners: OWNED, world: (t) => { t.ashby_job_mappings = []; } },
  'PUT /api/roles/:id': { owners: OWNED, body: { title: 'Renamed' } },
  'POST /api/roles/draft': { body: { job_role: 'Advisor' } },
  'GET /api/roles/draft/:id': { owners: PRIVATE, params: { id: 'thing' } },
  'POST /api/roles/draft/:id/cancel': { owners: PRIVATE, params: { id: 'thing' } },
  'POST /api/roles/jd/shorten': { body: { title: 'Advisor', jd: 'Sell courses. '.repeat(200) } },
  'POST /api/roles/questions/rephrase': { body: { question: 'Why do you want this job?' } },
  'POST /api/scorecards/metrics': { body: { name: 'Listening', default_instruction: 'Does the person listen?', rubric: RUBRIC } },
  'PATCH /api/scorecards/metrics/:id': { owners: ['own'], params: { id: 'metric' }, body: { name: 'Listening' } },
  'POST /api/scorecards/metrics/:id/archive': { owners: ['own'], params: { id: 'metric' } },
  'POST /api/scorecards/metrics/draft': { body: { name: 'Listening' } },
  'PUT /api/scorecards/roles/:roleId/scorecard': { owners: OWNED, body: (id) => ({ metrics: [{ libraryMetricId: id('metric', 'own'), weightBps: 10_000 }] }) },
  'POST /api/scorecards/roles/:roleId/scorecard/redistribute': {
    owners: OWNED,
    body: (id) => ({
      metrics: ['mine', 'other'].map((o, n) => ({
        id: id('metric', o as Owner), libraryMetricId: id('metric', o as Owner), key: `metric_${n}`, name: `Metric ${n}`, instruction: 'Look for it.', rubric: RUBRIC, weightBps: 5000, displayOrder: n,
      })),
      editedMetricId: id('metric', 'mine'), newWeightBps: 6000,
    }),
  },

  // Screening and phone
  'POST /api/screening/start': { owners: OWNED, headers: { 'Idempotency-Key': 'start-again-1' }, body: (id) => ({ candidate_id: id('candidate') }) },
  'POST /api/screening/:id/turn': { owners: OWNED, world: sessionIs('in_progress'), body: { text: 'I like selling.' } },
  'POST /api/livekit/start': { owners: OWNED, headers: { 'Idempotency-Key': 'start-again-1' }, body: (id) => ({ candidate_id: id('candidate') }) },
  'POST /api/livekit/invite': { owners: OWNED, world: sessionIs('waiting'), body: (id) => ({ candidate_id: id('candidate'), session_id: id('session') }) },
  'POST /api/assess/:sessionId/rescore': {
    owners: OWNED, body: (id) => ({ rescore_request_id: id('thing', 'own') }),
    // The request was already answered once, so nothing is scored again.
    world: (t, id) => { for (const a of t.assessments!) if (a.id === id('assessment')) a.rescore_request_id = id('thing', 'own'); },
  },
  'POST /api/livekit/:sessionId/recording': {
    owners: OWNED, world: (t) => { for (const s of t.call_sessions!) s.recording_object_key = null; },
    file: { field: 'file', name: 'call.ogg', type: 'audio/ogg', content: 'OggS call' } },
  'GET /api/phone/calendar': { query: { from: '2026-12-20T00:00:00Z', to: '2026-12-30T00:00:00Z' } },
  'GET /api/phone/calendar/slots': { query: { date: '2026-12-23' } },
  'POST /api/phone/appointments': { owners: OWNED, body: (id) => ({ engagement_id: id('engagement'), starts_at: START, ends_at: END }) },
  'PATCH /api/phone/appointments/:id': { owners: OWNED, body: { starts_at: START, ends_at: END, version: 1 } },
  'DELETE /api/phone/appointments/:id': { owners: OWNED, body: { reason: 'candidate_request', version: 1 } },
  'POST /api/phone/halt': { body: { reason: 'operator_pause' } },
  'POST /api/phone/halt/clear': { body: { reason: 'operator_pause' } },
  'POST /api/phone/suppressions/:candidateId': { owners: OWNED, body: { reason: 'operator' } },
  'POST /api/candidates/:id/phone-appointments': { owners: OWNED, body: { starts_at: START, ends_at: END } },
  'PATCH /api/candidates/:id/phone-appointments/:appointmentId': { owners: OWNED, body: { starts_at: START, ends_at: END, version: 1 } },
  'DELETE /api/candidates/:id/phone-appointments/:appointmentId': { owners: OWNED, body: { reason: 'candidate_request', version: 1 } },
  'POST /api/candidates/:id/phone-call': { owners: OWNED, body: { confirm: true } },
  'POST /api/candidates/:id/phone-number-verification': { owners: OWNED, body: { phone_e164: `+91${'9'.repeat(10)}` } },
  'POST /api/candidates/:id/phone-rescreens': { owners: OWNED, body: { request_id: 'again', reason: 'candidate_requested' } },
  'POST /api/candidates/:id/phone-test-gate': { owners: OWNED, body: { request_id: 'again' } },
  'POST /api/candidates/:id/phone/release-duplicate-hold': {
    owners: OWNED, world: (t) => { for (const e of t.phone_engagements!) Object.assign(e, { state: 'pending_prereqs', state_reason: 'duplicate_application' }); },
    body: { confirm: true } },
  'POST /api/resumes': { body: {}, file: { field: 'file', name: 'resume.pdf', type: 'application/pdf', content: '%PDF-1.4 resume' } },

  // Interviews with Lexy
  'POST /api/candidates/:id/interview-rounds': { owners: OWNED, body: { india_location_attested: true } },
  'POST /api/interview-rounds/search': { body: { q: 'mine' } },
  'GET /api/interview-rounds/review-next': { query: (id) => ({ current: id('round', 'mine') }) },
  'POST /api/interview-rounds/:id/integrity/flags/:flagId/review': { owners: OWNED, body: { decision: 'no_concern' } },
  'PUT /api/interview-rounds/meet-bookings/:id/staff-trial': {
    owners: OWNED, world: (t) => { for (const b of t.r1_meet_bookings!) Object.assign(b, { status: 'pending', start_at: END, end_at: '2026-12-23T07:30:00Z' }); },
    body: { staff_trial: true } },

  // Structured Lexy bots (the Agents page): a bot is its owner's
  'POST /api/r1-bots': { body: { name: 'New bot', bot_type: 'structured' } },
  'GET /api/r1-bots/suggest': { owners: OWNED, query: (id) => ({ candidate_id: id('candidate') }) },
  'PUT /api/r1-bots/:id/draft': { body: { revision: 3, script: BOT_DRAFT.script, scorecard: BOT_DRAFT.scorecard, settings: { name: 'Renamed bot', ...BOT_DRAFT.spoken } } },
  'POST /api/r1-bots/:id/publish': { body: { revision: 3, go_live: true } },
  'POST /api/r1-bots/:id/discard': { body: { revision: 3 } },
  'POST /api/r1-bots/:id/status': { body: { status: 'draft' } },
  'POST /api/r1-bots/:id/generate/question': { body: { ...BOT_TOPIC, role_name: 'Advisor', job_description: 'Sell courses.' } },
  'POST /api/r1-bots/:id/generate/levels': { body: BOT_TOPIC },
  'POST /api/r1-bots/:id/jobs': { body: { external_job_id: 'job-mine' } },
  'GET /api/r1-bots/:id/history': {
    world: (t, id) => { t.audit_events!.push({ id: id('entry'), action: 'resource.update', actor_id: id('user', 'own'), target_type: 'r1_bot', target_id: id('bot'), created_at: NOW, metadata: { event: 'attach', external_job_id: 'job-mine', tied: 1 } }); },
  },
  'GET /api/r1-bots/:id/calibration': { world: scoredByBot },
  'POST /api/r1-bots/:id/calibration/preview': { world: scoredByBot, body: { scorecard: BOT_DRAFT.scorecard } },

  // WhatsApp
  'POST /api/whatsapp/switches': { body: { switch: 'pause', on: true, expected_version: 1 } },
  'POST /api/whatsapp/staff-reply/switch': { body: { on: true, expected_version: 1 } },
  'POST /api/whatsapp/answers': { body: ANSWER },
  'PUT /api/whatsapp/answers/:id': { body: { ...ANSWER, expected_version: 1 } },
  'POST /api/whatsapp/lexy/invites': { owners: OWNED, body: (id) => ({ application_link_ids: [id('link')] }) },
  'GET /api/whatsapp/lexy/eligible': { owners: OWNED, query: (id) => ({ job_mapping_id: id('mapping') }) },
  'POST /api/whatsapp/lexy/test-numbers': { body: { phone: `+91${'9'.repeat(10)}`, expected_version: 1 } },
  'POST /api/whatsapp/lexy/test-numbers/clear': { body: { expected_version: 1 } },
  'POST /api/whatsapp/conversations/:threadId/reply': { owners: OWNED, body: (id) => ({ text: 'Hello there', client_key: id('entry', 'own'), seen_until: '2026-12-22T05:00:00Z' }) },

  // Bot knowledge: company records with no owner, opened to interviewers only by the setting `ta_access` (off here)
  'POST /api/bot-knowledge/items': { body: KNOWLEDGE },
  'PUT /api/bot-knowledge/items/:id': { body: { ...KNOWLEDGE, expected_version: 1 } },
  'POST /api/bot-knowledge/items/:id/live': { body: { expected_version: 1 } },
  'POST /api/bot-knowledge/items/:id/archive': { body: { expected_version: 1 } },
  'POST /api/bot-knowledge/items/:id/restore': { body: (id) => ({ revision_id: id('entry', 'own'), expected_version: 1 }) },
  'POST /api/bot-knowledge/check': { body: { heading: 'other', bot: 'both', question: null, body: 'The office has a canteen.' } },
  'PUT /api/bot-knowledge/settings': { body: { enabled: true, pay_allowed: false, website: 'https://company.example', ta_access: true, expected_version: 1 } },
  'POST /api/bot-knowledge/try': { body: { bot: 'christy', job_mapping_id: null, use: 'live', christy_situation: 'warm_before_call', chat: [{ from: 'candidate', text: 'Is there a canteen?' }] } },

  // Sources (M067): admins only, whatever ta_access says; company records with no owner
  'POST /api/bot-knowledge/sources/link': { body: { url: 'https://about.example/', bot: 'both', job_mapping_id: null } },
  'POST /api/bot-knowledge/sources/file': { body: { bot: 'both', job_mapping_id: 'all' }, file: { field: 'file', name: 'handbook.pdf', type: 'application/pdf', content: '%PDF-1.7' } },
  'POST /api/bot-knowledge/sources/:id/sections/:sid': { body: (id) => ({ ...SOURCE_PRESS(id), use: false }) },
  'POST /api/bot-knowledge/sources/:id/live': { body: (id) => SOURCE_PRESS(id) },
  'POST /api/bot-knowledge/sources/:id/edit': { body: { expected_version: 1 } },
  'POST /api/bot-knowledge/sources/:id/dismiss': { body: (id) => SOURCE_PRESS(id) },
  'POST /api/bot-knowledge/sources/:id/job': { body: (id) => ({ job_mapping_id: id('mapping'), expected_version: 1 }) },
  'POST /api/bot-knowledge/sources/:id/archive': { body: { expected_version: 1 } },
  'POST /api/bot-knowledge/sources/:id/restore': { body: { expected_version: 1 } },
  'DELETE /api/bot-knowledge/sources/:id': { query: { expected_version: '1' } },
  'PUT /api/bot-knowledge/sources/switch': { body: { enabled: true, expected_version: 1 } },

  // Ashby
  'POST /api/integrations/ashby/mission-control/mappings': { body: (id) => ({ external_job_id: 'job-new', role_id: id('role', 'mine') }) },
  'POST /api/integrations/ashby/mission-control/mappings/interview': { body: { external_job_id: 'job-mine' } },
  'POST /api/integrations/ashby/mission-control/mappings/:id/backlog/confirm': { owners: OWNED, body: (id) => ({ run_id: id('thing', 'own'), expected_count: 1 }) },
  'POST /api/integrations/ashby/mission-control/mappings/:id/lanes': { owners: OWNED, body: (id) => ({ cold_role_id: id('role', 'mine'), warm_role_id: null }) },
  'PATCH /api/integrations/ashby/mission-control/stage-catalog/:stageId': { body: { milestone: null } },
  'POST /api/integrations/ashby/mission-control/progress/backfill': { body: { dryRun: true } },
  'POST /api/integrations/ashby/mission-control/scorecards/thin-backfill': { body: { dryRun: true, scope: 'enabled', limit: 5 } },
  'POST /api/integrations/ashby/mission-control/tags/new-application-backfill': { body: { dryRun: true, scope: 'enabled', limit: 5 } },
  'POST /api/integrations/ashby/mission-control/routing/switch': { body: { lane: 'cold', on: true, expected_version: 1 } },
  'POST /api/integrations/ashby/mission-control/routing/tests': {
    body: (id) => ({ lane: 'cold', mapping_id: id('mapping', 'mine'), ashby_link: `https://app.ashbyhq.com/candidates/${id('candidate', 'own')}` }),
  },
  'POST /api/integrations/ashby/mission-control/routing/tests/:id/check': { owners: ['own'] },
  'POST /api/integrations/ashby/mission-control/routing/tests/:id/end': { owners: ['own'] },

  // Ask Hiku: every record is private to its owner
  'POST /api/hiku/conversations': { body: { kind: 'question', title: 'My chat' } },
  'PATCH /api/hiku/conversations/:id': { owners: PRIVATE, body: { title: 'Renamed chat' } },
  'DELETE /api/hiku/conversations/:id': { owners: PRIVATE, world: actionsReported },
  'POST /api/hiku/conversations/:id/archive': { owners: PRIVATE, world: actionsReported },
  'POST /api/hiku/conversations/:id/messages': { owners: PRIVATE, body: (id) => ({ client_message_id: id('entry', 'own'), text: 'Hello' }) },
  'POST /api/hiku/conversations/:id/attachments': { owners: PRIVATE, file: { field: 'file', name: 'jd.txt', type: 'text/plain', content: 'Sell courses to working people. '.repeat(20) } },
  'PUT /api/hiku/conversations/:id/digest-opt-in': { owners: PRIVATE, body: { opt_in: true } },
  'PUT /api/hiku/conversations/:id/agent': { owners: PRIVATE, body: (id) => ({ agent_id: id('thing') }) },
  'POST /api/hiku/turns/:id/cancel': { owners: PRIVATE, params: { id: 'entry' }, world: (t) => { for (const turn of t.hiku_turns!) turn.state = 'running'; } },
  'POST /api/hiku/memories': { body: { kind: 'note', subject: '', text: 'I like lists' } },
  'PUT /api/hiku/memories/:id': { owners: PRIVATE, body: { kind: 'note', subject: '', text: 'I like lists' } },
  'POST /api/hiku/memories/forget-all': { body: { confirm: 'forget everything' } },
  'POST /api/hiku/my-agents': { body: { name: 'Writer', instructions: 'Write short answers.' } },
  'PUT /api/hiku/my-agents/:id': { owners: PRIVATE, body: { name: 'Writer', instructions: 'Write short answers.', version: 1 } },
  'POST /api/hiku/my-agents/:id/archive': { owners: PRIVATE, body: { version: 1 } },
  'POST /api/hiku/my-agents/:id/restore': { owners: PRIVATE, body: { version: 1 }, world: archivedAgents },
  'DELETE /api/hiku/my-agents/:id': { owners: PRIVATE, world: archivedAgents },
  'PUT /api/hiku/conversations/:id/messages/:messageId/rating': { owners: PRIVATE, world: chatContents, body: { rating: 'down', note: 'Not what I asked' } },
  'DELETE /api/hiku/conversations/:id/messages/:messageId/rating': { owners: PRIVATE, world: chatContents },
  'GET /api/hiku/feedback/ratings': { world: chatContents },
  'GET /api/hiku/documents/:id': { owners: PRIVATE, world: chatContents },
  'POST /api/hiku/conversations/:id/pictures': { owners: PRIVATE, world: chatContents, file: { field: 'file', name: 'note.png', type: 'image/png', content: PICTURE, encoding: 'base64' } },
  'GET /api/hiku/conversations/:id/pictures/:pictureId': { owners: PRIVATE, world: chatContents },
  'DELETE /api/hiku/conversations/:id/pictures/:pictureId': { owners: PRIVATE, world: chatContents },
  'GET /api/hiku/reports/:id/export': { owners: PRIVATE, query: { format: 'csv' } },
  'POST /api/hiku/actions/:id/confirm': { owners: PRIVATE, body: { preview_hash: 'a'.repeat(64) }, rpc: { hiku_enqueue_turn: 'busy_conversation' } },
  'POST /api/hiku/actions/:id/decline': { owners: PRIVATE },
  'POST /api/hiku/admin/clear-halt': { body: { reason: 'Fixed it' } },
  'POST /api/hiku/email-draft': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate') }) },
  'POST /api/hiku/reads/ashby': { body: { op: 'jobs' } },
  'POST /api/hiku/reads/db-query': { body: { from: 'candidates', select: [{ agg: 'count' }] } },
  'POST /api/hiku/writes/note/preview': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate'), text: 'Call again', conversation_id: id('thing', 'own') }) },
  'POST /api/hiku/writes/note/check': { owners: OWNED, body: (id) => ({ candidate_id: id('candidate'), text: 'Call again', conversation_id: id('thing', 'own') }) },
  'POST /api/hiku/writes/note': { body: (id) => ({ tool_call_id: id('entry', 'own') }) },
  'POST /api/hiku/writes/move/preview': { owners: OWNED, body: (id) => ({ application_id: id('link'), stage_id: id('thing', 'own') }) },
  'POST /api/hiku/writes/move/check': { owners: OWNED, body: (id) => ({ application_id: id('link'), stage_id: id('thing', 'own') }) },
  'POST /api/hiku/writes/move': { body: (id) => ({ tool_call_id: id('entry', 'own') }) },
};

/** Whose records a route is driven on when its case does not say. */
export function ownersOf(key: string): readonly Owner[] {
  const said = CASES[key]?.owners;
  if (said) return said;
  if (key.includes(' /api/bot-knowledge')) return ['own'];
  // Every bot has an owner, so there is no bot of nobody's; the booked count is asked about a job, not a bot.
  if (key.includes(' /api/r1-bots/:id')) return ['mine', 'other'];
  if (key.includes(' /api/r1-bots')) return ['own'];
  if (key.includes(' /api/hiku/') || key.includes(' /api/buckets') || key.includes('/api/admin/') || key.includes(' /api/whatsapp/answers')) return key.includes(':') ? PRIVATE : ['own'];
  return key.includes(':') ? OWNED : ['own'];
}
