/**
 * The Calibration page (0206): filters in the address and in the request, the strip's counts, the table,
 * the drawer with the TA's reasons (text only), loading, empty, failed and source-unavailable states, and
 * axe. Every read is mocked at lib/calibration; every fixture is made up.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubMatchMedia } from '../components/design/__tests__/helpers';
import { ApiError } from '../lib/api-client';
import type { CalibrationDetail, CalibrationFacets, CalibrationRow, CalibrationRowsPage } from '../lib/calibration';

const fetchRows = vi.hoisted(() => vi.fn());
const fetchFacets = vi.hoisted(() => vi.fn());
const fetchApplication = vi.hoisted(() => vi.fn());
const fetchJobs = vi.hoisted(() => vi.fn());

vi.mock('../lib/calibration', async () => {
  const actual = await vi.importActual<typeof import('../lib/calibration')>('../lib/calibration');
  return {
    ...actual,
    fetchCalibrationRows: (...args: unknown[]) => fetchRows(...args),
    fetchCalibrationFacets: (...args: unknown[]) => fetchFacets(...args),
    fetchCalibrationApplication: (...args: unknown[]) => fetchApplication(...args),
    fetchCalibrationJobs: (...args: unknown[]) => fetchJobs(...args),
  };
});

import { CalibrationPage } from './CalibrationPage';

const JOB = '88888888-8888-4888-8888-888888888888';
const XSS = '<img src=x onerror=alert(1)>';

function row(n: number, over: Partial<CalibrationRow> = {}): CalibrationRow {
  return {
    candidate_id: `00000000-0000-4000-8000-00000000000${n}`,
    link_id: `11111111-0000-4000-8000-00000000000${n}`,
    candidate_name: `Made Up Person ${n}`,
    job_mapping_id: JOB,
    job_name: 'Made up job',
    bot: 'advance',
    ta: 'rejected',
    agreement: 'disagree',
    archive_reason_type: 'rejected_by_org',
    archive_reason_text: 'Made up reason',
    ashby_status: 'Archived',
    archived_at: '2026-12-10T00:00:00.000Z',
    stage_reached: { title: 'TA Screen', milestone: 'other', entered_at: '2026-12-02T00:00:00.000Z' },
    furthest_milestone: null,
    ta_cards: 1,
    newest_card: { overall_label: 'Strong No', submitted_at: '2026-12-02T12:00:00.000Z', stage_title: 'TA Screen' },
    ta_notes: 2,
    last_ta_activity: '2026-12-10T00:00:00.000Z',
    read: { last_read_at: '2026-12-14T00:00:00.000Z', feedback_complete: true, notes_complete: true, error_code: null },
    ...over,
  };
}

const page = (rows: CalibrationRow[], total = rows.length): CalibrationRowsPage => ({ total, page: 1, page_size: 50, rows });
const facets: CalibrationFacets = {
  total: 7,
  by: [
    { agreement: 'disagree', bot: 'advance', ta: 'rejected', count: 3 },
    { agreement: 'agree', bot: 'advance', ta: 'accepted', count: 1 },
    { agreement: 'withdrawn', bot: 'advance', ta: 'rejected', count: 2 },
    { agreement: 'pending', bot: 'hold', ta: 'pending', count: 1 },
  ],
};

function detail(over: Partial<CalibrationDetail> = {}): CalibrationDetail {
  const r = row(1);
  return {
    candidate_id: r.candidate_id, link_id: r.link_id, candidate_name: r.candidate_name, job_mapping_id: JOB, job_name: 'Made up job',
    bot: 'advance', ta: 'rejected', agreement: 'disagree', archive_reason_type: 'rejected_by_org', archive_reason_text: 'Made up reason',
    ashby_status: 'Archived', archived_at: r.archived_at, stage_reached: r.stage_reached, furthest_milestone: 'r1', read: r.read,
    stages: [{ title: 'Hello Christy', milestone: 'christy', entered_at: '2026-12-01T00:00:00.000Z', left_at: '2026-12-02T00:00:00.000Z' }],
    cards: [{
      form_title: 'Made up TA form', author_name: 'Made Up Reviewer', submitted_at: '2026-12-02T12:00:00.000Z', overall_label: 'Strong No',
      stage_title: 'TA Screen', truncated: false,
      answers: [{ title: 'Why', type: 'RichText', text: `Made up reason ${XSS}` }, { title: 'Contact', type: 'Email' }],
    }],
    bot_cards: [{ kind: 'bot_christy', submitted_at: '2026-12-01T12:00:00.000Z' }],
    notes: [{ noted_at: '2026-12-04T00:00:00.000Z', author_kind: 'ta', author_name: 'Made Up Reviewer', is_private: true, text: 'Made up private note', truncated: false }],
    ...over,
  };
}

let location = '';
function Where() {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
}

function renderPage(path = '/calibration') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        {/* Inside a <main>, as Layout renders every page (axe's landmark rule reads the whole body). */}
        <Route path="/calibration" element={<main><CalibrationPage /><Where /></main>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(false, '(max-width: 639px)');
  fetchRows.mockResolvedValue(page([row(1), row(2, { agreement: 'agree', ta: 'accepted', candidate_name: 'Made Up Person 2' })]));
  fetchFacets.mockResolvedValue(facets);
  fetchApplication.mockResolvedValue(detail());
  fetchJobs.mockResolvedValue([{ id: JOB, name: 'Made up job' }]);
});

describe('CalibrationPage', () => {
  it('reads the list and the counts, and shows them', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: /Open the TA reasons for Made Up Person 1/ })).toBeInTheDocument();
    expect(fetchRows.mock.calls[0][0]).toEqual({ job: null, agreement: null, bot: [], ta: [], page: 1 });
    const table = screen.getByRole('table');
    expect(within(table).getAllByText('Disagree').length).toBeGreaterThan(0);
    expect(within(table).getAllByText('Made up reason').length).toBe(2);
    // The strip: in scope and the agreement counts, withdrawn shown as its own figure.
    await waitFor(() => expect(screen.getByText('In scope')).toBeInTheDocument());
    expect(screen.getByText('never counted as a TA reject')).toBeInTheDocument();
  });

  it('takes its filters from the address and sends them', async () => {
    renderPage(`/calibration?job=${JOB}&agreement=disagree&bot=advance&ta=rejected,pending&page=2&junk=1`);
    await waitFor(() => expect(fetchRows).toHaveBeenCalled());
    expect(fetchRows.mock.calls[0][0]).toEqual({ job: JOB, agreement: 'disagree', bot: ['advance'], ta: ['rejected', 'pending'], page: 2 });
    expect(fetchFacets.mock.calls[0][0]).toBe(JOB);
  });

  it('puts the agreement and the chips in the address, and goes back to page 1', async () => {
    const user = userEvent.setup();
    renderPage('/calibration?page=3');
    await screen.findByRole('table');
    await user.click(within(screen.getByRole('group', { name: /Agreement between the bot and the TA/ })).getByRole('button', { name: /^Disagree/ }));
    await waitFor(() => expect(location).toBe('/calibration?agreement=disagree'));
    await user.click(within(screen.getByRole('group', { name: 'Bot verdict' })).getByRole('button', { name: 'Select' }));
    await waitFor(() => expect(location).toContain('bot=advance'));
    expect(within(screen.getByRole('group', { name: 'Bot verdict' })).getByRole('button', { name: 'Select' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(screen.getByRole('group', { name: 'TA decision' })).getByRole('button', { name: 'TA rejected' }));
    await waitFor(() => expect(location).toContain('ta=rejected'));
    expect(fetchRows.mock.calls.at(-1)![0]).toMatchObject({ agreement: 'disagree', bot: ['advance'], ta: ['rejected'], page: 1 });
  });

  it('opens the drawer with the TA reasons as plain text, and returns focus to the row', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    const opener = await screen.findByRole('button', { name: /Open the TA reasons for Made Up Person 1/ });
    await user.click(opener);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Made up TA form');
    expect(fetchApplication).toHaveBeenCalledWith(row(1).link_id, expect.anything());
    // The typed markup is text, never an element.
    expect(within(dialog).getByText(`Made up reason ${XSS}`)).toBeInTheDocument();
    expect(container.ownerDocument.querySelector('img')).toBeNull();
    expect(within(dialog).getByText('Private in Ashby')).toBeInTheDocument();
    expect(within(dialog).getByText('Not kept (Email)')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(opener).toHaveFocus();
  });

  it('shows loading first, then an empty state that says why', async () => {
    let resolve!: (v: CalibrationRowsPage) => void;
    fetchRows.mockReturnValue(new Promise<CalibrationRowsPage>((r) => { resolve = r; }));
    renderPage('/calibration?agreement=withdrawn');
    expect(screen.getByText('Loading calibration…')).toBeInTheDocument();
    resolve(page([]));
    expect(await screen.findByText('No candidate matches these filters')).toBeInTheDocument();
  });

  it('an empty page with no filter says what fills it', async () => {
    fetchRows.mockResolvedValue(page([]));
    renderPage();
    expect(await screen.findByText('No candidate to calibrate yet')).toBeInTheDocument();
  });

  it('a failed read offers a retry; source unavailable says the list is being rebuilt', async () => {
    const user = userEvent.setup();
    fetchRows.mockRejectedValueOnce(new ApiError('calibration_source_unavailable', 503, 'calibration_source_unavailable'));
    renderPage();
    expect(await screen.findByText(/The candidate list is being brought up to date/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Retry|Try again/ }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(fetchRows).toHaveBeenCalledTimes(2);
  });

  it('marks an application Ashby did not let HIKU read', async () => {
    fetchRows.mockResolvedValue(page([row(1, { read: { last_read_at: null, feedback_complete: false, notes_complete: false, error_code: 'missing_endpoint_permission' } })]));
    renderPage();
    expect(await screen.findByText('Not readable')).toBeInTheDocument();
  });

  it('has no axe violations, with the drawer open too', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByRole('table');
    await waitFor(() => expect(screen.getByText('In scope')).toBeInTheDocument());
    await expect(container).toHaveNoViolations();
    await user.click(screen.getByRole('button', { name: /Open the TA reasons for Made Up Person 1/ }));
    await within(await screen.findByRole('dialog')).findByText('Made up TA form');
    await expect(document.body).toHaveNoViolations();
  });
});
