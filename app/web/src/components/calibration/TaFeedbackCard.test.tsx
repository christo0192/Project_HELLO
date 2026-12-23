/**
 * The candidate page's TA feedback section (0206) and who gets Calibration at all.
 *
 * Pins: nothing is read or rendered unless enabled; nothing is rendered for a candidate with no covered
 * application; the newest three cards and notes with "Show all"; TA text as plain text (a typed
 * `<img onerror>` stays characters); private notes marked; source unavailable said plainly; axe;
 * `calibrationEnabledFor` (the candidate page, and whether the route exists): staff interviewers and
 * admins only, and only when /api/me says so; `calibrationPageFor` (the page and its nav item): admins.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api-client';
import type { CalibrationDetail } from '../../lib/calibration';

const fetchCandidate = vi.hoisted(() => vi.fn());
vi.mock('../../lib/calibration', async () => {
  const actual = await vi.importActual<typeof import('../../lib/calibration')>('../../lib/calibration');
  return { ...actual, fetchCandidateTaFeedback: (...args: unknown[]) => fetchCandidate(...args) };
});

import { TaFeedbackCard } from './TaFeedbackCard';
import { calibrationEnabledFor, calibrationPageFor, filtersFromParams, calibrationRowsPath, readNote } from '../../lib/calibration';

const CAND = '00000000-0000-4000-8000-000000000001';

function detail(cards: number, notes: number): CalibrationDetail {
  return {
    candidate_id: CAND, link_id: '11111111-0000-4000-8000-000000000001', candidate_name: 'Made Up Person', job_mapping_id: null,
    job_name: 'Made up job', bot: 'advance', ta: 'rejected', agreement: 'disagree', archive_reason_type: 'rejected_by_org',
    archive_reason_text: 'Made up reason', ashby_status: 'Archived', archived_at: '2026-12-10T00:00:00.000Z',
    stage_reached: { title: 'TA Screen', milestone: 'other', entered_at: null }, furthest_milestone: null,
    read: { last_read_at: '2026-12-14T00:00:00.000Z', feedback_complete: true, notes_complete: true, error_code: null },
    stages: [],
    cards: Array.from({ length: cards }, (_, i) => ({
      form_title: `Made up form ${i + 1}`, author_name: 'Made Up Reviewer', submitted_at: `2026-12-0${i + 1}T00:00:00.000Z`,
      overall_label: 'Strong No', stage_title: null, truncated: false,
      answers: [{ title: 'Why', type: 'String', text: i === 0 ? 'Made up <img src=x onerror=alert(1)> text' : 'Made up' }],
    })),
    bot_cards: [],
    notes: Array.from({ length: notes }, (_, i) => ({
      noted_at: `2026-12-0${i + 1}T00:00:00.000Z`, author_kind: 'ta' as const, author_name: 'Made Up Reviewer',
      is_private: i === 0, text: `Made up note ${i + 1}`, truncated: false,
    })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchCandidate.mockResolvedValue([detail(5, 4)]);
});

describe('TaFeedbackCard', () => {
  it('not enabled: no read and nothing rendered', () => {
    const { container } = render(<TaFeedbackCard candidateId={CAND} enabled={false} />);
    expect(container).toBeEmptyDOMElement();
    expect(fetchCandidate).not.toHaveBeenCalled();
  });

  it('no covered application: nothing rendered', async () => {
    fetchCandidate.mockResolvedValue([]);
    const { container } = render(<TaFeedbackCard candidateId={CAND} enabled />);
    await waitFor(() => expect(fetchCandidate).toHaveBeenCalledWith(CAND, expect.anything()));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('the bot and TA line, the newest three cards and notes, then Show all', async () => {
    const user = userEvent.setup();
    render(<TaFeedbackCard candidateId={CAND} enabled />);
    expect(await screen.findByText('Made up form 1')).toBeInTheDocument();
    expect(screen.getByText('Select')).toBeInTheDocument();
    expect(screen.getByText('TA rejected')).toBeInTheDocument();
    expect(screen.getByText('Made up reason')).toBeInTheDocument();
    expect(screen.queryByText('Made up form 4')).toBeNull();
    expect(screen.queryByText('Made up note 4')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByText('Made up form 5')).toBeInTheDocument();
    expect(screen.getByText('Made up note 4')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('draws nothing while the read runs: no placeholder that flashes and vanishes (S8)', async () => {
    let answer: (items: CalibrationDetail[]) => void = () => undefined;
    fetchCandidate.mockReturnValue(new Promise<CalibrationDetail[]>((resolve) => { answer = resolve; }));
    const { container } = render(<TaFeedbackCard candidateId={CAND} enabled />);
    await waitFor(() => expect(fetchCandidate).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    answer([detail(1, 0)]);
    expect(await screen.findByRole('heading', { name: 'TA feedback' })).toBeInTheDocument();
  });

  it('a card title sits one level below the section titles it is under', async () => {
    render(<TaFeedbackCard candidateId={CAND} enabled />);
    expect(await screen.findByRole('heading', { name: 'Made up form 1', level: 5 })).toBeInTheDocument();
  });

  it('TA text is text: markup typed by a person never becomes an element (M15)', async () => {
    const { container } = render(<TaFeedbackCard candidateId={CAND} enabled />);
    expect(await screen.findByText('Made up <img src=x onerror=alert(1)> text')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('marks a private note "Private in Ashby"', async () => {
    render(<TaFeedbackCard candidateId={CAND} enabled />);
    expect(await screen.findByText('Private in Ashby')).toBeInTheDocument();
  });

  it('says so when the source is not available', async () => {
    fetchCandidate.mockRejectedValue(new ApiError('calibration_source_unavailable', 503, 'calibration_source_unavailable'));
    render(<TaFeedbackCard candidateId={CAND} enabled />);
    expect(await screen.findByText(/not available while the candidate list is being brought up to date/)).toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { container } = render(<TaFeedbackCard candidateId={CAND} enabled />);
    await screen.findByText('Made up form 1');
    await expect(container).toHaveNoViolations();
  });
});

describe('calibrationEnabledFor', () => {
  const me = (role: 'admin' | 'interviewer' | 'viewer', extra: Record<string, unknown> = {}) =>
    ({ userId: 'u', email: null, role, active: true, ...extra }) as never;
  it('staff interviewers and admins, only when /api/me says so', () => {
    expect(calibrationEnabledFor(me('admin', { calibration: true }))).toBe(true);
    expect(calibrationEnabledFor(me('interviewer', { calibration: true }))).toBe(true);
    expect(calibrationEnabledFor(me('viewer', { calibration: true }))).toBe(false);
    expect(calibrationEnabledFor(me('admin', { calibration: true, principal: 'shared_viewer' }))).toBe(false);
    expect(calibrationEnabledFor(me('admin'))).toBe(false);
    expect(calibrationEnabledFor(null)).toBe(false);
  });
});

describe('calibrationPageFor', () => {
  const me = (role: 'admin' | 'interviewer' | 'viewer', extra: Record<string, unknown> = {}) =>
    ({ userId: 'u', email: null, role, active: true, ...extra }) as never;
  it('admins only, and only when /api/me says so (owner, 2026-12-22)', () => {
    expect(calibrationPageFor(me('admin', { calibration: true }))).toBe(true);
    expect(calibrationPageFor(me('interviewer', { calibration: true }))).toBe(false);
    expect(calibrationPageFor(me('viewer', { calibration: true }))).toBe(false);
    expect(calibrationPageFor(me('admin', { calibration: true, principal: 'shared_viewer' }))).toBe(false);
    expect(calibrationPageFor(me('admin'))).toBe(false);
    expect(calibrationPageFor(null)).toBe(false);
  });
});

describe('the address and the request', () => {
  it('keeps only known values, in a fixed order', () => {
    const f = filtersFromParams(new URLSearchParams('agreement=nope&bot=reject,advance,reject,x&ta=pending&page=-2&job=bad'));
    expect(f).toEqual({ job: null, agreement: null, bot: ['reject', 'advance'], ta: ['pending'], page: 1 });
    expect(calibrationRowsPath({ ...f, agreement: 'disagree', page: 2 }))
      .toBe('/api/calibration/rows?agreement=disagree&bot=reject%2Cadvance&ta=pending&page=2&page_size=50');
  });
  it('never says "none" for something it could not read', () => {
    expect(readNote({ last_read_at: null, feedback_complete: false, notes_complete: false, error_code: null })).toBe('Not read from Ashby yet.');
    expect(readNote({ last_read_at: 'x', feedback_complete: true, notes_complete: true, error_code: 'missing_endpoint_permission' }))
      .toMatch(/did not let HIKU read/);
    expect(readNote({ last_read_at: 'x', feedback_complete: true, notes_complete: true, error_code: null })).toBeNull();
  });
});
