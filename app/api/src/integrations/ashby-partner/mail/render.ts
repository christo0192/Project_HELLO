/**
 * ashby-partner/mail/render.ts — the HIKU invitation mail (M042 part B, S2; design 4.6). Pure.
 *
 * VARIABLES AND THEIR RULES
 *   company     required: the column pattern of `partner_connections.company_display_name`
 *               (operator-set, never from Ashby). The ONLY variable in the subject.
 *   first_name  optional: the first word of `candidates.name` if it matches a letters-only pattern
 *               and looks like no link (LINKISH); else the greeting is "Hello,".
 *   job         optional: `partner_assessments.job_name` if it matches its pattern and looks like no
 *               link (no `://`, `www.`, `@`, or `.` followed by two letters); else the sentence drops it.
 *   email       required: the invitation address (`invite_email`, ruling R2); the partner API's
 *               EMAIL_RE plus no `<>"',;` and no control or format character.
 *   link        required: built by code (invite-token.ts) and checked against its own pattern.
 *   deadline    partner origin: `invite_expires_at` as an IST date ("Tuesday 15 December 2026");
 *               home origin: "within N days" from `invite_ttl_hours`.
 * A required value outside its rule refuses the whole mail (`render_refused`, with the field name, a
 * closed word). Every variable is HTML-escaped in the HTML part. No value is ever logged here.
 */

import { PARTNER_INVITE_LINK_PATTERN } from '../invite-token.js';

export const HIKU_COMPANY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 &.,'()-]{0,79}$/;
const FIRST_NAME_PATTERN = /^[\p{L}][\p{L}\p{M} .'-]{0,39}$/u;
const JOB_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} &/(),.'+-]{0,79}$/u;
/** `integrations/ashby-partner/schemas.ts` EMAIL_RE. */
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{1,63}$/;
const EMAIL_FORBIDDEN = /[<>"',;\p{Cc}\p{Cf}]/u;
/**
 * Text a mail client could turn into a link: a scheme, `www.`, an `@`, or a dot followed by two or more
 * letters (`evil.example`). Refused in the optional variables (a tightening of design 4.6: "J.R."
 * passes, "Node.js" drops the job name).
 */
const LINKISH = /:\/\/|www\.|@|\.\p{L}{2,}/iu;

export type InviteDeadline =
  | { kind: 'date'; expiresAt: string }
  | { kind: 'days'; days: number };

export interface InviteMailInput {
  company: string;
  /** The candidate's full name as stored (only its first word may be used). */
  candidateName: string | null;
  jobName: string | null;
  email: string;
  link: string;
  deadline: InviteDeadline;
}

export type RenderRefusedField = 'company' | 'email' | 'link' | 'deadline';

export type InviteMailRender =
  | { ok: true; subject: string; html: string; text: string }
  | { ok: false; code: 'render_refused'; field: RenderRefusedField };

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The usable first name, or null (the greeting is then "Hello,"). */
export function usableFirstName(candidateName: string | null): string | null {
  if (typeof candidateName !== 'string') return null;
  const first = candidateName.normalize('NFC').trim().split(/\s+/)[0] ?? '';
  return FIRST_NAME_PATTERN.test(first) && !LINKISH.test(first) ? first : null;
}

/** The usable job name, or null (the sentence then drops it). */
export function usableJobName(jobName: string | null): string | null {
  if (typeof jobName !== 'string') return null;
  const job = jobName.normalize('NFC').trim();
  if (!JOB_PATTERN.test(job)) return null;
  return LINKISH.test(job) ? null : job;
}

export function usableEmail(email: string): boolean {
  return typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email) && !EMAIL_FORBIDDEN.test(email);
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
const IST_OFFSET_MS = 330 * 60_000;

/** `Tuesday 15 December 2026` in India Standard Time, or null for an unusable instant. */
export function formatIstDate(iso: string): string | null {
  if (typeof iso !== 'string' || iso.length > 64) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  // IST has no daylight saving: a fixed +05:30 offset is exact.
  const d = new Date(ms + IST_OFFSET_MS);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The home "within N days" from `invite_ttl_hours` (24 to 336), or null. */
export function ttlDays(ttlHours: number): number | null {
  if (!Number.isInteger(ttlHours) || ttlHours < 24 || ttlHours > 336) return null;
  return Math.floor(ttlHours / 24);
}

export function renderInviteMail(input: InviteMailInput): InviteMailRender {
  const company = typeof input.company === 'string' ? input.company : '';
  if (!HIKU_COMPANY_PATTERN.test(company)) return { ok: false, code: 'render_refused', field: 'company' };
  if (!usableEmail(input.email)) return { ok: false, code: 'render_refused', field: 'email' };
  if (typeof input.link !== 'string' || !PARTNER_INVITE_LINK_PATTERN.test(input.link)) {
    return { ok: false, code: 'render_refused', field: 'link' };
  }
  let deadlineText: string;
  let deadlineHtml: string;
  if (input.deadline?.kind === 'date') {
    const date = formatIstDate(input.deadline.expiresAt);
    if (date === null) return { ok: false, code: 'render_refused', field: 'deadline' };
    deadlineText = `Please book by ${date}. After that the link stops working. If you need more time, contact the ${company} hiring team.`;
    deadlineHtml = `Please book by ${escapeHtml(date)}. After that the link stops working. If you need more time, contact the ${escapeHtml(company)} hiring team.`;
  } else if (input.deadline?.kind === 'days' && Number.isInteger(input.deadline.days)
    && input.deadline.days >= 1 && input.deadline.days <= 14) {
    // Home invitation: plain /book keeps working after the invitation expires (ruling R8), so this
    // variant does not say the link stops working.
    const n = input.deadline.days;
    const within = `within ${n} ${n === 1 ? 'day' : 'days'}`;
    deadlineText = `Please book ${within}. If you need more time, contact the ${company} hiring team.`;
    deadlineHtml = `Please book ${within}. If you need more time, contact the ${escapeHtml(company)} hiring team.`;
  } else {
    return { ok: false, code: 'render_refused', field: 'deadline' };
  }

  const firstName = usableFirstName(input.candidateName);
  const job = usableJobName(input.jobName);
  const email = input.email;
  const link = input.link;

  const greetingText = firstName === null ? 'Hello,' : `Hello ${firstName},`;
  const greetingHtml = firstName === null ? 'Hello,' : `Hello ${escapeHtml(firstName)},`;
  const inviteText = job === null
    ? `${company} has invited you to the next step of your application: an interview with Lexy on HIKU.`
    : `${company} has invited you to the next step of your application for the ${job} role: an interview with Lexy on HIKU.`;
  const inviteHtml = job === null
    ? `${escapeHtml(company)} has invited you to the next step of your application: an interview with Lexy on HIKU.`
    : `${escapeHtml(company)} has invited you to the next step of your application for the ${escapeHtml(job)} role: an interview with Lexy on HIKU.`;

  const subject = `Book your HIKU interview for ${company}`;

  const text = [
    greetingText,
    '',
    inviteText,
    '',
    `Lexy is an AI interviewer, not a person. The interview takes place on Google Meet, includes a mock call, and is recorded so that the ${company} hiring team can review it.`,
    '',
    'BOOK YOUR INTERVIEW',
    'Open this link and pick a time that suits you (times are in India Standard Time):',
    link,
    '',
    `*** When you book, enter this email address: ${email} ***`,
    '*** It must be the same address this email was sent to. If you use a different address, the booking page will not find your invitation. ***',
    '',
    'The booking page also asks for your full name and your mobile number, shows the interview notice, and asks you to agree to it and to confirm that you are located in India.',
    '',
    deadlineText,
    '',
    'AFTER YOU BOOK',
    'Lexy sends a calendar invite with the Google Meet link to this email address. It also has your personal link to move or cancel the interview.',
    'To join, use a laptop, or a phone with the Chrome browser. You do not need a Google account. Allow microphone access when your browser asks, and join from a quiet place.',
    '',
    'Please do not forward this email. The link in it is for you only.',
    '',
    `Questions? Contact the ${company} hiring team that is handling your application. Replies to this email are not read.`,
    '',
    `HIKU sends this email on behalf of ${company}.`,
    '',
  ].join('\n');

  const c = escapeHtml(company);
  const l = escapeHtml(link);
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Book your HIKU interview</title></head>',
    '<body style="margin:0;padding:24px;background:#ffffff;color:#1a1a1a;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5">',
    '  <div style="max-width:560px;margin:0 auto">',
    `    <p>${greetingHtml}</p>`,
    `    <p>${inviteHtml}</p>`,
    `    <p>Lexy is an AI interviewer, not a person. The interview takes place on Google Meet, includes a mock call, and is recorded so that the ${c} hiring team can review it.</p>`,
    '    <h2 style="font-size:18px;margin:24px 0 8px">Book your interview</h2>',
    '    <p>Pick a time that suits you (times are in India Standard Time):</p>',
    `    <p><a href="${l}" style="display:inline-block;padding:12px 20px;background:#1a56db;color:#ffffff;text-decoration:none;border-radius:6px">Book my interview</a></p>`,
    `    <p style="font-size:14px;color:#444">If the button does not work, copy this link into your browser:<br>${l}</p>`,
    `    <p style="padding:12px;border:2px solid #1a1a1a;border-radius:6px"><strong>When you book, enter this email address: ${escapeHtml(email)}. It must be the same address this email was sent to. If you use a different address, the booking page will not find your invitation.</strong></p>`,
    '    <p>The booking page also asks for your full name and your mobile number, shows the interview notice, and asks you to agree to it and to confirm that you are located in India.</p>',
    `    <p>${deadlineHtml}</p>`,
    '    <h2 style="font-size:18px;margin:24px 0 8px">After you book</h2>',
    '    <p>Lexy sends a calendar invite with the Google Meet link to this email address. It also has your personal link to move or cancel the interview.</p>',
    '    <p>To join, use a laptop, or a phone with the Chrome browser. You do not need a Google account. Allow microphone access when your browser asks, and join from a quiet place.</p>',
    '    <p>Please do not forward this email. The link in it is for you only.</p>',
    `    <p>Questions? Contact the ${c} hiring team that is handling your application. Replies to this email are not read.</p>`,
    `    <p style="font-size:13px;color:#555">HIKU sends this email on behalf of ${c}.</p>`,
    '  </div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');

  return { ok: true, subject, html, text };
}
