/**
 * whatsapp/chat-worker.ts: one pass of the WhatsApp chat (M050, behind WHATSAPP_CHAT_ENABLED).
 *
 * whatsapp_chat_claim hands over threads whose candidate typed something the code lists do not
 * decide, within the per-thread and daily turn limits (W19: one chat job per thread, leased). For
 * each, the model proposes (chat.ts, never throws); the database settles it (whatsapp_chat_settle):
 *   reply    the model's words, already checked by chat.ts's filter, sent as a chat message
 *   confirm  buttons asking the candidate to confirm (yes, no, stop or tomorrow, W9): the model never
 *            changes a state, only a tap does
 *   handoff  the fixed handoff text, and the thread is marked for the team
 *   fallback a real failure: the fixed fallback text (buttons again on an open cold question)
 *
 * The model never sees a name: our first message goes in as templateBodyForModel (W18), fixed replies
 * by their text, and the claim carries no name.
 *
 * M052: Christy also answers from the answers staff approved in HIKU (bot christy or both; the
 * thread's job or all jobs), read once a tick through 0222's `whatsapp_answers_list`. The 0216 claim
 * carries the job title but not the mapping id, so a job's answers are matched by title (the claim and
 * the list compute it the same way). When the read fails or 0222 is missing, she chats exactly as before.
 *
 * M066 "Natural chat" (natural-turns.ts swaps the claim and settle calls while WHATSAPP_NATURAL_ENABLED): an item
 * marked `natural` carries every unanswered message last, the words its codes were sent with, and its call's real
 * state. A settle that answers `superseded` ends the turn at once: nothing else is settled or sent.
 * N44: the words of an action the model was not offered never go alone (`again`), and while "Shall I call you on <day>
 * at <time>?" is open (`time_open`), an answer to a message that asked nothing is that question again with its
 * buttons: nobody is left believing the time is agreed. The database decides and checks what goes (`chatSettleAgain`).
 * Release B (an item marked `times`): when the strict reader finds no time in a `schedule` turn, an everyday one
 * ("after 6", "kal subah") goes to the database the same way; it answers with free times. `not_before` tells the model
 * the one true line about a hold they asked for.
 * T1, T2 (natural-when.ts), same items: a turn that names or changes the time of the call, or asks when it can be, gets
 * the question for that time or the list whatever the model answered. Her words about something else they asked go in
 * front of it. STOP, "not interested", a press and any other open question of ours come first, as before.
 *
 * M066 release C (N48), a natural turn: an answer equal to her last one goes again after "As I mentioned:" (staff still
 * get the question, unless a note or a page really answers it), and the no-detail lines are T14 and T15.
 *
 * M053 "Call me now" (rulings R-1), only while `tapEnabled` (WHATSAPP_TAP_ENABLED): per thread the store is
 * asked `tapOfferable` (a missing method or an error = false). With it, the model is told about Call me now
 * and may propose `now`; that result (`offer_now`) settles through `chatSettleTap` with the fixed offer text
 * in the candidate's language, and the database adds the one Call me now button (at most one offer per
 * thread in 30 minutes: inside that gap it answers a plain `chat`). Every other result (reply, handoff,
 * confirm, fallback) settles exactly as before, through `chatSettle`, as plain text. A store without
 * `chatSettleTap` settles the offer text as a plain reply. FX-11: when the call is already on its way the
 * database answers `calling` and queues nothing; then only her own checked words go, or nothing.
 *
 * M063 "book a call time", only while `bookEnabled` (WHATSAPP_BOOK_ENABLED) and the store has `bookStatus`:
 * one `whatsapp_book_status` read per claimed thread (null = book false, booked false). With `offerable` the
 * model may answer `schedule`; that result drops the model's words whole: code runs the strict reader
 * (book-time.ts) over the candidate's trailing messages, newest first, and settles ONCE through
 * `chatSettleBook` (kind at / refused / none). Without `chatSettleBook` the turn settles as a handoff.
 */
import { asksBesides, asksWhatSheIs, asksWhoCalls, isAiQuestion, ledText, saysAiPlainly } from './ai-answer.js';
import { afterAction, answeredByCall, asksSameTime, lastBotCode, needsEnding, saysCanNotCall } from './one-answer.js';
import { readCallTime } from './book-time.js';
import { candidateAsked, mayPromiseCall, proposeChatReply, repeatsKnowledgeAnswer, repeatsPageAnswer, sentencesOf, type ApprovedAnswer, type ChatDeps, type ChatMessage, type ChatProposal, type ChatResult } from './chat.js';
import { classifyInbound, mayAskForNoCalls, mentionsCallNow } from './classify.js';
import { callCanBeOffered, naturalNoDetail, repeatedAnswer, saysNaturalNoDetail, unansweredOf } from './natural-manners.js';
import { callOtherDay, readTimeWish } from './natural-time.js';
import { mayTakeBack, nothingAboutTimes, refusedTimes, wantsCall } from './natural-undo.js';
import { asksOtherTime, callTimeAnswer, callTimeAsked, takenBack, wordsBeside, type CallTimeAsked } from './natural-when.js';
import { modelTemplateText, renderReply } from './render.js';
import {
  REPLY_AI_DISCLOSURE,
  REPLY_ALREADY_NO,
  REPLY_ALREADY_YES,
  saidAgain,
  chatLanguageOf,
  callSoonText,
  chatLimitText,
  nextNoDetailIndex,
  noDetailText,
  saysNoDetail,
  tapJustWordsText,
  tapGapText,
  tapOfferText,
  templateBodyForModelFor,
} from './texts.js';
import type { ClaimedChat, InboundNatural, Json, WhatsappStore } from './store.js';
import { knowledgeUnreadCode, knowledgeUnreadLogDue, type TurnKnowledge } from './knowledge.js';

export const CHAT_HOURS = Object.freeze({ open: '09:00', close: '21:00' });
export const CHAT_CLAIM_LIMIT = 5;
const MEDIA_WORDS = '(sent a voice note, picture or file)';

/** The state changes the model may propose now; `stop` always (chat.ts adds it too). */
export function allowedFor(lane: 'warm' | 'cold', state: string, deferralsLeft: number): ChatProposal[] {
  const out: ChatProposal[] = ['stop'];
  if (lane === 'cold') {
    if (state === 'asked') out.push('yes', 'no');
    else if (state === 'yes' || state === 'deferred' || state === 'late_yes') {
      out.push('no');
      if (deferralsLeft > 0 && state !== 'late_yes') out.push('tomorrow');
    }
    return out;
  }
  if (state === 'notice_sent' || state === 'notice_failed' || state === 'notice_skipped' || state === 'deferred') {
    out.push('no');
    if (deferralsLeft > 0) out.push('tomorrow');
  }
  return out;
}

export function historyForModel(item: ClaimedChat): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const h of Array.isArray(item.chat) ? item.chat : []) {
    if (h === null || typeof h !== 'object') continue;
    if (h.from === 'candidate') {
      if (h.kind === 'media') out.push({ from: 'candidate', text: item.natural === true && typeof h.text === 'string' && h.text.trim() !== '' ? h.text : MEDIA_WORDS });
      else if (typeof h.text === 'string' && h.text.trim() !== '') out.push({ from: 'candidate', text: h.text });
      continue;
    }
    // M054 (F7): a TA's reply from HIKU is the team's, never Christy's own.
    if (h.from === 'team') {
      if (typeof h.text === 'string' && h.text.trim() !== '') out.push({ from: 'team', text: h.text });
      continue;
    }
    if (h.kind === 'template') {
      // Simulation 2026-12-22 (problem 5): a warm notice sent with the Call me now template (0230 variant
      // 'tap', carried by the 0235 claim) is shown to the model as the candidate read it.
      out.push({ from: 'christy', text: item.lane === 'warm' && h.variant === 'tap'
        ? templateBodyForModelFor('warm_tap', item.job_title ?? '')
        : modelTemplateText(item.lane, item.job_title) });
    } else if (h.kind === 'reply') {
      const r = renderReply(typeof h.code === 'string' ? h.code : null, null, null, { voice: h.voice ?? null });
      if (r !== null) out.push({ from: 'christy', text: r.body });
    } else if (typeof h.text === 'string' && h.text.trim() !== '') {
      out.push({ from: 'christy', text: h.text });
    }
  }
  return out;
}

interface AnswerRow {
  bot: string;
  job_mapping_id: string | null;
  job_title: string | null;
  question: string;
  answer: string;
}

/** The active answers of `whatsapp_answers_list`, or null when the read did not answer ok. */
export function readAnswerRows(answer: Json | null | undefined): AnswerRow[] | null {
  if (!answer || answer.status !== 'ok' || !Array.isArray(answer.items)) return null;
  const out: AnswerRow[] = [];
  for (const raw of answer.items) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (r.status !== undefined && r.status !== 'active') continue;
    if (typeof r.question !== 'string' || typeof r.answer !== 'string' || typeof r.bot !== 'string') continue;
    out.push({
      bot: r.bot,
      job_mapping_id: typeof r.job_mapping_id === 'string' ? r.job_mapping_id : null,
      job_title: typeof r.job_title === 'string' ? r.job_title : null,
      question: r.question,
      answer: r.answer,
    });
  }
  return out;
}

/**
 * FX-2: words that only make sense with the Call me now button, or promise a call this minute, never go
 * as plain chat in the offer gap (the gap line goes instead).
 */
const TAP_PROMISE = /\b(tap|press|button|calling|ring|ringing|right now|call you now)\b|call me now|abhi|अभी|दबा/i;
/** 0267: the same while no call can go out: "I can't call you right now" and "within calling hours" are true then. */
const promisesWhileHeld = (words: string): boolean => words.split(/(?<=[.?!।\n])/)
  .some((s) => (saysCanNotCall(s) ? /\b(?:tap|press|button)\b|दबा/i : TAP_PROMISE).test(s.replace(/\bcalling hours?\b/gi, ' ')));

/**
 * Christy's answers for one thread: bot christy or both, for every job or this job (by title), in list
 * order. Undefined when the read failed OR nothing matches (F2, review M3): with zero answers her input,
 * prompt and filter are exactly as before 0222, never the "answers were read" branch.
 */
export function answersForChristy(rows: readonly AnswerRow[] | null, jobTitle: string | null): ApprovedAnswer[] | undefined {
  if (rows === null) return undefined;
  const title = typeof jobTitle === 'string' ? jobTitle.trim() : '';
  const mine = rows
    .filter((r) => (r.bot === 'christy' || r.bot === 'both')
      && (r.job_mapping_id === null || (title !== '' && (r.job_title ?? '').trim() === title)))
    .map((r) => ({ question: r.question, answer: r.answer }));
  return mine.length === 0 ? undefined : mine;
}

export interface ChatTickResult {
  claimed: number;
  outcomes: Record<string, number>;
}

export async function runChatTick(deps: {
  store: WhatsappStore;
  dailyTurns: number;
  chatDeps?: ChatDeps;
  propose?: typeof proposeChatReply;
  /** M053: WHATSAPP_TAP_ENABLED, read per tick by the runtime. Absent or false: no tap read, today's chat. */
  tapEnabled?: boolean;
  /**
   * M057 Bot knowledge: one read per claimed thread (never for a limit item). Absent (the env arm
   * WHATSAPP_KNOWLEDGE_ENABLED is "false"): no read at all. Undefined (off, nothing live) or a failed read:
   * the turn is exactly today's.
   */
  knowledgeFor?: (threadId: string) => Promise<TurnKnowledge | undefined>;
  /** M063: WHATSAPP_BOOK_ENABLED, read per tick by the runtime. Absent or false: no book read, today's chat. */
  bookEnabled?: boolean;
  /** M063: the dialler holds phone_parsing links (whatsappPlanScope().excludePhoneParsing); a throw = false. */
  bookExcludePhoneParsing?: () => boolean;
  /**
   * M066: blue ticks and "typing..." for a turn, called once just before its model call with the hash of the
   * candidate's newest message. Not awaited; must not throw. Only for items marked `natural`.
   */
  showTyping?: (midSha: string | null) => void;
  clock?: () => Date;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
}): Promise<ChatTickResult> {
  const clock = deps.clock ?? (() => new Date());
  const propose = deps.propose ?? proposeChatReply;
  const result: ChatTickResult = { claimed: 0, outcomes: {} };
  const claim = await deps.store.chatClaim(clock().toISOString(), CHAT_CLAIM_LIMIT, deps.dailyTurns);
  if (claim.status !== 'ok') {
    deps.log?.('whatsapp_chat_claim_error', { code: claim.status });
    return result;
  }
  result.claimed = claim.items.length;
  // One read of the approved answers per tick, only when there is something to answer.
  let answerRows: AnswerRow[] | null = null;
  if (claim.items.length > 0 && typeof deps.store.answersList === 'function') {
    try {
      const read = await deps.store.answersList();
      answerRows = readAnswerRows(read);
      if (answerRows === null) deps.log?.('whatsapp_chat_answers_unread', { code: typeof read?.status === 'string' ? read.status : 'bad_answer' });
    } catch {
      answerRows = null;
      deps.log?.('whatsapp_chat_answers_unread', { code: 'threw' });
    }
  }
  for (const item of claim.items) {
    // Simulation 2026-12-22 (problem 1): the day's chat limit was reached on this thread just now (0235). No
    // model turn: one honest line in the candidate's language, sent once; the database keeps her quiet for
    // the rest of the day and the team sees the thread.
    if (item.limit === true) {
      const hist = historyForModel(item);
      const lastWords = [...hist].reverse().find((m) => m.from === 'candidate')?.text ?? null;
      // Review of #680: no call line after a message that may ask for no calls ("Pls dnt call me").
      const trailing: string[] = [];
      for (let i = hist.length - 1; i >= 0 && hist[i]!.from === 'candidate'; i -= 1) trailing.push(hist[i]!.text);
      const call = trailing.some((t) => mayAskForNoCalls(t)) ? 'none'
        : mayPromiseCall(item.lane, item.state) ? 'promise' : item.lane === 'cold' && item.state === 'asked' ? 'ask' : 'none';
      // N70: this line is written without a model turn; the question of being an AI is answered here too.
      const ai = trailing.some(isAiQuestion) ? REPLY_AI_DISCLOSURE : null;
      const settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, 'reply', ledText(ai, chatLimitText(chatLanguageOf(lastWords), call)), null, clock().toISOString());
      const key = settled.status === 'ok' ? 'chat_limit' : settled.status === 'superseded' ? 'superseded' : `error_${String(settled.status)}`;
      result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
      continue;
    }
    const approvedAnswers = answersForChristy(answerRows, item.job_title);
    const history = historyForModel(item);
    // M053: can a call be offered on this thread now? Asked only while the switch is on; never throws.
    let tap = false;
    // Simulation 2026-12-22 (problem 6): the switch is on, the read answered, and this thread is not offerable.
    let tapSwitch = false;
    // 0267: the reason is that no call can go out now (hours closed, calls halted). Never throws.
    let held = false;
    // N27: a natural turn on an application with no planned call offers neither a call nor a time, whatever the
    // open cycle of somebody who rang in looks like to the two reads below. 0268: with `ask` they can have one.
    const noCall = item.natural === true && item.call === 'ended' && item.ask !== true;
    if (deps.tapEnabled === true && typeof deps.store.tapOfferable === 'function') {
      try {
        tap = !noCall && (await deps.store.tapOfferable(item.thread_id, clock().toISOString())) === true;
        tapSwitch = !tap && typeof deps.store.chatSettleTap === 'function';
        held = !tap && !noCall && (await deps.store.callsHeld?.(clock().toISOString()).catch(() => false)) === true;
      } catch {
        tap = false;
      }
    }
    // M063: can booking be offered, and is a WhatsApp booking live? Asked only while armed; never throws.
    let book = false;
    let booked = false;
    if (!noCall && deps.bookEnabled === true && typeof deps.store.bookStatus === 'function') {
      try {
        const st = await deps.store.bookStatus(item.thread_id, clock().toISOString());
        book = st?.offerable === true;
        booked = st?.booked === true;
      } catch {
        book = false;
        booked = false;
      }
    }
    let knowledge: TurnKnowledge | undefined;
    if (typeof deps.knowledgeFor === 'function') {
      try {
        knowledge = await deps.knowledgeFor(item.thread_id);
      } catch (err) {
        knowledge = undefined;
        // Fix round (review minor 9): `not_deployed` (before 0238 is applied) at most once a minute.
        const code = knowledgeUnreadCode(err);
        if (knowledgeUnreadLogDue('whatsapp_chat_knowledge_unread', code, clock().getTime())) deps.log?.('whatsapp_chat_knowledge_unread', { code });
      }
    }
    // 0271: no time buttons after "not before this is clear", until they ask for a call or a time
    const noTimes = item.natural === true && refusedTimes(history, clock().toISOString()) ? 'refused' as const
      : item.natural === true && nothingAboutTimes(unansweredOf(history), lastOfHers(history)) ? 'other' as const : null;
    if (noTimes === 'refused') book = false;
    if (item.natural === true) deps.showTyping?.(item.mid_sha ?? null);
    let proposal = await propose(
      {
        job: { title: item.job_title ?? '', description: item.job_description ?? '' },
        lane: item.lane,
        state: item.state,
        allowed: allowedFor(item.lane, item.state, Number(item.deferrals_left) || 0),
        hours: CHAT_HOURS,
        chat: history,
        ...(approvedAnswers === undefined ? {} : { approvedAnswers }),
        ...(tap ? { tap: true } : {}),
        ...(knowledge === undefined ? {} : { knowledge }),
        ...(tapSwitch ? { tapSwitch: true } : {}),
        ...(held ? { held: true } : {}),
        ...(book ? { book: true } : {}),
        ...(booked ? { booked: true } : {}),
        ...(item.natural === true ? {
          natural: {
            timeOpen: item.time_open === true,
            ...(typeof item.not_before === 'string' ? { notBefore: item.not_before } : {}),
            ...(item.team_call === true ? { teamCall: true } : {}),
          },
          jobs: {
            others: Array.isArray(item.other_jobs) ? item.other_jobs : [], noTimes: noTimes !== null,
            cancel: item.times === true && deps.bookEnabled === true && callCanBeOffered(item.state) && typeof deps.store.chatSettleAgain === 'function',
          },
        } : {}),
      },
      deps.chatDeps ?? {},
    );
    // N70: they asked if she is an AI, and this turn ends in a fixed text: the approved line goes in front of it.
    const lead = 'ai' in proposal && proposal.ai === true ? REPLY_AI_DISCLOSURE : null;
    // T1, T2 before N116 and H5: a time they name now is new, whatever an action just above has answered. A question that only
    // asks when ("kab call karoge?") stays behind them: "I'll call you soon." stands right above it.
    const timed = item.natural === true && item.times === true && book && noTimes === null && item.team_call !== true ? turnTime(item, history, clock().toISOString()) : null;
    const timeFirst = timed !== null && timed.when !== null;
    if (proposal.kind === 'book' && proposal.cancel === true) {
      const key = await settleAgain(deps, item, clock, false, lead, { k: 'undo', undo: { k: 'call' } });
      result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
      continue;
    }
    // 0271: the model gave nothing for words that may take an application back: never "I didn't get that" beside a call that
    // comes. The question goes, and the calls wait for its answer.
    if (item.natural === true && proposal.kind === 'fallback' && item.state !== 'no' && unansweredOf(history).some(mayTakeBack)
      && !unansweredOf(history).some((t) => mentionsCallNow(t))) {
      deps.log?.('whatsapp_chat_fallback', { code: proposal.code });
      if (item.times === true && deps.bookEnabled === true && typeof deps.store.chatSettleAgain === 'function') {
        const key = await settleAgain(deps, item, clock, true, lead, { k: 'undo', undo: { k: 'maybe' } });
        result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
        continue;
      }
      if (allowedFor(item.lane, item.state, Number(item.deferrals_left) || 0).includes('no')) proposal = { kind: 'confirm', action: 'no' };
    }
    // N116, natural chat: an action (a tap, a booking) has already answered this turn.
    const acted = item.natural === true && typeof deps.store.chatFinish === 'function' ? lastBotCode(item.chat) : null;
    const theirs = unansweredOf(history);
    const quiet = async (): Promise<void> => {
      const done = await deps.store.chatFinish!(item.thread_id, item.claimed_at, clock().toISOString());
      const key = done.status === 'ok' ? 'acted_quiet' : done.status === 'superseded' ? 'superseded' : `error_${String(done.status)}`;
      result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
    };
    if (proposal.kind === 'book' && !timeFirst && lead === null && asksSameTime(acted, theirs, clock().toISOString()) && !theirs.some((t) => candidateAsked(t))) {
      await quiet();
      continue;
    }
    // H5: "can you call me now?" beside the tap has its answer in "Calling you now."
    if (!timeFirst && /^(?:reply|handoff|fallback|again)$/.test(proposal.kind) && lead === null && !theirs.some((t) => asksWhatSheIs(t, true))
      && answeredByCall({ code: acted, state: item.state, unanswered: theirs })) {
      // Asked again later, and no phone rang: only the database knows. It says nothing while a call is on its way, else
      // where that call stands. Not after a typed "yes" (no press to look at): it would ask "Shall I call you now?" beside the call that comes.
      // 0267: while no call can go out, "I can't call you this minute" is said again, not silence for as long as that lasts.
      if ((acted === 'tap_calling' || (acted === 'tap_soon' && held)) && typeof deps.store.chatSettleAgain === 'function') {
        const key = await settleAgain(deps, item, clock, false, null);
        result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
      } else await quiet();
      continue;
    }
    if (!timeFirst && (proposal.kind === 'reply' || proposal.kind === 'handoff') && !theirs.some((t) => isAiQuestion(t) || asksWhoCalls(t))) {
      const after = afterAction({ code: acted, state: item.state, words: proposal.text ?? '', unanswered: theirs, asks: candidateAsked, sentencesOf });
      if (after !== null) {
        if (after === 'quiet') {
          await quiet();
          continue;
        }
        // N129 (D-5): they said more than thanks, and no answer is left: listed for staff, with the no-detail line or her own kind word.
        proposal = !after.listed ? { ...proposal, text: after.text! } : { kind: 'handoff', code: 'acted', ...(after.text === null ? {} : { text: after.text }) };
      }
    }
    if (proposal.kind === 'book') {
      const usable = timed !== null && !timed.direct && (timed.when !== null || timed.back) ? timed : null;
      const none = item.natural === true && item.times === true && voidTime(history, clock().toISOString());
      const key = await settleBook(deps, item, history, clock, lead, usable ?? (none ? { when: null, day: false, rest: [], sure: false } : null));
      result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
      continue;
    }
    if (timed !== null && timeWins(proposal, timed)) {
      deps.log?.('whatsapp_chat_time_first', { code: proposal.kind });
      const beside = besideTime(proposal, timed, lead, unansweredOf(history).some(isAiQuestion));
      const key = await settleBook(deps, item, history, clock, beside.lead, timed, beside.team);
      result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
      continue;
    }
    // 0272: "I didn't get that" is all they get, and it may have been a withdrawal of one of two applications: the database
    // lets the calls wait when our last question was "which one is this about?". The text stays. A failure here stops nothing.
    if (item.natural === true && proposal.kind === 'fallback' && !theirs.some(wantsCall)) {
      const kept = await deps.store.naturalRoleHold?.(item.thread_id, item.claimed_at, clock().toISOString());
      if (kept?.held === true) deps.log?.('whatsapp_chat_role_held', {});
      else if (kept !== undefined && kept.status !== 'ok') deps.log?.('whatsapp_chat_role_hold_failed', { code: String(kept.status) });
    }
    if (item.natural === true && asksAgain(proposal, item, history)) {
      // N70: her own words (which may have said it) do not go here, so the question itself decides.
      const asked = unansweredOf(history).some(isAiQuestion);
      // N54: what the fixed line would have flagged for the team is flagged all the same
      const key = await settleAgain(deps, item, clock, proposal.kind === 'handoff' || proposal.kind === 'fallback', asked ? REPLY_AI_DISCLOSURE : null);
      result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
      continue;
    }
    let kind: string = proposal.kind;
    let text: string | null = null;
    let action: string | null = null;
    // Simulation round S1, S2: her last message before the candidate's newest, so nothing goes twice in a row.
    const own = history.filter((m) => m.from === 'christy');
    const last = own.length > 0 ? own[own.length - 1].text : null;
    const latestCandidate = [...history].reverse().find((m) => m.from === 'candidate')?.text ?? null;
    // Every message the candidate sent since her last one (two quick messages are answered in one turn).
    const trailingCandidate: string[] = [];
    for (let i = history.length - 1; i >= 0 && history[i]!.from === 'candidate'; i -= 1) trailingCandidate.push(history[i]!.text);
    const language = chatLanguageOf(latestCandidate);
    const whatSheIs = (t: string): boolean => asksWhatSheIs(t, item.natural === true);
    const same = (t: string) => last !== null && t.trim() === last.trim();
    // A no-detail answer in her language that never repeats the previous message; null = the approved
    // English line by its code (0216 `handoff`).
    const noDetailWords = (duplicate: boolean, words: string | null = null): string | null => {
      const own = item.natural !== true ? null : naturalNoDetail({
        last, language, hinglish: item.hinglish === true, canBook: book && callCanBeOffered(item.state) && item.team_call !== true, job: item.job_description ?? '', asked: trailingCandidate,
      });
      if (own !== null) return words === null ? own : `${words} ${own}`;
      const index = nextNoDetailIndex(last, duplicate);
      if (index === 0 && language === 'en' && words === null) return null;
      return words === null ? noDetailText(index, language) : `${words} ${noDetailText(index, language)}`;
    };
    if (proposal.kind === 'reply') {
      text = proposal.text.slice(0, 1000);
      // M057: a code-written pay or website line asked for again is answered again, never swapped.
      if (same(text) && proposal.pay !== true && proposal.website !== true) {
        const known = repeatsKnowledgeAnswer(text, knowledge, trailingCandidate) || repeatsPageAnswer(text, proposal.pages, trailingCandidate);
        const asked = trailingCandidate.some((t) => candidateAsked(t));
        const again = item.natural === true ? repeatedAnswer(text, language, asked, item.hinglish === true) : null;
        if (trailingCandidate.some(whatSheIs) && saysAiPlainly(text)) {
          // N70, N94: asked again if she is an AI, she says it again, in the same words. Another question is listed for staff.
          if (asksBesides(trailingCandidate, candidateAsked, sentencesOf, item.natural === true)) action = 'handoff';
        } else if (again !== null) {
          // M066 release C (N48): any answer. An old answer may have met a new question: staff get it, as today.
          text = again;
          if (asked && !known) action = 'handoff';
        } else if (known) {
          // M057 quality round: with knowledge, one item answers two questions; it goes again after a short lead.
          text = saidAgain(text, language);
        } else {
          // The same words again: the next no-detail line instead, listed for staff.
          text = noDetailWords(true);
          action = 'handoff';
        }
      }
    }
    if (proposal.kind === 'handoff') {
      // Her checked words go instead of the fixed line, as a chat message marked handoff (the question is
      // listed for staff, always). Simulation 2026-12-22 (problems 3, 10): the no-detail line follows her words
      // whenever the candidate asked something and the words do not already say she has no detail, however
      // long they are; after a thank-you (nothing asked) her words go alone. Review of #680: "asked" reads
      // every message since her last one, and it decides only the line, never the listing.
      // N70: an answer to "are you an AI?" is never swapped for a no-detail line, said before or not.
      const words = proposal.text && (!same(proposal.text) || (trailingCandidate.some(whatSheIs) && saysAiPlainly(proposal.text))) ? proposal.text.slice(0, 1000) : null;
      // N92: "are you an AI?" itself is answered by the line, so only another question brings the no-detail line.
      const asked = trailingCandidate.some(whatSheIs) ? asksBesides(trailingCandidate, candidateAsked, sentencesOf, item.natural === true) : trailingCandidate.some((t) => candidateAsked(t));
      // Review of #680 (minor 8): every word of hers was dropped and nothing was asked ("Please try after 6:30"):
      // a short fixed acknowledgement, never the no-detail line; a call is named only where one is planned and
      // the candidate did not ask for no calls.
      const ack = mayPromiseCall(item.lane, item.state) && !trailingCandidate.some((t) => mayAskForNoCalls(t)) ? REPLY_ALREADY_YES : REPLY_ALREADY_NO;
      const none = (t: string) => saysNoDetail(t) || (item.natural === true && saysNaturalNoDetail(t));
      // N115: on a natural turn no fixed ending beside a sentence of hers that fits.
      const swap = words !== null && (none(words) || !asked || (item.natural === true && !needsEnding(words, trailingCandidate, candidateAsked, item.job_title ?? ''))) ? words
        : words === null && proposal.text === undefined && !asked && !same(ack) && proposal.code !== 'acted' && proposal.code !== 'filter_done_claim' ? ack
          : noDetailWords(proposal.text !== undefined && words === null, words);
      if (swap !== null) {
        kind = 'reply';
        text = swap.slice(0, 1000);
        action = 'handoff';
      }
    }
    if (proposal.kind === 'confirm') action = proposal.action;
    if (proposal.kind === 'fallback') deps.log?.('whatsapp_chat_fallback', { code: proposal.code });
    if (proposal.kind === 'handoff' && proposal.code) deps.log?.('whatsapp_chat_filtered', { code: proposal.code });
    let settled: Json;
    if (proposal.kind === 'offer_now') {
      // M053: the fixed offer in her language, as a reply; the database adds the button. FX-2: when the
      // button cannot go (inside the 30-minute gap, or no longer offerable) the database settles nothing
      // and answers `no_offer`; then her own checked words go as plain chat, or the gap line (no button
      // named), never the "Tap Call me now" offer without its button and never her previous message again.
      // No chatSettleTap, or 0230 not applied yet: the same plain path.
      kind = 'reply';
      const now = clock().toISOString();
      settled = typeof deps.store.chatSettleTap === 'function'
        ? await deps.store.chatSettleTap(item.thread_id, item.claimed_at, kind, ledText(lead, tapOfferText(language)), null, now)
        : { status: 'not_deployed' };
      if (settled.status === 'calling') {
        // FX-11: the call is already on its way ("Calling you now" went, or the phone is ringing). The
        // database settled the turn without a message. Her own checked words go as plain chat when they
        // stand without a call promise or the button; otherwise nothing at all (never the gap line).
        const words = typeof proposal.text === 'string' ? proposal.text.trim().slice(0, 1000) : '';
        const plain = words !== '' && !TAP_PROMISE.test(words) && !same(words) ? words : null;
        if (plain !== null || lead !== null) {
          text = ledText(lead, plain);
          settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, kind, text, action, now);
        } else {
          deps.log?.('whatsapp_chat_tap_calling_quiet', {});
          // M066 (N3): 0260 cleared nothing on `calling`; with no words to send, the turn is ended here.
          if (item.natural === true) await deps.store.chatFinish?.(item.thread_id, item.claimed_at, now);
        }
      } else if (settled.status === 'no_offer' || settled.status === 'not_deployed') {
        const words = typeof proposal.text === 'string' ? proposal.text.trim().slice(0, 1000) : '';
        const gap = tapGapText(language);
        // FX-17 (review2 m6): the gap line ("type 'call me now' ... and I'll call you") only when it is true:
        // inside the offer gap (or 0230 not applied, as before). When the thread can no longer be offered a
        // call (reason off: booked, closed or opted out meanwhile) typing it would bring no call, so her
        // checked words or the no-detail line go instead.
        const gapTrue = settled.status === 'not_deployed' || settled.reason === 'gap';
        // Simulation 2026-12-22 (problem 6): inside the gap the candidate typed "call me now" in a sentence
        // ("Yes please, call me now. I'm free."). The sentence does not act (rulings D2) and no second button
        // goes (R-1); instead of "you can type 'call me now'" (which they just did) she says what does act: the
        // words on their own. No button is named (FX-2).
        const justWords = tapJustWordsText(language);
        // 0267: nothing but a hold on dialling is in the way (calls halted, after 9 PM): somebody who asked for the
        // call now hears that; else her checked words, else that line. Said just before: her words first, and the line
        // again only to somebody who asks for the call again.
        const soon = callSoonText(language);
        const byHold = settled.reason === 'held';
        const askedNow = trailingCandidate.some((t) => mentionsCallNow(t));
        if (settled.reason === 'gap' && askedNow && !same(justWords)) {
          text = justWords;
        } else if (byHold && askedNow && !same(soon)) {
          text = soon;
        } else if (words !== '' && !(byHold ? promisesWhileHeld(words) : TAP_PROMISE.test(words)) && !same(words)) {
          text = words;
        } else if (byHold && (askedNow || !same(soon))) {
          text = soon;
        } else if (gapTrue && !same(gap)) {
          text = gap;
        } else {
          text = noDetailWords(true);
          action = 'handoff';
        }
        text = ledText(lead, text);
        settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, kind, text, action, now);
      } else if (settled.status !== 'superseded') {
        text = ledText(lead, tapOfferText(language));
      }
    } else {
      const now = clock().toISOString();
      settled = await settleLed(deps.store, item, 'chat', { kind, text, action }, lead, now,
        () => deps.store.chatSettle(item.thread_id, item.claimed_at, kind, text, action, now));
    }
    // M066 (N4): this draft must not go (they wrote again, or another worker holds the turn). Never settled again.
    if (settled.status === 'superseded') {
      result.outcomes.superseded = (result.outcomes.superseded ?? 0) + 1;
      continue;
    }
    // Simulation round S7 (if-data v7): a confirmation refused because a tap already decided sends nothing.
    if (settled.status === 'invalid_request' && kind === 'confirm') {
      deps.log?.('whatsapp_chat_decided_by_tap', {});
      if (lead !== null) settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, 'reply', lead, null, clock().toISOString());
    } else if (settled.status === 'invalid_request' && kind !== 'fallback') {
      kind = 'fallback';
      settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, kind, null, null, clock().toISOString());
    }
    // M053: an offer that went with the button is counted `chat_tap`; everything else as before.
    const key = settled.status === 'ok'
      ? (settled.tap === true ? 'chat_tap' : String(settled.sent))
      : settled.status === 'calling' ? 'tap_calling_quiet' : `error_${String(settled.status)}`;
    result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
  }
  return result;
}

/** M066 (N44): does the open question go again instead of this answer? Only for a natural turn. */
function asksAgain(proposal: ChatResult, item: ClaimedChat, history: readonly ChatMessage[]): boolean {
  if (proposal.kind === 'again') return true;
  if (item.time_open !== true) return false;
  if (proposal.kind === 'confirm') return proposal.action === 'yes';
  if (proposal.kind === 'fallback') return true;
  if (proposal.kind !== 'reply' && proposal.kind !== 'handoff') return false;
  // Something was asked: the answer goes (one reply), it agrees to nothing.
  for (let i = history.length - 1; i >= 0 && history[i]!.from === 'candidate'; i -= 1) {
    if (candidateAsked(history[i]!.text)) return false;
  }
  return true;
}

/**
 * N70: a settle that ends in a fixed text, with the approved AI line in front of that text (one message, in the database).
 * Nothing to put in front, or the database cannot do it yet: today's settle, so the question or the time never gets lost.
 */
async function settleLed(
  store: Pick<WhatsappStore, 'settleLed'>, item: Pick<ClaimedChat, 'thread_id' | 'claimed_at'>, fn: 'chat' | 'book' | 'again', args: Json,
  lead: string | null, now: string, plain: () => Promise<Json>,
): Promise<Json> {
  if (lead === null || typeof store.settleLed !== 'function') return plain();
  const r = await store.settleLed(item.thread_id, item.claimed_at, fn, args, lead, now);
  return r.status === 'not_deployed' ? plain() : r;
}

/** The turn could not be settled as planned: the no-detail line, listed for staff (N70: the AI line in front of it). */
function settleNoDetail(store: WhatsappStore, item: ClaimedChat, lead: string | null, now: string): Promise<Json> {
  return lead === null
    ? store.chatSettle(item.thread_id, item.claimed_at, 'handoff', null, null, now)
    : store.chatSettle(item.thread_id, item.claimed_at, 'reply', ledText(lead, noDetailText(0, 'en')), 'handoff', now);
}

async function settleAgain(
  deps: { store: WhatsappStore; bookExcludePhoneParsing?: () => boolean; log?: (event: string, fields: Record<string, string | number | boolean>) => void },
  item: ClaimedChat,
  clock: () => Date,
  team: boolean,
  lead: string | null,
  /** 0271: what the database does first; null there: the open question again, as without it. */
  when?: Parameters<NonNullable<WhatsappStore['chatSettleAgain']>>[5],
): Promise<string> {
  const now = clock().toISOString();
  const askAgain = deps.store.chatSettleAgain;
  if (typeof askAgain === 'function') {
    const xpp = phoneParsingHeld(deps);
    const settled = await settleLed(deps.store, item, 'again', { xpp, ...(team ? { team } : {}), ...(when === undefined ? {} : { when }) }, lead, now,
      () => (when === undefined ? askAgain(item.thread_id, item.claimed_at, xpp, now, team) : askAgain(item.thread_id, item.claimed_at, xpp, now, team, when)));
    if (settled.status === 'ok') return `again_${typeof settled.sent === 'string' && /^[a-z0-9_]{1,40}$/.test(settled.sent) ? settled.sent : 'unknown'}`;
    if (settled.status === 'superseded') return 'superseded';
    deps.log?.('whatsapp_chat_again_unsettled', { code: typeof settled.status === 'string' ? settled.status : 'bad_answer' });
  }
  const fallback = await settleNoDetail(deps.store, item, lead, now);
  return fallback.status === 'ok' ? String(fallback.sent) : fallback.status === 'superseded' ? 'superseded' : `error_${String(fallback.status)}`;
}

/** The dialler holds phone_parsing links (a throw = false). */
function phoneParsingHeld(deps: { bookExcludePhoneParsing?: () => boolean }): boolean {
  try {
    return deps.bookExcludePhoneParsing?.() === true;
  } catch {
    return false;
  }
}

/**
 * Release B: the newest everyday time in the candidate's unanswered messages. Not a lone "6" or "evening" (it counts only
 * right after our own question, and the database answers that before the chat), nothing in a message that refuses calls,
 * and a sentence that cannot be read only when no other one can.
 */
function everydayTime(history: readonly ChatMessage[], now: string): NonNullable<InboundNatural['when']> | null {
  let unread: NonNullable<InboundNatural['when']> | null = null;
  for (let i = history.length - 1; i >= 0 && history[i]!.from === 'candidate'; i -= 1) {
    const text = history[i]!.text;
    const w = classifyInbound(text) === 'stop_maybe' ? callOtherDay(text, now) : readTimeWish(text, now);
    if (w === null || w.k === 'none' || ('bare' in w && w.bare === true)) continue;
    if (w.k !== 'ask') return w;
    unread ??= w;
  }
  return unread;
}

type TurnTime = CallTimeAsked & {
  /** Read by the readers of whole messages (book-time.ts, natural-time.ts), not found inside a sentence. */
  direct: boolean;
  /** A readable time that is not asked for: they took it back, or it lies before the day they asked us to wait for. */
  back: boolean;
};

/** They refuse calls somewhere in the turn: no time is read out of it. */
const REFUSES_CALLS = /\b(?:don'?t|do not|never|stop|no more)\s+(?:\w+\s+){0,2}(?:call|calling|phone|ring)\b|\b(?:call|phone)\s+(?:mat|nahi|na)\s+k\w+|\bmat\s+k\w+\s+(?:call|phone)\b|कॉल\s+(?:मत|नहीं|ना)\s+कर|मत\s+कर/i;

/** The newest of these messages that is a readable time as a whole, and where it stands; -1: none. */
function wholeTime(said: readonly string[], now: string): { at: number; when: CallTimeAsked['when'] } {
  for (let at = said.length - 1; at >= 0; at -= 1) {
    const read = readCallTime(said[at]!, now);
    if (read.kind === 'at') return { at, when: { k: 'at', slot: read.slot } };
    if (read.kind === 'refused') return { at, when: { k: 'refused', why: read.why } };
    const w = readTimeWish(said[at]!, now);
    if (w.k !== 'none' && w.k !== 'ask' && !('bare' in w && w.bare === true)) return { at, when: w };
  }
  return { at: -1, when: null };
}

const lastOfHers = (history: readonly ChatMessage[]): string | null => [...history].reverse().find((m) => m.from !== 'candidate')?.text ?? null;

/** D3-7: a whole-message time that is not for the call: taken back since, or the answer to her question about something else. */
function voidTime(history: readonly ChatMessage[], now: string): boolean {
  const said = unansweredOf(history).reverse();
  const { at, when } = wholeTime(said, now);
  return when !== null && (takenBack(said.slice(at + 1), when, now) || asksOtherTime(lastOfHers(history)));
}

/** T1, T2: the time the unanswered messages are about; the newest counts. Null: none, or something else comes first. */
function turnTime(item: ClaimedChat, history: readonly ChatMessage[], now: string): TurnTime | null {
  const said = unansweredOf(history).reverse();
  if (said.length === 0) return null;
  const plain = said.map((t) => t.replace(/[\u2018\u2019]/g, "'"));
  if (plain.some((t) => ['stop', 'stop_maybe', 'no'].includes(classifyInbound(t)) || REFUSES_CALLS.test(t))) return null;
  const whole = wholeTime(said, now);
  const at = whole.at;
  let direct = whole.when;
  const hers = lastOfHers(history);
  const open = item.chat.filter((m) => m.from !== 'candidate').slice(-2).some((m) => (m.code ?? '').startsWith('bk'));
  const asked = callTimeAsked(said.slice(at + 1), hers, now, open);
  const back = direct !== null && takenBack(said.slice(at + 1), direct, now);
  // "6 pm" to "What time does your current office close?" is the answer to that question
  if (direct !== null && !back && asksOtherTime(hers)) direct = null;
  const found: TurnTime | null = asked !== null && (asked.when !== null || direct === null) ? { ...asked, direct: false, back: false }
    : direct !== null ? { when: back ? null : direct, day: true, rest: said.filter((_, i) => i !== at), sure: true, direct: !back, back } : null;
  if (found === null) return null;
  const answer = callTimeAnswer(item.chat, found, now);
  if (answer === null) return null;
  // D3-6: a time inside a sentence never brings a call forward to before the day they asked us to wait for ("7 instead?"
  // has the day of our question by now). Earlier on that same day only when it is a clear wish, or when the wait is ours
  // (two hours with our list, the time of our question)
  if (!found.direct && typeof item.not_before === 'string') {
    const w = answer.when;
    const first = w?.k === 'at' ? w.slot : w?.k === 'win' ? w.hold ?? w.from : w?.hold ?? null;
    const last = [...item.chat].reverse().find((m) => m.from !== 'candidate' && m.code !== undefined && m.code !== null && m.code !== 'chat')?.code ?? '';
    const sameDay = first?.slice(0, 8) === item.not_before.slice(0, 8) && (found.sure || /^bk(?!opth)/.test(last));
    if (first !== null && first < item.not_before && !sameDay) {
      const list = callTimeAnswer(item.chat, { ...found, when: null }, now);
      return list === null ? null : { ...list, direct: false, back: true };
    }
  }
  return { ...answer, direct: found.direct, back: found.back };
}

/** Does the time question go instead of what the model proposed? */
function timeWins(proposal: ChatResult, timed: TurnTime): boolean {
  const wholeDay = timed.when?.k === 'win' && timed.when.from.endsWith('0900') && timed.when.to.endsWith('2100');
  switch (proposal.kind) {
    case 'confirm':
      if (proposal.action === 'stop' || proposal.action === 'no') return false;
      // "Shall I call you tomorrow?" is the question for that day
      return proposal.action !== 'tomorrow' || (timed.when !== null && !wholeDay);
    case 'offer_now':
    case 'again':
      return timed.when !== null;
    default:
      return true;
  }
}

/** What goes in front of the time question, and whether the team must see what stays unanswered. */
function besideTime(proposal: ChatResult, timed: TurnTime, lead: string | null, askedAi: boolean): { lead: string | null; team: boolean } {
  const ai = lead ?? (askedAi ? REPLY_AI_DISCLOSURE : null);
  if (!asksBesides(timed.rest, candidateAsked, sentencesOf)) return { lead: ai, team: false };
  const text = (proposal.kind === 'reply' || proposal.kind === 'handoff') && typeof proposal.text === 'string' ? proposal.text : '';
  const words = wordsBeside(text, sentencesOf, MAX_LEAD - (ai === null ? 0 : ai.length + 1));
  return { lead: words === null ? ai : ledText(ai, words, MAX_LEAD), team: words === null || proposal.kind !== 'reply' };
}
/** 0261 whatsapp_natural_settle_led takes no longer line. */
const MAX_LEAD = 300;

/**
 * M063: settle a `schedule` turn. The model's words are never used: the strict reader reads the candidate's
 * trailing messages, newest first; the first that is not `none` decides. One `chatSettleBook`; without it
 * (or when it does not answer ok) the turn settles as a handoff, as today's no-detail path.
 */
async function settleBook(
  deps: { store: WhatsappStore; bookExcludePhoneParsing?: () => boolean; log?: (event: string, fields: Record<string, string | number | boolean>) => void },
  item: ClaimedChat,
  history: readonly ChatMessage[],
  clock: () => Date,
  lead: string | null,
  /** T1, T2: the time found in the turn (natural-when.ts); `team`: something in it stays unanswered. */
  timed: CallTimeAsked | null = null,
  team = false,
): Promise<string> {
  const now = clock().toISOString();
  let kind: 'at' | 'refused' | 'none' = 'none';
  let arg: string | null = null;
  for (let i = history.length - 1; timed === null && i >= 0 && history[i]!.from === 'candidate'; i -= 1) {
    const read = readCallTime(history[i]!.text, now);
    if (read.kind === 'at') {
      kind = 'at';
      arg = read.slot;
      break;
    }
    if (read.kind === 'refused') {
      kind = 'refused';
      arg = read.why;
      break;
    }
  }
  if (timed === null) deps.log?.('whatsapp_chat_book', { code: kind });
  const xpp = phoneParsingHeld(deps);
  // the list alone has no mark for the team; "ask" is the list too (0261 `whatsapp_natural_when_time`)
  const when = timed !== null ? timed.when ?? (team ? { k: 'ask' as const } : null)
    : kind === 'none' && item.times === true ? everydayTime(history, now) : null;
  const again = deps.store.chatSettleAgain;
  if (when !== null && typeof again === 'function') {
    const settled = await settleLed(deps.store, item, 'again', team ? { xpp, team, when } : { xpp, when }, lead, now, () => again(item.thread_id, item.claimed_at, xpp, now, team, when));
    if (settled.status === 'ok') return `times_${typeof settled.sent === 'string' && /^[a-z0-9_]{1,40}$/.test(settled.sent) ? settled.sent : 'unknown'}`;
    if (settled.status === 'superseded') return 'superseded';
    deps.log?.('whatsapp_chat_times_unsettled', { code: typeof settled.status === 'string' ? settled.status : 'bad_answer' });
  }
  if (timed?.when?.k === 'at') {
    kind = 'at';
    arg = timed.when.slot;
  }
  const book = deps.store.chatSettleBook;
  if (typeof book === 'function') {
    const settled = await settleLed(deps.store, item, 'book', { kind, arg, xpp }, lead, now, () => book(item.thread_id, item.claimed_at, kind, arg, xpp, now));
    if (settled.status === 'ok') {
      const action = typeof settled.action === 'string' && /^[a-z0-9_]{1,48}$/.test(settled.action) ? settled.action : 'unknown';
      return `book_${action}`;
    }
    // M066 (N4): the candidate wrote again, or another worker holds the turn: never a handoff.
    if (settled.status === 'superseded') return 'superseded';
    deps.log?.('whatsapp_chat_book_unsettled', { code: typeof settled.status === 'string' ? settled.status : 'bad_answer' });
  }
  const fallback = await settleNoDetail(deps.store, item, lead, now);
  return fallback.status === 'ok' ? String(fallback.sent) : fallback.status === 'superseded' ? 'superseded' : `error_${String(fallback.status)}`;
}
