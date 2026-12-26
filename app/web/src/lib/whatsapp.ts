/**
 * WhatsApp for staff: Christy (phone screening) and Lexy (AI interview on Google Meet).
 *
 * The candidate page's WhatsApp panel (M050 ruling W15, M052): `GET /api/candidates/:id/whatsapp`.
 *
 * Body: { threads: [ { id, job_title, lane, state, needs_team, messages: [ { id, at, from, kind, text,
 * status } ] } ] }. The answer is parsed closed: anything that does not fit is dropped, never shown raw.
 * Messages are text only on screen (never markup). An empty list means the panel is not shown at all.
 * The read itself is `api.getCandidateWhatsapp` (api.ts).
 */
import type { CandidateWhatsappPanel, WhatsappAnswerBot, WhatsappBot, WhatsappQuestionTopic, WhatsappSwitchName } from './whatsapp-staff-types';

export type WhatsappLane = 'warm' | 'cold' | 'lexy';
export type WhatsappFrom = 'christy' | 'lexy' | 'candidate' | 'staff';
export type WhatsappKind = 'template' | 'text' | 'button' | 'media';

export interface WhatsappMessage {
  id: string;
  at: string;
  from: WhatsappFrom;
  kind: WhatsappKind;
  text: string;
  /** Delivery status of our messages (queued, sent, delivered, read, failed, ...); null for the candidate's. */
  status: string | null;
  /** M054, a TA's message only: the sender's first name, or null. */
  by?: string | null;
  /** M054, a TA's message only: why it was not delivered. */
  failure_code?: string | null;
}

export interface WhatsappThread {
  id: string;
  job_title: string;
  lane: WhatsappLane;
  state: string;
  needs_team: boolean;
  messages: WhatsappMessage[];
}

/** At most this many messages per thread are drawn (the newest); the rest are counted. */
export const WHATSAPP_MESSAGES_SHOWN = 200;

const CODE = /^[a-z0-9_]{1,48}$/;
const FIRST_NAME = /^[A-Za-z][A-Za-z'-]{0,29}$/;

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function parseMessage(raw: unknown): WhatsappMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const id = str(m.id, 100);
  const at = str(m.at, 40);
  if (!id || !at || Number.isNaN(Date.parse(at))) return null;
  if (m.from !== 'christy' && m.from !== 'lexy' && m.from !== 'candidate' && m.from !== 'staff') return null;
  const kind: WhatsappKind = m.kind === 'template' || m.kind === 'button' || m.kind === 'media' ? m.kind : 'text';
  const status = typeof m.status === 'string' && CODE.test(m.status) ? m.status : null;
  const out: WhatsappMessage = { id, at, from: m.from, kind, text: str(m.text, 4096), status };
  // M054: a TA's message carries the sender's first name and, when it failed, why. Kept closed.
  if (m.from === 'staff') {
    out.by = typeof m.by === 'string' && FIRST_NAME.test(m.by) ? m.by : null;
    out.failure_code = typeof m.failure_code === 'string' && CODE.test(m.failure_code) ? m.failure_code : null;
  }
  return out;
}

function parseThread(raw: unknown): WhatsappThread | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const id = str(t.id, 100);
  if (!id || (t.lane !== 'warm' && t.lane !== 'cold' && t.lane !== 'lexy')) return null;
  const state = typeof t.state === 'string' && CODE.test(t.state) ? t.state : 'unknown';
  const messages = (Array.isArray(t.messages) ? t.messages : [])
    .map(parseMessage)
    .filter((m): m is WhatsappMessage => m !== null)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { id, job_title: str(t.job_title, 200).trim(), lane: t.lane, state, needs_team: t.needs_team === true, messages };
}

/** Parse the route's answer closed. Unknown shapes give an empty list. */
export function parseWhatsappThreads(body: unknown): WhatsappThread[] {
  if (!body || typeof body !== 'object') return [];
  const threads = (body as { threads?: unknown }).threads;
  if (!Array.isArray(threads)) return [];
  return threads.map(parseThread).filter((t): t is WhatsappThread => t !== null);
}

/** The pipeline each lane belongs to, in the words the team uses. */
export function laneLabel(lane: WhatsappLane): string {
  if (lane === 'lexy') return 'Lexy, AI interview';
  return lane === 'warm' ? 'Hello Christy' : 'New Lead';
}

/** Who wrote a message, as staff read it. */
export function fromLabel(from: WhatsappFrom): string {
  switch (from) {
    case 'christy':
      return 'Christy';
    case 'lexy':
      return 'Lexy';
    case 'staff':
      return 'Hiring team';
    default:
      return 'Candidate';
  }
}

export type WhatsappTone = 'neutral' | 'info' | 'success' | 'warning' | 'closed' | 'danger';

/** A thread's state for staff, for either bot. */
export function threadStateLabel(lane: WhatsappLane, state: string): { label: string; tone: WhatsappTone } {
  return lane === 'lexy' ? lexyStateLabel(state) : stateLabel(state);
}

/** Christy's thread state (M050 design section 6, plus not_asked) as a short line for staff. */
export function stateLabel(state: string): { label: string; tone: WhatsappTone } {
  switch (state) {
    case 'notice_sent':
      return { label: 'Message sent before the call', tone: 'info' };
    case 'notice_failed':
      return { label: 'Message not delivered, called without it', tone: 'warning' };
    case 'deferred':
      return { label: 'Asked to be called later', tone: 'info' };
    case 'opted_out':
      return { label: 'Asked not to be contacted', tone: 'closed' };
    case 'asked':
      return { label: 'Asked, waiting for Yes', tone: 'info' };
    case 'yes':
      return { label: 'Said Yes', tone: 'success' };
    case 'no':
      return { label: 'Not interested', tone: 'closed' };
    case 'no_reply':
      return { label: 'No reply, not called', tone: 'closed' };
    case 'undeliverable':
      return { label: 'WhatsApp message not delivered', tone: 'warning' };
    case 'late_yes':
      return { label: 'Said Yes after the question closed', tone: 'warning' };
    case 'not_asked':
      return { label: 'Not asked yet', tone: 'neutral' };
    default:
      return { label: 'Status not known', tone: 'neutral' };
  }
}

/** Delivery status of one of Christy's messages, or null when there is nothing to say. */
export function deliveryLabel(status: string | null): string | null {
  switch (status) {
    case 'queued':
    case 'sending':
      return 'Sending';
    case 'sent':
      return 'Sent';
    case 'delivered':
      return 'Delivered';
    case 'read':
      return 'Read';
    case 'failed':
      return 'Not delivered';
    case 'skipped':
      return 'Not sent';
    default:
      return null;
  }
}

// ── M052: Lexy, the staff WhatsApp page, the candidate page's invite button ─────────────────────

export type {
  CandidateWhatsappPanel,
  LexyEligibleItem,
  LexyEligibleList,
  LexyInviteDetail,
  LexyInviteItemResult,
  LexyInviteResponse,
  LexyInviteState,
  LexyTestNumbersResponse,
  WhatsappAnswer,
  WhatsappAnswerBot,
  WhatsappAnswerList,
  WhatsappAnswerWrite,
  WhatsappAnswerWriteResponse,
  WhatsappBot,
  WhatsappConversation,
  WhatsappConversationList,
  WhatsappConversationListItem,
  WhatsappJobWithoutR1,
  WhatsappOpenQuestion,
  WhatsappOverview,
  WhatsappOverviewBook,
  WhatsappOverviewNatural,
  WhatsappOverviewTap,
  WhatsappQuestionList,
  WhatsappQuestionTopic,
  WhatsappStaffMessage,
  WhatsappSwitchName,
  WhatsappSwitchResponse,
} from './whatsapp-staff-types';

/** Lexy's invite state (M052 design 2.1) as a short line for staff. */
export function lexyStateLabel(state: string): { label: string; tone: WhatsappTone } {
  switch (state) {
    case 'requested':
      return { label: 'Invite waiting to send', tone: 'neutral' };
    case 'refused':
      return { label: 'Not invited', tone: 'warning' };
    case 'invited':
      return { label: 'Invite sent', tone: 'info' };
    case 'talking':
      return { label: 'Chatting now', tone: 'info' };
    case 'link_sent':
      return { label: 'Booking link sent', tone: 'info' };
    case 'reminded':
      return { label: 'Reminder sent', tone: 'info' };
    case 'booked':
      return { label: 'Interview booked', tone: 'success' };
    case 'interviewed':
      return { label: 'Interview done', tone: 'success' };
    case 'not_interested':
      return { label: 'Not interested', tone: 'closed' };
    case 'stopped':
      return { label: 'Asked not to be contacted', tone: 'closed' };
    case 'expired':
      return { label: 'Did not book in time', tone: 'closed' };
    case 'undeliverable':
      return { label: 'WhatsApp message not delivered', tone: 'warning' };
    case 'application_closed':
      return { label: 'Application closed', tone: 'closed' };
    case 'waiting_christy':
      // M052 fix F6: held, not refused; it goes when Christy's phone screening on the number is done.
      return { label: 'Waiting for Christy to finish', tone: 'neutral' };
    default:
      return { label: 'Status not known', tone: 'neutral' };
  }
}

/** Every Lexy state a staff filter offers, in the order a recruiter thinks of them. */
export const LEXY_STATES: readonly string[] = Object.freeze([
  'requested', 'waiting_christy', 'invited', 'talking', 'link_sent', 'reminded', 'booked', 'interviewed',
  'not_interested', 'stopped', 'expired', 'undeliverable', 'application_closed', 'refused',
]);

/** Why someone cannot be invited to Lexy's interview, in plain words. Unknown codes get a neutral line. */
export function lexyRefusalLabel(code: string | null | undefined): string {
  switch (code) {
    case 'lexy_off':
      return 'Lexy invites are switched off';
    case 'paused':
      return 'WhatsApp messages are paused';
    case 'public_booking_off':
      return 'The interview booking page is not open';
    case 'no_mobile':
      return 'No Indian mobile number on the application';
    case 'opted_out':
      return 'Asked not to get WhatsApp messages';
    case 'do_not_call':
      return 'On the do-not-contact list';
    case 'dsar_hold':
      return 'A personal data request is in progress';
    case 'candidate_ineligible':
      return 'This candidate cannot be assessed';
    case 'already_booked':
      return 'Already has an interview booked';
    case 'r1_completed':
      return 'Already did the AI interview';
    case 'application_closed':
      return 'The application is closed';
    case 'job_not_mapped':
      return 'The job is not set up in HIKU';
    case 'christy_in_progress':
      // M052 fix F6: a wait, not a refusal: the invite goes when Christy is done.
      return 'Waiting for Christy to finish';
    case 'invite_exists':
      return 'Already invited';
    case 'do_not_contact':
      return 'Marked do not contact in Ashby';
    case 'fraud_flag':
      return 'Flagged in Ashby';
    case 'no_on_file_email':
      return 'No email address in Ashby';
    case 'not_active':
      return 'The application is not active in Ashby';
    case 'stage_not_r1':
      return 'Not in the R1 stage in Ashby';
    case 'daily_cap':
      return "Today's message limit is reached, it goes tomorrow";
    case 'window':
      return 'Waits for sending hours';
    // M052 fix round (review minor 10): every code the database and the automatic trigger produce.
    case 'no_application':
      return 'No open application in HIKU';
    case 'number_changed':
      return 'The mobile number changed after the invite was asked for';
    case 'not_found':
      return 'Not found, or not one of your candidates';
    case 'candidate_flagged':
      return 'The candidate is flagged in HIKU';
    case 'ashby_unreadable':
      return 'Ashby could not be read for this application';
    case 'import_refused':
      return 'The application could not be brought in from Ashby';
    case 'ashby_unavailable':
      return 'Ashby did not answer in time';
    case 'invalid_item':
      return 'The request for this person was not valid';
    case 'not_answered':
      return 'No answer for this person, please try again';
    case 'application_not_found':
      return 'The application is no longer in Ashby';
    case 'before_baseline':
      return 'Reached R1 before invites on R1 were switched on';
    // Final round (re-check N1): never sent in its 3 days because Christy kept the person; not "did not book".
    case 'not_sent_christy_busy':
      return 'Not sent: Christy was still working with this person';
    default:
      return 'Cannot be invited right now';
  }
}

/** The bot a thread belongs to, by name. */
export function botLabel(bot: WhatsappBot): string {
  return bot === 'lexy' ? 'Lexy' : 'Christy';
}

/** Who an approved answer is for. */
export function answerBotLabel(bot: WhatsappAnswerBot): string {
  switch (bot) {
    case 'lexy':
      return 'Lexy';
    case 'christy':
      return 'Christy';
    default:
      return 'Both bots';
  }
}

export const QUESTION_TOPICS: readonly WhatsappQuestionTopic[] = Object.freeze([
  'salary', 'location', 'work_hours', 'job_details', 'company', 'interview', 'booking', 'process', 'other',
]);

/** A question's topic, in plain words. */
export function topicLabel(topic: string): string {
  switch (topic) {
    case 'salary':
      return 'Pay';
    case 'location':
      return 'Location';
    case 'work_hours':
      return 'Working hours';
    case 'job_details':
      return 'Job details';
    case 'company':
      return 'Company';
    case 'interview':
      return 'The interview';
    case 'booking':
      return 'Booking';
    case 'process':
      return 'Hiring process';
    default:
      return 'Other';
  }
}

export interface SwitchCopy {
  /** The switch's name on screen. */
  title: string;
  /** Which bot. */
  bot: WhatsappBot | 'both';
  /** One line: what turning it ON does. */
  on: string;
  /** One line: what turning it OFF does. */
  off: string;
  /** One line under the switch while it is off: how things are now, not what changed. */
  whileOff: string;
}

/** Each switch in plain words: the confirmation says in one line what the change will do. */
export const SWITCH_COPY: Readonly<Record<WhatsappSwitchName, SwitchCopy>> = Object.freeze({
  warm: {
    title: 'Hello Christy message',
    bot: 'christy',
    on: "Christy will send a WhatsApp message about 10 minutes before her first call to each Hello Christy candidate.",
    off: 'Christy will call Hello Christy candidates without a WhatsApp message first.',
    whileOff: "Christy calls Hello Christy candidates without a WhatsApp message first.",
  },
  cold: {
    title: 'New Lead question',
    bot: 'christy',
    on: 'Christy will ask New Lead candidates on WhatsApp first, and call only those who tap Yes.',
    off: 'Christy will stop asking new New Lead candidates on WhatsApp. Candidates already asked keep their answers.',
    whileOff: "Christy does not ask New Lead candidates on WhatsApp.",
  },
  tests: {
    title: 'New Lead test mode',
    bot: 'christy',
    on: 'Christy will ask on WhatsApp only for New Lead applications in an active phone test.',
    off: 'The New Lead WhatsApp test ends.',
    whileOff: "No New Lead test is running on WhatsApp.",
  },
  pause: {
    title: 'Pause all first messages',
    bot: 'both',
    on: 'No new first messages go out from Christy or Lexy. Replies, Stop and button taps keep working.',
    off: 'Christy and Lexy may send first messages again, within their switches and daily limits.',
    whileOff: "Not paused. Christy and Lexy follow their own switches and daily limits.",
  },
  cold_rule: {
    title: 'New Lead rule',
    bot: 'christy',
    on: 'Switching the New Lead question on starts the rule again.',
    off: 'New Lead candidates who were never messaged will be called as before WhatsApp. Candidates already asked keep their answers.',
    whileOff: "Not in force.",
  },
  lexy_manual: {
    title: 'Lexy invites by hand',
    bot: 'lexy',
    on: 'Staff can invite candidates to the AI interview on WhatsApp from HIKU.',
    off: 'Nobody can send new Lexy invites from HIKU. Chats already open carry on.',
    whileOff: "Nobody can send Lexy invites from HIKU. Chats already open carry on.",
  },
  lexy_auto: {
    title: 'Lexy invites on R1',
    bot: 'lexy',
    on: 'From now on, each candidate who enters the R1 stage gets Lexy\'s WhatsApp invite. People already in R1 are not invited.',
    off: 'Candidates entering R1 no longer get Lexy\'s invite by themselves.',
    whileOff: "Candidates who enter R1 do not get Lexy's invite by themselves.",
  },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The candidate page panel's answer, parsed closed: threads of every lane, and Lexy's invite button. */
export function parseCandidateWhatsapp(body: unknown): { threads: WhatsappThread[]; lexy: CandidateWhatsappPanel['lexy'] } {
  const threads = parseWhatsappThreads(body);
  const raw = body && typeof body === 'object' ? (body as { lexy?: unknown }).lexy : null;
  if (!raw || typeof raw !== 'object') return { threads, lexy: null };
  const l = raw as Record<string, unknown>;
  const code = typeof l.code === 'string' && CODE.test(l.code) ? l.code : null;
  const link = typeof l.application_link_id === 'string' && UUID.test(l.application_link_id) ? l.application_link_id : null;
  const title = typeof l.job_title === 'string' ? l.job_title.trim().slice(0, 200) : '';
  return {
    threads,
    lexy: { can_invite: l.can_invite === true && link !== null, code, application_link_id: link, job_title: title === '' ? null : title },
  };
}

/** Approved answers may not carry a link, an email address or a phone number (the API refuses them too). */
export function answerTextProblem(text: string): string | null {
  if (/https?:\/\/|\bwww\.|\b[a-z0-9-]{2,}\.(com|in|io|net|org|co|ai|app|ly|me)\b/i.test(text)) {
    return 'Remove the link. Lexy sends the booking link herself.';
  }
  if (/[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(text)) return 'Remove the email address.';
  if (/(?:\+?\d[\s-]?){8,}/.test(text)) return 'Remove the phone number.';
  return null;
}

export const ANSWER_QUESTION_MAX = 300;
export const ANSWER_TEXT_MAX = 600;

/**
 * Lexy's first message as the candidate reads it (the owner's final, Legal-approved wording; the API
 * holds the same text in texts.ts). Shown in the invite confirmation so staff see exactly what goes.
 */
export const LEXY_INVITE_TEXT =
  "Hi {first name}, this is Lexy, from Interview Kickstart. You're invited to the next step for the {job title} role: an online interview on Google Meet. It is recorded so the hiring team can review it. Tap below to pick a time, or reply here with any questions.";

/** The invite with the job title filled; the name stays a placeholder (each person gets their own). */
export function lexyInvitePreview(jobTitle: string | null | undefined): string {
  const title = typeof jobTitle === 'string' && jobTitle.trim() !== '' ? jobTitle.trim().slice(0, 60) : '[job title]';
  return LEXY_INVITE_TEXT.replace('{job title}', () => title).replace('{first name}', '[first name]');
}
