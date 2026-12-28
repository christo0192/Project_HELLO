/**
 * HIKU app shell: a tinted desk with one paper sheet laid on it.
 *
 * - Brand: the HIKU logo and, below 1024px, a scope line.
 * - Navigation: TA/HR daily items (Dashboard · Candidates · R1 interviews · Agents)
 *   under "Workspace"; Operations for admins and interviewers, with the phone
 *   calendar. An interviewer's whole list is Ask Hiku, those four and the phone
 *   calendar (owner, 2026-12-22): Business impact, Calibration, WhatsApp, Ashby
 *   Live Jobs and Mission Control are an admin's. R1 interviews is for every role, and hidden only on
 *   a server that does not run R1 and has no round to show.
 * - Material: a sidebar on the desk (232px, 212px at 1024px and wider, where it
 *   is sidebar B "Pill", the owner's pick of 2026-12-10), and the page as one opaque sheet
 *   inset 8px from the window (`.sheet`). No blur, no fixed ground, no shadow.
 * - Scale: at 1024px and wider the whole shell, sidebar and page, is drawn as
 *   at 80% browser zoom, with the candidate page's type rules (`.app-scale-80`,
 *   index.css; owner, 2026-12-10). A height that means the window divides by
 *   `--app-zoom`, because a viewport unit inside the zoom is drawn at 0.8 too.
 * - The sidebar is sticky on desktop, so the nav stays on screen at any scroll.
 * - A calling halt is said here, on every route, to admins and interviewers: the
 *   two roles the phone halt reads answer. The switch is read from `GET
 *   /api/phone/halt-state` (no backlog count, no audit row; M045), or from `GET
 *   /api/phone/health` on an API without it (lib/phone-halt-read.ts). "Online" is about the API, and a
 *   recruiter would otherwise read it beside a calendar that dials nothing. A
 *   viewer's shell asks nothing, so there is no 403 on their routes. The Halt
 *   button itself stays in Mission Control.
 * - Responsive: desktop sticky sidebar (lg+); mobile off-canvas drawer with
 *   backdrop, Escape-to-close, `inert` when closed (out of tab order and
 *   the accessibility tree), focus moved into the drawer on open and
 *   returned to the toggle on close.
 * - Top bar: MOBILE ONLY — menu toggle, brand, and the current page's name
 *   (the one thing a phone user cannot otherwise see once the sidebar is
 *   folded away). On desktop the sidebar already names the product and marks
 *   the current page, and every page opens with its own `<h1>`, so a desktop
 *   top bar could only repeat one of them; it is not rendered there.
 * - Route announcement: a visually hidden polite live region carries the
 *   page name at every width, so a screen-reader user still hears where a
 *   navigation landed even though no visible bar holds the name on desktop.
 * - Skip link + `#main-content` target (WCAG 2.4.1).
 * - Lazy route chunks suspend inside `<Suspense>` with a small loading
 *   fallback (route components are React.lazy in App.tsx). A route appears at
 *   once: nothing rises in.
 * - The page is keyed on the path, so it never outlives its URL. A route such
 *   as `/candidates/:id` reuses one component for every id, and a read still in
 *   flight would otherwise land on the next person's page.
 */

import { Fragment, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useAuth, type MembershipRole } from '../lib/auth';
import { LoadingPanel } from './design';
import { ErrorBoundary } from './ErrorBoundary';
import { RECHECK_MIN_INTERVAL_MS, haltShellLine } from './mission-control/operatorHalt';
import { readPhoneHaltView } from '../lib/phone-halt-read';
import { usageShellLine } from '../lib/livekitUsage';
import type { LiveKitUsageResponse, UsageShellLine } from '../lib/livekitUsage';
import type { HaltView } from './mission-control/operatorHalt';
import { FRESH, queryKeys, queryPrefix } from '../lib/query/keys';
import type { QueryPrefix } from '../lib/query/keys';
import { fetchThroughCache, useAppQueryClient } from '../lib/query/scope';
import { routePrefetchTask } from '../lib/query/route-prefetch';
import { hikuEnabledFor } from '../lib/hiku/flag';
import { calibrationPageFor } from '../lib/calibration';
import { hasFullAccess } from '../lib/roles';
import { useBotKnowledgeArmed, useSourcesToReview } from '../lib/bot-knowledge';
import { BotKnowledgeIcon } from './bot-knowledge/BotKnowledgeIcon';
import {
  Brand,
  BriefcaseIcon,
  CalendarIcon,
  CalibrationIcon,
  ChatIcon,
  CloseIcon,
  DashboardIcon,
  ImpactIcon,
  IntegrationIcon,
  InterviewIcon,
  LogOutIcon,
  MobileMenuButton,
  NavGroup,
  NavLinkItem,
  ShieldIcon,
  SkipLink,
  UsersIcon,
} from './navigation';
import { WhatsAppIcon } from './whatsapp/WhatsAppIcon';
import { NotificationBell } from './buckets/NotificationBell';
import { useBucketNotifications } from '../lib/buckets';

const DESKTOP_QUERY = '(min-width: 1024px)';

function readDesktop(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(DESKTOP_QUERY).matches;
}

/** Live ≥lg breakpoint hook (drawer vs static sidebar). */
function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(readDesktop);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(DESKTOP_QUERY);
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(event.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);
  return isDesktop;
}

/**
 * The shell's line while calling is halted, or null. The switch is read on
 * arrival, on a route change, and when the tab comes back, at most once per
 * `RECHECK_MIN_INTERVAL_MS`: no polling. Only an answer that describes the switch
 * moves the line. A failed read says nothing about it, so the line stays as it
 * was, and nothing is claimed that was not read.
 *
 * M045 S14: the answer is held in the tab's data cache (`phoneHalt` key, fresh 15 s, design 4b), so a
 * Layout mounted again (the admin pages have their own) takes a fresh answer instead of asking again.
 * Never prefetched: on an older API the read falls back to the audited health read.
 */
function useCallingHaltLine(role: MembershipRole | null, pathname: string, prefix: QueryPrefix): string | null {
  const canRead = hasFullAccess(role);
  const [line, setLine] = useState<string | null>(null);
  const lastReadAt = useRef(Number.NEGATIVE_INFINITY);
  const cache = useAppQueryClient();

  const read = useCallback(async () => {
    if (Date.now() - lastReadAt.current < RECHECK_MIN_INTERVAL_MS) return;
    lastReadAt.current = Date.now();
    try {
      const view = await fetchThroughCache<HaltView>(cache, queryKeys.phoneHalt(prefix), () => readPhoneHaltView(), {
        staleTime: FRESH.phoneHalt,
      });
      if (view.kind !== 'unavailable') setLine(haltShellLine(view));
    } catch {
      // See above. The shell has no error state of its own to show.
    }
  }, [cache, prefix]);

  useEffect(() => {
    if (canRead) void read();
  }, [canRead, pathname, read]);

  useEffect(() => {
    if (!canRead) return undefined;
    const onReturn = () => {
      if (document.visibilityState === 'visible') void read();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [canRead, read]);

  return canRead ? line : null;
}

/**
 * The shell's LiveKit Cloud usage line (0232), or null. Admins only: nobody else
 * is asked, so no other role sees a 403. Read like the halt line: on arrival, on a
 * route change and when the tab comes back, at most once per
 * `RECHECK_MIN_INTERVAL_MS`, through the tab's data cache (`livekitUsage` key,
 * fresh 60 s); no polling.
 *
 * Unlike the halt line, a failed read DOES set a line ("could not be checked"):
 * a broken meter must never look like "below 70 %". A 401 or 403 says nothing
 * (the person is not, or no longer, an admin), and so does a 404 (spec A6: the
 * API is older than this route during the deploy gap).
 */
export function useLiveKitUsageLine(
  role: MembershipRole | null,
  pathname: string,
  prefix: QueryPrefix,
): UsageShellLine | null {
  const canRead = role === 'admin';
  const [line, setLine] = useState<UsageShellLine | null>(null);
  const lastReadAt = useRef(Number.NEGATIVE_INFINITY);
  const cache = useAppQueryClient();

  const read = useCallback(async () => {
    if (Date.now() - lastReadAt.current < RECHECK_MIN_INTERVAL_MS) return;
    lastReadAt.current = Date.now();
    try {
      const answer = await fetchThroughCache<LiveKitUsageResponse>(
        cache,
        queryKeys.livekitUsage(prefix),
        () => api.getLiveKitUsage(),
        { staleTime: FRESH.livekitUsage },
      );
      setLine(usageShellLine(answer));
    } catch (error) {
      // The status is read off the error itself (ApiError carries it), so any thrown 401/403/404 counts.
      // 404 (spec A6): an API older than this route, during the deploy gap after the web goes live.
      const status = error instanceof ApiError ? error.status : (error as { status?: unknown } | null)?.status;
      if (status === 401 || status === 403 || status === 404) {
        setLine(null);
        return;
      }
      setLine(usageShellLine(null));
    }
  }, [cache, prefix]);

  useEffect(() => {
    if (canRead) void read();
  }, [canRead, pathname, read]);

  useEffect(() => {
    if (!canRead) return undefined;
    const onReturn = () => {
      if (document.visibilityState === 'visible') void read();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [canRead, read]);

  return canRead ? line : null;
}

type Status = 'checking' | 'online' | 'maintenance' | 'offline';

const STATUS_LABEL: Record<Status, string> = {
  checking: 'Checking…',
  online: 'Online',
  maintenance: 'Maintenance',
  offline: 'API offline',
};

/**
 * The same state on every screen: Mission Control prints Operational in `ready` and
 * Maintenance mode in `unresolved`. The word beside the dot carries the state.
 */
const STATUS_DOT: Record<Status, string> = {
  checking: 'bg-ink-muted',
  online: 'bg-success',
  maintenance: 'bg-warning',
  offline: 'bg-error',
};

/**
 * The tab's title by route. Thirty routes shared one, so a person with five tabs
 * open, or a screen reader arriving on a page, could not tell them apart. Never
 * a candidate's name: a tab title reaches browser history and screen shares.
 */
const ROUTE_TITLES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/ask-hiku/, 'Ask Hiku'],
  [/^\/dashboard/, 'Dashboard'],
  [/^\/impact/, 'Business impact'],
  [/^\/calibration/, 'Calibration'],
  [/^\/candidates\/./, 'Candidate'],
  [/^\/candidates/, 'Candidates'],
  [/^\/buckets/, 'Buckets'],
  [/^\/interviews\/meet-bookings/, 'Meet bookings'],
  [/^\/roles/, 'Agents'],
  [/^\/bot-knowledge/, 'Bot knowledge'],
  [/^\/phone-calendar/, 'Phone calendar'],
  [/^\/whatsapp/, 'WhatsApp'],
  [/^\/ashby-mission-control/, 'Ashby Live Jobs'],
  [/^\/mission-control/, 'Mission Control'],
  [/^\/admin\/r1/, 'R1 settings'],
  [/^\/sessions\//, 'Screening'],
  [/^\/screening\//, 'Screening'],
];

const ROLE_LABEL: Record<MembershipRole, string> = {
  admin: 'Admin',
  interviewer: 'Interviewer',
  viewer: 'Viewer',
};

/** Human page name for the top bar, derived from the first path segment. */
const PAGE_TITLES: Array<[RegExp, string]> = [
  [/^\/ask-hiku/, 'Ask Hiku'],
  [/^\/dashboard/, 'Dashboard'],
  [/^\/impact/, 'Business impact'],
  [/^\/calibration/, 'Calibration'],
  [/^\/candidates\/[^/]+/, 'Candidate'],
  [/^\/candidates/, 'Candidates'],
  [/^\/buckets/, 'Buckets'],
  [/^\/interviews\/meet-bookings/, 'Meet bookings'],
  [/^\/interviews\//, 'R1 review'],
  [/^\/interviews/, 'R1 interviews'],
  [/^\/sessions\//, 'Session'],
  [/^\/screening\//, 'Screening'],
  [/^\/roles/, 'Agents'],
  [/^\/bot-knowledge/, 'Bot knowledge'],
  [/^\/phone-calendar/, 'Phone calendar'],
  [/^\/whatsapp/, 'WhatsApp'],
  [/^\/ashby-mission-control/, 'Ashby Live Jobs'],
  [/^\/ashby\/review/, 'Ashby review'],
  [/^\/admin\/r1/, 'R1 settings'],
  [/^\/mission-control/, 'Mission Control'],
];

export function pageTitleFor(pathname: string): string {
  const hit = PAGE_TITLES.find(([pattern]) => pattern.test(pathname));
  return hit ? hit[1] : 'HIKU';
}

/**
 * Whether the sidebar offers R1 interviews. The sign-in answer says it when the server runs R1 (`known`),
 * and nothing is asked. Otherwise the queue's own read answers it, with the one row it needs and the staff
 * dry runs counted, because a viewer cannot read availability and a server that stopped running R1 can
 * still hold rounds. Nothing shows until the answer is in, so the item never flashes in only to go. A
 * failed read shows it: not knowing is no reason to take the way there away.
 */
function useR1Item(known: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (known) return undefined;
    let live = true;
    // `Promise.resolve().then`: an API adapter without the call must not take the shell down with it.
    Promise.resolve()
      .then(() => api.listR1Queue({ view: 'all', pageSize: 1, includeDryRuns: true }))
      .then((answer) => {
        if (live) setShown(answer.r1_deployed || answer.total > 0);
      })
      .catch(() => {
        if (live) setShown(true);
      });
    return () => {
      live = false;
    };
  }, [known]);
  return known || shown;
}

export function Layout() {
  const { user, signOut, isAuthenticated, role, principal, me } = useAuth();
  // The cache's key prefix for whoever is signed in (lib/query/keys.ts), from the same sign-in answer.
  const cachePrefix = useMemo(
    () => queryPrefix(user?.id ?? null, role, principal === 'shared_viewer'),
    [user?.id, role, principal],
  );
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    const title = ROUTE_TITLES.find(([path]) => path.test(location.pathname))?.[1];
    document.title = title ? `${title} · HIKU` : 'HIKU';
  }, [location.pathname]);

  const [status, setStatus] = useState<Status>('checking');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const isDesktop = useIsDesktop();
  const showR1 = useR1Item(me?.r1 === true);
  // Candidate buckets: the bell, one read loop for the shell. Nothing is drawn on an API without it.
  const bell = useBucketNotifications(user?.id ?? null, isAuthenticated);
  const haltLine = useCallingHaltLine(role, location.pathname, cachePrefix);
  const usageLine = useLiveKitUsageLine(role, location.pathname, cachePrefix);
  // M047: the Ask Hiku item only when /api/me says so (absent = off) and the role may chat.
  const showHiku = hikuEnabledFor(me);
  // 0206: the Calibration item only when /api/me says so (absent = off), for admins.
  const showCalibration = calibrationPageFor(me);
  // M057: Bot knowledge, for admins only, while the API answers `armed: true` (an interviewer's and a
  // viewer's shell make no request: rulings 00:30, the interviewer sidebar stays as it is).
  const showBotKnowledge = useBotKnowledgeArmed(role) === true;
  // M067: sources somebody has to review; 0 (nothing drawn) unless the same answer has the key `sources`.
  const sourcesToReview = useSourcesToReview(role);
  // The chat fills the sheet edge to edge (its own columns carry the padding).
  const fullBleed = showHiku && location.pathname.startsWith('/ask-hiku');
  // M045 S14 (design 4c): a sidebar link warms its route (chunk and first reads) after 100 ms of hover or
  // focus, holding one place in the guard's bound of four per read it names. Each page area registers its own entry (lib/query/routes/); a link without one does nothing.
  // None outside the cache's provider, where nothing would be kept.
  const prefetchCache = useAppQueryClient();
  const intentFor = (path: string) =>
    prefetchCache.caching
      ? routePrefetchTask(path, { client: prefetchCache.client, prefix: cachePrefix, me: me ?? null })
      : undefined;

  const menuButtonRef = useRef<HTMLButtonElement | null>(null);

  // Bounded /api/status only — no model/provider display (Phase 9 L4).
  useEffect(() => {
    let cancelled = false;
    api
      .status()
      .then((s) => {
        if (cancelled) return;
        if (s.status === 'maintenance') setStatus('maintenance');
        else if (s.status === 'ok') setStatus('online');
        else setStatus('offline');
      })
      .catch(() => {
        if (!cancelled) setStatus('offline');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Close the drawer on any route change.
  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname]);

  // Escape closes the drawer; focus returns to the toggle.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDrawerOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

  // Focus management + scroll lock while the mobile drawer is open.
  useEffect(() => {
    if (drawerOpen) {
      const aside = document.getElementById('app-sidebar');
      const firstLink = aside?.querySelector<HTMLElement>('a[href]');
      firstLink?.focus();
      const previousOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = previousOverflow;
      };
    }
    return undefined;
  }, [drawerOpen]);

  const closeDrawer = () => {
    setDrawerOpen(false);
    menuButtonRef.current?.focus();
  };

  async function handleLogout() {
    await signOut();
    navigate('/login', { replace: true });
  }

  // Closed mobile drawer is inert: removed from tab order and the
  // accessibility tree until opened (desktop sidebar stays static).
  const sidebarInert = !drawerOpen && !isDesktop;
  const pageTitle = pageTitleFor(location.pathname);

  return (
    <div className="app-scale-80 app-ground flex min-h-[calc(100vh/var(--app-zoom,1))] text-ink">
      <SkipLink />

      {/* Backdrop (mobile drawer only) — programmatic-focus-only button so
          axe never sees a focusable element with aria-hidden. */}
      {drawerOpen && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Close navigation menu"
          onClick={closeDrawer}
          className="fixed inset-0 z-30 cursor-default bg-ink/40 lg:hidden"
        />
      )}

      {/* ── Sidebar / mobile drawer ─────────────────────────────────── */}
      <aside
        id="app-sidebar"
        inert={sidebarInert || undefined}
        className={`fixed inset-y-0 left-0 z-40 flex w-[232px] shrink-0 lg:w-[212px] flex-col bg-surface-tertiary px-3 pb-3 pt-4 transition-transform duration-[220ms] ease-out lg:sticky lg:top-0 lg:z-30 lg:h-[calc(100vh/var(--app-zoom,1))] lg:translate-x-0 lg:self-start lg:transition-none ${
          drawerOpen
            ? 'translate-x-0 shadow-pop lg:shadow-none'
            : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div className="flex items-center justify-between gap-2 px-2 pb-6 lg:pb-5">
          <Brand sidebar />
          <button
            type="button"
            onClick={closeDrawer}
            aria-label="Close navigation menu"
            className="inline-flex h-8 w-8 items-center justify-center rounded-control text-ink-tertiary transition-colors duration-hover hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-ink lg:hidden"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        {/* A scroller clips at its padding box, and a link's focus ring reaches
            4px past the link. `-mx-1 px-1` keeps the links where they were and
            moves the clip 4px out, so the ring keeps its sides. Focus scrolling
            sets a link's own box against the edge, so `scroll-py-1` stops it
            4px short and the ring keeps its top and bottom in a short window. */}
        {/* Drawn at 80% (1024px and wider) the ring is 2.5px so it stays 2px on screen, and with its 2px
            offset it reaches 4.5px: the room grows to 6px there, by the same trick, so it keeps every side. */}
        <nav className="-mx-1 flex-1 scroll-py-1 overflow-y-auto px-1 py-1 lg:-mx-1.5 lg:scroll-py-1.5 lg:px-1.5 lg:py-1.5" aria-label="Main navigation">
          {/* M047: Ask Hiku sits above Workspace (picture F1), only for people the API serves it to.
              No prefetch: the route is not registered (design 8.5), so hovering it asks nothing. */}
          {showHiku && (
            <div>
              <NavLinkItem
                to="/ask-hiku"
                label="Ask Hiku"
                icon={<ChatIcon className="h-4 w-4" />}
                onNavigate={closeDrawer}
              />
            </div>
          )}
          <NavGroup label="Workspace">
            <NavLinkItem
              to="/dashboard"

              onIntent={intentFor("/dashboard")}
              label="Dashboard"
              end
              icon={<DashboardIcon className="h-4 w-4" />}
              onNavigate={closeDrawer}
            />
            {/* Admins only, as the page and its API are (owner, 2026-12-22). Nobody
                else is offered a page that would only say no. */}
            {role === 'admin' && (
              <NavLinkItem
                to="/impact"

                onIntent={intentFor("/impact")}
                label="Business impact"
                icon={<ImpactIcon className="h-4 w-4" />}
                onNavigate={closeDrawer}
              />
            )}
            {/* 0206: no prefetch (the route is not registered): its reads are read on visit only. */}
            {showCalibration && (
              <NavLinkItem
                to="/calibration"
                label="Calibration"
                icon={<CalibrationIcon className="h-4 w-4" />}
                onNavigate={closeDrawer}
              />
            )}
            <NavLinkItem
              to="/candidates"

              onIntent={intentFor("/candidates")}
              label="Candidates"
              icon={<UsersIcon className="h-4 w-4" />}
              onNavigate={closeDrawer}
            />
            {showR1 && (
              <NavLinkItem
                to="/interviews"

                onIntent={intentFor("/interviews")}
                label="R1 interviews"
                icon={<InterviewIcon className="h-4 w-4" />}
                onNavigate={closeDrawer}
              />
            )}
            <NavLinkItem
              to="/roles"

              onIntent={intentFor("/roles")}
              label="Agents"
              icon={<BriefcaseIcon className="h-4 w-4" />}
              onNavigate={closeDrawer}
            />
            {/* M057: no prefetch entry (no `onIntent`): its reads are read on visit only. */}
            {showBotKnowledge && (
              <NavLinkItem
                to="/bot-knowledge"
                label="Bot knowledge"
                count={sourcesToReview}
                countLabel={`${sourcesToReview} ${sourcesToReview === 1 ? 'source' : 'sources'} to review`}
                icon={<BotKnowledgeIcon className="h-4 w-4" />}
                onNavigate={closeDrawer}
              />
            )}
          </NavGroup>

          {/*
            Operations. The GROUP is shown to admins and interviewers, but
            each link keeps its own visibility rule — Ashby Live Jobs
            and Mission Control are admin-only, because both routes are
            `requireRole="admin"` and offering an interviewer a link that
            redirects to /unauthorized would be a worse experience than not
            showing it. The phone calendar is shown to both roles, matching
            the API's "interviewer or above" rule; WhatsApp is an admin's
            (owner, 2026-12-22). Ashby Live Jobs
            sits directly above Mission Control; it used to be
            reachable only from a quick link in the Mission Control header.
          */}
          {hasFullAccess(role) && (
            <NavGroup label="Operations">
              {role === 'admin' && (
                <>
                  <NavLinkItem
                    to="/ashby-mission-control"

                    onIntent={intentFor("/ashby-mission-control")}
                    label="Ashby Live Jobs"
                    icon={<IntegrationIcon className="h-4 w-4" />}
                    onNavigate={closeDrawer}
                  />
                  <NavLinkItem
                    to="/mission-control"

                    onIntent={intentFor("/mission-control")}
                    label="Mission Control"
                    icon={<ShieldIcon className="h-4 w-4" />}
                    onNavigate={closeDrawer}
                  />
                </>
              )}
              <NavLinkItem
                to="/phone-calendar"

                onIntent={intentFor("/phone-calendar")}
                label="Phone calendar"
                icon={<CalendarIcon className="h-4 w-4" />}
                onNavigate={closeDrawer}
              />
              {/* M052: both bots' WhatsApp, next to the phone calendar. */}
              {role === 'admin' && (
                <NavLinkItem
                  to="/whatsapp"

                  onIntent={intentFor("/whatsapp")}
                  label="WhatsApp"
                  icon={<WhatsAppIcon className="h-4 w-4" onAccent={/^\/whatsapp(?:\/|$)/.test(location.pathname)} />}
                  onNavigate={closeDrawer}
                />
              )}
            </NavGroup>
          )}
        </nav>

        {/* Below the nav, where the sidebar keeps it on screen at any scroll. */}
        {haltLine && isDesktop && (
          <p role="status" className="mt-3 px-2.5 text-label font-medium text-error-text">
            {haltLine}
          </p>
        )}
        {/* LiveKit Cloud usage (admins): directly under the halt line, in the same place. */}
        {usageLine && isDesktop && (
          <p
            role="status"
            data-livekit-usage={usageLine.tone}
            className={`mt-3 px-2.5 text-label font-medium ${
              usageLine.tone === 'error' ? 'text-error-text' : 'text-warning-text'
            }`}
          >
            {usageLine.text}
          </p>
        )}

        {/* Notifications: a row like the navigation rows, just above the user details; its list opens upward and to the right. */}
        <NotificationBell bell={bell} variant="row" onNavigate={closeDrawer} className="mt-2" />

        <div className="mt-3 border-t border-line-strong px-2.5 pt-3">
          {isAuthenticated && user ? (
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-label font-medium text-ink" title={user.email ?? ''}>
                  {user.email ?? 'Signed in'}
                </p>
                <div className="flex items-center gap-1.5 text-meta text-ink-tertiary">
                  {role && <span>{ROLE_LABEL[role]}</span>}
                  {role && <span aria-hidden="true">·</span>}
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[status]}`} />
                    {STATUS_LABEL[status]}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                aria-label="Sign out"
                title="Sign out"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-[var(--control)] text-ink-secondary transition-colors duration-hover hover:bg-surface hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-surface-tertiary"
              >
                <LogOutIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-meta text-ink-tertiary">
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[status]}`} />
              <span>{STATUS_LABEL[status]}</span>
            </div>
          )}
        </div>
      </aside>

      {/* ── Main column ─────────────────────────────────────────────── */}
      {/* While the mobile drawer is open the page behind it is inert, so
          Tab cannot escape the drawer and assistive tech reads only it. */}
      <div className="flex min-w-0 flex-1 flex-col" inert={drawerOpen && !isDesktop ? true : undefined}>
        {/*
          The route announcer. Visually hidden at every width and never
          duplicated by a live copy elsewhere: the page name changes here on
          each navigation and is read politely, after whatever the user is
          currently hearing.
        */}
        <p className="sr-only" aria-live="polite" aria-atomic="true">
          {pageTitle}
        </p>

        {/*
          Mobile top bar. The page name is shown next to the brand so a phone
          user always knows where they are with the sidebar folded away; it is
          `aria-hidden` because the announcer above already speaks it, and a
          second readable copy would be read twice in a row.
        */}
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-line-strong bg-surface-tertiary px-4 sm:px-6 lg:hidden">
          <MobileMenuButton
            open={drawerOpen}
            onToggle={() => setDrawerOpen((open) => !open)}
            ref={menuButtonRef}
          />
          {/* The brand keeps its width; a long page name truncates instead. */}
          <div className="shrink-0">
            <Brand compact />
          </div>
          <span aria-hidden="true" className="h-5 w-px shrink-0 bg-rule-2" />
          <p
            aria-hidden="true"
            className="min-w-0 truncate text-sm font-medium text-ink-secondary"
          >
            {pageTitle}
          </p>
          {!isDesktop && <NotificationBell bell={bell} align="right" className="ml-auto" />}
        </header>

        {/* A narrow screen folds the sidebar away, so the line sits under the bar. */}
        {haltLine && !isDesktop && (
          <p
            role="status"
            className="border-b border-line-strong bg-surface-tertiary px-4 py-2 text-label font-medium text-error-text sm:px-6"
          >
            {haltLine}
          </p>
        )}
        {usageLine && !isDesktop && (
          <p
            role="status"
            data-livekit-usage={usageLine.tone}
            className={`border-b border-line-strong bg-surface-tertiary px-4 py-2 text-label font-medium sm:px-6 ${
              usageLine.tone === 'error' ? 'text-error-text' : 'text-warning-text'
            }`}
          >
            {usageLine.text}
          </p>
        )}

        {/* The sheet: one opaque page on the desk, inset 8px from the window. */}
        <main
          id="main-content"
          tabIndex={-1}
          className="sheet m-2 min-w-0 flex-1 outline-none lg:ml-0"
        >
          <div className={fullBleed ? 'h-full' : 'mx-auto max-w-page px-4 py-6 sm:p-6'}>
            <ErrorBoundary resetKey={location.pathname}>
              <Suspense fallback={<LoadingPanel />}>
                <Fragment key={location.pathname}>
                  <Outlet />
                </Fragment>
              </Suspense>
            </ErrorBoundary>
          </div>
        </main>
      </div>
    </div>
  );
}
