/**
 * The files of the page a signed-in person opens, asked for while their access is still being checked.
 *
 * A page's files say nothing about anybody and the server decides about every read, so they need not wait for
 * GET /api/me: the two run side by side. Listed are only pages that every staff role can open. The files of the
 * others (Ask Hiku, Calibration, the Lexy bots, Bot knowledge, the admin pages) wait for the answer as before,
 * so nobody without such a page downloads it.
 *
 * The staff frame waits for both, the answer and the files (`useFirstFilesHere`), behind the panel of the access
 * check. A file that does not load is left to lib/lazy-page.ts. Chromium remembers a failed `import()`, so that
 * means its one reload of the tab, or the message with a Reload button.
 */
import { useSyncExternalStore } from 'react';
import { pageFile, type PageFile } from './lazy-page';
import { browserPrefetchEnvironment } from './query/intent';

export const loadLayout = pageFile(() => import('../components/Layout'));
export const loadDashboardPage = pageFile(() => import('../pages/DashboardPage'));
export const loadCandidatesPage = pageFile(() => import('../pages/CandidatesPage'));
export const loadCandidateDetailPage = pageFile(() => import('../pages/CandidateDetailPage'));
export const loadRolesPage = pageFile(() => import('../pages/RolesPage'));
export const loadR1InterviewsPage = pageFile(() => import('../pages/R1InterviewsPage'));
export const loadR1MeetBookingsPage = pageFile(() => import('../pages/R1MeetBookingsPage'));
export const loadR1ReviewPage = pageFile(() => import('../pages/R1ReviewPage'));
export const loadBucketPage = pageFile(() => import('../pages/BucketPage'));
export const loadPhoneCalendarPage = pageFile(() => import('../pages/PhoneCalendarPage'));

const PAGES: ReadonlyArray<readonly [RegExp, PageFile]> = [
  // `/` leads to the dashboard (PostAuthLanding), also after the return from Google.
  [/^\/(?:dashboard)?$/, loadDashboardPage],
  [/^\/candidates$/, loadCandidatesPage],
  [/^\/candidates\/[^/]+$/, loadCandidateDetailPage],
  [/^\/roles$/, loadRolesPage],
  [/^\/interviews$/, loadR1InterviewsPage],
  [/^\/interviews\/meet-bookings$/, loadR1MeetBookingsPage],
  [/^\/interviews\/[^/]+$/, loadR1ReviewPage],
  [/^\/buckets(?:\/[^/]+)?$/, loadBucketPage],
  [/^\/phone-calendar$/, loadPhoneCalendarPage],
];
/** Pages without the staff frame: everything public, and the one review page Ashby links to. */
const NO_FRAME = /^\/(?:login|mfa|unauthorized|shared-only|privacy-notice|candidate|book|status|appeal|ashby)(?:\/|$)/;

/** The files an address needs: the staff frame and, where every staff role has the page, the page. */
export function filesFor(pathname: string): PageFile[] {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  if (NO_FRAME.test(path)) return [];
  const page = PAGES.find(([address]) => address.test(path));
  return page ? [loadLayout, page[1]] : [loadLayout];
}

// ── The first page ───────────────────────────────────────────────────

/** The longest the frame waits for the files; after that the page's own loading state takes over. */
export const FILES_WAIT_MS = 5_000;

let here = true;
const waiting = new Set<() => void>();
const subscribe = (changed: () => void) => {
  waiting.add(changed);
  return () => { waiting.delete(changed); };
};

/** False from `loadFirstPage` until its files are here, have failed, or took too long. */
export function useFirstFilesHere(): boolean {
  return useSyncExternalStore(subscribe, () => here);
}

/** Called once a session is known, before the server has said who the person is. */
export function loadFirstPage(pathname: string = window.location.pathname): void {
  const files = filesFor(pathname);
  if (files.length === 0) return;
  const arrived = () => {
    window.clearTimeout(timer);
    if (here) return;
    here = true;
    for (const changed of waiting) changed();
  };
  here = false;
  const timer = window.setTimeout(arrived, FILES_WAIT_MS);
  void Promise.allSettled(files.map((file) => file())).then(arrived);
}

// ── The next pages ───────────────────────────────────────────────────

/** How long the page is left alone before anything is loaded beside it. */
export const WARM_AFTER_MS = 3_000;

/**
 * The two pages people move to most, some seconds after the frame is on the screen and when the browser is idle,
 * so that the first click on them is as quick as before. Not offline, and not for a person who asked their
 * browser to save data.
 */
export function warmStaffPages(pages: readonly PageFile[] = [loadCandidatesPage, loadRolesPage]): () => void {
  if (browserPrefetchEnvironment().saveData) return () => undefined;
  let idle: number | undefined;
  const run = () => {
    if (navigator.onLine === false) return;
    for (const file of pages) if (!file.now) void file().catch(() => undefined);
  };
  const timer = window.setTimeout(() => {
    // Safari has no idle callback.
    if (typeof window.requestIdleCallback === 'function') idle = window.requestIdleCallback(run, { timeout: 10_000 });
    else run();
  }, WARM_AFTER_MS);
  return () => {
    window.clearTimeout(timer);
    if (idle !== undefined) window.cancelIdleCallback(idle);
  };
}
