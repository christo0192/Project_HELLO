/**
 * M056: the pass that lets Ask Hiku use an admin-only route for an interviewer.
 *
 * Ask Hiku's tools call HIKU's own routes over loopback with the signed-in user's own bearer. An interviewer
 * has every Ask Hiku tool an admin has (owner 2026-12-22), but some of those tools read or write through
 * routes that stay admin-only when a person calls them directly. For exactly those routes, the route client
 * (lib/hiku/route-client.ts) issues ONE TICKET per request, and the middleware below, which app.ts runs right
 * after sign-in, uses it up:
 *
 *  - Only a route in HIKU_TICKET_ROUTES can have a ticket. The list is written out by hand and a test holds it
 *    to what the tools really call. A route that adds people, changes a role or hands records over is never on it.
 *  - A ticket is random, lives in this process's memory only (as a digest), names one user, one method and one
 *    full path with its query, lasts HIKU_TICKET_TTL_MS at most, and is forgotten when the request ends.
 *  - It is used up by the first request that presents it, whether or not that request is the right one.
 *  - It counts only for an active interviewer who is not a shared viewer. The person's role never changes: what
 *    a good ticket sets is a private mark on the request object, which nothing outside this file can set.
 *  - The header is taken off the request before any router runs, and the ticket's value is never logged, put in
 *    an audit row, an error or an answer, or shown to the model.
 *
 * lib/rbac.ts and lib/audit.ts import this file, so it imports nothing of HIKU's but types.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const HIKU_TICKET_HEADER = 'x-hiku-ticket';
/** Longer than the route client waits for an answer (HIKU_LOOPBACK_TIMEOUT_MS), which is when it is withdrawn. */
export const HIKU_TICKET_TTL_MS = 20_000;
/** Tickets alive at once in this process; past it none is issued and the route answers its ordinary refusal. */
export const HIKU_TICKET_MAX_LIVE = 1_000;

export interface HikuTicketRoute {
  readonly method: 'GET' | 'POST';
  readonly template: string;
}

const MISSION_CONTROL = '/api/integrations/ashby/mission-control';
const route = (method: HikuTicketRoute['method'], template: string): HikuTicketRoute => Object.freeze({ method, template });

/** Every admin-only route an Ask Hiku tool calls, each with the tools that need it. Nothing else. */
export const HIKU_TICKET_ROUTES: readonly HikuTicketRoute[] = Object.freeze([
  route('GET', '/api/admin/audit'), // audit.recent
  route('GET', '/api/admin/r1/usage'), // lexy.usage
  route('GET', '/api/admin/r1/settings'), // lexy.settings
  route('GET', '/api/recordings/health'), // recordings.health
  route('POST', '/api/phone/halt'), // dialler.pause_all
  route('POST', '/api/phone/halt/clear'), // dialler.resume
  route('POST', '/api/scorecards/metrics'), // scorebar.create_metric
  route('GET', '/api/impact/summary'), // report.job_week, report.stakeholder_summary
  route('GET', `${MISSION_CONTROL}/jobs`), // ashby.list_jobs, ashby.create_mapping, ashby.map_ai_interview, ashby.enable_mapping
  route('GET', `${MISSION_CONTROL}/jobs/:externalJobId/stages`), // ashby.job_stages and the same cards
  route('POST', `${MISSION_CONTROL}/mappings`), // ashby.create_mapping
  route('POST', `${MISSION_CONTROL}/mappings/interview`), // ashby.map_ai_interview
  route('POST', `${MISSION_CONTROL}/mappings/:id/pause`), // ashby.pause_mapping
  route('POST', `${MISSION_CONTROL}/mappings/:id/resume`), // ashby.enable_mapping
  route('POST', `${MISSION_CONTROL}/mappings/:id/backlog/preview`), // ashby.backlog_preview
  route('POST', '/api/hiku/reads/db-query'), // db.query
  route('POST', '/api/hiku/reads/ashby'), // ashby.read
  route('POST', '/api/hiku/email-draft'), // ashby.email_draft
  route('GET', '/api/hiku/changes'), // changes.list
  route('POST', '/api/hiku/writes/note/preview'), // ashby.add_note
  route('POST', '/api/hiku/writes/note'), // ashby.add_note
  route('POST', '/api/hiku/writes/note/check'), // ashby.add_note
  route('POST', '/api/hiku/writes/move/preview'), // ashby.move_stage
  route('POST', '/api/hiku/writes/move'), // ashby.move_stage
  route('POST', '/api/hiku/writes/move/check'), // ashby.move_stage
]);

const patterns = HIKU_TICKET_ROUTES.map(({ method, template }) => ({
  method: method as string,
  path: new RegExp(`^${template.split('/').map((part) => (part.startsWith(':') ? '[^/]+' : part)).join('/')}$`),
}));

/** Whether a request line (`/path?query`) is a route on the list. */
function listed(method: string, pathWithQuery: string): boolean {
  const path = pathWithQuery.split('?', 1)[0];
  return patterns.some((p) => p.method === method && p.path.test(path));
}

interface LiveTicket {
  digest: Buffer;
  userId: string;
  method: string;
  /** The full path with its query, exactly as the request must carry it. */
  target: string;
  expiresAt: number;
}

/** By the ticket's public half. The other half is kept only as a digest. */
const live = new Map<string, LiveTicket>();
const TICKET_RE = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const digestOf = (half: string): Buffer => createHash('sha256').update(half).digest();

export interface IssuedHikuTicket {
  /** The header's value. Goes into the one request and nowhere else. */
  readonly value: string;
  /** Forget it (the request ended). Safe to call after it was used. */
  release(): void;
}

/** One ticket for one request, or null when the route is not on the list or too many are alive. */
export function issueHikuTicket(want: { userId: string; method: string; template: string; target: string }): IssuedHikuTicket | null {
  if (!want.userId || !HIKU_TICKET_ROUTES.some((r) => r.method === want.method && r.template === want.template)) return null;
  if (!listed(want.method, want.target)) return null;
  const now = Date.now();
  if (live.size >= HIKU_TICKET_MAX_LIVE) for (const [id, t] of live) if (t.expiresAt <= now) live.delete(id);
  if (live.size >= HIKU_TICKET_MAX_LIVE) return null;
  const id = randomBytes(16).toString('base64url');
  const half = randomBytes(32).toString('base64url');
  live.set(id, { digest: digestOf(half), userId: want.userId, method: want.method, target: want.target, expiresAt: now + HIKU_TICKET_TTL_MS });
  return { value: `${id}.${half}`, release: () => { live.delete(id); } };
}

/** The mark a good ticket leaves. Not exported: only `hikuTicketGate` can set it. */
const marked = new WeakSet<object>();

/** True when this request is Ask Hiku's own call for an interviewer, proved by a ticket for exactly this route. */
export function cameThroughHiku(req: object): boolean {
  return marked.has(req);
}

/** Takes the header off the request, so that no handler, log or proxy call can see it. */
function takeHeader(req: Request): string | undefined {
  const value = req.headers[HIKU_TICKET_HEADER];
  if (value === undefined) return undefined;
  delete req.headers[HIKU_TICKET_HEADER];
  const raw = req.rawHeaders ?? [];
  for (let i = raw.length - 2; i >= 0; i -= 2) if (raw[i].toLowerCase() === HIKU_TICKET_HEADER) raw.splice(i, 2);
  return typeof value === 'string' ? value : undefined;
}

/**
 * Runs right after sign-in, before anything else looks at the request. Uses the ticket up and, when all of it
 * matches, marks the request. It never answers: a request with a bad ticket goes on as one with no ticket.
 */
export function hikuTicketGate(req: Request, _res: Response, next: NextFunction): void {
  const parts = TICKET_RE.exec(takeHeader(req) ?? '');
  const ticket = parts ? live.get(parts[1]) : undefined;
  if (parts && ticket) {
    live.delete(parts[1]);
    const user = req.authUser;
    if (timingSafeEqual(digestOf(parts[2]), ticket.digest)
      && Date.now() < ticket.expiresAt
      && user?.active === true && user.shared !== true && user.appRole === 'interviewer'
      && user.id === ticket.userId && req.method === ticket.method && req.originalUrl === ticket.target
      && listed(req.method, req.originalUrl)) marked.add(req);
  }
  next();
}
