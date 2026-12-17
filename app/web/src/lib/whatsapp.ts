/**
 * The candidate page's read-only WhatsApp panel (M050 ruling W15): `GET /api/candidates/:id/whatsapp`.
 *
 * Body: { threads: [ { id, job_title, lane, state, needs_team, messages: [ { id, at, from, kind, text,
 * status } ] } ] }. The answer is parsed closed: anything that does not fit is dropped, never shown raw.
 * Messages are text only on screen (never markup). An empty list means the panel is not shown at all.
 * The read itself is `api.getCandidateWhatsapp` (api.ts).
 */
export type WhatsappLane = 'warm' | 'cold';
export type WhatsappFrom = 'christy' | 'candidate';
export type WhatsappKind = 'template' | 'text' | 'button' | 'media';

export interface WhatsappMessage {
  id: string;
  at: string;
  from: WhatsappFrom;
  kind: WhatsappKind;
  text: string;
  /** Delivery status of Christy's messages (queued, sent, delivered, read, failed, ...); null for the candidate's. */
  status: string | null;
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

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function parseMessage(raw: unknown): WhatsappMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const id = str(m.id, 100);
  const at = str(m.at, 40);
  if (!id || !at || Number.isNaN(Date.parse(at))) return null;
  if (m.from !== 'christy' && m.from !== 'candidate') return null;
  const kind: WhatsappKind = m.kind === 'template' || m.kind === 'button' || m.kind === 'media' ? m.kind : 'text';
  const status = typeof m.status === 'string' && CODE.test(m.status) ? m.status : null;
  return { id, at, from: m.from, kind, text: str(m.text, 4096), status };
}

function parseThread(raw: unknown): WhatsappThread | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const id = str(t.id, 100);
  if (!id || (t.lane !== 'warm' && t.lane !== 'cold')) return null;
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
  return lane === 'warm' ? 'Hello Christy' : 'New Lead';
}

export type WhatsappTone = 'neutral' | 'info' | 'success' | 'warning' | 'closed' | 'danger';

/** The thread state (design section 6, plus not_asked) as a short line for staff. */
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
