/**
 * The candidate page's short TA feedback section (API 0206 `GET /api/candidates/:id/ta-feedback`):
 * the bot and TA line, the archive reason, the stage reached, and the newest three TA feedback cards
 * and notes, with "Show all".
 *
 * Rendered only when the caller passes `enabled` (GET /api/me `calibration: true`: a staff interviewer
 * or admin while the page is on; never a viewer or a shared view-only link) and renders nothing at all
 * when the candidate has no covered application. Nothing is drawn while the read runs (review S8): most
 * candidates have no covered application, so a placeholder would flash and vanish on nearly every staff
 * candidate page; the section appears once the answer says there is feedback (or the read failed).
 * The read is audited by the API: once per page visit.
 * TA text is text only (CalibrationDetailView).
 */
import { useEffect, useState } from 'react';
import { ApiError } from '../../lib/api-client';
import { GlassPanel, InlineNotice, SectionHeader } from '../design';
import { fetchCandidateTaFeedback, type CalibrationDetail } from '../../lib/calibration';
import { CalibrationDetailView } from './CalibrationDetailView';

export const TA_FEEDBACK_PREVIEW = 3;

type State = { status: 'loading' } | { status: 'ready'; items: CalibrationDetail[] } | { status: 'failed'; unavailable: boolean };

export function TaFeedbackCard({ candidateId, enabled }: { candidateId: string; enabled: boolean }) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (!enabled) return undefined;
    const ctrl = new AbortController();
    setState({ status: 'loading' });
    setShowAll(false);
    fetchCandidateTaFeedback(candidateId, ctrl.signal)
      .then((items) => setState({ status: 'ready', items }))
      .catch((error) => {
        if (ctrl.signal.aborted) return;
        setState({ status: 'failed', unavailable: error instanceof ApiError && error.code === 'calibration_source_unavailable' });
      });
    return () => ctrl.abort();
  }, [candidateId, enabled]);

  if (!enabled) return null;
  // No placeholder while loading, nothing for a candidate with no covered application (S8).
  if (state.status === 'loading') return null;
  if (state.status === 'ready' && state.items.length === 0) return null;

  const more = state.status === 'ready' && state.items.some((d) => d.cards.length > TA_FEEDBACK_PREVIEW || d.notes.length > TA_FEEDBACK_PREVIEW);

  return (
    <GlassPanel level="ruled" padding="md" className="mt-6" aria-labelledby="ta-feedback-heading">
      <SectionHeader title="TA feedback" id="ta-feedback-heading" level={3} description="What the TA decided in Ashby next to our bot’s verdict, and why." />
      {state.status === 'failed' && (
        <InlineNotice tone="warning" className="mt-3">
          {state.unavailable
            ? 'TA feedback is not available while the candidate list is being brought up to date.'
            : 'TA feedback couldn’t load. Reload the page to try again.'}
        </InlineNotice>
      )}
      {state.status === 'ready' && (
        <div className="mt-3 space-y-6">
          {state.items.map((detail) => (
            <div key={detail.link_id}>
              {state.items.length > 1 && detail.job_name && <p className="mb-2 text-label text-ink-secondary">{detail.job_name}</p>}
              <CalibrationDetailView detail={detail} limit={showAll ? undefined : TA_FEEDBACK_PREVIEW} headingLevel={4} />
            </div>
          ))}
          {more && (
            <button type="button" className="text-label font-medium text-ink underline" onClick={() => setShowAll((v) => !v)} aria-expanded={showAll}>
              {showAll ? 'Show fewer' : 'Show all'}
            </button>
          )}
        </div>
      )}
    </GlassPanel>
  );
}
