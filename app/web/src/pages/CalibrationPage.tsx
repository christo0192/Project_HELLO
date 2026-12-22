/**
 * Calibration (API 0206): our bot's verdict next to the TA's decision per candidate, with the TA's
 * reasons, so the scoring bot can be calibrated ("if the bot says Select and the TA says Reject, we use
 * the feedback on why").
 *
 * WHO. Admins, and only when GET /api/me says `calibration: true` (CALIBRATION_PAGE=on). App.tsx answers an
 * interviewer with "Not available to your role" (owner, 2026-12-22) and anyone without the flag as any
 * unknown path; neither has the nav item, and neither loads this page.
 *
 * FILTERS live in the address (`?job=`, `?agreement=`, `?bot=`, `?ta=`, `?page=`), so a trip to a
 * candidate and back keeps them.
 *
 * READS. The list and the counts are read on every visit and filter change (no prefetch). A row opens a
 * drawer that reads that one application (an AUDITED read, once per open). TA text is rendered as text
 * only (CalibrationDetailView).
 *
 * STATES. Loading, failed and empty are three different things; `calibration_source_unavailable` says
 * the candidate list is being rebuilt, not "no data".
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError } from '../api';
import {
  Combobox,
  EmptyPanel,
  ErrorPanel,
  GlassPanel,
  LoadingPanel,
  MetricStrip,
  PageHeader,
  Pagination,
  SegmentedControl,
  SlideOver,
  Table,
  TBody,
  THead,
  Td,
  Th,
  Tr,
} from '../components/design';
import { AgreementBadge, CalibrationDetailView } from '../components/calibration/CalibrationDetailView';
import { apiErrorCopy } from '../lib/api-error-copy';
import { formatDate } from '../lib/datetime';
import {
  AGREEMENTS,
  AGREEMENT_LABELS,
  BOT_VERDICTS,
  CALIBRATION_DESCRIPTION,
  CALIBRATION_PAGE_SIZE,
  CALIBRATION_TITLE,
  TA_DECISIONS,
  TA_LABELS,
  agreementCounts,
  botLabel,
  fetchCalibrationApplication,
  fetchCalibrationFacets,
  fetchCalibrationJobs,
  fetchCalibrationRows,
  filtersFromParams,
  type Agreement,
  type BotVerdict,
  type CalibrationDetail,
  type CalibrationFacets,
  type CalibrationRow,
  type CalibrationRowsPage,
  type TaDecision,
} from '../lib/calibration';

const TITLE = CALIBRATION_TITLE;
const DESCRIPTION = CALIBRATION_DESCRIPTION;

type Read<T> = { status: 'loading' } | { status: 'ready'; data: T } | { status: 'failed'; error: unknown };

interface JobOption { id: string; name: string | null }

function failureText(error: unknown): string {
  if (error instanceof ApiError && error.code === 'calibration_source_unavailable') {
    return 'The candidate list is being brought up to date, so this page cannot answer right now. Try again in a few minutes.';
  }
  return apiErrorCopy(error);
}

function Chip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={`rounded-full border px-3 py-1 text-label transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 ${
        pressed ? 'border-ink bg-ink text-white' : 'border-line bg-transparent text-ink hover:bg-surface-secondary'
      }`}
    >
      {children}
    </button>
  );
}

export function CalibrationPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = useMemo(() => filtersFromParams(searchParams), [searchParams]);
  const [rows, setRows] = useState<Read<CalibrationRowsPage>>({ status: 'loading' });
  const [facets, setFacets] = useState<Read<CalibrationFacets>>({ status: 'loading' });
  const [jobs, setJobs] = useState<JobOption[] | null>(null);
  const [attempt, setAttempt] = useState(0);

  const changeAddress = useCallback((edit: (p: URLSearchParams) => void) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      edit(next);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  // The job picker: the same mapped Ashby jobs the Candidates page filters by.
  useEffect(() => {
    const ctrl = new AbortController();
    fetchCalibrationJobs(ctrl.signal)
      .then(setJobs)
      .catch(() => { if (!ctrl.signal.aborted) setJobs([]); });
    return () => ctrl.abort();
  }, []);

  const filterKey = JSON.stringify(filters);
  useEffect(() => {
    const ctrl = new AbortController();
    setRows({ status: 'loading' });
    fetchCalibrationRows(filters, ctrl.signal)
      .then((data) => setRows({ status: 'ready', data }))
      .catch((error) => { if (!ctrl.signal.aborted) setRows({ status: 'failed', error }); });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, attempt]);

  useEffect(() => {
    const ctrl = new AbortController();
    setFacets({ status: 'loading' });
    fetchCalibrationFacets(filters.job, ctrl.signal)
      .then((data) => setFacets({ status: 'ready', data }))
      .catch((error) => { if (!ctrl.signal.aborted) setFacets({ status: 'failed', error }); });
    return () => ctrl.abort();
  }, [filters.job, attempt]);

  // The drawer: one application, read once per open (an audited read).
  const openerRef = useRef<HTMLElement | null>(null);
  const [openRow, setOpenRow] = useState<CalibrationRow | null>(null);
  const [detail, setDetail] = useState<Read<CalibrationDetail>>({ status: 'loading' });
  useEffect(() => {
    if (!openRow) return undefined;
    const ctrl = new AbortController();
    setDetail({ status: 'loading' });
    fetchCalibrationApplication(openRow.link_id, ctrl.signal)
      .then((data) => setDetail({ status: 'ready', data }))
      .catch((error) => { if (!ctrl.signal.aborted) setDetail({ status: 'failed', error }); });
    return () => ctrl.abort();
  }, [openRow]);

  const selectJob = (next: string) => changeAddress((p) => { if (next) p.set('job', next); else p.delete('job'); p.delete('page'); });
  const selectAgreement = (next: Agreement | 'all') =>
    changeAddress((p) => { if (next === 'all') p.delete('agreement'); else p.set('agreement', next); p.delete('page'); });
  const toggle = <T extends string>(key: 'bot' | 'ta', current: T[], value: T, order: readonly T[]) =>
    changeAddress((p) => {
      const set = new Set(current);
      if (set.has(value)) set.delete(value); else set.add(value);
      const list = order.filter((v) => set.has(v));
      if (list.length === 0) p.delete(key); else p.set(key, list.join(','));
      p.delete('page');
    });
  const setPage = (page: number) => changeAddress((p) => { if (page <= 1) p.delete('page'); else p.set('page', String(page)); });
  const resetFilters = () => setSearchParams(new URLSearchParams(), { replace: true });
  const filtered = filters.job !== null || filters.agreement !== null || filters.bot.length > 0 || filters.ta.length > 0;

  const counts = facets.status === 'ready' ? agreementCounts(facets.data) : null;
  const total = facets.status === 'ready' ? facets.data.total : null;
  const decided = counts ? counts.agree + counts.disagree : 0;
  const dash = '—';
  const metric = (n: number | null | undefined) => (n === null || n === undefined ? dash : n.toLocaleString('en-GB'));

  const jobOptions = [{ value: '', label: 'All jobs' }, ...(jobs ?? []).map((j) => ({ value: j.id, label: j.name ?? 'Unnamed job' }))];
  const segment: Agreement | 'all' = filters.agreement ?? 'all';
  const segmentOptions = [
    { value: 'all' as const, label: 'All' },
    ...AGREEMENTS.map((a) => ({ value: a, label: AGREEMENT_LABELS[a], ...(counts ? { count: counts[a] } : {}) })),
  ];

  const page = rows.status === 'ready' ? rows.data : null;
  const pageCount = page ? Math.max(1, Math.ceil(page.total / CALIBRATION_PAGE_SIZE)) : 1;

  return (
    <div>
      <PageHeader title={TITLE} description={DESCRIPTION} />

      <MetricStrip
        label="Bot and TA"
        hideLabel
        headingLevel={2}
        className="mt-6"
        items={[
          { key: 'scope', label: 'In scope', value: metric(total), context: 'a bot verdict and a TA decision' },
          { key: 'disagree', label: 'Disagree', value: metric(counts?.disagree), tone: 'danger',
            context: counts && decided > 0 ? `${Math.round((counts.disagree / decided) * 100)}% of decided` : undefined },
          { key: 'agree', label: 'Agree', value: metric(counts?.agree), tone: 'success' },
          { key: 'borderline', label: 'Borderline', value: metric(counts?.borderline), tone: 'warning' },
          { key: 'withdrawn', label: 'Withdrawn', value: metric(counts?.withdrawn), tone: 'closed', context: 'never counted as a TA reject' },
          { key: 'pending', label: 'TA pending', value: metric(counts?.pending) },
        ]}
      />

      <GlassPanel level="ruled" padding="md" className="mt-6">
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex w-full flex-col gap-1 sm:w-64">
            <span id="calibration-job-label" className="form-label">Job</span>
            <Combobox
              id="calibration-job"
              labelId="calibration-job-label"
              size="md"
              floating
              value={filters.job ?? ''}
              onChange={selectJob}
              options={jobOptions}
              placeholder="All jobs"
              searchLabel="Search jobs"
              listLabel="Mapped Ashby jobs"
              noun={['job', 'jobs']}
              loading={jobs === null}
              className="w-full"
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="form-label" aria-hidden="true">Bot and TA</span>
            <SegmentedControl ariaLabel="Agreement between the bot and the TA" value={segment} onChange={selectAgreement} options={segmentOptions} />
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2" role="group" aria-label="Bot verdict">
          <span className="text-label text-ink-secondary">Bot verdict</span>
          {BOT_VERDICTS.map((b) => (
            <Chip key={b} pressed={filters.bot.includes(b)} onClick={() => toggle<BotVerdict>('bot', filters.bot, b, BOT_VERDICTS)}>{botLabel(b)}</Chip>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2" role="group" aria-label="TA decision">
          <span className="text-label text-ink-secondary">TA decision</span>
          {TA_DECISIONS.map((t) => (
            <Chip key={t} pressed={filters.ta.includes(t)} onClick={() => toggle<TaDecision>('ta', filters.ta, t, TA_DECISIONS)}>{TA_LABELS[t]}</Chip>
          ))}
        </div>
      </GlassPanel>

      {rows.status === 'loading' && (
        <GlassPanel level="ruled" padding="md" className="mt-6"><LoadingPanel label="Loading calibration…" /></GlassPanel>
      )}

      {rows.status === 'failed' && (
        <GlassPanel level="ruled" padding="md" className="mt-6">
          <ErrorPanel
            message={`Calibration couldn’t load. ${failureText(rows.error)}`}
            onRetry={rows.error instanceof ApiError && rows.error.status === 403 ? undefined : () => setAttempt((n) => n + 1)}
          />
        </GlassPanel>
      )}

      {page && page.rows.length === 0 && (
        <GlassPanel level="ruled" padding="md" className="mt-6">
          <EmptyPanel
            title={filtered ? 'No candidate matches these filters' : 'No candidate to calibrate yet'}
            hint={filtered
              ? 'Clear a filter, or choose all jobs.'
              : 'A candidate appears here once our bot’s scorecard reached Ashby and the TA’s feedback has been read.'}
            action={filtered ? <button type="button" className="text-label underline" onClick={resetFilters}>Clear filters</button> : undefined}
          />
        </GlassPanel>
      )}

      {page && page.rows.length > 0 && (
        <div className="mt-6">
          <Table caption="Bot verdict and TA decision per candidate" focusWhenScrolling>
            <THead>
              <Tr>
                <Th scope="col">Candidate</Th>
                <Th scope="col">Job</Th>
                <Th scope="col">Bot</Th>
                <Th scope="col">TA</Th>
                <Th scope="col">Stage reached</Th>
                <Th scope="col">Archive reason</Th>
                <Th scope="col">TA feedback</Th>
                <Th scope="col">Notes</Th>
                <Th scope="col">Last TA activity</Th>
              </Tr>
            </THead>
            <TBody>
              {page.rows.map((row) => (
                <Tr key={row.candidate_id}>
                  <Td>
                    <button
                      type="button"
                      className="text-left font-medium text-ink underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2"
                      onClick={(e) => { openerRef.current = e.currentTarget; setOpenRow(row); }}
                      aria-label={`Open the TA reasons for ${row.candidate_name ?? 'this candidate'}`}
                    >
                      {row.candidate_name ?? 'Unnamed candidate'}
                    </button>
                    <Link to={`/candidates/${row.candidate_id}?tab=phone`} className="block text-meta text-ink-tertiary underline-offset-2 hover:underline">
                      Candidate page
                    </Link>
                  </Td>
                  <Td>{row.job_name ?? '—'}</Td>
                  <Td>{botLabel(row.bot)}</Td>
                  <Td>
                    <span className="block">{row.agreement === 'withdrawn' ? 'Withdrawn' : TA_LABELS[row.ta]}</span>
                    <AgreementBadge agreement={row.agreement} />
                  </Td>
                  <Td>
                    {row.stage_reached?.title ?? '—'}
                    {row.archived_at && <span className="block text-meta text-ink-tertiary">{formatDate(row.archived_at)}</span>}
                  </Td>
                  <Td>{row.archive_reason_text ?? (row.ashby_status === 'Archived' ? 'No reason given' : '—')}</Td>
                  <Td>
                    {row.ta_cards}
                    {row.newest_card && (
                      <span className="block text-meta text-ink-tertiary">
                        {[row.newest_card.overall_label, row.newest_card.stage_title].filter(Boolean).join(' · ') || null}
                      </span>
                    )}
                    {row.read.error_code === 'missing_endpoint_permission' && <span className="block text-meta text-ink-tertiary">Not readable</span>}
                  </Td>
                  <Td>{row.ta_notes}</Td>
                  <Td>{row.last_ta_activity ? formatDate(row.last_ta_activity) : '—'}</Td>
                </Tr>
              ))}
            </TBody>
          </Table>
          <Pagination
            noun="candidates"
            hidePageSize
            state={{
              page: page.page,
              pageSize: CALIBRATION_PAGE_SIZE,
              pageCount,
              total: page.total,
              from: (page.page - 1) * CALIBRATION_PAGE_SIZE + 1,
              to: (page.page - 1) * CALIBRATION_PAGE_SIZE + page.rows.length,
              setPage,
              setPageSize: () => undefined,
            }}
          />
        </div>
      )}

      <SlideOver
        open={openRow !== null}
        onClose={() => setOpenRow(null)}
        title={openRow?.candidate_name ?? 'Candidate'}
        description={openRow?.job_name ?? undefined}
        idPrefix="calibration-detail"
        returnFocusRef={openerRef}
      >
        {detail.status === 'loading' && <LoadingPanel label="Loading the TA’s reasons…" />}
        {detail.status === 'failed' && (
          <ErrorPanel message={`The TA’s reasons couldn’t load. ${failureText(detail.error)}`} onRetry={() => openRow && setOpenRow({ ...openRow })} />
        )}
        {detail.status === 'ready' && <CalibrationDetailView detail={detail.data} />}
      </SlideOver>
    </div>
  );
}

export default CalibrationPage;
