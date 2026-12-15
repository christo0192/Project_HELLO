/**
 * AshbyScopedReviewPage — the candidate-scoped review experience opened from an
 * Ashby scorecard deep link (`/ashby/review/:applicationLinkId`).
 *
 * Shell rules (deliberate, and asserted by tests):
 *   - Authenticated: the route sits behind the normal `ProtectedRoute`, so an
 *     IK/Supabase session plus a resolved role is required. The link itself is
 *     NOT a capability — it carries no bearer token, and the API re-applies the
 *     same interviewer ownership/RBAC rules as the normal candidate page.
 *   - Dedicated shell: rendered OUTSIDE `<Layout>`, so there is no global nav,
 *     no sidebar, no "back to candidates" link and no cross-candidate
 *     navigation. Nothing here leaves the linked candidate.
 *   - Read-only: exactly the existing Overview and Review content, minus the
 *     actions (start a call, add a note, issue an appeal grant, export CSV).
 *     Those stay on the unchanged full workspace page.
 *   - No PII in the URL: the address is the opaque application link id only.
 *   - Terminal for the SSO deep link: reaching this page means the parked
 *     return-to has served its purpose, so it is cleared on mount. On the
 *     provider-honoured redirect path the browser lands here directly and
 *     `PostAuthLanding` never runs, so this is the only consumer — without it
 *     the parked entry lived out its TTL and re-routed a later visit to `/`.
 *
 * Unknown, malformed, unauthorized and unowned links are indistinguishable —
 * the API answers all four with the same 404 and this page shows one generic
 * "not available" state.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import type { AshbyCandidateWorkflow, CandidateDetail, Note } from '../types';
import { clearReturnTo } from '../lib/return-to';
import { StatusBadge } from '../components/design';
import {
  CandidateErrorState,
  CandidateLoadingState,
  SurfaceCard,
} from '../components/design/candidate';
import {
  AshbyWorkflowCard,
  CandidateHeader,
  CandidateProfileCard,
  CandidateShell,
  DecisionBlockedBanner,
  HeaderScore,
  NotesList,
  SessionsSummary,
  Tabs,
  TranscriptionSyncWorkspace,
  candidateDisplayStatus,
  candidateDisplayName,
} from '../components/talent';

/** Shown for every unresolvable link — never distinguishes why. */
const UNAVAILABLE =
  'This review link is not available. It may have been removed, or your account may not have access to it.';

export function AshbyScopedReviewPage() {
  const { applicationLinkId } = useParams<{ applicationLinkId: string }>();
  const [detail, setDetail] = useState<CandidateDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!applicationLinkId) {
      setError(UNAVAILABLE);
      return;
    }
    setError(null);
    setDetail(null);
    api
      .getAshbyScopedReview(applicationLinkId)
      .then((d) => setDetail(d))
      // 404 (unknown/malformed/unowned) and 403 collapse into one generic
      // state; only genuine transport/server failures surface a retry.
      .catch((e: ApiError) =>
        setError(e.status === 404 || e.status === 403 ? UNAVAILABLE : e.message),
      );
  }, [applicationLinkId]);

  // Arrival is the consume point for the parked SSO return-to, whichever
  // landing path got us here and regardless of what the API then answers.
  useEffect(clearReturnTo, []);

  useEffect(load, [load]);

  // Where this candidate stands in Ashby, for the Review tab's log header, through the same link scope
  // as the Overview's card. `undefined` while unknown, reading or failed: that is never "Not linked".
  // `Promise.resolve()`: an adapter without the call must not take the page down.
  const [ashbyWorkflow, setAshbyWorkflow] = useState<AshbyCandidateWorkflow | null | undefined>(undefined);
  useEffect(() => {
    if (!applicationLinkId) return;
    let live = true;
    setAshbyWorkflow(undefined);
    Promise.resolve()
      .then(() => api.getAshbyScopedReviewWorkflow(applicationLinkId))
      .then((result) => {
        if (live) setAshbyWorkflow(result?.workflow ?? null);
      })
      .catch(() => {
        if (live) setAshbyWorkflow(undefined);
      });
    return () => {
      live = false;
    };
  }, [applicationLinkId]);

  if (error) {
    return (
      <CandidateShell as="main" width="narrow" className="app-scale-80 app-ground">
        <CandidateErrorState
          message={error}
          onRetry={error === UNAVAILABLE ? undefined : load}
        />
      </CandidateShell>
    );
  }
  if (!detail) {
    return (
      <CandidateShell as="main" width="narrow" className="app-scale-80 app-ground">
        <CandidateLoadingState label="Loading review…" />
      </CandidateShell>
    );
  }

  const { candidate, sessions, assessments } = detail;
  const decisionBlocked = candidate.decision_use_blocked_at != null;
  const displayStatus = candidateDisplayStatus(candidate);

  return (
    // No <Layout>: this shell intentionally has no global navigation. The
    // candidate palette is applied by CandidateShell, exactly as on the
    // normal candidate pages — styling grants no privilege and adds no
    // affordance; this route stays navigation-free and action-free.
    // `type-dense`: one step down the type scale, as on the candidate page (index.css), owner 2026-12-08.
    // `app-scale-80`: at 1024px and wider drawn as at 80% browser zoom, as every staff page is (owner, 2026-12-10).
    <CandidateShell as="main" width="wide" className="app-scale-80 app-ground type-dense">
      <CandidateHeader
        divided
        eyebrow="Candidate review"
        title={candidateDisplayName(candidate.name)}
        description={candidate.email ?? undefined}
        // R1 is not in this workspace, and this shell has no R1 tab and links nowhere, so it says where
        // the interview is. Here and not above the workspace: the workspace is measured to fill the window
        // and has 5px over its height floor at 1366x768, while beside the taller score card this line
        // adds no height. `-mt-2` closes the slot's gap so it sits under the email as one block.
        meta={
          sessions.some((session) => session.interview_round_id != null) ? (
            <p className="-mt-2 text-sm text-[var(--c-ink-secondary)]">
              The R1 interview for this candidate is on the candidate page, under R1 interview.
            </p>
          ) : undefined
        }
        // Ashby's Detailed report link lands here, so the verdict is on the first
        // screen, in the same words as the card. Hidden while decision use is
        // blocked, as on the main page.
        aside={decisionBlocked ? undefined : <HeaderScore assessments={assessments} sessions={sessions} />}
        actions={
          // The scoped payload carries the same phone-progress fields as
          // GET /api/candidates/:id, through the same helper, so the words
          // match the main candidate pages ("Abandoned: no answer", not a
          // stale "Queued").
          <span className="flex flex-col items-end gap-0.5 text-right">
            <StatusBadge tone={displayStatus.tone}>
              <span title={displayStatus.title}>{displayStatus.label}</span>
            </StatusBadge>
            {displayStatus.detail && (
              <span className="text-meta text-[var(--c-ink-secondary)]">{displayStatus.detail}</span>
            )}
          </span>
        }
      />

      {decisionBlocked && <DecisionBlockedBanner />}

      <div className="mt-4">
        <Tabs
          ariaLabel="Candidate sections"
          defaultIndex={1}
          items={[
            {
              id: 'overview',
              label: 'Overview',
              panel: (
                <ScopedOverviewTab
                  candidate={candidate}
                  sessions={sessions}
                  applicationLinkId={applicationLinkId!}
                />
              ),
            },
            {
              id: 'review',
              label: 'Review',
              panel: (
                // The workspace is drawn for the sheet the app's pages lie on, and this shell is on the
                // desk, where its sticky head and labels would read as patches. So it brings its own, out to
                // the shell's edge, with the shell's padding inside it and below the panes.
                <div className="-mx-4 bg-paper px-4 py-6 sm:-mx-6 sm:px-6">
                  <TranscriptionSyncWorkspace
                    sessions={sessions}
                    assessments={assessments}
                    blocked={decisionBlocked}
                    // Whose calls to list. Without it no place on the bar has a file under it, and Play
                    // starts the recording again from 0:00 (owner, 2026-12-15). Same read, same role and
                    // ownership rules as the candidate page; the address still carries only the link id.
                    candidateId={candidate.id}
                    candidateName={candidate.name}
                    // No role title: the scoped payload carries only the id, and this shell has no
                    // roles read, so the log header drops the cell rather than saying it is unknown.
                    ashbyWorkflow={ashbyWorkflow}
                    resumeFacts={candidate.parsed}
                  />
                </div>
              ),
            },
          ]}
        />
      </div>
    </CandidateShell>
  );
}

/** Overview, read-only: profile + sessions + notes. No actions, no backlinks. */
function ScopedOverviewTab({
  candidate,
  sessions,
  applicationLinkId,
}: {
  candidate: CandidateDetail['candidate'];
  sessions: CandidateDetail['sessions'];
  applicationLinkId: string;
}) {
  return (
    <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-3 lg:items-start">
      <CandidateProfileCard candidate={candidate} />
      <div className="space-y-4 sm:space-y-6 lg:col-span-2">
        {/* The SAME read-only card as the normal Overview, read through the
            SAME link scope this shell already uses. No new access, no new
            navigation — the API resolves the candidate server-side. */}
        <AshbyWorkflowCard source={{ kind: 'applicationLink', applicationLinkId }} />

        <SessionsSummary
          sessions={sessions}
          linkToSession={false}
          emptyLabel="No screening sessions yet."
        />
        <ScopedNotesCard applicationLinkId={applicationLinkId} />
      </div>
    </div>
  );
}

function ScopedNotesCard({ applicationLinkId }: { applicationLinkId: string }) {
  const headingId = useId();
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listAshbyScopedReviewNotes(applicationLinkId)
      .then((r) => {
        if (!cancelled) setNotes(r.notes);
      })
      .catch((e: ApiError) => {
        if (!cancelled) setErr(e.status === 404 || e.status === 403 ? UNAVAILABLE : e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [applicationLinkId]);

  return (
    <SurfaceCard as="section" labelledBy={headingId} className="p-4 sm:p-5">
      <h2 id={headingId} className="text-section text-ink">
        Notes
      </h2>
      <p className="mb-3 mt-0.5 text-label text-ink-tertiary">
        Recruiter notes, appended in order.
      </p>
      <SurfaceCard level="sunken" className="p-3">
        <NotesList notes={notes} error={err} />
      </SurfaceCard>
    </SurfaceCard>
  );
}
