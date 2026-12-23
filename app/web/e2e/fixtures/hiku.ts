/**
 * Ask Hiku (M047 S5, design 8.4): the fake chat API and its data, in the API builder's shapes
 * (src/lib/hiku/types.ts; errors `{error: {code, message?}}`). The report card, its CSV and print
 * exports, the digest card and its routes, and the go-live card are server-shaped
 * (src/test/hikuServerFixtures.ts copies the API's strings). The agent draft and test call cards follow
 * the design until the API has them.
 *
 * `HIKU_CONVERSATION_ID` is one chat whose messages hold every card the page draws (agent draft, verify
 * notice, test call, report, digest, and a pending go-live confirmation for a resumed job) plus prose with a list, bold and a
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
import { defaultHikuMineState, hikuMineRoutes, type HikuMineFixture } from './hiku-mine';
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
import {
  SERVER_DIGEST_BODY,
  SERVER_DIGEST_CARD,
  GO_LIVE,
  serverGoLiveCard,
  serverReportCard,
  serverReportCsvFilename,
  serverReportPrint,
} from '../../src/test/hikuServerFixtures';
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
  /** M047 slice M: attention, memory, My Hiku agents (hiku-mine.ts); off unless a spec switches it on. */
  mine: HikuMineFixture;
  conversations: HikuConversationSummary[];
  details: Record<string, HikuConversationDetailResponse>;
  progress: Record<string, HikuProgressResponse>;
  health: HikuHealthResponse;
  /** Batches the events endpoint answers in order; when empty it answers idle at once. */
  events: HikuEventsResponse[];
  /** Answer every send with this refusal (status, code) instead of 202. */
  sendRefusal: { status: number; code: string } | null;
  /** Calibration slice 1: answer the next choices answer with this refusal (the API's 409 `choices_settled`). */
  choicesRefusal: { status: number; code: string; message: string } | null;
  /** Calibration slice 1: the choices answers the page sent, in order. */
  answered: Array<{ conversationId: string; message_id: string; answers: unknown }>;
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
  /** Answer the next confirm with this status (default executed). `already_done` is stored as failed, as the API does. */
  confirmStatus?: 'executed' | 'failed' | 'superseded' | 'unknown' | 'already_done';
  /** HIKU_DIGEST_ENABLED: off, every digest route answers 404 (health's `digest_available` says the same). */
  digestEnabled: boolean;
  /** Each chat's opt-in as the page set it (the chat read carries it too: `conversation.digest_opt_in`). */
  digestOptIn: Record<string, boolean>;
  /** Digest requests the page made, by chat. */
  digestAsked: string[];
  /** Whether the next digest request for an opted-in chat posts the digest (else `posted:false, not_due`). */
  digestPosts: boolean;
  /** Report exports the page asked for. */
  exports: Array<{ reportId: string; format: string }>;
  /** Chats deleted (hidden) by the page, in order. */
  deleted: string[];
  /** Renames the page made, in order (what the API was sent). */
  renamed: Array<{ conversationId: string; title: string }>;
  /** Reply feedback: the thumbs the page set or cleared, in order (what the API was sent). */
  rated: Array<{ conversationId: string; messageId: string; action: 'set' | 'clear'; rating?: string; note?: string | null }>;
  /** Answer the next thumb with this refusal instead of storing it. */
  ratingRefusal: { status: number; code: string } | null;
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

/** The pending card, as the API's chat read and card message carry it: the go-live card for a resumed job. */
export const HIKU_CONFIRM_CARD: HikuPendingCard = serverGoLiveCard({ id: HIKU_ACTION_ID, expiresAt: iso(FROZEN_NOW_MS + 9 * MIN + 12_000) });
export { GO_LIVE };

/** The report the main chat holds, as the report tool posts it (the message body is the title). */
export const HIKU_REPORT_CARD = serverReportCard(HIKU_REPORT_ID);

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
    card(9, 10, HIKU_REPORT_CARD, HIKU_REPORT_CARD.title),
    card(10, 9, SERVER_DIGEST_CARD, SERVER_DIGEST_BODY),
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
      digest_opt_in: false,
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
    conversation: { id, title, kind, status: 'active', created_at: iso(at), last_message_at: iso(at), digest_opt_in: false },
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
    mine: defaultHikuMineState(),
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
      digest_available: true,
    },
    events: [],
    sendRefusal: null,
    choicesRefusal: null,
    answered: [],
    sent: [],
    stored: {},
    decided: [],
    actionStates: { [HIKU_ACTION_ID]: { id: HIKU_ACTION_ID, state: 'pending', expires_at: HIKU_CONFIRM_CARD.expires_at } },
    afterDecision: [],
    deleted: [],
    renamed: [],
    rated: [],
    ratingRefusal: null,
    uploadName: 'jd.txt',
    uploadRefusal: null,
    uploads: [],
    afterSend: [],
    digestEnabled: true,
    digestOptIn: {},
    digestAsked: [],
    digestPosts: false,
    exports: [],
  };
}

/** Give the harness user the chat (GET /api/me `hiku: true`). */
export function enableHiku(db: Dataset): void {
  db.me = { ...db.me, hiku: true };
}

/** `headers`: extra response headers (a download's Content-Disposition and its CORS exposure); the harness sends them. */
type Res = { status: number; json?: unknown; text?: string; contentType?: string; headers?: Record<string, string> };
type Req = { params: Record<string, string>; query: URLSearchParams; body: Record<string, unknown> | null };
type Handler = (req: Req, db: Dataset) => Res;

const ok = (json: unknown): Res => ({ status: 200, json });
const missing: Res = { status: 404, json: { error: { code: 'not_found' } } };

function nextSeq(detail: HikuConversationDetailResponse): number {
  return detail.messages.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
}

/**
 * Calibration slice 1: the API's `choices_answer` (lib/hiku/choices.ts resolveChoicesAnswer): the answer to the
 * newest open choices card, in plain words, with its tie card; null when that card is answered or settled.
 */
function choicesAnswer(detail: HikuConversationDetailResponse, raw: unknown): { body: string; card: Record<string, unknown> } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { message_id: messageId, answers } = raw as { message_id?: unknown; answers?: Array<{ picked: number[]; other?: string }> };
  const at = detail.messages.findIndex((m) => m.id === messageId);
  const target = at >= 0 ? detail.messages[at] : null;
  const card = target?.card as { type?: string; questions?: Array<{ header: string; options: Array<{ label: string }> }> } | null;
  if (!target || card?.type !== 'choices' || !card.questions || !Array.isArray(answers)) return null;
  if (detail.messages.slice(at + 1).some((m) => m.author === 'user')) return null;
  const lines = card.questions.map((q, i) => {
    const a = answers[i] ?? { picked: [] };
    const parts = [...a.picked].sort((x, y) => x - y).map((p) => q.options[p].label);
    if (a.other) parts.push(`something else: ${a.other}`);
    return { header: q.header, picked: [...a.picked].sort((x, y) => x - y).map((p) => q.options[p].label), other: a.other ?? null, line: `${q.header}: ${parts.join(', ')}` };
  });
  return {
    body: lines.map((l) => l.line).join('\n'),
    card: { type: 'choices_answer', message_id: target.id, seq: target.seq, answers: lines.map(({ line: _line, ...rest }) => rest) },
  };
}

/** The API's confirm / decline contract (M047 S4). */
function decide(db: Dataset, actionId: string, decision: 'confirm' | 'decline', body: Record<string, unknown> | null): Res {
  db.hiku.decided.push({ actionId, decision, body });
  const action = db.hiku.actionStates[actionId];
  if (!action) return missing;
  if (action.state !== 'pending') return { status: 409, json: { error: { code: 'already_decided', message: 'That card was already decided.' } } };
  if (Date.parse(action.expires_at) <= FROZEN_NOW_MS) return { status: 410, json: { error: { code: 'expired', message: 'That card expired.' } } };
  const status = decision === 'confirm' ? (db.hiku.confirmStatus ?? 'executed') : 'declined';
  // The API records an already-done confirm as a failed action (confirm.ts `alreadyDone`).
  action.state = status === 'already_done' ? 'failed' : status;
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
      code: unknown ? 'outcome_unknown' : status === 'already_done' ? 'already_live' : null,
      verification: null,
      new_action_id: null,
      confirmation_turn_id: confirmationTurnId,
      message: unknown ? "I couldn't tell yet whether that went through. I'll check before doing anything else." : null,
    },
  });
}

/** The API's automatic chat name (lib/hiku/chat-title.ts): one line, a leading mention dropped, about 60 characters cut at a word with an ellipsis. */
function autoTitle(raw: string): string {
  const hidden = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD\u061C\u3164\u2800\u115F\u1160\uFFA0\u180E]/g;
  const collapsed = raw.replace(hidden, '').replace(/\s+/g, ' ').trim();
  const stripped = collapsed.replace(/^(?:@\S{1,40}\s+)+/, '').trim();
  const text = stripped === '' ? collapsed : stripped;
  if (text === '') return 'New chat';
  const chars = Array.from(text);
  if (chars.length <= 60) return text;
  let cut = chars.slice(0, 60);
  const space = cut.lastIndexOf(' ');
  if (space >= 20) cut = cut.slice(0, space);
  const head = cut.join('').replace(/[\s,;:.\-\u2013\u2014]+$/, '');
  return head === '' ? 'New chat' : `${head}\u2026`;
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
    // A deleted (hidden) chat is not found by any route, as on the API.
    ['GET', '/api/hiku/conversations/:id', ({ params }, db) => (db.hiku.details[params.id] && !db.hiku.deleted.includes(params.id) ? ok(db.hiku.details[params.id]) : missing)],
    ['GET', '/api/hiku/conversations/:id/progress', ({ params }, db) => (db.hiku.progress[params.id] && !db.hiku.deleted.includes(params.id) ? ok(db.hiku.progress[params.id]) : missing)],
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
        if (!detail || db.hiku.deleted.includes(params.id)) return missing;
        const clientId = String(body?.client_message_id ?? '');
        // Calibration slice 1: an answer to the chat's choices, written in plain words as the API writes it.
        const answer = choicesAnswer(detail, body?.choices_answer);
        if (body?.choices_answer !== undefined) {
          db.hiku.answered.push({ conversationId: params.id, message_id: String((body.choices_answer as { message_id?: unknown }).message_id ?? ''), answers: (body.choices_answer as { answers?: unknown }).answers });
          if (db.hiku.choicesRefusal) {
            const r = db.hiku.choicesRefusal;
            db.hiku.choicesRefusal = null;
            return { status: r.status, json: { error: { code: r.code, message: r.message } } };
          }
          if (!answer) return { status: 409, json: { error: { code: 'choices_settled', message: 'Those choices were already answered. Type your answer instead.' } } };
        }
        const text = answer ? answer.body : String(body?.text ?? '');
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
          card: answer ? answer.card : null,
          turn_id: 'turn-sent',
          created_at: new Date(FROZEN_NOW_MS).toISOString(),
        } as HikuMessage;
        detail.messages.push(stored);
        detail.last_seq = seq;
        db.hiku.stored[clientId] = { id: stored.id, seq };
        // A new message puts a pending card aside (design 3.8 step 1).
        if (detail.pending_action) {
          const a = db.hiku.actionStates[detail.pending_action.id];
          if (a) Object.assign(a, { state: 'declined', decided_by: 'new_message' });
          detail.pending_action = null;
        }
        // The first message names a chat that still has the default title (the API does this on the server).
        if (detail.conversation.title === 'New chat' && autoTitle(text) !== 'New chat') {
          const title = autoTitle(text);
          detail.conversation = { ...detail.conversation, title };
          const row = db.hiku.conversations.find((c) => c.id === params.id);
          if (row) row.title = title;
        }
        db.hiku.events.push(...db.hiku.afterSend.splice(0));
        detail.turn = { id: 'turn-sent', state: 'queued', created_at: stored.created_at, started_at: null, status: null };
        return { status: 202, json: { status: 'queued', duplicate: false, turn_id: 'turn-sent', message: answer ? { id: stored.id, seq, body: text, card: answer.card } : { id: stored.id, seq } } };
      },
    ],
    [
      'DELETE',
      '/api/hiku/conversations/:id',
      ({ params }, db) => {
        const detail = db.hiku.details[params.id];
        if (!detail || db.hiku.deleted.includes(params.id)) return missing;
        if (detail.turn && (detail.turn.state === 'queued' || detail.turn.state === 'running')) {
          return { status: 409, json: { error: { code: 'busy_conversation', message: "I'm still working on your last message in this chat. Give me a moment." } } };
        }
        if (detail.pending_action && db.hiku.actionStates[detail.pending_action.id]?.state === 'pending') {
          return { status: 409, json: { error: { code: 'card_waiting', message: 'A confirmation card in this chat is still waiting for your answer. Confirm it or choose Not yet, then delete the chat.' } } };
        }
        // Hidden, not removed: the row and its messages stay (the audit trail); nothing reads them any more.
        db.hiku.deleted.push(params.id);
        db.hiku.conversations = db.hiku.conversations.filter((c) => c.id !== params.id);
        return { status: 204 };
      },
    ],
    [
      'PATCH',
      '/api/hiku/conversations/:id',
      ({ params, body }, db) => {
        const detail = db.hiku.details[params.id];
        if (!detail || db.hiku.deleted.includes(params.id)) return missing;
        const title = typeof body?.title === 'string' ? body.title.replace(/\s+/g, ' ').trim() : '';
        if (title === '' || Array.from(title).length > 80) return { status: 400, json: { error: { code: 'invalid_request' } } };
        if (title === 'New chat') return { status: 400, json: { error: { code: 'invalid_request', message: 'That is the name every new chat starts with. Pick a different name.' } } };
        db.hiku.renamed.push({ conversationId: params.id, title });
        detail.conversation = { ...detail.conversation, title };
        const row = db.hiku.conversations.find((c) => c.id === params.id);
        if (row) row.title = title;
        return ok({ conversation: detail.conversation });
      },
    ],
    // Reply feedback (routes/hiku-feedback.ts): a thumb on a Hiku text reply of my chat. The chat read carries it back.
    [
      'PUT',
      '/api/hiku/conversations/:id/messages/:messageId/rating',
      ({ params, body }, db) => {
        const detail = db.hiku.details[params.id];
        const target = detail?.messages.find((m) => m.id === params.messageId);
        if (!detail || db.hiku.deleted.includes(params.id) || !target || target.author !== 'hiku' || target.kind !== 'text') return missing;
        const rating = body?.rating;
        const note = typeof body?.note === 'string' ? body.note.replace(/\s+/g, ' ').trim() : body?.note === null ? null : undefined;
        if ((rating !== 'up' && rating !== 'down') || (note && (rating !== 'down' || Array.from(note).length > 500))) return { status: 400, json: { error: { code: 'invalid_request' } } };
        db.hiku.rated.push({ conversationId: params.id, messageId: params.messageId, action: 'set', rating, ...(note !== undefined ? { note } : {}) });
        if (db.hiku.ratingRefusal) {
          const r = db.hiku.ratingRefusal;
          db.hiku.ratingRefusal = null;
          return { status: r.status, json: { error: { code: r.code } } };
        }
        const kept = rating === 'down' && target.rating === 'down' ? (target.rating_note ?? null) : null;
        const stored = note === undefined ? kept : note || null;
        target.rating = rating;
        target.rating_note = rating === 'down' ? stored : null;
        return ok({ rating: { value: rating, note: target.rating_note, updated_at: new Date(FROZEN_NOW_MS).toISOString() } });
      },
    ],
    [
      'DELETE',
      '/api/hiku/conversations/:id/messages/:messageId/rating',
      ({ params }, db) => {
        const detail = db.hiku.details[params.id];
        const target = detail?.messages.find((m) => m.id === params.messageId);
        if (!detail || db.hiku.deleted.includes(params.id) || !target || target.author !== 'hiku' || target.kind !== 'text') return missing;
        db.hiku.rated.push({ conversationId: params.id, messageId: params.messageId, action: 'clear' });
        if (db.hiku.ratingRefusal) {
          const r = db.hiku.ratingRefusal;
          db.hiku.ratingRefusal = null;
          return { status: r.status, json: { error: { code: r.code } } };
        }
        target.rating = null;
        target.rating_note = null;
        return ok({ rating: null });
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
    // Reports (S7, routes/hiku-reports.ts): owner or admin, else the same 404 as a missing report.
    [
      'GET',
      '/api/hiku/reports/:id',
      ({ params }) =>
        params.id === HIKU_REPORT_ID
          ? ok({
              report: {
                id: HIKU_REPORT_ID,
                kind: 'job_week',
                title: HIKU_REPORT_CARD.title,
                from: '2026-12-08',
                to: '2026-12-14',
                generated_at: serverReportPrint(HIKU_REPORT_ID).generated_at,
                card: HIKU_REPORT_CARD,
              },
            })
          : missing,
    ],
    [
      'GET',
      '/api/hiku/reports/:id/export',
      ({ params, query }, db) => {
        const format = query.get('format');
        if (format !== 'csv' && format !== 'print') return { status: 400, json: { error: { code: 'invalid_request' } } };
        if (params.id !== HIKU_REPORT_ID) return missing;
        db.hiku.exports.push({ reportId: params.id, format });
        if (format === 'print') return ok({ print: serverReportPrint(HIKU_REPORT_ID) });
        return {
          status: 200,
          contentType: 'text/csv; charset=utf-8',
          // The browser reads the file name only when the API's origin exposes the header.
          headers: {
            'content-disposition': `attachment; filename="${serverReportCsvFilename(HIKU_REPORT_ID)}"`,
            'access-control-expose-headers': 'content-range, content-disposition',
          },
          text: 'report,scope,from,to,block,clock,data_as_of,figure,value,numerator,denominator\n',
        };
      },
    ],
    // The digest (S7): 404 while HIKU_DIGEST_ENABLED is off; 409 for an archived chat.
    [
      'POST',
      '/api/hiku/conversations/:id/digest',
      ({ params }, db) => {
        const detail = db.hiku.details[params.id];
        if (!db.hiku.digestEnabled || !detail) return missing;
        if (detail.conversation.status !== 'active') return { status: 409, json: { error: { code: 'conversation_archived' } } };
        db.hiku.digestAsked.push(params.id);
        if (detail.conversation.digest_opt_in !== true || !db.hiku.digestPosts) return ok({ posted: false, reason: 'not_due' });
        db.hiku.digestPosts = false;
        const seq = nextSeq(detail);
        detail.messages.push({
          id: `hm-digest-${seq}`,
          seq,
          author: 'hiku',
          kind: 'card',
          body: SERVER_DIGEST_BODY,
          card: { ...SERVER_DIGEST_CARD },
          turn_id: null,
          created_at: new Date(FROZEN_NOW_MS).toISOString(),
        });
        detail.last_seq = seq;
        return ok({ posted: true, message: { seq } });
      },
    ],
    [
      'PUT',
      '/api/hiku/conversations/:id/digest-opt-in',
      ({ params, body }, db) => {
        const detail = db.hiku.details[params.id];
        if (!db.hiku.digestEnabled || !detail) return missing;
        if (typeof body?.opt_in !== 'boolean') return { status: 400, json: { error: { code: 'invalid_request' } } };
        if (detail.conversation.status !== 'active') return { status: 409, json: { error: { code: 'conversation_archived' } } };
        db.hiku.digestOptIn[params.id] = body.opt_in;
        detail.conversation = { ...detail.conversation, digest_opt_in: body.opt_in };
        const row = db.hiku.conversations.find((c) => c.id === params.id);
        if (row) row.digest_opt_in = body.opt_in;
        return ok({ conversation_id: params.id, digest_opt_in: body.opt_in });
      },
    ],
    // M047 slice M mount point.
    ...hikuMineRoutes(),
  ];
}
