/**
 * The report print view (M047 S7): built only from the print export, text only (no app shell), each block
 * with its heading, clock note, as-of line and table, the "Prepared by" line and the footer sentence;
 * Print calls window.print(); 404 and other failures in plain words; one read per visit.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AskHikuReportPrintPage } from './AskHikuReportPrintPage';
import { ApiError } from '../lib/api-client';
import { HIKU_COPY } from '../lib/hiku/copy';
import { SERVER_REPORT_ID, serverReportPrint } from '../test/hikuServerFixtures';

const api = vi.hoisted(() => ({ hikuReportPrint: vi.fn() }));
vi.mock('../api', () => ({ api }));

function renderPrint(from?: string) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: `/ask-hiku/reports/${SERVER_REPORT_ID}/print`, state: from ? { from } : null }]}>
      <Routes>
        <Route path="/ask-hiku/reports/:reportId/print" element={<AskHikuReportPrintPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

// Braces: a function returned from beforeEach is run as its teardown (here it would call the mock).
beforeEach(() => {
  api.hikuReportPrint.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('AskHikuReportPrintPage', () => {
  it('the report from the print data: title, scope, prepared line, blocks with tables, footer; Print prints', async () => {
    api.hikuReportPrint.mockResolvedValue({ print: serverReportPrint() });
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const { container } = renderPrint('/ask-hiku/11111111-2222-4333-8444-555555555555');
    const title = await screen.findByRole('heading', { level: 1, name: 'Job report, 2026-12-08 to 2026-12-14' });
    expect(title).toBeInTheDocument();
    expect(api.hikuReportPrint).toHaveBeenCalledWith(SERVER_REPORT_ID, expect.any(AbortSignal));
    expect(screen.getByText('One job: Senior Backend Engineer - Payments Platform')).toBeInTheDocument();
    expect(screen.getByText('Prepared by HIKU on 2026-12-14 09:35 (IST) from HIKU data you may see.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Pipeline and verdicts' })).toBeInTheDocument();
    expect(screen.getByText('These figures use UTC days, not IST days. Verdict counts include candidates whose result is blocked from use.')).toBeInTheDocument();
    const funnel = screen.getByRole('table', { name: 'Screening funnel' });
    expect(within(funnel).getByRole('cell', { name: '61.0% (73 of 120)' })).toBeInTheDocument();
    expect(screen.getByText('Figures are counts from HIKU. Rates show the two counts they come from.')).toBeInTheDocument();
    // The way back and Print are hidden in the printout; the page is the report alone.
    const actions = screen.getByRole('navigation', { name: 'Report actions' });
    expect(actions).toHaveClass('print:hidden');
    expect(within(actions).getByRole('link', { name: HIKU_COPY.backToAskHiku })).toHaveAttribute('href', '/ask-hiku/11111111-2222-4333-8444-555555555555');
    await userEvent.click(within(actions).getByRole('button', { name: 'Print' }));
    expect(print).toHaveBeenCalledTimes(1);
    expect(document.title).toBe('Job report, 2026-12-08 to 2026-12-14');
    expect(container.querySelectorAll('[data-hiku-report-block]')).toHaveLength(2);
    for (const block of container.querySelectorAll('[data-hiku-report-block]')) expect(block).toHaveClass('break-inside-avoid');
    await expect(container).toHaveNoViolations();
    expect(api.hikuReportPrint).toHaveBeenCalledTimes(1);
  });

  it('404: not available, in plain words, no retry; the way back goes to Ask Hiku', async () => {
    api.hikuReportPrint.mockRejectedValue(new ApiError('not_found', 404, 'not_found'));
    renderPrint();
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_COPY.reportUnavailable);
    expect(screen.getByRole('heading', { level: 1, name: 'Report' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: HIKU_COPY.retry })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Print' })).toBeNull();
    expect(screen.getByRole('link', { name: HIKU_COPY.backToAskHiku })).toHaveAttribute('href', '/ask-hiku');
  });

  it('another failure, or data it cannot draw: says so with Try again, which reads once more', async () => {
    api.hikuReportPrint.mockRejectedValueOnce(new ApiError('hiku_error', 500, 'hiku_error')).mockResolvedValueOnce({ print: { title: 3 } });
    renderPrint();
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_COPY.reportLoadFailed);
    await userEvent.click(screen.getByRole('button', { name: HIKU_COPY.retry }));
    await waitFor(() => expect(api.hikuReportPrint).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_COPY.reportLoadFailed);
  });

  it('while it loads: a heading and a line of text; a kind this page does not know is still drawn', async () => {
    let answer: (v: unknown) => void = () => {};
    api.hikuReportPrint.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderPrint();
    expect(screen.getByRole('heading', { level: 1, name: 'Report' })).toBeInTheDocument();
    expect(screen.getByText('Loading the report…')).toBeInTheDocument();
    answer({ print: { ...serverReportPrint(), kind: 'quarterly_board_pack' } });
    expect(await screen.findByRole('heading', { level: 1, name: 'Job report, 2026-12-08 to 2026-12-14' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'Report' })).toBeNull();
    expect(api.hikuReportPrint).toHaveBeenCalledTimes(1);
  });

  it('a way back that is not an Ask Hiku chat path goes home', async () => {
    api.hikuReportPrint.mockResolvedValue({ print: serverReportPrint() });
    renderPrint('https://elsewhere.example/x');
    expect(await screen.findByRole('link', { name: HIKU_COPY.backToAskHiku })).toHaveAttribute('href', '/ask-hiku');
  });
});
