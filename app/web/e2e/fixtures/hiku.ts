/**
 * Ask Hiku (M047 S5, design 8.4): the fake chat API and its data, in the API builder's shapes
 * (src/lib/hiku/types.ts; errors `{error: {code, message?}}`). Confirm / decline, the report CSV and the
 * card bodies other than the confirmation card follow the design until the API has them.
 *
 * `HIKU_CONVERSATION_ID` is one chat whose messages hold every card the page draws (agent draft, verify
 * notice, test call, a pending go-live confirmation, report, digest) plus prose with a list, bold and a
 * candidate chip; a second and third chat fill the list's three groups. `db.hiku` reaches every state
 * of design 8.3: change it before `goto` (health for limit / switched off / sign-in expired, `events`
 * for a running turn, `details` for an error reply).
 *
 * The harness user does NOT get the chat by default (`/api/me` has no `hiku`, i.e. false), so every other
 * spec sees the app exactly as before. A spec or route turns it on with `enableHiku(db)`.
 *
 * The events endpoint answers `{events: [], idle: true}` at once unless a spec queued batches, so no test
 * holds a poll.
 */
import type {
  HikuActionInfo,
  HikuCard,
  HikuPendingCard,
  HikuConversationDetailResponse,
  HikuConversationSummary,
  HikuEventsResponse,
  HikuHealthResponse,
  HikuMessage,
  HikuProgressResponse,
} from '../../src/lib/hiku/types';
import type { Dataset } from './data';
import { FROZEN_NOW_MS } from './env';

export const HIKU_CONVERSATION_ID = '6d1c2b6e-0b8a-4c43-9d2f-2a1f0e3b7c01';
export const HIKU_SECOND_ID = '6d1c2b6e-0b8a-4c43-9d2f-2a1f0e3b7c02';
export const HIKU_THIRD_ID = '6d1c2b6e-0b8a-4c43-9d2f-2a1f0e3b7c03';
export const HIKU_ACTION_ID = '8a6f4f0e-3c55-4a8e-8f61-1d2e3f4a5b01';
export const HIKU_REPORT_ID = '9b7e5d1f-4d66-4b9f-9a72-2e3f4a5b6c01';
export const HIKU_ROLE_ID = '7c5e3a2d-1b44-4c7d-8e50-0f1a2b3c4d01';

const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

export interface HikuFixtureState {
  conversations: HikuConversationSummary[];
  details: Record<string, HikuConversationDetailResponse>;
  progress: Record<string, HikuProgressResponse>;
  health: HikuHealthResponse;
  /** Batches the events endpoint answers in order; when empty it answers idle at once. */
  events: HikuEventsResponse[];
  /** Answer every send with this refusal (status, code) instead of 202. */
  sendRefusal: { status: number; code: string } | null;
  /** What the page sent, in order (assertions). */
  sent: Array<{ conversationId: string; client_message_id: string; text: string }>;
  /** Client ids the API stored, with the stored message (a repeat is answered as a duplicate). */
  stored: Record<string, { id: string; seq: number }>;
  /** Confirm and decline calls, in order. */
  decided: Array<{ actionId: string; decision: 'confirm' | 'decline'; body: Record<string, unknown> | null }>;
  /** The state of every confirmation card's action, by id (the API keeps these in hiku_pending_actions). */
  actionStates: Record<string, HikuActionInfo>;
  /** After a send, the events the turn produces (the flow spec). */
  afterSend: HikuEventsResponse[];
  /** After a confirm or decline, the confirmation turn's events (its id is then returned). */
  afterDecision: HikuEventsResponse[];
  /** Answer the next confirm with this status (default executed). */
  confirmStatus?: 'executed' | 'failed' | 'superseded' | 'unknown';
  /** Chats archived by the page, in order. */
  archived: string[];
  /** JD upload (setup slice): the name the fake server reports (the harness cannot read multipart). */
  uploadName: string;
  /** Answer the next upload with this refusal instead of 201. */
  uploadRefusal: { status: number; code: string; reason?: string; message?: string } | null;
  /** Uploads the page made, by chat. */
  uploads: string[];
}

const msg = (seq: number, minutesAgo: number, over: Partial<HikuMessage>): HikuMessage => ({
  id: `hm-${seq}`,
  seq,
  author: 'hiku',
  kind: 'text',
  body: null,
  card: null,
  turn_id: 'turn-1',
  created_at: iso(FROZEN_NOW_MS - minutesAgo * MIN),
  ...over,
});

const card = (seq: number, minutesAgo: number, c: HikuCard, body: string | null = null): HikuMessage =>
  msg(seq, minutesAgo, { kind: 'card', card: c, body });

/** The pending card, as the API's chat read and card message carry it. */
export const HIKU_CONFIRM_CARD: HikuPendingCard = {
  id: HIKU_ACTION_ID,
  tool: 'ashby.enable_mapping',
  label: 'Go live',
  state: 'pending',
  preview: {
    title: 'Ready to go live',
    facts: [
      { label: 'Agent', value: 'Asha · backend screens (Christy · TA screening)' },
      { label: 'Ashby job', value: 'Senior Backend Engineer' },
      { label: 'Stage that triggers a call', value: 'Christy stage' },
      { label: 'What happens next', value: 'Candidates moved into that stage are called' },
      { label: 'Waiting in that stage now', value: '14 candidates' },
    ],
  },
  preview_hash: 'sha256:preview-go-live',
  expires_at: iso(FROZEN_NOW_MS + 9 * MIN + 12_000),
};

function mainChat(starId: string): HikuConversationDetailResponse {
  const messages: HikuMessage[] = [
    msg(1, 30, {
      author: 'user',
      body: 'Create a screening agent for Senior Backend Engineer. It should cover Go, PostgreSQL, notice period and expected salary.',
    }),
    msg(2, 29, { body: 'Two things before I draft:\n\n1. Do these candidates expect the call, or is it a cold call?\n2. Which Ashby job should this agent work on?' }),
    msg(3, 28, { author: 'user', body: 'Cold call. Ashby job is Senior Backend Engineer.' }),
    msg(4, 27, {
      body: 'Here is the draft. I wrote seven questions from the JD and your four topics, and worked out what **Christy** listens for in each.',
    }),
    card(5, 27, {
      type: 'agent_draft',
      role_id: HIKU_ROLE_ID,
      agent_name: 'Asha · backend screens',
      subtitle: 'Christy · TA screening · Cold call · Senior Backend Engineer',
      status: 'draft',
      question_count: 7,
      questions: [
        { text: 'Walk me through your current role.' },
        { text: 'Which Go services have you owned in production?' },
        { text: 'How do you keep p99 latency honest?' },
        { text: 'Tell me about a PostgreSQL scaling problem you solved.' },
      ],
      more_topics: ['notice period', 'location', 'expected salary'],
    }),
    msg(6, 27, { kind: 'notice', body: 'Saved. The parts to listen for are still being worked out; they will show in the progress panel.', card: { type: 'verify', status: 'pending' } }),
    msg(7, 12, { body: `The test call is done. All seven questions were asked and the call ended politely. Christy also spoke with cand:${starId} earlier today.` }),
    card(8, 12, {
      type: 'test_call',
      candidate_id: starId,
      state: 'done',
      duration_s: 372,
      verdict: 'borderline',
      overall_score: 71,
      subtitle: 'To your phone · scored on the 8-metric Scorebar',
      metrics: [
        { name: 'Technical depth', level: 3, max: 4 },
        { name: 'Communication clarity', level: 3, max: 4 },
        { name: 'Availability and notice', level: 2, max: 4 },
      ],
    }),
    msg(9, 10, {
      kind: 'card',
      card: {
        type: 'report',
        report_id: HIKU_REPORT_ID,
        title: 'Weekly summary',
        range_label: '9 to 15 Sep',
        data_as_of: iso(FROZEN_NOW_MS - 2 * 60 * MIN),
        metrics: [
          { key: 'calls', label: 'Calls', value: '142' },
          { key: 'connected', label: 'Connected', value: '87', context: '61% of calls' },
          { key: 'select', label: 'Select', value: '19' },
        ],
        proportions: [
          { key: 'select', label: 'Select', value: 19, total: 87 },
          { key: 'borderline', label: 'Borderline', value: 31, total: 87 },
          { key: 'reject', label: 'Reject', value: 37, total: 87 },
        ],
      },
    }),
    card(10, 9, {
      type: 'digest',
      date_label: 'Yesterday, 15 Sep',
      metrics: [
        { key: 'calls', label: 'Calls', value: '31' },
        { key: 'connect', label: 'Connect rate', value: '58%', context: '18 of 31' },
      ],
    }),
    msg(11, 3, { author: 'user', body: 'Sounds right. Go live.' }),
    msg(12, 2, { body: 'This is the one step I will not take on my own. Check it and confirm.' }),
    card(13, 2, HIKU_CONFIRM_CARD),
    msg(14, 2, { body: 'After go-live I will post a summary here each morning: calls, connect rate and the verdict split.' }),
  ];
  return {
    conversation: {
      id: HIKU_CONVERSATION_ID,
      title: 'Senior Backend Engineer screening',
      kind: 'setup_christy',
      status: 'active',
      created_at: iso(FROZEN_NOW_MS - 30 * MIN),
      last_message_at: iso(FROZEN_NOW_MS - 2 * MIN),
    },
    messages,
    has_more: false,
    last_seq: messages.length,
    turn: { id: 'turn-4', state: 'awaiting_confirmation', created_at: iso(FROZEN_NOW_MS - 3 * MIN), started_at: iso(FROZEN_NOW_MS - 3 * MIN), status: null },
    pending_action: { ...HIKU_CONFIRM_CARD },
  };
}

function shortChat(id: string, title: string, kind: HikuConversationSummary['kind'], daysAgo: number): HikuConversationDetailResponse {
  const at = FROZEN_NOW_MS - daysAgo * DAY;
  return {
    conversation: { id, title, kind, status: 'active', created_at: iso(at), last_message_at: iso(at) },
    messages: [
      msg(1, daysAgo * 24 * 60, { author: 'user', body: title }),
      msg(2, daysAgo * 24 * 60, { body: 'Connect rate dropped because 40% of numbers were called outside the window.' }),
    ],
    has_more: false,
    last_seq: 2,
    turn: { id: `turn-${id.slice(-2)}`, state: 'done', created_at: iso(at), started_at: iso(at), status: null },
    pending_action: null,
  };
}

const logRow = (id: string, minutesAgo: number, tool: string, label: string) => ({
  id,
  tool,
  label,
  state: 'ok' as const,
  http_status: 200,
  started_at: iso(FROZEN_NOW_MS - minutesAgo * MIN),
  finished_at: iso(FROZEN_NOW_MS - minutesAgo * MIN + 2_000),
});

const PROGRESS: HikuProgressResponse = {
  progress: { role_and_jd: 'done', questions: 'done', scorecard: 'done', test_call: 'unknown', go_live: 'not_started' },
  actions: [
    logRow('l1', 25, 'agents.create_draft', 'Drafted 7 questions'),
    logRow('l2', 19, 'agents.update', 'Saved the agent as a draft'),
    logRow('l3', 18, 'scorecard.set', 'Attached the Scorebar'),
    logRow('l4', 16, 'testcall.start', 'Placed a test call'),
    logRow('l5', 9, 'testcall.status', 'Scored the test call'),
  ],
};

const EMPTY_PROGRESS: HikuProgressResponse = {
  progress: { role_and_jd: 'not_started', questions: 'not_started', scorecard: 'not_started', test_call: 'not_started', go_live: 'not_started' },
  actions: [],
};

/** The chat world, with the STAR candidate's id for the name chip and the test-call link. */
export function defaultHikuState(starCandidateId: string): HikuFixtureState {
  const main = mainChat(starCandidateId);
  const second = shortChat(HIKU_SECOND_ID, 'Why did connect rate drop?', 'question', 2);
  const third = shortChat(HIKU_THIRD_ID, 'Weekly summary, 1 to 7 Sep', 'report', 9);
  return {
    conversations: [main, second, third].map(({ conversation }) => ({ ...conversation })),
    details: { [HIKU_CONVERSATION_ID]: main, [HIKU_SECOND_ID]: second, [HIKU_THIRD_ID]: third },
    progress: { [HIKU_CONVERSATION_ID]: PROGRESS, [HIKU_SECOND_ID]: EMPTY_PROGRESS, [HIKU_THIRD_ID]: EMPTY_PROGRESS },
    health: {
      enabled: true,
      brain_configured: true,
      login_state: 'ok',
      halted: false,
      model: 'claude-opus-5-5',
      effort: 'requested: medium',
      allowance: { utilization: 0.31, resets_at: iso(FROZEN_NOW_MS + 4 * 60 * MIN), using_overage: false, stop_at: 0.95 },
      today: { steps_used: 12, steps_limit: 100, usd_used: 0.4, usd_limit: 5 },
      capabilities_on: [],
    },
    events: [],
    sendRefusal: null,
    sent: [],
    stored: {},
    decided: [],
    actionStates: { [HIKU_ACTION_ID]: { id: HIKU_ACTION_ID, state: 'pending', expires_at: HIKU_CONFIRM_CARD.expires_at } },
    afterDecision: [],
    archived: [],
    uploadName: 'jd.txt',
    uploadRefusal: null,
    uploads: [],
    afterSend: [],
  };
}

/** Give the harness user the chat (GET /api/me `hiku: true`). */
export function enableHiku(db: Dataset): void {
  db.me = { ...db.me, hiku: true };
}

type Res = { status: number; json?: unknown; text?: string; contentType?: string };
type Req = { params: Record<string, string>; query: URLSearchParams; body: Record<string, unknown> | null };
type Handler = (req: Req, db: Dataset) => Res;

const ok = (json: unknown): Res => ({ status: 200, json });
const missing: Res = { status: 404, json: { error: { code: 'not_found' } } };

function nextSeq(detail: HikuConversationDetailResponse): number {
  return detail.messages.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
}

/** The API's confirm / decline contract (M047 S4). */
function decide(db: Dataset, actionId: string, decision: 'confirm' | 'decline', body: Record<string, unknown> | null): Res {
  db.hiku.decided.push({ actionId, decision, body });
  const action = db.hiku.actionStates[actionId];
  if (!action) return missing;
  if (action.state !== 'pending') return { status: 409, json: { error: { code: 'already_decided', message: 'That card was already decided.' } } };
  if (Date.parse(action.expires_at) <= FROZEN_NOW_MS) return { status: 410, json: { error: { code: 'expired', message: 'That card expired.' } } };
  const status = decision === 'confirm' ? (db.hiku.confirmStatus ?? 'executed') : 'declined';
  action.state = status;
  action.decided_by = 'button';
  const detail = Object.values(db.hiku.details).find((d) => d.pending_action?.id === actionId);
  if (detail) detail.pending_action = null;
  // A confirmation turn reports the outcome when the spec queued its events.
  let confirmationTurnId: string | null = null;
  if (detail && db.hiku.afterDecision.length) {
    confirmationTurnId = 'turn-confirmation';
    detail.turn = { id: confirmationTurnId, state: 'queued', created_at: new Date(FROZEN_NOW_MS).toISOString(), started_at: null, status: null };
    db.hiku.events.push(...db.hiku.afterDecision.splice(0));
  }
  if (decision === 'decline') return ok({ data: { action_id: actionId, status: 'declined', confirmation_turn_id: confirmationTurnId } });
  // The confirm slice's `unknown`: the outcome cannot be told yet; the server's fixed sentence comes with it.
  const unknown = status === 'unknown';
  return ok({
    data: {
      action_id: actionId,
      status,
      code: unknown ? 'outcome_unknown' : null,
      verification: null,
      new_action_id: null,
      confirmation_turn_id: confirmationTurnId,
      message: unknown ? "I couldn't tell yet whether that went through. I'll check before doing anything else." : null,
    },
  });
}

/** Rows for the router (api-router.ts), one per endpoint of design 8.4. */
export function hikuRoutes(): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/hiku/health', (_r, db) => ok(db.hiku.health)],
    ['GET', '/api/hiku/conversations', (_r, db) => ok({ conversations: db.hiku.conversations })],
    [
      'POST',
      '/api/hiku/conversations',
      ({ body }, db) => {
        const id = `6d1c2b6e-0b8a-4c43-9d2f-${String(100000000000 + Object.keys(db.hiku.details).length)}`;
        const kind = (body?.kind as HikuConversationSummary['kind']) ?? 'other';
        const at = new Date(FROZEN_NOW_MS).toISOString();
        const conversation: HikuConversationSummary = { id, title: String(body?.title ?? 'New chat'), kind, status: 'active', created_at: at, last_message_at: at };
        db.hiku.conversations.unshift(conversation);
        db.hiku.details[id] = { conversation: { ...conversation }, messages: [], has_more: false, last_seq: 0, turn: null, pending_action: null };
        db.hiku.progress[id] = structuredClone(EMPTY_PROGRESS);
        return { status: 201, json: { conversation } };
      },
    ],
    ['GET', '/api/hiku/conversations/:id', ({ params }, db) => (db.hiku.details[params.id] ? ok(db.hiku.details[params.id]) : missing)],
    ['GET', '/api/hiku/conversations/:id/progress', ({ params }, db) => (db.hiku.progress[params.id] ? ok(db.hiku.progress[params.id]) : missing)],
    [
      'GET',
      '/api/hiku/conversations/:id/events',
      ({ params }, db) => {
        const detail = db.hiku.details[params.id];
        if (!detail) return missing;
        const batch = db.hiku.events.shift();
        if (!batch) {
          if (detail.turn && (detail.turn.state === 'queued' || detail.turn.state === 'running')) detail.turn = { ...detail.turn, state: 'done', status: null };
          return ok({ events: [], last_seq: detail.last_seq, has_more: false, turn: null, idle: true });
        }
        // Keep the stored chat in step, so a later read agrees with what was delivered.
        for (const event of batch.events) {
          if (event.type === 'message') {
            detail.messages.push(event.message);
            detail.last_seq = Math.max(detail.last_seq, event.message.seq);
            const c = event.message.card as HikuPendingCard | null;
            if (c && 'preview_hash' in c) {
              const state = c.state ?? 'pending';
              db.hiku.actionStates[c.id] = { id: c.id, state, expires_at: c.expires_at };
              if (state === 'pending') detail.pending_action = { ...c };
              else if (detail.pending_action?.id === c.id) detail.pending_action = null;
            }
          }
          if (event.type === 'turn_end' && detail.turn) detail.turn = { ...detail.turn, id: event.turn_id, state: event.state, status: null };
        }
        return ok({ last_seq: detail.last_seq, has_more: false, turn: detail.turn ? { id: detail.turn.id, state: detail.turn.state } : null, ...batch });
      },
    ],
    [
      'POST',
      '/api/hiku/conversations/:id/messages',
      ({ params, body }, db) => {
        const detail = db.hiku.details[params.id];
        if (!detail) return missing;
        const text = String(body?.text ?? '');
        const clientId = String(body?.client_message_id ?? '');
        db.hiku.sent.push({ conversationId: params.id, client_message_id: clientId, text });
        if (db.hiku.sendRefusal) return { status: db.hiku.sendRefusal.status, json: { error: { code: db.hiku.sendRefusal.code } } };
        const earlier = db.hiku.stored[clientId];
        if (earlier) return { status: 200, json: { status: 'duplicate', duplicate: true, turn_id: null, message: earlier } };
        const seq = nextSeq(detail);
        const stored: HikuMessage = {
          id: `hm-sent-${seq}`,
          seq,
          author: 'user',
          kind: 'text',
          body: text,
          card: null,
          turn_id: 'turn-sent',
          created_at: new Date(FROZEN_NOW_MS).toISOString(),
        };
        detail.messages.push(stored);
        detail.last_seq = seq;
        db.hiku.stored[clientId] = { id: stored.id, seq };
        // A new message puts a pending card aside (design 3.8 step 1).
        if (detail.pending_action) {
          const a = db.hiku.actionStates[detail.pending_action.id];
          if (a) Object.assign(a, { state: 'declined', decided_by: 'new_message' });
          detail.pending_action = null;
        }
        db.hiku.events.push(...db.hiku.afterSend.splice(0));
        detail.turn = { id: 'turn-sent', state: 'queued', created_at: stored.created_at, started_at: null, status: null };
        return { status: 202, json: { status: 'queued', duplicate: false, turn_id: 'turn-sent', message: { id: stored.id, seq } } };
      },
    ],
    [
      'POST',
      '/api/hiku/conversations/:id/archive',
      ({ params }, db) => {
        const detail = db.hiku.details[params.id];
        if (!detail) return missing;
        if (detail.turn && (detail.turn.state === 'queued' || detail.turn.state === 'running')) {
          return { status: 409, json: { error: { code: 'busy_conversation', message: "I'm still working on your last message in this chat. Give me a moment." } } };
        }
        db.hiku.archived.push(params.id);
        db.hiku.conversations = db.hiku.conversations.filter((c) => c.id !== params.id);
        detail.conversation = { ...detail.conversation, status: 'archived' };
        return ok({ conversation: detail.conversation });
      },
    ],
    [
      'POST',
      '/api/hiku/conversations/:id/attachments',
      ({ params }, db) => {
        const detail = db.hiku.details[params.id];
        if (!detail) return missing;
        db.hiku.uploads.push(params.id);
        const refusal = db.hiku.uploadRefusal;
        if (refusal) {
          db.hiku.uploadRefusal = null;
          return { status: refusal.status, json: { error: { code: refusal.code, ...(refusal.reason ? { reason: refusal.reason } : {}), ...(refusal.message ? { message: refusal.message } : {}) } } };
        }
        const seq = nextSeq(detail);
        const id = `att-${seq}`;
        const chars = 1834;
        detail.messages.push({
          id: `hm-att-${seq}`,
          seq,
          author: 'system',
          kind: 'notice',
          body: `Job description uploaded: text file, ${chars} characters (attachment ${id}). Upload job descriptions only: don't add candidate files here.`,
          card: { type: 'attachment', attachment_id: id, filename: db.hiku.uploadName, chars, truncated: false } as unknown as HikuCard,
          turn_id: null,
          created_at: new Date(FROZEN_NOW_MS).toISOString(),
        });
        detail.last_seq = seq;
        // The progress the server computes (lib/hiku/progress.ts) once an agent with a JD and 7 questions
        // and no scorecard of its own is linked: no line for a done role_and_jd, "7 saved", and the default
        // scorecard as not started. (The real API links the agent when Hiku saves it; the fake does it here.)
        const progress = db.hiku.progress[params.id];
        if (progress) {
          progress.progress = { ...progress.progress, role_and_jd: 'done', questions: 'done', scorecard: 'not_started' };
          progress.progress_detail = { role_and_jd: null, questions: '7 saved', scorecard: 'Default scorecard', test_call: null, go_live: null };
          progress.role_id = HIKU_ROLE_ID;
        }
        detail.conversation = { ...detail.conversation, role_id: HIKU_ROLE_ID, status_line: 'Agent saved · default scorecard' };
        const row = db.hiku.conversations.find((c) => c.id === params.id);
        if (row) Object.assign(row, { role_id: HIKU_ROLE_ID, status_line: 'Agent saved · default scorecard' });
        return { status: 201, json: { attachment: { id, filename: db.hiku.uploadName, chars, truncated: false } } };
      },
    ],
    ['POST', '/api/hiku/turns/:id/cancel', ({ params }) => ({ status: 202, json: { cancel_requested: true, turn_id: params.id } })],
    ['POST', '/api/hiku/actions/:id/confirm', ({ params, body }, db) => decide(db, params.id, 'confirm', body)],
    ['POST', '/api/hiku/actions/:id/decline', ({ params, body }, db) => decide(db, params.id, 'decline', body)],
    [
      'GET',
      '/api/hiku/reports/:id/csv',
      ({ params }) =>
        params.id === HIKU_REPORT_ID ? { status: 200, text: 'metric,value\ncalls,142\nconnected,87\n', contentType: 'text/csv' } : missing,
    ],
  ];
}
