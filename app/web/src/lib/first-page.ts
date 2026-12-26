/**
 * The files of the page a signed-in person opens, asked for while their access is still being checked.
 *
 * A page's files say nothing about anybody and the server decides about every read, so they need not wait for
 * GET /api/me: the two run side by side. Listed are only pages that every staff role can open. The files of the
 * others (Ask Hiku, Calibration, the Lexy bots, Bot knowledge, the admin pages) wait for the answer as before,
 * so nobody without such a page downloads it.
 *
 * A file that does not load is left to the page's own loader (lib/lazy-page.ts), which asks again and explains.
 */
import { browserPrefetchEnvironment } from './query/intent';

type Load = () => Promise<unknown>;

export const loadLayout = () => import('../components/Layout');
export const loadCandidatesPage = () => import('../pages/CandidatesPage');
export const loadRolesPage = () => import('../pages/RolesPage');

const PAGES: ReadonlyArray<readonly [RegExp, Load]> = [
  // `/` leads to the dashboard (PostAuthLanding), also after the return from Google.
  [/^\/(?:dashboard)?$/, () => import('../pages/DashboardPage')],
  [/^\/candidates$/, loadCandidatesPage],
  [/^\/candidates\/[^/]+$/, () => import('../pages/CandidateDetailPage')],
  [/^\/roles$/, loadRolesPage],
  [/^\/interviews$/, () => import('../pages/R1InterviewsPage')],
  [/^\/interviews\/meet-bookings$/, () => import('../pages/R1MeetBookingsPage')],
  [/^\/interviews\/[^/]+$/, () => import('../pages/R1ReviewPage')],
  [/^\/buckets(?:\/[^/]+)?$/, () => import('../pages/BucketPage')],
  [/^\/phone-calendar$/, () => import('../pages/PhoneCalendarPage')],
];
/** Pages without the staff frame: everything public, and the one review page Ashby links to. */
const NO_FRAME = /^\/(?:login|mfa|unauthorized|shared-only|privacy-notice|candidate|book|status|appeal|ashby)(?:\/|$)/;

/** The files an address needs: the staff frame and, where every staff role has the page, the page. */
export function filesFor(pathname: string): Load[] {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  if (NO_FRAME.test(path)) return [];
  const page = PAGES.find(([address]) => address.test(path));
  return page ? [loadLayout, page[1]] : [loadLayout];
}

/** Called once a session is known, before the server has said who the person is. */
export function loadFirstPage(pathname: string = window.location.pathname): void {
  for (const load of filesFor(pathname)) void load().catch(() => undefined);
}

/** How long to wait where the browser cannot say that it is idle (Safari). */
export const WARM_AFTER_MS = 3_000;

/**
 * The two pages people move to most, once the first page is on the screen and the browser is idle, so that the
 * first click on them is as quick as before. Not for a person who asked their browser to save data.
 */
export function warmStaffPages(pages: readonly Load[] = [loadCandidatesPage, loadRolesPage]): () => void {
  if (browserPrefetchEnvironment().saveData) return () => undefined;
  const run = () => { for (const load of pages) void load().catch(() => undefined); };
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(run, { timeout: 10_000 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(run, WARM_AFTER_MS);
  return () => window.clearTimeout(id);
}
