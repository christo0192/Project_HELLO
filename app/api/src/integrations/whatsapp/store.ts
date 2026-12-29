/**
 * whatsapp/store.ts: the database calls of the WhatsApp sender, webhook and panel (M050, migration 0216).
 * Every call is one service-role RPC; every decision is in SQL. A failed call answers
 * `{ status: 'db_error' }` (the error text is never passed on: it could hold a value), or
 * `{ status: 'not_deployed' }` when the function does not exist yet (the API is newer than the
 * migration, F9).
 *
 * M052 (migration 0222): `LexyStore` is Lexy's sender, chat and reconcile calls; `WhatsappStaffStore`
 * the staff page's reads and writes. Signatures follow C:/tmp/m051-whatsapp-both/if-data.md.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { TimeWish } from './natural-time.js';
import type { Undo } from './natural-undo.js';
import { naturalVoiceOf, type NaturalVoice } from './texts-natural.js';

export type Json = Record<string, unknown>;

export interface ClaimedMessage {
  message_id: string;
  thread_id: string;
  purpose: 'warm_notice' | 'cold_question' | 'reply' | 'lexy_invite' | 'lexy_reminder';
  lane: 'warm' | 'cold' | 'lexy';
  reply_code: string | null;
  phone_e164: string | null;
  name: string | null;
  job_title: string | null;
  text: string | null;
  /** Lexy first messages only (0222 claim hunk). */
  invite_id?: string | null;
  ashby_application_id?: string | null;
}

export interface ChatHistoryItem {
  /** M054 (0231): 'team' is a TA's reply from HIKU. */
  from: 'christy' | 'candidate' | 'team';
  kind: string;
  text?: string | null;
  code?: string | null;
  /** 0235 (problem 5): a first message's 0230 variant; 'tap' = sent with the Call me now template. */
  variant?: string | null;
  /** M066 (0260): which words the code was sent with. Absent = the words of its day. */
  voice?: string | null;
}

export interface ClaimedChat {
  thread_id: string;
  lane: 'warm' | 'cold';
  state: string;
  claimed_at: string;
  job_title: string | null;
  job_description: string | null;
  deferrals_left: number;
  chat: ChatHistoryItem[];
  /**
   * 0235 (simulation 2026-12-22, problem 1): the day's chat limit was reached on this thread just now. The
   * worker sends the one limit line instead of a model turn. Absent before 0235.
   */
  limit?: boolean;
  /** M066 (0260): the turn was claimed through `whatsapp_natural_claim` with the switch on. */
  natural?: boolean;
  /** M066 release C (0261): Hinglish fixed texts are switched on for candidates (T14 and T15 only; codes carry `voice`). */
  hinglish?: boolean;
  /** M066: the application's newest screening call: live, done (it took place), ended (closed otherwise), none. */
  call?: string | null;
  /** 0268: their calls are over (`call` is then 'ended'), and they can have one now or at a time they choose. */
  ask?: boolean;
  /** M066: the hash of the candidate's newest message, for the ticks. */
  mid_sha?: string | null;
  /** M066 (N44): "Shall I call you on <day> at <time>?" is still open on this thread. */
  time_open?: boolean | null;
  /** M066 release B (0261): everyday times are on; absent = off. */
  times?: boolean;
  /** Release B (N16): no call before this IST slot, because they asked so. */
  not_before?: string | null;
  /** N80 (0261): our team set the time of the live call, so it cannot be changed in the chat. */
  team_call?: boolean;
  /** 0271: the titles of this person's other applications that are not closed. */
  other_jobs?: string[] | null;
}

export interface InboundItem {
  mid_sha: string;
  from_sha: string;
  context_sha?: string;
  thread_hint?: string;
  kind: 'button' | 'text' | 'media' | 'reaction' | 'other';
  choice?: string;
  class?: string;
  /** M052 F8: a whole-message yes that asks for a call ("call me"). Lexy's routing sends it to the chat. */
  call_ask?: boolean;
  /**
   * M053: "Call me now". A `wa1:now:` button arrives as `choice: 'yes', tap: true`; a typed now phrase keeps
   * its class and adds `tap: true`. The 0230 map hunk acts on it only while the tap switch is on.
   */
  tap?: true;
  text?: string;
  label?: string;
  at: string;
  /**
   * M063 (set ONLY while WHATSAPP_BOOK_ENABLED is on): a typed whole-message time the strict reader read
   * (book-time.ts). The 0246 map acts on it only while the database switch is on too.
   */
  book?: { kind: 'at'; slot: string } | { kind: 'refused'; why: 'past' | 'too_soon' | 'too_far' | 'out_of_hours' };
  /** M063: the slot (12 digits, IST) of a `pk` / `at` booking button. `choice` is then 'pick' or 'at'. */
  book_slot?: string;
  /** M063 (armed only): the dialler holds phone_parsing links (whatsappPlanScope().excludePhoneParsing). */
  book_xpp?: true;
  /** M066 (set ONLY while WHATSAPP_NATURAL_ENABLED is on). 0260 reads it only while its switch is on too. */
  nat?: InboundNatural;
}

/** M066: what the API read in one message (inbound.ts, natural-read.ts). It never says what to do. */
export interface InboundNatural {
  v: 1;
  ans?: 'yes' | 'ok' | 'want' | 'no' | 'not_int' | 'thumb';
  /** `ans: 'yes'` in the plain English words only (N6). */
  plain?: true;
  /** `ans: 'yes'` that speaks of a call: never a yes to "stop all calls?" (N56). */
  call?: true;
  /** Only a filler ("hmm", "..."): no answer to anything (N59). */
  filler?: true;
  /** A message we cannot read: a voice note, a file, anything else. */
  mtype?: 'voice' | 'file' | 'other';
  /** "1", "2", "3" typed, or a tap on that application. */
  role?: 'a' | 'b' | 'c';
  pick?: true;
  /** A reaction: the hash of the message it is on. */
  on_sha?: string;
  /** Release B (0261, natural-time.ts): what an everyday wish about when to call says. Acted on only while that part is on. */
  when?: Exclude<TimeWish, { k: 'none' }>;
  /** Release B: the whole message only puts the decision off ("will let you know"). */
  soft?: true;
  /** 0271 (natural-undo.ts): the call or the application they take back; the database decides what that changes. */
  undo?: Undo;
  /** 0272 (natural-undo.ts): a withdrawal beside "never call me again": what they withdraw. The database does both. */
  leave?: Undo;
  /** 0271: the words with which a question names a job ("the sales role"); the database looks for its title. */
  about?: string;
}

/** M063 `whatsapp_book_status`: booking can be offered on this thread; a WhatsApp booking is live (and its slot). */
export interface BookStatus {
  offerable: boolean;
  booked: boolean;
  slot: string | null;
}

export interface StatusItem {
  id_sha: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  code?: string;
  kind?: string;
}

/** What the dialler would dial, read per tick (F8, F12). */
export interface PlanScope {
  /** The API's due read holds phone-parsing rows (Ashby phone parsing switched off). */
  excludePhoneParsing: boolean;
  /** Under the allowlist dial scope: the sha256 digests the dialler may call; null = pipeline scope. */
  dialAllowlist: readonly string[] | null;
}

export interface WhatsappStore {
  heartbeat(now: string): Promise<Json>;
  plan(now: string, dailyCap: number, inFlightMax: number, limit: number, scope: PlanScope): Promise<Json>;
  claim(now: string, limit: number): Promise<{ status: string; items: ClaimedMessage[] }>;
  settle(id: string, outcome: 'sent' | 'failed' | 'unknown', providerSha: string | null, failureCode: string | null, failureKind: string | null, now: string): Promise<Json>;
  applyStatuses(items: StatusItem[], now: string): Promise<Json>;
  recordInbound(items: InboundItem[], chatEnabled: boolean, now: string): Promise<Json>;
  chatClaim(now: string, limit: number, dailyTurns: number): Promise<{ status: string; items: ClaimedChat[] }>;
  chatSettle(threadId: string, claimedAt: string, kind: string, text: string | null, action: string | null, now: string): Promise<Json>;
  reconcile(now: string, limit: number): Promise<Json>;
  overview(now: string): Promise<Json>;
  setSwitch(sw: string, on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  candidateView(candidateId: string): Promise<Json | null>;
  /**
   * M052: the approved answers (0222 `whatsapp_answers_list`, active rows only) for Christy's chat.
   * Optional so older doubles still fit; `not_deployed` before 0222 is applied.
   */
  answersList?(): Promise<Json>;

  // ── M053 "Call me now" (0230). Every method is OPTIONAL (challenge M6): a caller guards with `?.`, and a
  // missing method means today's path. Shapes: C:/tmp/m053-tap-to-call/design.md 2.3 (as amended).

  /** `whatsapp_tap_choose`: for a claimed warm notice, `'tap'` = send the tap template. `'error'` on a failed call. */
  tapChoose?(messageId: string, templateReady: boolean, now: string): Promise<TapChoice>;
  /** `whatsapp_tap_followups`: the missed / lapsed follow-ups, `{ status, missed, lapsed, reached }`. */
  tapFollowups?(now: string, limit: number): Promise<TapFollowupsAnswer>;
  /** `whatsapp_chat_settle_tap`: as `chatSettle`; used only for the chat's Call me now offer (rulings R-1). */
  chatSettleTap?(threadId: string, claimedAt: string, kind: string, text: string | null, action: string | null, now: string): Promise<Json>;
  /** `whatsapp_tap_offerable`: a call can be offered on this thread now. False on any error. */
  tapOfferable?(threadId: string, now: string): Promise<boolean>;
  /** `whatsapp_warm_hold`: no call of ours can go out now (hours closed, halted, a one-person test, the day's dials used). */
  callsHeld?(now: string): Promise<boolean>;
  /** `whatsapp_tap_overview`: `{ tap_on, tap_wait_minutes, version, today: {...} }` (staff, next PR). */
  tapOverview?(now: string): Promise<Json>;
  /** `set_whatsapp_tap_switch` (staff, next PR). `waitMinutes` null keeps the stored wait. */
  setTapSwitch?(on: boolean, waitMinutes: number | null, expectedVersion: number, actorId: string, now: string): Promise<Json>;

  // ── M063 "book a call time" (0246). OPTIONAL as the tap methods: a missing method = today's path.

  /** `whatsapp_book_status`; null on any error, `not_deployed`, or a status other than ok. */
  bookStatus?(threadId: string, now: string): Promise<BookStatus | null>;
  /** `whatsapp_chat_settle_book`: settles a chat turn whose model answer was `schedule` (code read the time). */
  chatSettleBook?(threadId: string, claimedAt: string, kind: 'at' | 'refused' | 'none', arg: string | null, excludePhoneParsing: boolean, now: string): Promise<Json>;

  // ── M066 "Natural chat" (0260). OPTIONAL: used only while WHATSAPP_NATURAL_ENABLED (natural-turns.ts).

  /** `whatsapp_natural_claim`: exactly `chatClaim` while the database switch is off. */
  naturalClaim?(now: string, limit: number, dailyTurns: number): Promise<{ status: string; items: ClaimedChat[] }>;
  /** `whatsapp_natural_settle`: one end of a turn; `args` are the inner settle's own arguments. */
  naturalSettle?(threadId: string, claimedAt: string, fn: NaturalSettleFn, args: Json, now: string): Promise<Json>;
  /** `whatsapp_natural_role_hold` (0272): nobody understood what they said beside "which one is this about?": the calls wait. */
  naturalRoleHold?(threadId: string, claimedAt: string, now: string): Promise<Json>;
  /** `whatsapp_natural_expire` (the reconcile tick): how many unanswered "not interested?" questions it settled; 0
   *  while the database switch is off. `not_deployed` before 0260 is applied. */
  naturalExpire?(now: string): Promise<{ status: string; settled: number }>;
  /** `whatsapp_natural_voices`: {message id: voice}; {} before 0260. Throws on a failed read (N80). */
  naturalVoices?(ids: readonly string[]): Promise<Record<string, NaturalVoice>>;
  /**
   * N70 `whatsapp_natural_settle_led`: a turn that ends in a fixed text, with `lead` (the approved AI line) in front of
   * that text, in one message. `args` as for `whatsapp_natural_settle`. `not_deployed` before it is applied.
   */
  settleLed?(threadId: string, claimedAt: string, fn: 'chat' | 'book' | 'again', args: Json, lead: string, now: string): Promise<Json>;
  /** End a turn with nothing sent (set by natural-turns.ts only). */
  chatFinish?(threadId: string, claimedAt: string, now: string): Promise<Json>;
  /** N44: end a turn with the open question again, or what is true about the call (set by natural-turns.ts only). */
  /** `team` (N54): the turn asked for a person or could not be answered; the team sees it though the time goes again. */
  /** `when` (release B): what an everyday sentence about the time says; the database answers it with free times. */
  chatSettleAgain?(threadId: string, claimedAt: string, xpp: boolean, now: string, team?: boolean, when?: InboundNatural['when'] | { k: 'undo'; undo: Undo }): Promise<Json>;
}

export type NaturalSettleFn = 'chat' | 'tap' | 'book' | 'lexy' | 'again' | 'finish';

/** M066: `whatsapp_natural_voices`'s answer; anything unreadable is left out. */
export function voicesOf(j: unknown): Record<string, NaturalVoice> {
  const out: Record<string, NaturalVoice> = {};
  if (j === null || typeof j !== 'object' || Array.isArray(j)) return out;
  for (const [id, v] of Object.entries(j as Record<string, unknown>)) {
    const voice = naturalVoiceOf(v);
    if (voice !== null && /^[0-9a-f-]{36}$/.test(id)) out[id] = voice;
  }
  return out;
}

/** M063: `whatsapp_book_status`'s jsonb as a BookStatus; null unless status ok and the shape is right. */
export function bookStatusOf(j: Json): BookStatus | null {
  if (j.status !== 'ok' || typeof j.offerable !== 'boolean' || typeof j.booked !== 'boolean') return null;
  const slot = typeof j.slot === 'string' && /^\d{12}$/.test(j.slot) ? j.slot : null;
  return { offerable: j.offerable, booked: j.booked, slot };
}

/** `whatsapp_tap_choose`'s answer, or `'error'` when the call failed or answered something else. */
export type TapChoice = 'tap' | 'plain' | 'not_found' | 'error';

/** `whatsapp_tap_followups`'s answer. `status` is `ok`, or `db_error` / `not_deployed` / `bad_answer`. */
export interface TapFollowupsAnswer {
  status: string;
  missed?: number;
  lapsed?: number;
  reached?: number;
}

/** PostgREST / Postgres: the function is not in the schema cache, or does not exist. */
export function isMissingFunction(error: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (error === null || error === undefined) return false;
  if (error.code === 'PGRST202' || error.code === '42883') return true;
  const m = typeof error.message === 'string' ? error.message : '';
  return /Could not find the function|function .* does not exist/i.test(m);
}

function asJson(v: unknown): Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : { status: 'bad_answer' };
}

export function createSupabaseWhatsappStore(client: SupabaseClient): WhatsappStore {
  async function call(fn: string, args: Record<string, unknown>): Promise<Json> {
    try {
      const { data, error } = await client.rpc(fn, args);
      if (error) return { status: isMissingFunction(error) ? 'not_deployed' : 'db_error' };
      return asJson(data);
    } catch {
      return { status: 'db_error' };
    }
  }
  /** M053: a scalar answer (text or boolean); undefined when the call failed. Never throws. */
  async function scalar(fn: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      const { data, error } = await client.rpc(fn, args);
      return error ? undefined : data;
    } catch {
      return undefined;
    }
  }
  const count = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  };
  const items = <T>(j: Json): T[] => (Array.isArray(j.items) ? (j.items as T[]) : []);
  return {
    heartbeat: (now) => call('whatsapp_heartbeat', { p_now: now }),
    plan: (now, dailyCap, inFlightMax, limit, scope) =>
      call('whatsapp_plan', {
        p_now: now,
        p_daily_cap: dailyCap,
        p_in_flight_max: inFlightMax,
        p_limit: limit,
        p_exclude_phone_parsing: scope.excludePhoneParsing,
        p_dial_allowlist: scope.dialAllowlist === null ? null : [...scope.dialAllowlist],
      }),
    async claim(now, limit) {
      const j = await call('whatsapp_claim', { p_now: now, p_limit: limit });
      return { status: String(j.status), items: items<ClaimedMessage>(j) };
    },
    settle: (id, outcome, providerSha, failureCode, failureKind, now) =>
      call('whatsapp_settle', {
        p_message_id: id,
        p_outcome: outcome,
        p_provider_sha256: providerSha,
        p_failure_code: failureCode,
        p_failure_kind: failureKind,
        p_now: now,
      }),
    applyStatuses: (list, now) => call('whatsapp_apply_statuses', { p_items: list, p_now: now }),
    recordInbound: (list, chatEnabled, now) =>
      call('whatsapp_record_inbound', { p_items: list, p_chat_enabled: chatEnabled, p_now: now }),
    answersList: () => call('whatsapp_answers_list', { p_include_archived: false }),
    async chatClaim(now, limit, dailyTurns) {
      const j = await call('whatsapp_chat_claim', { p_now: now, p_limit: limit, p_daily_turns: dailyTurns });
      return { status: String(j.status), items: items<ClaimedChat>(j) };
    },
    chatSettle: (threadId, claimedAt, kind, text, action, now) =>
      call('whatsapp_chat_settle', {
        p_thread_id: threadId,
        p_claimed_at: claimedAt,
        p_kind: kind,
        p_text: text,
        p_action: action,
        p_now: now,
      }),
    reconcile: (now, limit) => call('whatsapp_reconcile', { p_now: now, p_limit: limit }),
    overview: (now) => call('whatsapp_overview', { p_now: now }),
    setSwitch: (sw, on, expectedVersion, actorId, now) =>
      call('set_whatsapp_switch', {
        p_switch: sw,
        p_on: on,
        p_expected_version: expectedVersion,
        p_actor_id: actorId,
        p_now: now,
      }),
    async candidateView(candidateId) {
      const j = await call('whatsapp_candidate_view', { p_candidate_id: candidateId });
      // Not deployed yet (F9): nothing to show, not an error.
      if (j.status === 'not_deployed') return { first_name: null, threads: [] };
      return j.status === 'db_error' || j.status === 'bad_answer' ? null : j;
    },
    // ── M053 "Call me now" (0230) ──
    async tapChoose(messageId, templateReady, now) {
      const v = await scalar('whatsapp_tap_choose', { p_message_id: messageId, p_template_ready: templateReady, p_now: now });
      return v === 'tap' || v === 'plain' || v === 'not_found' ? v : 'error';
    },
    async tapFollowups(now, limit) {
      const j = await call('whatsapp_tap_followups', { p_now: now, p_limit: limit });
      const out: TapFollowupsAnswer = { status: typeof j.status === 'string' ? j.status : 'bad_answer' };
      const missed = count(j.missed);
      const lapsed = count(j.lapsed);
      const reached = count(j.reached);
      if (missed !== undefined) out.missed = missed;
      if (lapsed !== undefined) out.lapsed = lapsed;
      if (reached !== undefined) out.reached = reached;
      return out;
    },
    chatSettleTap: (threadId, claimedAt, kind, text, action, now) =>
      call('whatsapp_chat_settle_tap', {
        p_thread_id: threadId,
        p_claimed_at: claimedAt,
        p_kind: kind,
        p_text: text,
        p_action: action,
        p_now: now,
      }),
    async tapOfferable(threadId, now) {
      return (await scalar('whatsapp_tap_offerable', { p_thread_id: threadId, p_now: now })) === true;
    },
    async callsHeld(now) {
      return (await scalar('whatsapp_warm_hold', { p_now: now })) === true;
    },
    tapOverview: (now) => call('whatsapp_tap_overview', { p_now: now }),
    setTapSwitch: (on, waitMinutes, expectedVersion, actorId, now) =>
      call('set_whatsapp_tap_switch', {
        p_on: on,
        p_wait_minutes: waitMinutes,
        p_expected_version: expectedVersion,
        p_actor: actorId,
        p_now: now,
      }),
    // ── M063 "book a call time" (0246); `not_deployed` before 0246 is applied ──
    async bookStatus(threadId, now) {
      return bookStatusOf(await call('whatsapp_book_status', { p_thread_id: threadId, p_now: now }));
    },
    chatSettleBook: (threadId, claimedAt, kind, arg, excludePhoneParsing, now) =>
      call('whatsapp_chat_settle_book', {
        p_thread_id: threadId,
        p_claimed_at: claimedAt,
        p_kind: kind,
        p_arg: arg,
        p_exclude_phone_parsing: excludePhoneParsing,
        p_now: now,
      }),
    // ── M066 "Natural chat" (0260); `not_deployed` before 0260 is applied ──
    async naturalClaim(now, limit, dailyTurns) {
      const j = await call('whatsapp_natural_claim', { p_now: now, p_limit: limit, p_daily_turns: dailyTurns });
      return { status: String(j.status), items: items<ClaimedChat>(j) };
    },
    naturalSettle: (threadId, claimedAt, fn, args, now) =>
      call('whatsapp_natural_settle', { p_thread_id: threadId, p_claimed_at: claimedAt, p_fn: fn, p_args: args, p_now: now }),
    naturalRoleHold: (threadId, claimedAt, now) => call('whatsapp_natural_role_hold', { p_thread_id: threadId, p_claimed_at: claimedAt, p_now: now }),
    settleLed: (threadId, claimedAt, fn, args, lead, now) =>
      call('whatsapp_natural_settle_led', { p_thread_id: threadId, p_claimed_at: claimedAt, p_fn: fn, p_args: args, p_lead: lead, p_now: now }),
    async naturalExpire(now) {
      try {
        const { data, error } = await client.rpc('whatsapp_natural_expire', { p_now: now });
        if (error) return { status: isMissingFunction(error) ? 'not_deployed' : 'db_error', settled: 0 };
        const n = count(data);
        return n === undefined ? { status: 'bad_answer', settled: 0 } : { status: 'ok', settled: n };
      } catch {
        return { status: 'db_error', settled: 0 };
      }
    },
    async naturalVoices(ids) {
      if (ids.length === 0) return {};
      const { data, error } = await client.rpc('whatsapp_natural_voices', { p_ids: [...ids] });
      if (error && !isMissingFunction(error)) throw new Error('voices_unread');
      return error ? {} : voicesOf(data);
    },
  };
}

// ── M052 Lexy (0222) ────────────────────────────────────────────────────────────────────────────────

export interface LexyChatHistoryItem {
  /** M054 (0231): 'team' is a TA's reply from HIKU. */
  from: 'lexy' | 'candidate' | 'team';
  kind: string;
  text?: string | null;
  code?: string | null;
  /** M066 (0260): which words the code was sent with. Absent = the words of its day. */
  voice?: string | null;
}

export interface ClaimedLexyChat {
  thread_id: string;
  invite_id: string;
  claimed_at: string;
  job_title: string | null;
  job_description: string | null;
  invite_status: 'not_booked' | 'booked' | 'interviewed';
  approved_answers: { question: string; answer: string }[];
  chat: LexyChatHistoryItem[];
  /** M066 (0260), as on ClaimedChat. */
  natural?: boolean;
  /** M066 release C (0261): Hinglish fixed texts are switched on for candidates (T14 and T15 only; codes carry `voice`). */
  hinglish?: boolean;
  mid_sha?: string | null;
}

export interface LexyStore {
  /** N117: end a turn without a message (set by natural-turns.ts only). */
  chatFinish?(threadId: string, claimedAt: string, now: string): Promise<Json>;
  /** Lexy first messages of today's IST day in live statuses; null when it cannot be read. */
  firstToday(now: string): Promise<number | null>;
  plan(now: string, totalCap: number, christyReserve: number, lexyCap: number, limit: number, publicBookingOn: boolean, remindersOn: boolean): Promise<Json>;
  preflightRefuse(messageId: string, code: string, now: string): Promise<Json>;
  chatClaim(now: string, limit: number, dailyTurns: number): Promise<{ status: string; items: ClaimedLexyChat[] }>;
  /**
   * 0222 if-data v7: `fixed` (kind unknown) false = only the checked words, no fixed line; `fixedCode` which
   * fixed line (lexy_unknown, lexy_unknown_2, lexy_unknown_3). if-data v8: `newLink` (kind send_link) true
   * when the candidate says the link does not open: a new link goes even within 10 minutes. Left out: defaults.
   */
  chatSettle(threadId: string, claimedAt: string, kind: string, text: string | null, action: string | null, topic: string | null, now: string, fixed?: boolean, fixedCode?: string, newLink?: boolean): Promise<Json>;
  reconcile(now: string, limit: number): Promise<Json>;
  /** Lists the newest candidate words of a thread for staff (Christy's handoff; Lexy's is in SQL). */
  openQuestionAdd(threadId: string, topic: string, now: string): Promise<boolean>;
  /** M066 (0260), as on WhatsappStore. */
  naturalClaim?(now: string, limit: number, dailyTurns: number): Promise<{ status: string; items: ClaimedLexyChat[] }>;
  naturalSettle?(threadId: string, claimedAt: string, fn: NaturalSettleFn, args: Json, now: string): Promise<Json>;
  /** N70, as on WhatsappStore. */
  settleLed?(threadId: string, claimedAt: string, fn: 'lexy', args: Json, lead: string, now: string): Promise<Json>;
}

export function createSupabaseLexyStore(client: SupabaseClient): LexyStore {
  async function raw(fn: string, args: Record<string, unknown>): Promise<{ ok: true; data: unknown } | { ok: false; status: string }> {
    try {
      const { data, error } = await client.rpc(fn, args);
      if (error) return { ok: false, status: isMissingFunction(error) ? 'not_deployed' : 'db_error' };
      return { ok: true, data };
    } catch {
      return { ok: false, status: 'db_error' };
    }
  }
  async function call(fn: string, args: Record<string, unknown>): Promise<Json> {
    const r = await raw(fn, args);
    return r.ok ? asJson(r.data) : { status: r.status };
  }
  const items = <T>(j: Json): T[] => (Array.isArray(j.items) ? (j.items as T[]) : []);
  return {
    async firstToday(now) {
      const r = await raw('whatsapp_lexy_first_today', { p_now: now });
      if (!r.ok) return null;
      const n = typeof r.data === 'number' ? r.data : typeof r.data === 'string' ? Number(r.data) : NaN;
      return Number.isInteger(n) && n >= 0 ? n : null;
    },
    plan: (now, totalCap, christyReserve, lexyCap, limit, publicBookingOn, remindersOn) =>
      call('whatsapp_lexy_plan', {
        p_now: now,
        p_total_cap: totalCap,
        p_christy_reserve: christyReserve,
        p_lexy_cap: lexyCap,
        p_limit: limit,
        p_public_booking_on: publicBookingOn,
        p_reminders_on: remindersOn,
      }),
    preflightRefuse: (messageId, code, now) =>
      call('whatsapp_lexy_preflight_refuse', { p_message_id: messageId, p_code: code, p_now: now }),
    async chatClaim(now, limit, dailyTurns) {
      const j = await call('whatsapp_lexy_chat_claim', { p_now: now, p_limit: limit, p_daily_turns: dailyTurns });
      return { status: String(j.status), items: items<ClaimedLexyChat>(j) };
    },
    chatSettle: (threadId, claimedAt, kind, text, action, topic, now, fixed, fixedCode, newLink) =>
      call('whatsapp_lexy_chat_settle', {
        p_thread_id: threadId,
        p_claimed_at: claimedAt,
        p_kind: kind,
        p_text: text,
        ...(fixed === undefined ? {} : { p_fixed: fixed }),
        ...(fixedCode === undefined ? {} : { p_fixed_code: fixedCode }),
        ...(newLink === true ? { p_new_link: true } : {}),
        p_action: action,
        p_topic: topic,
        p_now: now,
      }),
    reconcile: (now, limit) => call('whatsapp_lexy_reconcile', { p_now: now, p_limit: limit }),
    async openQuestionAdd(threadId, topic, now) {
      const r = await raw('whatsapp_open_question_add', { p_thread_id: threadId, p_topic: topic, p_now: now });
      return r.ok && typeof r.data === 'string';
    },
    async naturalClaim(now, limit, dailyTurns) {
      const j = await call('whatsapp_natural_lexy_claim', { p_now: now, p_limit: limit, p_daily_turns: dailyTurns });
      return { status: String(j.status), items: items<ClaimedLexyChat>(j) };
    },
    naturalSettle: (threadId, claimedAt, fn, args, now) =>
      call('whatsapp_natural_settle', { p_thread_id: threadId, p_claimed_at: claimedAt, p_fn: fn, p_args: args, p_now: now }),
    settleLed: (threadId, claimedAt, fn, args, lead, now) =>
      call('whatsapp_natural_settle_led', { p_thread_id: threadId, p_claimed_at: claimedAt, p_fn: fn, p_args: args, p_lead: lead, p_now: now }),
  };
}

// ── M052 staff page (0222) ──────────────────────────────────────────────────────────────────────────

export interface WhatsappStaffStore {
  overview(now: string): Promise<Json>;
  setLexySwitch(sw: string, on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  setChristySwitch(sw: string, on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  conversationList(ownerId: string | null, filters: Json, cursor: string | null, limit: number): Promise<Json>;
  conversationView(threadId: string, ownerId: string | null): Promise<Json>;
  conversationDone(threadId: string, actorId: string, now: string): Promise<Json>;
  questionList(ownerId: string | null, cursor: string | null, limit: number): Promise<Json>;
  questionResolve(id: string, op: 'dismiss' | 'answered', answerId: string | null, actorId: string, now: string): Promise<Json>;
  answersList(includeArchived: boolean): Promise<Json>;
  answersWrite(op: 'add' | 'edit' | 'archive', id: string | null, bot: string | null, jobMappingId: string | null, question: string | null, answer: string | null, expectedVersion: number | null, actorId: string, now: string): Promise<Json>;
  lexyRequest(items: Json[], source: 'manual' | 'bulk', actorId: string, publicBookingOn: boolean, now: string): Promise<Json>;
  lexyEligible(jobMappingId: string, ownerId: string | null, cursor: string | null, publicBookingOn: boolean): Promise<Json>;
  lexyInviteAgain(inviteId: string, actorId: string, now: string): Promise<Json>;
  lexyTestNumber(action: 'add' | 'clear', digest: string | null, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  /** whatsapp_candidate_view_v2, falling back to the 0216 view when 0222 is not deployed (F9). */
  candidateView(candidateId: string, publicBookingOn: boolean): Promise<Json | null>;
  /** M053 (0230) `whatsapp_tap_overview`, for the staff overview. Optional so older doubles still fit. */
  tapOverview?(now: string): Promise<Json>;
  /** M053 (0230) `set_whatsapp_tap_switch`. `waitMinutes` null keeps the stored wait. */
  setTapSwitch?(on: boolean, waitMinutes: number | null, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  /** M063 (0246) `whatsapp_book_switch_state`: `{ status, book_on, version }`. Optional so older doubles still fit. */
  bookSwitchState?(): Promise<Json>;
  /** M063 (0246) `set_whatsapp_book_switch`. */
  setBookSwitch?(on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  /** M066 (0260) `whatsapp_natural_switch_state`: `{ status, natural_on, version }`. Optional so older doubles still fit. */
  naturalSwitchState?(): Promise<Json>;
  /** M066 (0260) `set_whatsapp_natural_switch`. */
  setNaturalSwitch?(on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  /** M066 release B (0261) `set_whatsapp_natural_part`: one part of natural chat, by its name. */
  setNaturalPart?(part: 'times', on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  /** M066 release C (0261) `set_whatsapp_natural_hinglish_switch`. */
  setNaturalHinglishSwitch?(on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  /** M066 (0260) `whatsapp_natural_voices`; {} on any error. */
  naturalVoices?(ids: readonly string[]): Promise<Record<string, NaturalVoice>>;
}

export function createSupabaseWhatsappStaffStore(client: SupabaseClient): WhatsappStaffStore {
  async function call(fn: string, args: Record<string, unknown>): Promise<Json> {
    try {
      const { data, error } = await client.rpc(fn, args);
      if (error) return { status: isMissingFunction(error) ? 'not_deployed' : 'db_error' };
      return asJson(data);
    } catch {
      return { status: 'db_error' };
    }
  }
  return {
    overview: (now) => call('whatsapp_overview_v2', { p_now: now }),
    setLexySwitch: (sw, on, expectedVersion, actorId, now) =>
      call('set_whatsapp_lexy_switch', { p_switch: sw, p_on: on, p_expected_version: expectedVersion, p_actor: actorId, p_now: now }),
    setChristySwitch: (sw, on, expectedVersion, actorId, now) =>
      call('set_whatsapp_switch', { p_switch: sw, p_on: on, p_expected_version: expectedVersion, p_actor_id: actorId, p_now: now }),
    conversationList: (ownerId, filters, cursor, limit) =>
      call('whatsapp_conversation_list', { p_owner_id: ownerId, p_filters: filters, p_cursor: cursor, p_limit: limit }),
    conversationView: (threadId, ownerId) => call('whatsapp_conversation_view', { p_thread_id: threadId, p_owner_id: ownerId }),
    conversationDone: (threadId, actorId, now) =>
      call('whatsapp_conversation_done', { p_thread_id: threadId, p_actor: actorId, p_now: now }),
    questionList: (ownerId, cursor, limit) =>
      call('whatsapp_open_question_list', { p_owner_id: ownerId, p_cursor: cursor, p_limit: limit }),
    questionResolve: (id, op, answerId, actorId, now) =>
      call('whatsapp_open_question_resolve', { p_id: id, p_op: op, p_answer_id: answerId, p_actor: actorId, p_now: now }),
    answersList: (includeArchived) => call('whatsapp_answers_list', { p_include_archived: includeArchived }),
    answersWrite: (op, id, bot, jobMappingId, question, answer, expectedVersion, actorId, now) =>
      call('whatsapp_answers_write', {
        p_op: op,
        p_id: id,
        p_bot: bot,
        p_job_mapping_id: jobMappingId,
        p_question: question,
        p_answer: answer,
        p_expected_version: expectedVersion,
        p_actor: actorId,
        p_now: now,
      }),
    lexyRequest: (items, source, actorId, publicBookingOn, now) =>
      call('whatsapp_lexy_request', { p_items: items, p_source: source, p_actor: actorId, p_public_booking_on: publicBookingOn, p_now: now }),
    lexyEligible: (jobMappingId, ownerId, cursor, publicBookingOn) =>
      call('whatsapp_lexy_eligible', { p_job_mapping_id: jobMappingId, p_owner_id: ownerId, p_cursor: cursor, p_public_booking_on: publicBookingOn }),
    lexyInviteAgain: (inviteId, actorId, now) =>
      call('whatsapp_lexy_invite_again', { p_invite_id: inviteId, p_actor: actorId, p_now: now }),
    lexyTestNumber: (action, digest, expectedVersion, actorId, now) =>
      call('whatsapp_lexy_test_number', { p_action: action, p_digest: digest, p_expected_version: expectedVersion, p_actor: actorId, p_now: now }),
    async candidateView(candidateId, publicBookingOn) {
      const j = await call('whatsapp_candidate_view_v2', { p_candidate_id: candidateId, p_public_booking_on: publicBookingOn });
      if (j.status === 'not_deployed') {
        // 0222 not applied yet: the 0216 panel, as before (F9).
        const old = await call('whatsapp_candidate_view', { p_candidate_id: candidateId });
        if (old.status === 'not_deployed') return { first_name: null, threads: [] };
        return old.status === 'db_error' || old.status === 'bad_answer' ? null : old;
      }
      return j.status === 'db_error' || j.status === 'bad_answer' ? null : j;
    },
    tapOverview: (now) => call('whatsapp_tap_overview', { p_now: now }),
    setTapSwitch: (on, waitMinutes, expectedVersion, actorId, now) =>
      call('set_whatsapp_tap_switch', {
        p_on: on, p_wait_minutes: waitMinutes, p_expected_version: expectedVersion, p_actor: actorId, p_now: now,
      }),
    bookSwitchState: () => call('whatsapp_book_switch_state', {}),
    setBookSwitch: (on, expectedVersion, actorId, now) =>
      call('set_whatsapp_book_switch', { p_on: on, p_expected_version: expectedVersion, p_actor: actorId, p_now: now }),
    naturalSwitchState: () => call('whatsapp_natural_switch_state', {}),
    setNaturalSwitch: (on, expectedVersion, actorId, now) =>
      call('set_whatsapp_natural_switch', { p_on: on, p_expected_version: expectedVersion, p_actor: actorId, p_now: now }),
    setNaturalPart: (part, on, expectedVersion, actorId, now) =>
      call('set_whatsapp_natural_part', { p_part: part, p_on: on, p_expected_version: expectedVersion, p_actor: actorId, p_now: now }),
    setNaturalHinglishSwitch: (on, expectedVersion, actorId, now) =>
      call('set_whatsapp_natural_hinglish_switch', { p_on: on, p_expected_version: expectedVersion, p_actor: actorId, p_now: now }),
    async naturalVoices(ids) {
      return ids.length === 0 ? {} : voicesOf(await call('whatsapp_natural_voices', { p_ids: [...ids] }));
    },
  };
}
