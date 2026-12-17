/**
 * The route catalogue: every recruiter/admin screen the harness visits.
 *
 * One list drives both the check suite (app.e2e.ts) and the screenshot run
 * (shots.e2e.ts), so a route added here is automatically checked AND
 * captured. `heading` is the page's `<h1>`; `landmark` is a second piece of
 * content that only renders once the route's DATA has arrived, so "the
 * heading showed" cannot pass on a page whose requests all failed.
 */

import {
  ABANDONED_CANDIDATE_ID,
  DIALED_CANDIDATE_ID,
  LEGACY_CANDIDATE_ID,
  LEGACY_SESSION_ID,
  R1_CANDIDATE_ID,
  R1_ROUND_ID,
  SCOPED_REVIEW_LINK_ID,
  STAR_CANDIDATE_ID,
  V2_SESSION_ID,
} from './data';
import type { Dataset } from './data';
import { HIKU_CONVERSATION_ID, enableHiku } from './hiku';

export interface RouteCase {
  /** File-safe slug; also the screenshot name. */
  name: string;
  path: string;
  /** Accessible name of the page's `<h1>`. */
  heading: string | RegExp;
  /** Text that proves the route's data rendered. */
  landmark: string | RegExp;
  /** Where the app must end up, when the route redirects. */
  finalPath?: RegExp;
  /**
   * A known app defect, PINNED: instead of the route's normal checks the
   * test asserts this exact failure (see `KnownDefect`). Remove the flag in
   * the PR that fixes the defect — the pinned test goes red until you do.
   */
  knownIssue?: KnownDefect;
  /** Change the synthetic world before the page opens (e.g. give the user the Ask Hiku chat). */
  prepare?: (db: Dataset) => void;
}

/**
 * A pinned app defect. The route's test asserts that the page crashes into
 * the error boundary WITH THIS console error — and nothing else: the error is
 * cleared only after it has been seen, and the usual "no other console
 * errors, no unmocked call, no external request" checks still run.
 *
 * So the test goes red both when the defect is FIXED (no error boundary, no
 * matching error → delete the flag) and when the route breaks some OTHER way
 * (a different crash, an auth redirect, a new unmocked call). This replaces
 * `test.fail`, which accepted ANY failure and so could not tell those apart.
 */
export interface KnownDefect {
  /** What is broken, and where — shown as the test's annotation. */
  reason: string;
  /** Matches the console error the crash logs, and only that one. */
  consoleError: RegExp;
}

/** What `ErrorBoundary` (src/components/ErrorBoundary.tsx) renders in its `role="alert"`. */
export const ERROR_BOUNDARY_TEXT = 'Something went wrong loading this page';

export const ROUTES: RouteCase[] = [
  { name: 'root-redirect', path: '/', heading: 'Dashboard', landmark: 'Recent candidates', finalPath: /\/dashboard$/ },
  { name: 'dashboard', path: '/dashboard', heading: 'Dashboard', landmark: 'Recent candidates' },
  { name: 'candidates', path: '/candidates', heading: 'Candidates', landmark: 'Meera Iyer' },
  { name: 'candidates-filtered', path: '/candidates?group=borderline', heading: 'Candidates', landmark: 'Diego Ferreira' },
  // Free-text search (`?q=`), client-side over the loaded list.
  { name: 'candidates-search', path: '/candidates?q=diego', heading: 'Candidates', landmark: 'Diego Ferreira' },
  // Case- and accent-insensitive: "lucia" finds "Lucía Fernández".
  { name: 'candidates-search-diacritic', path: '/candidates?q=lucia', heading: 'Candidates', landmark: 'Lucía Fernández' },
  // Search composes with the status filter; the badge carries the dial count
  // (stored status "queued", two dials reached the phone).
  { name: 'candidates-search-queued', path: '/candidates?status=queued&q=vikram', heading: 'Candidates', landmark: 'In process (dialed 2)' },
  // A phone outcome is its own, filterable status key.
  { name: 'candidates-abandoned', path: '/candidates?status=abandoned_no_answer', heading: 'Candidates', landmark: 'Lucía Fernández' },
  { name: 'candidate-detail', path: `/candidates/${STAR_CANDIDATE_ID}?tab=profile`, heading: 'Meera Iyer', landmark: 'Screening cycle 1' },
  // Mid-cycle: the attempt history shows a lease-reclaimed "Call interrupted"
  // leg with a pre-consent recording, and an infra-deferred "Not placed" one.
  { name: 'candidate-detail-dialed', path: `/candidates/${DIALED_CANDIDATE_ID}`, heading: 'Vikram Pillai', landmark: 'Call interrupted' },
  { name: 'candidate-detail-abandoned', path: `/candidates/${ABANDONED_CANDIDATE_ID}`, heading: 'Lucía Fernández', landmark: 'No response' },
  { name: 'candidate-detail-legacy', path: `/candidates/${LEGACY_CANDIDATE_ID}?tab=profile`, heading: 'Rohan Deshpande', landmark: 'Moved to technical round.' },
  { name: 'candidate-detail-r1', path: `/candidates/${R1_CANDIDATE_ID}?tab=r1`, heading: 'Naveen Kapoor', landmark: 'Open R1 review' },
  // The R1 queue, in each view that has rows of its own.
  { name: 'r1-interviews', path: '/interviews', heading: 'R1 interviews', landmark: 'Naveen Kapoor' },
  { name: 'r1-interviews-all', path: '/interviews?view=all', heading: 'R1 interviews', landmark: 'Tanvi Joshi' },
  // Meet bookings (M034 S10, dark), as the page opens: from today on. A status word, shown at both widths.
  { name: 'r1-meet-bookings', path: '/interviews/meet-bookings', heading: 'Meet bookings', landmark: 'No matching candidate' },
  // The R1 review: each tab is its own address, so each is checked and captured.
  { name: 'r1-review-overview', path: `/interviews/${R1_ROUND_ID}?tab=overview`, heading: /Sales Program Advisor role-play/, landmark: 'Check before trusting it' },
  { name: 'r1-review-briefing', path: `/interviews/${R1_ROUND_ID}?tab=briefing`, heading: /Sales Program Advisor role-play/, landmark: 'What the candidate saw' },
  { name: 'r1-review-resume', path: `/interviews/${R1_ROUND_ID}?tab=resume`, heading: /Sales Program Advisor role-play/, landmark: 'Four years of inbound education sales.' },
  { name: 'r1-review-recording', path: `/interviews/${R1_ROUND_ID}?tab=recording`, heading: /Sales Program Advisor role-play/, landmark: 'Hide speakers' },
  // Named by whose screening it is (the candidate's name), never by the
  // session id. Legacy (v1) and role-scorecard (v2) assessments both render:
  // the landmark proves the scorecard itself arrived, not just the shell.
  { name: 'session-legacy', path: `/sessions/${LEGACY_SESSION_ID}`, heading: 'Rohan Deshpande’s screening', landmark: 'Overall score' },
  { name: 'session-v2', path: `/sessions/${V2_SESSION_ID}`, heading: 'Meera Iyer’s screening', landmark: 'Technical depth' },
  { name: 'screening-console', path: `/screening/${V2_SESSION_ID}`, heading: 'Screening with Gopu', landmark: /walk me through your current role/i },
  { name: 'screening-console-legacy', path: `/screening/${LEGACY_SESSION_ID}`, heading: 'Screening with Gopu', landmark: /walk me through your current role/i },
  { name: 'roles', path: '/roles', heading: 'Agents', landmark: 'Senior Backend Engineer' },
  { name: 'phone-calendar', path: '/phone-calendar', heading: 'Phone calendar', landmark: /Meera Iyer|Ananya Chaudhary/ },
  // M052: both WhatsApp bots; the landmark is a switch drawn only once the overview arrived.
  { name: 'whatsapp', path: '/whatsapp', heading: 'WhatsApp', landmark: 'Lexy invites by hand' },
  // Business impact (M031): the invented impact fixture, aggregated by the contract's rules.
  { name: 'impact', path: '/impact', heading: 'Business impact', landmark: 'Christy’s verdict against what happened next' },
  { name: 'mission-control', path: '/mission-control', heading: 'Mission Control', landmark: 'Session status mix' },
  { name: 'mission-control-access', path: '/mission-control#access', heading: 'Mission Control', landmark: 'hiring.lead@example.com' },
  { name: 'mission-control-sessions', path: '/mission-control#sessions', heading: 'Mission Control', landmark: 'Override session status' },
  { name: 'mission-control-quotas', path: '/mission-control#quotas', heading: 'Mission Control', landmark: 'Quota policies' },
  { name: 'mission-control-funnel', path: '/mission-control#funnel', heading: 'Mission Control', landmark: 'Failures by stage' },
  { name: 'mission-control-stages', path: '/mission-control#stages', heading: 'Mission Control', landmark: 'R0 - Online Assessment' },
  { name: 'mission-control-r1', path: '/mission-control#r1', heading: 'Mission Control', landmark: 'R1 allowance used' },
  { name: 'mission-control-audit', path: '/mission-control#audit', heading: 'Mission Control', landmark: 'Audit log' },
  { name: 'mission-control-maintenance', path: '/mission-control#maintenance', heading: 'Mission Control', landmark: 'Change maintenance mode' },
  { name: 'admin-r1-settings', path: '/admin/r1', heading: 'R1 settings', landmark: 'Monthly allowance' },
  { name: 'admin-redirect', path: '/admin', heading: 'Mission Control', landmark: 'Session status mix', finalPath: /\/mission-control$/ },
  { name: 'ashby-mission-control', path: '/ashby-mission-control', heading: 'Ashby Live Jobs', landmark: 'Application workflows' },
  // Ask Hiku (M047 S5): only for a user /api/me gives the chat, so each route turns it on first.
  { name: 'ask-hiku-home', path: '/ask-hiku', heading: 'What do you need?', landmark: 'Senior Backend Engineer screening', prepare: enableHiku },
  { name: 'ask-hiku-chat', path: `/ask-hiku/${HIKU_CONVERSATION_ID}`, heading: 'Senior Backend Engineer screening', landmark: 'Setup progress', prepare: enableHiku },
  { name: 'ashby-scoped-review', path: `/ashby/review/${SCOPED_REVIEW_LINK_ID}`, heading: 'Meera Iyer', landmark: /^Latest screening/ },
];
