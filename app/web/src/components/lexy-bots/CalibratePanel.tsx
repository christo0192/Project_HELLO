/**
 * Calibrate (design 6.3): the past interviews of this bot that the signed-in person may see, with the
 * bot's result and, when the candidate list carries it, the TA's decision; then a preview of what the
 * draft scorecard would have given the same interviews. No model call; stored results never change.
 */
import { useState } from 'react';
import { Button, ErrorPanel, InlineNotice, LoadingPanel, StatusBadge, Table, TBody, THead, Td, Th, Tr } from '../design';
import type { StatusTone } from '../design';
import {
  getLexyCalibration,
  lexyBotErrorCopy,
  lexyBotKeys,
  previewLexyCalibration,
} from '../../lib/lexy-bots';
import { CALIBRATION_AGREEMENTS } from '../../lib/lexy-bots';
import type { AgreementCounts, CalibrationPreview, CalibrationRound, LexyVerdict } from '../../lib/lexy-bots';
import { useAppQuery, useQueryPrefix } from '../../lib/query/scope';
import { formatDate } from '../../lib/datetime';
import { useEditor } from './editor-context';
import { TOUCH } from './TopicCard';

const VERDICT: Record<LexyVerdict, { label: string; tone: StatusTone }> = {
  advance: { label: 'Select', tone: 'success' },
  hold: { label: 'Borderline', tone: 'warning' },
  reject: { label: 'Reject', tone: 'closed' },
};

const AGREEMENT: Record<NonNullable<CalibrationRound['agreement']>, string> = {
  agree: 'Agrees',
  disagree: 'Disagrees',
  borderline: 'Borderline',
  withdrawn: 'Withdrawn',
  pending: 'Waiting for the TA',
};

/** The agreement words after a count: "3 agree, 1 disagree, 2 waiting for the TA". */
const AGREEMENT_COUNT: Record<NonNullable<CalibrationRound['agreement']>, string> = {
  agree: 'agree with the TA',
  disagree: 'disagree',
  borderline: 'borderline',
  withdrawn: 'withdrawn',
  pending: 'waiting for the TA',
};

const TA: Record<NonNullable<CalibrationRound['ta_decision']>, string> = {
  accepted: 'Accepted',
  rejected: 'Rejected',
  pending: 'Not decided',
};

function VerdictWord({ verdict, cutShort }: { verdict: LexyVerdict | null; cutShort?: boolean }) {
  if (cutShort) return <span className="text-label text-ink-secondary">Cut short</span>;
  if (!verdict) return <span className="text-label text-ink-tertiary">No result</span>;
  return <StatusBadge tone={VERDICT[verdict].tone}>{VERDICT[verdict].label}</StatusBadge>;
}

function agreementWords(c: AgreementCounts): string {
  const parts = CALIBRATION_AGREEMENTS.filter((key) => c[key] > 0).map((key) => `${c[key]} ${AGREEMENT_COUNT[key]}`);
  return parts.length ? parts.join(', ') : 'No TA decisions yet';
}

function counts(c: CalibrationPreview['before']): string {
  return `${c.advance} Select, ${c.hold} Borderline, ${c.reject} Reject${c.no_verdict ? `, ${c.no_verdict} without a result` : ''}`;
}

export function CalibratePanel() {
  const { botId, draft } = useEditor();
  const prefix = useQueryPrefix();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<CalibrationPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const query = useAppQuery({
    queryKey: lexyBotKeys.calibration(prefix, botId),
    queryFn: ({ signal }) => getLexyCalibration(botId, signal),
    staleTime: 0,
    enabled: open,
  });

  async function runPreview() {
    if (previewing) return;
    setPreviewing(true);
    setPreviewError(null);
    try {
      setPreview(await previewLexyCalibration(botId, draft.scorecard));
    } catch (e) {
      setPreviewError(lexyBotErrorCopy(e, 'The preview could not run.'));
    } finally {
      setPreviewing(false);
    }
  }

  const data = query.data;
  const showTa = data?.ta_decision_available === true;

  return (
    <section aria-labelledby="lexy-calibrate-heading" className="flex flex-col gap-3 border-t border-[var(--rule)] pt-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="lexy-calibrate-heading" className="text-section text-ink">Calibrate</h2>
          <p className="mt-1 max-w-[70ch] text-label text-ink-secondary">
            Compare this bot's past results with the TA's decisions, and see what the settings above would have given. Only
            interviews of candidates you can see are listed.
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className={TOUCH}
          aria-expanded={open}
          aria-controls="lexy-calibrate-body"
          onClick={() => setOpen((was) => !was)}
        >
          {open ? 'Hide' : 'Calibrate'}
        </Button>
      </div>
      {/* Closed: `hidden`, and no display utility of its own (a `flex` class would outrank the attribute). */}
      <div id="lexy-calibrate-body" hidden={!open} className={open ? 'flex flex-col gap-4' : 'hidden'}>
        {open && query.isPending && <LoadingPanel compact label="Loading past interviews…" />}
        {open && query.error && (
          <ErrorPanel compact message={lexyBotErrorCopy(query.error, 'Past interviews could not load.')} onRetry={() => void query.refetch()} />
        )}
        {data && data.rounds.length === 0 && (
          <p className="text-label text-ink-secondary">No scored interviews of this bot yet.</p>
        )}
        {data && data.rounds.length > 0 && (
          <>
            <Table caption="Past interviews of this bot" focusWhenScrolling>
                <THead>
                  <Tr>
                    <Th>Candidate</Th>
                    <Th>Version</Th>
                    <Th>Result</Th>
                    <Th>Score</Th>
                    {showTa && <Th>TA decision</Th>}
                    {showTa && <Th>Agreement</Th>}
                    <Th>Date</Th>
                  </Tr>
                </THead>
                <TBody>
                  {data.rounds.map((round) => (
                    <Tr key={round.round_id}>
                      <Td>{round.candidate_name ?? 'Candidate'}</Td>
                      <Td className="tabular-nums">{round.version ?? '—'}</Td>
                      <Td><VerdictWord verdict={round.verdict} cutShort={round.cut_short} /></Td>
                      <Td className="tabular-nums">{round.overall === null ? '—' : Math.round(round.overall)}</Td>
                      {showTa && <Td>{round.ta_decision ? TA[round.ta_decision] : '—'}</Td>}
                      {showTa && <Td>{round.agreement ? AGREEMENT[round.agreement] : '—'}</Td>}
                      <Td className="whitespace-nowrap">{round.scored_at ? formatDate(round.scored_at) : '—'}</Td>
                    </Tr>
                  ))}
                </TBody>
            </Table>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="primary" size="sm" className={TOUCH} loading={previewing} aria-disabled={previewing} onClick={() => void runPreview()}>
                Preview with these settings
              </Button>
              <span className="text-meta text-ink-tertiary">Uses the scorecard as it is on this tab now, saved or not.</span>
            </div>
          </>
        )}
        {previewError && <InlineNotice tone="danger" role="alert">{previewError}</InlineNotice>}
        <div role="status" aria-live="polite">
          {preview && (
            <div className="flex flex-col gap-3">
              <dl className="grid gap-x-6 gap-y-1 text-label sm:grid-cols-[auto_1fr]">
                <dt className="text-ink-secondary">Now</dt>
                <dd className="tabular-nums text-ink">{counts(preview.before)}</dd>
                <dt className="text-ink-secondary">With these settings</dt>
                <dd className="tabular-nums text-ink">{counts(preview.after)}</dd>
                {preview.agreement_before !== null && (
                  <>
                    <dt className="text-ink-secondary">Against the TA's decisions now</dt>
                    <dd className="tabular-nums text-ink">{agreementWords(preview.agreement_before)}</dd>
                  </>
                )}
                {preview.agreement_after !== null && (
                  <>
                    <dt className="text-ink-secondary">Against the TA's decisions with these settings</dt>
                    <dd className="tabular-nums text-ink">{agreementWords(preview.agreement_after)}</dd>
                  </>
                )}
              </dl>
              {preview.changed.length === 0 ? (
                <p className="text-label text-ink-secondary">No result would change.</p>
              ) : (
                <ul className="divide-y divide-[var(--rule)] border-y border-[var(--rule)]" aria-label="Results that would change">
                  {preview.changed.map((row) => (
                    <li key={row.round_id} className="flex flex-col gap-1 py-2 text-label">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 flex-1 font-medium text-ink">{row.candidate_name ?? 'Candidate'}</span>
                        <VerdictWord verdict={row.before} />
                        {row.overall_before !== null && <span className="tabular-nums text-ink-secondary">{Math.round(row.overall_before)}</span>}
                        <span aria-hidden="true" className="text-ink-tertiary">→</span>
                        <span className="sr-only">would become</span>
                        <VerdictWord verdict={row.after} />
                        {row.overall_after !== null && <span className="tabular-nums text-ink-secondary">{Math.round(row.overall_after)}</span>}
                      </div>
                      {row.ta_decision && (
                        <p className="text-ink-secondary">
                          TA decision: {TA[row.ta_decision]}
                          {row.agreement_before && row.agreement_after
                            ? `. ${AGREEMENT[row.agreement_before]} now, ${AGREEMENT[row.agreement_after].toLowerCase()} with these settings.`
                            : '.'}
                        </p>
                      )}
                      {row.reasons.length > 0 && (
                        <ul className="list-disc pl-5 text-ink-secondary" aria-label="Why, with these settings">
                          {row.reasons.map((reason, i) => <li key={i}>{reason}</li>)}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-meta text-ink-tertiary">
                Stored results never change. A published scorecard applies to interviews that start after it.
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
