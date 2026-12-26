/**
 * HIKU application routes (integration lane).
 *
 * - Lazy route chunks: Dashboard, Candidate detail, Session detail and
 *   Mission Control are `React.lazy` so ECharts/motion-heavy code is split
 *   out of the main bundle; `<Suspense>` lives inside Layout (per-route
 *   loading fallback).
 * - `/dashboard` is the primary TA/HR landing; `/admin` is a safe alias
 *   that redirects to `/mission-control`.
 * - Mission Control is admin-gated by `ProtectedRoute requireRole="admin"`
 *   (UX gate only — the server enforces authorization).
 * - `/ashby/review/:applicationLinkId` is the candidate-scoped Ashby review
 *   experience: authenticated, but rendered outside Layout in its own shell
 *   (no global nav/backlinks). It grants no privilege of its own.
 * - All existing candidate / call / consent / appeal / login routes are
 *   preserved unchanged.
 */

import { Suspense, useEffect, useMemo } from 'react';
import {
  Navigate,
  Outlet,
  Route,
  BrowserRouter as Router,
  Routes,
} from 'react-router-dom';
import { EmptyPanel, GlassPanel, LoadingPanel, PageHeader } from './components/design';
import { ProtectedRoute } from './components/ProtectedRoute';
import { useAuth } from './lib/auth';
import {
  loadBucketPage,
  loadCandidateDetailPage,
  loadCandidatesPage,
  loadDashboardPage,
  loadLayout,
  loadPhoneCalendarPage,
  loadR1InterviewsPage,
  loadR1MeetBookingsPage,
  loadR1ReviewPage,
  loadRolesPage,
  useFirstFilesHere,
  warmStaffPages,
} from './lib/first-page';
import { lazyPage } from './lib/lazy-page';
import { consumeReturnTo } from './lib/return-to';
import { LoginPage } from './pages/LoginPage';
import { UnauthorizedPage } from './pages/UnauthorizedPage';
import { SharedOnlyPage } from './pages/SharedOnlyPage';
import { PrivacyNoticePage } from './pages/PrivacyNoticePage';
import { StatusPage } from './pages/StatusPage';
import { AppealPage } from './pages/AppealPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { hikuEnabledFor } from './lib/hiku/flag';
import {
  CALIBRATION_DESCRIPTION,
  CALIBRATION_TITLE,
  calibrationEnabledFor,
  calibrationPageFor,
} from './lib/calibration';
import { lexyBotsEnabledFor } from './lib/lexy-bots';
import { useBotKnowledgeAccess } from './lib/bot-knowledge';

// The staff frame and pages are lazy, so a candidate's page does not bring them along. lib/first-page.ts asks
// for the ones a signed-in person needs while their access is being checked.
const Layout = lazyPage(loadLayout, 'Layout');
const CandidatesPage = lazyPage(loadCandidatesPage, 'CandidatesPage');
const RolesPage = lazyPage(loadRolesPage, 'RolesPage');
const DashboardPage = lazyPage(loadDashboardPage, 'DashboardPage');
// Candidate-only routes carry the LiveKit WebRTC SDK (~560 KB): keep them
// out of the recruiter entry chunk. The typed screening console is lazy for
// the same reason it is rarely used.
const CandidateJoinPage = lazyPage(() => import('./pages/CandidateJoinPage'), 'CandidateJoinPage');
const CandidateScreeningEndedPage = lazyPage(
  () => import('./pages/CandidateScreeningEndedPage'),
  'CandidateScreeningEndedPage',
);
// The R1 candidate page also carries the LiveKit SDK, so it is lazy for the same
// reason; it is a separate route and never shares code paths with the legacy join.
const R1JoinPage = lazyPage(() => import('./pages/R1JoinPage'), 'R1JoinPage');
// The Meet bridge (M034): loaded by the Recall bot's Output Media as the AI interviewer's camera
// tile; public, audio-only, and lazy for the same LiveKit reason.
const R1MeetBridgePage = lazyPage(() => import('./pages/R1MeetBridgePage'), 'R1MeetBridgePage');
// The public Dex booking page (M035): LiveKit-free, lazy so it stays out of the recruiter chunk.
const R1BookPage = lazyPage(() => import('./pages/R1BookPage'), 'R1BookPage');
// Its manage page (M035): move, cancel or re-consent from the link in the invite; same reasons.
const R1BookManagePage = lazyPage(() => import('./pages/R1BookManagePage'), 'R1BookManagePage');
const ScreeningPage = lazyPage(() => import('./pages/ScreeningPage'), 'ScreeningPage');
// Keyed by the candidate's id: a move to another candidate mounts a new page (see CandidateDetailRoute).
const CandidateDetailRoute = lazyPage(
  loadCandidateDetailPage,
  'CandidateDetailRoute',
);
const SessionDetailPage = lazyPage(
  () => import('./pages/SessionDetailPage'),
  'SessionDetailPage',
);
const MissionControlPage = lazyPage(
  () => import('./pages/MissionControlPage'),
  'MissionControlPage',
);
const R1SettingsPage = lazyPage(() => import('./pages/R1SettingsPage'), 'R1SettingsPage');
// Keyed by the round's id: a move to another round mounts a new page (see R1ReviewRoute).
const R1ReviewRoute = lazyPage(loadR1ReviewPage, 'R1ReviewRoute');
const R1InterviewsPage = lazyPage(loadR1InterviewsPage, 'R1InterviewsPage');
const R1MeetBookingsPage = lazyPage(loadR1MeetBookingsPage, 'R1MeetBookingsPage');
const PhoneCalendarPage = lazyPage(
  loadPhoneCalendarPage,
  'PhoneCalendarPage',
);
const WhatsAppPage = lazyPage(() => import('./pages/WhatsAppPage'), 'WhatsAppPage');
const AshbyMissionControlPage = lazyPage(
  () => import('./pages/AshbyMissionControlPage'),
  'AshbyMissionControlPage',
);
const AshbyScopedReviewPage = lazyPage(
  () => import('./pages/AshbyScopedReviewPage'),
  'AshbyScopedReviewPage',
);
// The Ask Hiku chat (M047): lazy, so nobody without the chat downloads it.
const AskHikuPage = lazyPage(() => import('./pages/AskHikuPage'), 'AskHikuPage');
// The report print view rides in the same chunk (AskHikuPage.tsx re-exports it).
const AskHikuReportPrintPage = lazyPage(() => import('./pages/AskHikuPage'), 'AskHikuReportPrintPage');
// Candidate buckets: the list and a bucket's own page (staff here; a shared viewer's copies sit in ProtectedRoute).
const BucketsListPage = lazyPage(loadBucketPage, 'BucketsListPage');
const BucketPage = lazyPage(loadBucketPage, 'BucketPage');
const BusinessImpactPage = lazyPage(
  () => import('./pages/BusinessImpactPage'),
  'BusinessImpactPage',
);
// Calibration (0206, dark): lazy, so nobody without the page downloads it.
const CalibrationPage = lazyPage(() => import('./pages/CalibrationPage'), 'CalibrationPage');
// Structured Lexy bots (the Agents page's Lexy side): lazy, so nobody without the builder downloads it.
const LexyBotsPage = lazyPage(() => import('./pages/LexyBotsPage'), 'LexyBotsPage');
const LexyBotEditorPage = lazyPage(() => import('./pages/LexyBotEditorPage'), 'LexyBotEditorPage');
// Bot knowledge (M057): lazy, so nobody who cannot open the page downloads it.
const BotKnowledgePage = lazyPage(() => import('./pages/BotKnowledgePage'), 'BotKnowledgePage');

/**
 * Post-SSO landing. A full-page identity-provider round trip destroys router
 * state, so a deep-linked scoped review parks its (already allowlisted) path
 * before leaving and it is re-validated and consumed here. Anything absent,
 * stale or non-allowlisted falls back to the normal landing route.
 */
export function PostAuthLanding() {
  const target = useMemo(() => consumeReturnTo(), []);
  return <Navigate to={target ?? '/dashboard'} replace />;
}

/**
 * Single catch-all: authenticated users return to the dashboard (the old
 * protected `*` → /candidates behavior, retargeted to the new landing);
 * unauthenticated users get a truthful branded 404 with sign-in escape.
 */
export function CatchAll() {
  const { isLoading, isAuthenticated } = useAuth();
  if (isLoading) return null;
  if (isAuthenticated) return <Navigate to="/dashboard" replace />;
  return <NotFoundPage />;
}

/**
 * M047 (rulings R2, R3): the Ask Hiku routes exist only for a person GET /api/me says `hiku: true` for,
 * and only interviewers and admins. For everyone else `/ask-hiku` behaves EXACTLY as it did before the
 * chat existed, as any unknown path: the catch-all element, in the catch-all's position (outside the
 * sign-in check), so a signed-in person lands on the dashboard and a signed-out visitor sees the 404
 * page. Nothing of the chat is rendered or requested. The gate waits while the session or GET /api/me is
 * still being read, so a person who does have the chat is not sent away before the answer arrives.
 */
export function HikuGate() {
  const { me, isLoading, isRoleLoading } = useAuth();
  if (isLoading || isRoleLoading) return null;
  if (!hikuEnabledFor(me)) return <CatchAll />;
  return <Outlet />;
}

/**
 * Calibration (0206, dark behind CALIBRATION_PAGE): the route exists only for a person GET /api/me says
 * `calibration: true` for (a staff interviewer or admin). For everyone else `/calibration` is any unknown
 * path, exactly as before the page existed. Waits while the session or /api/me is still being read.
 * The page itself is an admin's (`CalibrationRoute`).
 */
export function CalibrationGate() {
  const { me, isLoading, isRoleLoading } = useAuth();
  if (isLoading || isRoleLoading) return null;
  if (!calibrationEnabledFor(me)) return <CatchAll />;
  return <Outlet />;
}

/**
 * Structured Lexy bots (behind R1_STRUCTURED_BUILDER): the Lexy side of the Agents page exists only for a
 * person GET /api/me says `lexy_bots: true` for (an interviewer or admin). For everyone else `/roles/lexy`
 * is any unknown path, exactly as before the builder existed. Waits while the session or /api/me is read.
 */
export function LexyBotsGate() {
  const { me, isLoading, isRoleLoading } = useAuth();
  if (isLoading || isRoleLoading) return null;
  if (!lexyBotsEnabledFor(me)) return <CatchAll />;
  return <Outlet />;
}

/**
 * Bot knowledge (M057): admins, and interviewers only while an admin has turned on "Let TAs use this
 * page" (the overview answers them; a 403 means no access). For everyone else, and while the server's
 * WHATSAPP_KNOWLEDGE_ENABLED is off (the overview answers `armed: false`), `/bot-knowledge` is any
 * unknown path: the catch-all. A viewer and the shared viewer are sent there with no request. Any other
 * failure of the overview (500, 503, 429, a timeout) is not a "no": the page opens and shows its own
 * error panel with Try again. Waits while the session, GET /api/me or the overview is still being read.
 */
export function BotKnowledgeGate() {
  const { role, isLoading, isRoleLoading } = useAuth();
  const settled = !isLoading && !isRoleLoading;
  const access = useBotKnowledgeAccess(settled ? role : null);
  if (!settled) return null;
  if (role !== 'admin' && role !== 'interviewer') return <CatchAll />;
  if (access === null) return null;
  if (!access) return <CatchAll />;
  return <Outlet />;
}

/**
 * Inside the gate and the shell: an admin gets the page. An interviewer who types the address is told it is
 * not theirs (owner, 2026-12-22), with neither the page's chunk nor any of its reads requested.
 */
export function CalibrationRoute() {
  const { me } = useAuth();
  if (calibrationPageFor(me)) return <CalibrationPage />;
  return (
    <div>
      <PageHeader title={CALIBRATION_TITLE} description={CALIBRATION_DESCRIPTION} />
      <GlassPanel level="ruled" padding="sm" className="mt-6">
        <EmptyPanel
          title="Not available to your role"
          hint="Calibration is available to admins. Nothing about it has been loaded for this account."
        />
      </GlassPanel>
    </div>
  );
}

/**
 * The staff frame around a page. The panel of the access check stays until the first page's files are here too.
 * That wait is not left to Suspense: React would keep its loading state on the screen for at least 300 ms.
 */
function StaffFrame() {
  const here = useFirstFilesHere();
  const checking = (
    <div className="app-ground flex min-h-screen items-center justify-center">
      <LoadingPanel label="Checking access…" />
    </div>
  );
  if (!here) return checking;
  return (
    <Suspense fallback={checking}>
      <Layout />
      <WarmNextPages />
    </Suspense>
  );
}

/** Beside the frame, inside its Suspense: runs once the frame is on the screen, not while its file is on its way. */
function WarmNextPages() {
  useEffect(() => warmStaffPages(), []);
  return null;
}

export default function App() {
  return (
    <Router>
      <Routes>
        {/* Public auth routes */}
        <Route path="/login" element={<LoginPage />} />
        {/*
          MFA retired (ADR-0011). Legacy /mfa/* links redirect to the root,
          which sends authenticated users to /dashboard and unauthenticated
          users to /login via ProtectedRoute. No redirect loop is possible:
          ProtectedRoute no longer navigates to /mfa/* under any state.
          MfaEnrollPage/MfaChallengePage are retained in the tree but
          unrouted, so reinstating a Supabase-managed factor is a localized
          change here plus the API gates.
        */}
        <Route path="/mfa/*" element={<Navigate to="/" replace />} />
        <Route path="/unauthorized" element={<UnauthorizedPage />} />
        {/* M039: where a shared viewer lands on anything but a shared candidate link. */}
        <Route path="/shared-only" element={<SharedOnlyPage />} />
        <Route path="/privacy-notice" element={<PrivacyNoticePage />} />
        <Route
          path="/candidate/join"
          element={
            <Suspense fallback={<LoadingPanel />}>
              <CandidateJoinPage />
            </Suspense>
          }
        />
        <Route
          path="/candidate/r1"
          element={
            <Suspense fallback={<LoadingPanel />}>
              <R1JoinPage />
            </Suspense>
          }
        />
        <Route
          path="/candidate/r1/meet"
          element={
            <Suspense fallback={<LoadingPanel />}>
              <R1MeetBridgePage />
            </Suspense>
          }
        />
        <Route
          path="/book"
          element={
            <Suspense fallback={<LoadingPanel />}>
              <R1BookPage />
            </Suspense>
          }
        />
        <Route
          path="/book/manage"
          element={
            <Suspense fallback={<LoadingPanel />}>
              <R1BookManagePage />
            </Suspense>
          }
        />
        <Route
          path="/candidate/ended"
          element={
            <Suspense fallback={<LoadingPanel />}>
              <CandidateScreeningEndedPage />
            </Suspense>
          }
        />
        <Route path="/status" element={<StatusPage />} />
        <Route path="/appeal" element={<AppealPage />} />

        {/* Protected recruiter routes — valid session + resolved allowlist role */}
        <Route element={<ProtectedRoute />}>
          <Route element={<StaffFrame />}>
            <Route index element={<PostAuthLanding />} />
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/roles" element={<RolesPage />} />
            <Route path="/candidates" element={<CandidatesPage />} />
            <Route path="/candidates/:id" element={<CandidateDetailRoute />} />
            {/* Every staff role: the API answers by the rule of the R1 video. */}
            <Route path="/interviews" element={<R1InterviewsPage />} />
            {/* Every staff role here too: the same rule. It ranks above the review's `:roundId`. */}
            <Route path="/interviews/meet-bookings" element={<R1MeetBookingsPage />} />
            <Route path="/interviews/:roundId" element={<R1ReviewRoute />} />
            <Route path="/sessions/:sessionId" element={<SessionDetailPage />} />
            <Route path="/screening/:sessionId" element={<ScreeningPage />} />
            {/*
              Phone calendar — authenticated, but deliberately NOT behind
              `requireRole`. The API's rule is "interviewer or above may read
              and write", and ProtectedRoute's gate is exact equality
              (`role !== requireRole`), so `requireRole="admin"` would lock out
              the interviewers the API is happy to serve and there is no
              "or above" gate to use instead. The page tells the roles apart
              itself: admins and interviewers get the same page, and a viewer
              gets a truthful panel with no phone API call made at all. The API re-checks the role on every
              request regardless.
            */}
            <Route path="/phone-calendar" element={<PhoneCalendarPage />} />
            {/*
              WhatsApp (M052): Christy's and Lexy's WhatsApp. NOT behind `requireRole`, for the phone
              calendar's reason: an admin and a viewer may open it (a viewer only by its address), and an
              interviewer may not (owner, 2026-12-22). The page tells the roles apart; the API checks every call.
            */}
            <Route path="/whatsapp" element={<WhatsAppPage />} />
            {/*
              Business impact (M031) — authenticated, and NOT behind
              `requireRole`, so that a viewer and an interviewer get the page's
              own "Not available to your role" and not a redirect. Admins only
              (owner, 2026-12-22): the page makes no impact call for anyone
              else, and the API checks every call.
            */}
            <Route path="/impact" element={<BusinessImpactPage />} />
            {/* Candidate buckets: every staff role (any user makes buckets); the API checks every call. */}
            <Route path="/buckets" element={<BucketsListPage />} />
            <Route path="/buckets/:id" element={<BucketPage />} />
          </Route>
        </Route>

        {/*
          Candidate-scoped Ashby review — authenticated like every recruiter
          route, but deliberately OUTSIDE <Layout>: no global nav, no sidebar,
          no cross-candidate links. The opaque link is not a capability; the
          API re-resolves the candidate and re-applies ownership/RBAC.
        */}
        <Route element={<ProtectedRoute />}>
          <Route
            path="/ashby/review/:applicationLinkId"
            element={
              <Suspense fallback={null}>
                <AshbyScopedReviewPage />
              </Suspense>
            }
          />
        </Route>

        {/* Ask Hiku (M047) — the Hiku gate first (without the flag: the catch-all, as before the chat
            existed), then the sign-in check, then the shell. */}
        <Route element={<HikuGate />}>
          <Route element={<ProtectedRoute />}>
            <Route element={<StaffFrame />}>
              <Route path="/ask-hiku" element={<AskHikuPage />} />
              <Route path="/ask-hiku/:conversationId" element={<AskHikuPage />} />
            </Route>
            {/* A report's print view: outside the shell, so the printout is the report alone. */}
            <Route
              path="/ask-hiku/reports/:reportId/print"
              element={
                <Suspense fallback={null}>
                  <AskHikuReportPrintPage />
                </Suspense>
              }
            />
          </Route>
        </Route>

        {/* Calibration (0206) — the gate first (without the flag: the catch-all), then the sign-in check,
            then the shell. The API scopes and checks every read. */}
        <Route element={<CalibrationGate />}>
          <Route element={<ProtectedRoute />}>
            <Route element={<StaffFrame />}>
              <Route path="/calibration" element={<CalibrationRoute />} />
            </Route>
          </Route>
        </Route>

        {/* Structured Lexy bots — the gate first (without the flag: the catch-all), then the sign-in check,
            then the shell. No nav item: the Agents page's Christy / Lexy control leads here. */}
        <Route element={<LexyBotsGate />}>
          <Route element={<ProtectedRoute />}>
            <Route element={<StaffFrame />}>
              <Route path="/roles/lexy" element={<LexyBotsPage />} />
              <Route path="/roles/lexy/:botId" element={<LexyBotEditorPage />} />
            </Route>
          </Route>
        </Route>

        {/* Bot knowledge (M057) — the gate first (without access: the catch-all), then the sign-in check,
            then the shell. The API checks every call again. */}
        <Route element={<BotKnowledgeGate />}>
          <Route element={<ProtectedRoute />}>
            <Route element={<StaffFrame />}>
              <Route path="/bot-knowledge" element={<BotKnowledgePage />} />
            </Route>
          </Route>
        </Route>

        {/* Mission Control — admin-gated (UX only; APIs authoritative) */}
        <Route element={<ProtectedRoute requireRole="admin" />}>
          <Route element={<StaffFrame />}>
            <Route path="/admin" element={<Navigate to="/mission-control" replace />} />
            <Route path="/mission-control" element={<MissionControlPage />} />
            <Route path="/admin/r1" element={<R1SettingsPage />} />
            <Route path="/ashby-mission-control" element={<AshbyMissionControlPage />} />
          </Route>
        </Route>

        {/* Catch-all — unknown routes */}
        <Route path="*" element={<CatchAll />} />
      </Routes>
    </Router>
  );
}
