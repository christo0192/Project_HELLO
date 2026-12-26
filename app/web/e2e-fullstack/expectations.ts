/**
 * What each kind of signed-in person gets, as tables. The tests only walk these.
 *
 * Owner, 2026-12-22: an interviewer sees and does what an admin does on Ask Hiku, Dashboard, Candidates,
 * R1 interviews, Agents and Phone calendar, for everybody's candidates. Business impact, Calibration and
 * WhatsApp are not for them; Mission Control, Ashby Live Jobs and the Scorebar stay the admin's. Bot knowledge
 * (M057) is the admin's too while its "Let TAs use this page" setting is off, as it is here. A viewer,
 * somebody with no role at all ("shared viewer") and an admin keep what they had before that change.
 */
import { idOf } from './stack/seed.mjs';

export const ROLES = ['admin', 'interviewer', 'viewer', 'norole'] as const;
export type Role = (typeof ROLES)[number];
type PerRole<T> = Record<Role, T>;
/** In the order admin, interviewer, viewer, no role. */
const per = <T>(admin: T, interviewer: T, viewer: T, norole: T): PerRole<T> => ({ admin, interviewer, viewer, norole });

/** The records every check is about belong to somebody none of the four is. */
export const THEIRS = {
  candidate: idOf('candidate', 'other'), session: idOf('session', 'other'), r1session: idOf('r1session', 'other'), round: idOf('round', 'other'), attempt: idOf('attempt', 'other'),
  role: idOf('role', 'other'), appointment: idOf('appointment', 'other'), link: idOf('link', 'other'), thread: idOf('thread', 'other'),
};
const MINE = { candidate: idOf('candidate', 'mine') };

export const SIDEBAR: PerRole<string[]> = per(
  ['Ask Hiku', 'Dashboard', 'Business impact', 'Calibration', 'Candidates', 'R1 interviews', 'Agents', 'Bot knowledge', 'Ashby Live Jobs', 'Mission Control', 'Phone calendar', 'WhatsApp'],
  ['Ask Hiku', 'Dashboard', 'Candidates', 'R1 interviews', 'Agents', 'Phone calendar'],
  ['Dashboard', 'Candidates', 'R1 interviews', 'Agents'],
  [],
);

/** What typing an address gives. */
export type Outcome =
  | 'opens'
  | 'not for your role' // the page's own title over "Not available to your role", and nothing asked of its API
  | 'access denied'
  | 'to the dashboard'
  | 'shared links only' // the page of somebody who may only open links they were sent
  | 'could not load'; // the page opens and its one read is refused

export interface PageRow { name: string; address: string; heading: string | RegExp; api?: string; gets: PerRole<Outcome> }
const page = (name: string, address: string, heading: string | RegExp, gets: PerRole<Outcome>, api?: string): PageRow => ({ name, address, heading, gets, api });

export const PAGES: PageRow[] = [
  page('ask-hiku', '/ask-hiku', 'What do you need?', per('opens', 'opens', 'to the dashboard', 'shared links only')),
  page('dashboard', '/dashboard', 'Dashboard', per('opens', 'opens', 'opens', 'shared links only')),
  page('candidates', '/candidates', 'Candidates', per('opens', 'opens', 'opens', 'shared links only')),
  page('r1-interviews', '/interviews', 'R1 interviews', per('opens', 'opens', 'opens', 'shared links only')),
  page('meet-bookings', '/interviews/meet-bookings', /^Meet bookings/, per('opens', 'opens', 'opens', 'shared links only')),
  page('agents', '/roles', 'Agents', per('opens', 'opens', 'opens', 'shared links only')),
  page('phone-calendar', '/phone-calendar', 'Phone calendar', per('opens', 'opens', 'not for your role', 'shared links only'), '/api/phone/'),
  page('session', `/sessions/${THEIRS.session}`, 'Omar Other’s screening', per('opens', 'opens', 'could not load', 'shared links only')),
  page('business-impact', '/impact', 'Business impact', per('opens', 'not for your role', 'not for your role', 'shared links only'), '/api/impact'),
  page('calibration', '/calibration', 'Calibration', per('opens', 'not for your role', 'to the dashboard', 'shared links only'), '/api/calibration'),
  page('whatsapp', '/whatsapp', 'WhatsApp', per('opens', 'not for your role', 'opens', 'shared links only'), '/api/whatsapp'),
  // Its gate asks the API once whether an interviewer may in, is refused, and treats the address as unknown.
  page('bot-knowledge', '/bot-knowledge', 'Bot knowledge', per('opens', 'to the dashboard', 'to the dashboard', 'shared links only')),
  page('mission-control', '/mission-control', 'Mission Control', per('opens', 'access denied', 'access denied', 'shared links only')),
  page('r1-settings', '/admin/r1', 'R1 settings', per('opens', 'access denied', 'access denied', 'shared links only')),
  page('ashby-live-jobs', '/ashby-mission-control', 'Ashby Live Jobs', per('opens', 'access denied', 'access denied', 'shared links only')),
];

/** Answers this stack gives an admin too: Meet integrity is switched off, and there is no Ashby to ask. */
export const REFUSED_TO_EVERYONE = [/^404 GET \/api\/interview-rounds\/[^/]+\/integrity$/, /^503 GET \/api\/integrations\/ashby\/mission-control\/jobs$/];

/** Whose records the lists hold. All three candidates exist; `Mira Own` is the interviewer's own. */
export const EVERYBODY = ['Mira Own', 'Noor Nobody', 'Omar Other'];
export const EVERY_AGENT = ['Agent mine', 'Agent nobody', 'Agent other', 'Suite R1 agent'];

/** What is on the page of a candidate who belongs to somebody else. `null`: the role has no such tab. */
export interface ControlRow { what: string; find: { role?: 'button' | 'link' | 'heading'; name: string | RegExp }; seen: PerRole<boolean> }
const button = (name: string | RegExp) => ({ role: 'button' as const, name });
const words = (name: string | RegExp) => ({ name });
const row = (what: string, find: ControlRow['find'], seen: PerRole<boolean>): ControlRow => ({ what, find, seen });
const ALL = per(true, true, true, true);
const STAFF = per(true, true, true, false);
const FULL = per(true, true, false, false);

export const CANDIDATE_TABS: Array<{ tab: string; name: string; has: PerRole<boolean>; rows: ControlRow[] }> = [
  {
    tab: 'phone', name: 'Phone screening', has: ALL, rows: [
      row('the scorecard', words('Phone summary of Omar Other.'), ALL),
      row('the phone transcript', words('Phone answer of Omar Other.'), per(true, true, false, true)),
      row('the call audio', button('Play'), per(true, true, false, true)),
      row('Hiku’s own review', { role: 'heading', name: /^Hiku.s review$/ }, FULL),
      row('marking it reviewed', button('Mark reviewed'), FULL),
      row('exporting the report', button('Export report'), FULL),
      row('adding to a bucket', button('Add to bucket'), STAFF),
    ],
  },
  {
    tab: 'profile', name: 'Profile', has: STAFF, rows: [
      row('the phone number', words('+91 90000 00012'), FULL),
      row('the notes', words('Staff note on Omar Other.'), STAFF),
      row('moving the booked call', button('Move appointment'), FULL),
      row('cancelling the booked call', button('Cancel appointment'), FULL),
      row('each call’s audio', button('Play recording'), STAFF),
      // Shown to a viewer today, who is refused on use. Out of scope to change; pinned so that it stays known.
      row('a browser screening invite', button('Create invite'), STAFF),
    ],
  },
  {
    tab: 'r1', name: 'R1 interview', has: ALL, rows: [
      row('the way to the R1 review', { role: 'link', name: 'Open R1 review' }, ALL),
      row('granting a retake', button('Grant retake'), FULL),
    ],
  },
];

export const R1_REVIEW: ControlRow[] = [
  row('the R1 transcript', words('R1 answer of Omar Other.'), ALL),
  row('marking it reviewed', button('Mark reviewed'), FULL),
];

/** The Agents page. A viewer's buttons are refused on use, as before. */
export const AGENTS: ControlRow[] = [
  row('the Scorebar', button('Scorebar'), per(true, false, false, false)),
  row('a new agent', button('New agent'), STAFF),
  row('duplicating somebody else’s agent', button('Duplicate agent Agent other (Advisor other)'), STAFF),
  row('archiving somebody else’s agent', button('Archive agent Agent other (Advisor other)'), STAFF),
  row('deleting somebody else’s agent', button('Delete agent Agent other (Advisor other)'), STAFF),
];

/**
 * Calls made straight to the API with the person's own token, past anything the pages hide. A write is sent
 * an empty body: 400 means the role was let in and only the body was refused, so nothing changes.
 */
export interface CallRow { why: string; method: 'GET' | 'POST' | 'PATCH' | 'PUT'; address: string; body?: object; status: PerRole<number> }
const call = (why: string, method: CallRow['method'], address: string, status: PerRole<number>): CallRow => ({ why, method, address, status, ...(method === 'GET' ? {} : { body: {} }) });
const { candidate, session, r1session, round, attempt, role, appointment, link, thread } = THEIRS;

export const CALLS: Record<string, CallRow[]> = {
  'somebody else’s candidate': [
    call('the candidate', 'GET', `/api/candidates/${candidate}`, per(200, 200, 200, 200)),
    call('the phone transcript', 'GET', `/api/screening/${session}`, per(200, 200, 403, 200)),
    call('the call’s audio', 'GET', `/api/recordings/${session}/download`, per(200, 200, 200, 200)),
    call('one leg’s audio', 'GET', `/api/recordings/attempts/${attempt}/download`, per(200, 200, 200, 200)),
    call('the calls made', 'GET', `/api/candidates/${candidate}/phone-attempts`, per(200, 200, 200, 200)),
    call('Hiku’s own review', 'GET', `/api/candidates/${candidate}/hiku-review`, per(200, 200, 403, 403)),
    call('the TA’s decision', 'GET', `/api/candidates/${candidate}/ta-feedback`, per(200, 200, 403, 403)),
    call('their WhatsApp', 'GET', `/api/candidates/${candidate}/whatsapp`, per(200, 200, 200, 403)),
    call('the notes', 'GET', `/api/notes?candidate_id=${candidate}`, per(200, 200, 200, 403)),
    call('the appeals', 'GET', `/api/appeals?candidate_id=${candidate}`, per(200, 200, 200, 403)),
    call('booking a call', 'POST', `/api/candidates/${candidate}/phone-appointments`, per(400, 400, 403, 403)),
  ],
  'R1, agents and the calendar': [
    call('the R1 rounds', 'GET', `/api/candidates/${candidate}/interview-rounds`, per(200, 200, 200, 200)),
    call('the R1 review', 'GET', `/api/interview-rounds/${round}/review`, per(200, 200, 200, 200)),
    call('the R1 recording', 'GET', `/api/interview-rounds/${round}/recording?session_id=${r1session}`, per(200, 200, 200, 200)),
    call('the staff trial switch', 'PUT', `/api/interview-rounds/meet-bookings/${candidate}/staff-trial`, per(400, 400, 403, 403)),
    call('somebody else’s agent', 'GET', `/api/roles/${role}`, per(200, 200, 200, 403)),
    call('its scorecard', 'GET', `/api/scorecards/roles/${role}/scorecard`, per(200, 200, 403, 403)),
    call('the metrics to pick from', 'GET', '/api/scorecards/metrics', per(200, 200, 403, 403)),
    call('the calendar', 'GET', '/api/phone/calendar?from=2026-01-01T18:30:00.000Z&to=2026-01-08T18:30:00.000Z', per(200, 200, 403, 403)),
    call('moving a booked call', 'PATCH', `/api/phone/appointments/${appointment}`, per(400, 400, 403, 403)),
    call('Ask Hiku', 'GET', '/api/hiku/health', per(200, 200, 404, 403)),
    call('the Priority assistant on Candidates', 'GET', '/api/ta-pending-agent', per(200, 200, 403, 403)),
    call('starting one of its runs', 'POST', '/api/ta-pending-agent/runs', per(400, 400, 403, 403)),
  ],
  'the hidden pages': [
    call('Business impact', 'GET', '/api/impact/summary', per(200, 403, 403, 403)),
    call('Business impact’s list', 'GET', '/api/impact/candidates', per(400, 403, 403, 403)),
    call('Calibration', 'GET', '/api/calibration/rows', per(200, 403, 403, 403)),
    call('Calibration’s filters', 'GET', '/api/calibration/facets', per(200, 403, 403, 403)),
    call('one Calibration row', 'GET', `/api/calibration/applications/${link}`, per(404, 403, 403, 403)),
    call('WhatsApp', 'GET', '/api/whatsapp/overview', per(200, 403, 200, 403)),
    call('the chats', 'GET', '/api/whatsapp/conversations', per(200, 403, 200, 403)),
    call('one chat', 'GET', `/api/whatsapp/conversations/${thread}`, per(200, 403, 200, 403)),
    call('may I reply', 'GET', `/api/whatsapp/conversations/${thread}/reply-state`, per(200, 403, 200, 403)),
    call('questions to answer', 'GET', '/api/whatsapp/questions', per(200, 403, 200, 403)),
    call('approved answers', 'GET', '/api/whatsapp/answers', per(200, 403, 200, 403)),
    call('the reply switch', 'GET', '/api/whatsapp/staff-reply/settings', per(200, 403, 200, 403)),
    call('whom Lexy may invite', 'GET', '/api/whatsapp/lexy/eligible', per(400, 403, 403, 403)),
    call('replying', 'POST', `/api/whatsapp/conversations/${thread}/reply`, per(400, 403, 403, 403)),
    call('handing back to the bot', 'POST', `/api/whatsapp/conversations/${thread}/handback`, per(200, 403, 403, 403)),
    // The candidate page sends these, so the WhatsApp page being hidden does not close it.
    call('Lexy’s invites', 'POST', '/api/whatsapp/lexy/invites', per(400, 400, 403, 403)),
  ],
  'the admin’s': [
    call('the members', 'GET', '/api/admin/members', per(200, 403, 403, 403)),
    call('the access list', 'GET', '/api/admin/allowlist', per(200, 403, 403, 403)),
    call('the audit log', 'GET', '/api/admin/audit', per(200, 403, 403, 403)),
    call('a new Scorebar metric', 'POST', '/api/scorecards/metrics', per(400, 403, 403, 403)),
    call('Bot knowledge', 'GET', '/api/bot-knowledge/overview', per(200, 403, 403, 403)),
    call('what the bots know', 'GET', '/api/bot-knowledge/items', per(200, 403, 403, 403)),
    call('writing what the bots know', 'POST', '/api/bot-knowledge/items', per(400, 403, 403, 403)),
    call('who may use Bot knowledge', 'PUT', '/api/bot-knowledge/settings', per(400, 403, 403, 403)),
    // M067: the server setting is off here, so an admin is told so and everybody else is refused before that.
    call('the sources the bots read', 'GET', '/api/bot-knowledge/sources', per(503, 403, 403, 403)),
    call('adding a source', 'POST', '/api/bot-knowledge/sources/link', per(503, 403, 403, 403)),
    call('the Sources switch', 'PUT', '/api/bot-knowledge/sources/switch', per(503, 403, 403, 403)),
    call('Hiku’s change log', 'GET', '/api/hiku/changes', per(200, 404, 404, 403)),
    call('Hiku’s database reads', 'POST', '/api/hiku/reads/db-query', per(400, 404, 403, 403)),
    call('Hiku’s email drafts', 'POST', '/api/hiku/email-draft', per(400, 404, 403, 403)),
  ],
  'what no page calls, which keeps its old limits': [
    call('data requests, somebody else’s', 'GET', `/api/dsar/candidate/${candidate}`, per(200, 403, 403, 403)),
    call('data requests, the interviewer’s own', 'GET', `/api/dsar/candidate/${MINE.candidate}`, per(200, 200, 403, 403)),
    call('running a data export, somebody else’s', 'POST', `/api/dsar/${idOf('dsar', 'other')}/export`, per(200, 403, 403, 403)),
    call('the CSV, somebody else’s', 'GET', `/api/export/${candidate}/csv`, per(200, 403, 403, 403)),
    call('the CSV, the interviewer’s own', 'GET', `/api/export/${MINE.candidate}/csv`, per(200, 200, 403, 403)),
    call('the phone test gate', 'POST', `/api/candidates/${candidate}/phone-test-gate`, per(400, 403, 403, 403)),
    call('the old way to book', 'POST', '/api/phone/appointments', per(400, 403, 403, 403)),
    // A move from `screened` to `screened` is never allowed (400), so this one is safe to send too.
    { ...call('a status by hand, somebody else’s', 'POST', `/api/notes/${candidate}/status`, per(400, 403, 403, 403)), body: { status: 'screened' } },
  ],
};
