/**
 * The staff WhatsApp API (M052) for the e2e router: GET overview, the switches (compare-and-set on a
 * version), chats, one chat, questions, approved answers, Lexy's eligible list and invites, by the
 * shapes in src/lib/whatsapp-staff-types.ts. State lives per dataset (one per page), so writes show
 * on a reload and never leak into another test. Every person and message is invented.
 *
 * M054: a TA's reply (reply-state, reply, hand back, the staff reply switch, by the shapes in
 * src/lib/whatsapp-staff-reply-types.ts) and M053's `tap` overview field and `{switch: 'tap'}`. The
 * reply checks seen_until like 0231 (a newer message answers 409 stale_view) and refuses a link (422).
 *
 * M063: the overview's `book` field and `{switch: 'book'}`. The fixture's server setting is off
 * (`armed: false`, as in production until it is set), so switching it on answers 409 not_armed.
 */
import type {
  LexyEligibleItem,
  WhatsappAnswer,
  WhatsappConversation,
  WhatsappConversationListItem,
  WhatsappOpenQuestion,
  WhatsappOverview,
  WhatsappStaffMessage,
  WhatsappSwitchName,
} from '../../src/lib/whatsapp-staff-types';
import type { WhatsappStaffReplyState } from '../../src/lib/whatsapp-staff-reply-types';
import type { Dataset } from './data';
import { FROZEN_NOW_MS } from './env';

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
const iso = (minutesAgo: number) => new Date(FROZEN_NOW_MS - minutesAgo * 60_000).toISOString();

export const WA_THREAD_ID = '5a000000-0000-4000-8000-000000000001';
export const WA_CHRISTY_THREAD_ID = '5a000000-0000-4000-8000-000000000002';
export const WA_INVITE_ID = '5a000000-0000-4000-8000-000000000101';
export const WA_LINKS = ['5a000000-0000-4000-8000-000000000201', '5a000000-0000-4000-8000-000000000202', '5a000000-0000-4000-8000-000000000203'];
export const WA_LONG_NAME = 'Venkatanarasimharajuvaripeta Subrahmanyam Lakshminarayanaswamy Chakravarthy';

interface WaState {
  overview: WhatsappOverview;
  questions: WhatsappOpenQuestion[];
  answers: WhatsappAnswer[];
  needsTeam: Set<string>;
  /** M054 */
  staffReplyOn: boolean;
  staff: Map<string, WhatsappStaffMessage[]>;
  quietUntil: Map<string, string>;
  /** The bodies of every reply POST, for the spec to read. */
  replies: Array<Record<string, unknown>>;
  sentKeys: Map<string, string>;
}

/** M054: what the reply POSTs carried (text, client_key, seen_until), in order. */
export function waReplyLog(db: Dataset): ReadonlyArray<Record<string, unknown>> {
  return stateOf(db).replies;
}

const STATES = new WeakMap<Dataset, WaState>();

function stateOf(db: Dataset): WaState {
  let s = STATES.get(db);
  if (!s) {
    s = {
      overview: {
        switches: {
          christy: { warm: false, cold: false, tests: false, paused: false, pause_reason: null, cold_rule_in_force: false },
          lexy: { manual: false, auto: false, auto_held: false, auto_held_reason: null, auto_held_at: null, test_numbers_count: 0 },
          version: 1,
        },
        sender: { healthy: true, last_beat_at: iso(1) },
        config: { can_send: true, webhook: true, chat_enabled: true, public_booking_on: true, lexy_reminder_on: true },
        today: { total_cap: 200, used: 6, christy: { warm: 2, cold: 1 }, lexy: { invites: 3, reminders: 0 }, lexy_cap: 100, reserve: 100 },
        needs_team: 1,
        open_questions: 1,
        jobs_without_r1: [{ job_mapping_id: '5a000000-0000-4000-8000-000000000301', job_title: 'Program Advisor' }],
        caller: { role: 'admin', can_switch: true, can_invite: true, can_edit_answers: true },
        tap: { on: false, wait_minutes: 120, version: 1, template_ready: false, today: { taps: 4, dialled_2min: 3, missed: 1, lapsed: 0 } },
        book: { on: false, version: 1, armed: false },
        natural: { on: false, version: 1, armed: false, times: false },
      },
      questions: [
        {
          id: '5a000000-0000-4000-8000-000000000401',
          thread_id: WA_THREAD_ID,
          candidate_id: null,
          bot: 'lexy',
          job_mapping_id: null,
          job_title: 'Senior Backend Engineer',
          topic: 'salary',
          text: 'Is there a joining bonus for this role?',
          created_at: iso(30),
        },
      ],
      answers: [
        {
          id: '5a000000-0000-4000-8000-000000000501',
          bot: 'lexy',
          job_mapping_id: null,
          job_title: null,
          question: 'Is there a bond or a deposit?',
          answer: 'No, there is no bond and no deposit.',
          status: 'active',
          version: 1,
          updated_at: iso(600),
        },
      ],
      needsTeam: new Set([WA_THREAD_ID]),
      staffReplyOn: true,
      staff: new Map(),
      quietUntil: new Map(),
      replies: [],
      sentKeys: new Map(),
    };
    STATES.set(db, s);
  }
  return s;
}

function chats(s: WaState): WhatsappConversationListItem[] {
  return [
    {
      thread_id: WA_THREAD_ID,
      candidate_id: null,
      name: 'Ritika Made-Up',
      job_title: 'Senior Backend Engineer',
      bot: 'lexy',
      lane: 'lexy',
      state: 'talking',
      needs_team: s.needsTeam.has(WA_THREAD_ID),
      last_activity_at: iso(30),
      last_from: 'candidate',
    },
    {
      thread_id: WA_CHRISTY_THREAD_ID,
      candidate_id: null,
      name: WA_LONG_NAME,
      job_title: 'Senior Backend Engineer',
      bot: 'christy',
      lane: 'warm',
      state: 'notice_sent',
      needs_team: false,
      last_activity_at: iso(90),
      last_from: 'us',
    },
  ];
}

function conversation(s: WaState, id: string): WhatsappConversation | null {
  const item = chats(s).find((c) => c.thread_id === id);
  if (!item) return null;
  const lexy = item.bot === 'lexy';
  return {
    thread: {
      id,
      bot: item.bot,
      lane: item.lane,
      candidate_id: null,
      name: item.name,
      job_title: item.job_title,
      state: item.state,
      needs_team: item.needs_team,
      opted_out: false,
    },
    invite: lexy
      ? {
          id: WA_INVITE_ID,
          state: 'talking',
          source: 'manual',
          refused_code: null,
          requested_at: iso(120),
          invite_sent_at: iso(119),
          reminder_sent_at: null,
          link_sent_at: null,
          booked_at: null,
          closed_reason: null,
          closed_at: null,
          can_invite_again: false,
        }
      : null,
    messages: ([] as WhatsappStaffMessage[]).concat(
      lexy
        ? [
            { id: 'w1', at: iso(119), from: 'lexy', kind: 'template', text: "Hi Ritika, this is Lexy, from Interview Kickstart. You're invited to the next step for the Senior Backend Engineer role: an online interview on Google Meet.", status: 'read' },
            { id: 'w2', at: iso(31), from: 'candidate', kind: 'text', text: 'Is there a joining bonus for this role?', status: null },
            { id: 'w3', at: iso(30), from: 'lexy', kind: 'text', text: "I don't have that detail right now, but I can help with questions about the role or the next step", status: 'delivered' },
            { id: 'w4', at: iso(29), from: 'candidate', kind: 'text', text: `ok ${'x'.repeat(400)}`, status: null },
          ]
        : [{ id: 'c1', at: iso(90), from: 'christy', kind: 'template', text: 'Hi, this is Christy from Interview Kickstart.', status: 'delivered' }],
      s.staff.get(id) ?? [],
    ),
    window_open_until: iso(-1380),
  };
}

/** M054: the reply state 0231 would give. The Lexy chat is inside the window; Christy's never had a reply. */
function replyState(s: WaState, id: string): WhatsappStaffReplyState | null {
  const item = chats(s).find((c) => c.thread_id === id);
  if (!item) return null;
  const quiet = s.quietUntil.get(id) ?? null;
  const lexy = item.bot === 'lexy';
  const code = !s.staffReplyOn ? 'off' : lexy ? null : 'window_closed';
  return {
    can_reply: code === null,
    code,
    may_send: true,
    switch_on: s.staffReplyOn,
    bot: item.bot,
    last_inbound_at: lexy ? iso(29) : null,
    window_open_until: lexy ? iso(29 - 1438) : null,
    quiet_until: quiet,
    bot_quiet: quiet !== null,
  };
}

const ELIGIBLE: LexyEligibleItem[] = [
  { application_link_id: WA_LINKS[0], candidate_id: '5a000000-0000-4000-8000-000000000601', name: 'Arjun Made-Up', can_invite: true, code: null },
  { application_link_id: WA_LINKS[1], candidate_id: '5a000000-0000-4000-8000-000000000602', name: WA_LONG_NAME, can_invite: true, code: null },
  { application_link_id: WA_LINKS[2], candidate_id: '5a000000-0000-4000-8000-000000000603', name: 'Meera Made-Up', can_invite: false, code: 'christy_in_progress' },
];

const SWITCH_KEYS: Record<Exclude<WhatsappSwitchName, 'cold_rule'>, (o: WhatsappOverview, on: boolean) => void> = {
  warm: (o, on) => { o.switches.christy.warm = on; },
  cold: (o, on) => { o.switches.christy.cold = on; },
  tests: (o, on) => { o.switches.christy.tests = on; },
  pause: (o, on) => { o.switches.christy.paused = on; },
  lexy_manual: (o, on) => { o.switches.lexy.manual = on; },
  lexy_auto: (o, on) => { o.switches.lexy.auto = on; },
};

/** Rows for the router (api-router.ts). */
export function whatsappRoutes(): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/whatsapp/overview', (_r, db) => {
      const s = stateOf(db);
      return ok({ ...s.overview, needs_team: s.needsTeam.size, open_questions: s.questions.length });
    }],
    ['POST', '/api/whatsapp/switches', ({ body }, db) => {
      const s = stateOf(db);
      // M053: the tap switch carries the tap read's version (one control row: the same number here).
      if (body?.switch === 'tap' && s.overview.tap) {
        if (Number(body?.expected_version) !== s.overview.tap.version) return { status: 409, json: { error: 'version_conflict', version: s.overview.tap.version } };
        s.overview.tap.on = body?.on === true;
        s.overview.switches.version += 1;
        s.overview.tap.version = s.overview.switches.version;
        if (s.overview.book) s.overview.book.version = s.overview.switches.version;
        if (s.overview.natural) s.overview.natural.version = s.overview.switches.version;
        return ok({ status: 'ok', version: s.overview.switches.version });
      }
      // M063: the book switch, the same one control row; on refused while the server setting is off.
      if (body?.switch === 'book' && s.overview.book) {
        if (body?.on === true && !s.overview.book.armed) return { status: 409, json: { error: 'refused', code: 'not_armed' } };
        if (Number(body?.expected_version) !== s.overview.book.version) return { status: 409, json: { error: 'version_conflict', version: s.overview.book.version } };
        s.overview.book.on = body?.on === true;
        s.overview.switches.version += 1;
        if (s.overview.tap) s.overview.tap.version = s.overview.switches.version;
        s.overview.book.version = s.overview.switches.version;
        if (s.overview.natural) s.overview.natural.version = s.overview.switches.version;
        return ok({ status: 'ok', version: s.overview.switches.version });
      }
      // M066: the natural chat switch and its part, the same one control row; on refused while the server setting is off.
      if ((body?.switch === 'natural' || body?.switch === 'natural_times') && s.overview.natural) {
        if (body?.on === true && !s.overview.natural.armed) return { status: 409, json: { error: 'refused', code: 'not_armed' } };
        if (Number(body?.expected_version) !== s.overview.natural.version) return { status: 409, json: { error: 'version_conflict', version: s.overview.natural.version } };
        if (body.switch === 'natural') s.overview.natural.on = body.on === true;
        else s.overview.natural.times = body.on === true;
        s.overview.switches.version += 1;
        s.overview.natural.version = s.overview.switches.version;
        if (s.overview.tap) s.overview.tap.version = s.overview.switches.version;
        if (s.overview.book) s.overview.book.version = s.overview.switches.version;
        return ok({ status: 'ok', version: s.overview.switches.version });
      }
      if (Number(body?.expected_version) !== s.overview.switches.version) {
        return { status: 409, json: { error: 'version_conflict', version: s.overview.switches.version } };
      }
      const name = String(body?.switch) as WhatsappSwitchName;
      if (name === 'cold_rule' || !(name in SWITCH_KEYS)) return { status: 422, json: { error: 'refused', code: 'bad_switch' } };
      SWITCH_KEYS[name as keyof typeof SWITCH_KEYS](s.overview, body?.on === true);
      s.overview.switches.version += 1;
      if (s.overview.tap) s.overview.tap.version = s.overview.switches.version;
      if (s.overview.book) s.overview.book.version = s.overview.switches.version;
      if (s.overview.natural) s.overview.natural.version = s.overview.switches.version;
      return ok({ status: 'ok', version: s.overview.switches.version });
    }],
    // ── M054: TAs reply from the chat panel ──
    ['GET', '/api/whatsapp/conversations/:threadId/reply-state', ({ params }, db) => {
      const r = replyState(stateOf(db), params.threadId);
      return r ? ok(r) : { status: 404, json: { error: 'not_found' } };
    }],
    ['POST', '/api/whatsapp/conversations/:threadId/reply', ({ params, body }, db) => {
      const s = stateOf(db);
      const r = replyState(s, params.threadId);
      const c = conversation(s, params.threadId);
      if (!r || !c) return { status: 404, json: { error: 'not_found' } };
      const text = typeof body?.text === 'string' ? body.text : '';
      const key = typeof body?.client_key === 'string' ? body.client_key : '';
      const seen = typeof body?.seen_until === 'string' ? body.seen_until : '';
      if (!key || !seen || Number.isNaN(Date.parse(seen))) return { status: 400, json: { error: 'invalid_request' } };
      s.replies.push({ text, client_key: key, seen_until: seen });
      if (/www\.|https?:\/\//i.test(text)) return { status: 422, json: { error: 'refused', code: 'link_not_allowed' } };
      if (!s.staffReplyOn) return { status: 403, json: { error: 'refused', code: 'off' } };
      if (r.code) return { status: 409, json: { error: 'refused', code: r.code } };
      const dup = s.sentKeys.get(key);
      if (dup) return ok({ status: 'ok', message_id: dup, duplicate: true, quiet_until: s.quietUntil.get(params.threadId) ?? null });
      if (c.messages.some((m) => Date.parse(m.at) > Date.parse(seen))) return { status: 409, json: { error: 'refused', code: 'stale_view' } };
      const list = s.staff.get(params.threadId) ?? [];
      const id = `5a000000-0000-4000-8000-${String(800000000000 + s.replies.length)}`;
      list.push({ id, at: iso(0), from: 'staff', kind: 'text', text: `${text.trim()}\n\n- Priya, Interview Kickstart hiring team`, status: 'sent', by: 'Priya', failure_code: null });
      s.staff.set(params.threadId, list);
      s.sentKeys.set(key, id);
      s.quietUntil.set(params.threadId, iso(-1440));
      s.needsTeam.delete(params.threadId);
      return ok({ status: 'ok', message_id: id, duplicate: false, quiet_until: iso(-1440) });
    }],
    ['POST', '/api/whatsapp/conversations/:threadId/handback', ({ params }, db) => {
      const s = stateOf(db);
      const changed = s.quietUntil.delete(params.threadId);
      return ok({ status: 'ok', changed });
    }],
    ['GET', '/api/whatsapp/staff-reply/settings', (_r, db) => {
      const s = stateOf(db);
      return ok({ on: s.staffReplyOn, version: s.overview.switches.version, can_send: true });
    }],
    ['POST', '/api/whatsapp/staff-reply/switch', ({ body }, db) => {
      const s = stateOf(db);
      if (Number(body?.expected_version) !== s.overview.switches.version) {
        return { status: 409, json: { error: 'version_conflict', version: s.overview.switches.version } };
      }
      s.staffReplyOn = body?.on === true;
      if (!s.staffReplyOn) s.quietUntil.clear();
      s.overview.switches.version += 1;
      if (s.overview.tap) s.overview.tap.version = s.overview.switches.version;
      if (s.overview.book) s.overview.book.version = s.overview.switches.version;
      if (s.overview.natural) s.overview.natural.version = s.overview.switches.version;
      return ok({ status: 'ok', version: s.overview.switches.version });
    }],
    ['GET', '/api/whatsapp/conversations', ({ query }, db) => {
      const s = stateOf(db);
      let items = chats(s);
      const bot = query.get('bot');
      if (bot) items = items.filter((i) => i.bot === bot);
      if (query.get('needs_team') === 'true') items = items.filter((i) => i.needs_team);
      const q = query.get('q')?.toLowerCase();
      if (q) items = items.filter((i) => (i.name ?? '').toLowerCase().includes(q));
      return ok({ items, next_cursor: null });
    }],
    ['GET', '/api/whatsapp/conversations/:threadId', ({ params }, db) => {
      const c = conversation(stateOf(db), params.threadId);
      return c ? ok(c) : { status: 404, json: { error: 'not_found' } };
    }],
    ['POST', '/api/whatsapp/conversations/:threadId/done', ({ params }, db) => {
      stateOf(db).needsTeam.delete(params.threadId);
      return ok({ status: 'ok' });
    }],
    ['GET', '/api/whatsapp/questions', (_r, db) => ok({ items: stateOf(db).questions, next_cursor: null })],
    ['POST', '/api/whatsapp/questions/:id/dismiss', ({ params }, db) => {
      const s = stateOf(db);
      s.questions = s.questions.filter((q) => q.id !== params.id);
      return ok({ status: 'ok' });
    }],
    ['GET', '/api/whatsapp/answers', ({ query }, db) => {
      const archived = query.get('archived') === 'true';
      return ok({ items: stateOf(db).answers.filter((a) => (a.status === 'archived') === archived), max_active: 200 });
    }],
    ['POST', '/api/whatsapp/answers', ({ body }, db) => {
      const s = stateOf(db);
      const id = `5a000000-0000-4000-8000-${String(700000000000 + s.answers.length)}`;
      s.answers.unshift({
        id,
        bot: (body?.bot as WhatsappAnswer['bot']) ?? 'lexy',
        job_mapping_id: (body?.job_mapping_id as string | null) ?? null,
        job_title: null,
        question: String(body?.question ?? ''),
        answer: String(body?.answer ?? ''),
        status: 'active',
        version: 1,
        updated_at: new Date(FROZEN_NOW_MS).toISOString(),
      });
      if (typeof body?.question_id === 'string') s.questions = s.questions.filter((q) => q.id !== body.question_id);
      return ok({ status: 'ok', id, version: 1 });
    }],
    ['PUT', '/api/whatsapp/answers/:id', ({ params, body }, db) => {
      const a = stateOf(db).answers.find((x) => x.id === params.id);
      if (!a) return { status: 404, json: { error: 'not_found' } };
      if (Number(body?.expected_version) !== a.version) return { status: 409, json: { error: 'version_conflict', version: a.version } };
      Object.assign(a, { question: String(body?.question ?? a.question), answer: String(body?.answer ?? a.answer), version: a.version + 1 });
      return ok({ status: 'ok', id: a.id, version: a.version });
    }],
    ['POST', '/api/whatsapp/answers/:id/archive', ({ params }, db) => {
      const a = stateOf(db).answers.find((x) => x.id === params.id);
      if (!a) return { status: 404, json: { error: 'not_found' } };
      a.status = 'archived';
      a.version += 1;
      return ok({ status: 'ok', id: a.id, version: a.version });
    }],
    ['GET', '/api/whatsapp/lexy/eligible', () => ok({ items: ELIGIBLE, next_cursor: null })],
    ['POST', '/api/whatsapp/lexy/invites', ({ body }) => {
      const ids = Array.isArray(body?.application_link_ids) ? (body.application_link_ids as string[]) : [];
      return ok({
        results: ids.map((id, i) =>
          i === 1
            ? { application_link_id: id, outcome: 'refused', code: 'no_mobile', invite_id: null }
            : { application_link_id: id, outcome: 'queued', code: null, invite_id: `5a000000-0000-4000-8000-00000000090${i}` },
        ),
      });
    }],
    ['POST', '/api/whatsapp/lexy/invites/:id/again', () => ok({ status: 'ok' })],
    ['POST', '/api/whatsapp/lexy/test-numbers', ({ body }, db) => {
      const s = stateOf(db);
      if (Number(body?.expected_version) !== s.overview.switches.version) return { status: 409, json: { error: 'version_conflict' } };
      s.overview.switches.lexy.test_numbers_count += 1;
      s.overview.switches.version += 1;
      return ok({ status: 'ok', count: s.overview.switches.lexy.test_numbers_count, version: s.overview.switches.version });
    }],
    ['POST', '/api/whatsapp/lexy/test-numbers/clear', (_r, db) => {
      const s = stateOf(db);
      s.overview.switches.lexy.test_numbers_count = 0;
      s.overview.switches.version += 1;
      return ok({ status: 'ok', count: 0, version: s.overview.switches.version });
    }],
  ];
}
