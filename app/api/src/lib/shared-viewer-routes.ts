/**
 * M039 revision 2: the ONE choke point for a shared viewer (an organisation Google sign-in with no
 * app role, lib/shared-viewer.ts `createSharedPrincipalCheck`).
 *
 * The global requireAuth (app.ts) lets such a login through as `{ appRole: 'viewer', shared: true }`
 * so it can read the REAL candidate page and the REAL R1 review page. This gate, mounted right after
 * the global requireAuth and before `viewerReadOnly`, then allows it exactly the GET reads those two
 * pages make for the tabs a shared viewer is shown, plus the candidate-bucket entries (six, two of them POST),
 * and nothing else: default deny.
 *
 *   - the method must be the entry's own: GET, and for exactly two bucket entries POST (HEAD, OPTIONS past
 *     CORS and every other write are refused);
 *   - the path must equal one entry, segment by segment: a literal segment exactly, a `:param`
 *     segment a lower-case canonical UUID. No prefixes, no wildcards, no trailing slash. The query
 *     string is not part of the match (each handler validates its own).
 *
 * Anything else is the uniform 403 `authErrorBody(403)`, before any route runs, so no database read.
 * Staff requests (no `shared` flag) pass straight through, untouched.
 */

import type { NextFunction, Request, Response } from 'express';
import { authErrorBody } from './auth.js';

export interface SharedViewerRoute {
  readonly method: 'GET' | 'POST';
  readonly path: string;
}

/**
 * Every read a shared viewer may make. One line of why per entry; the full inventory (which web
 * call needs it, its staff gate today) is in the M039 revision notes.
 */
export const SHARED_VIEWER_ROUTES: readonly SharedViewerRoute[] = Object.freeze([
  // The web's principal and role (every write control already hides for role viewer).
  { method: 'GET', path: '/api/me' },
  // The candidate page itself (phone number stays redacted: the viewer rule).
  { method: 'GET', path: '/api/candidates/:id' },
  // Phone tab: the call recordings list and each session's legs.
  { method: 'GET', path: '/api/candidates/:id/phone-attempts' },
  // Phone tab log header: the "In Ashby" cell.
  { method: 'GET', path: '/api/candidates/:id/ashby-workflow' },
  // R1 interview tab: the rounds (each links to its review).
  { method: 'GET', path: '/api/candidates/:id/interview-rounds' },
  // Phone tab: the transcript and that session's assessment (admin-only for staff; S3 exception).
  { method: 'GET', path: '/api/screening/:id' },
  // Phone tab: a session recording's short-lived playback URL.
  { method: 'GET', path: '/api/recordings/:sessionId/download' },
  // Phone tab: one call's (leg's) recording playback URL.
  { method: 'GET', path: '/api/recordings/attempts/:attemptId/download' },
  // The R1 review page itself (overview, briefing, resume, transcript, evidence).
  { method: 'GET', path: '/api/interview-rounds/:id/review' },
  // R1 review Recording tab: the attempt's recording playback.
  { method: 'GET', path: '/api/interview-rounds/:id/recording' },
  // R1 review Recording tab: the round's notes, read-only.
  { method: 'GET', path: '/api/notes/rounds/:roundId' },
  // Phone tab Notes: one phone screening's notes, read-only, as a round's (0171).
  { method: 'GET', path: '/api/notes/sessions/:sessionId' },
  // Candidate buckets: the shared pages (a bucket shared by email). The list, one bucket, one candidate's chat
  // (read and post), the bell and its "seen". The database decides access from the login's confirmed email.
  { method: 'GET', path: '/api/buckets' },
  { method: 'GET', path: '/api/buckets/:id' },
  { method: 'GET', path: '/api/buckets/:id/candidates/:candidateId/messages' },
  { method: 'POST', path: '/api/buckets/:id/candidates/:candidateId/messages' },
  { method: 'GET', path: '/api/bucket-notifications' },
  { method: 'POST', path: '/api/bucket-notifications/seen' },
].map((route) => Object.freeze(route as SharedViewerRoute)));

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Exact method + path match against SHARED_VIEWER_ROUTES. */
export function isSharedViewerRoute(method: string, path: string): boolean {
  if ((method !== 'GET' && method !== 'POST') || typeof path !== 'string') return false;
  const segments = path.split('/');
  return SHARED_VIEWER_ROUTES.some((route) => {
    if (route.method !== method) return false;
    const pattern = route.path.split('/');
    if (pattern.length !== segments.length) return false;
    return pattern.every((part, i) => {
      const segment = segments[i]!;
      return part.startsWith(':') ? CANONICAL_UUID.test(segment) : part === segment;
    });
  });
}

/** The choke point. Mount once, right after the global requireAuth (app.ts). */
export function sharedViewerGate(req: Request, res: Response, next: NextFunction): void {
  if (req.authUser?.shared !== true) {
    next();
    return;
  }
  if (isSharedViewerRoute(req.method, req.path)) {
    next();
    return;
  }
  res.status(403).json(authErrorBody(403));
}
