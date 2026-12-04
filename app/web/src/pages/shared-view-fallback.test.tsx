/**
 * M039 D5: the staff candidate page and the R1 review, in their not-found /
 * forbidden state only, try the shared view once; on a 200 they show it in
 * place of that state, on anything else today's state is unchanged. Both pages
 * also consume a parked sign-in return-to on mount.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedCandidateView } from '../types';
import { CandidateDetailPage } from './CandidateDetailPage';
import { R1ReviewPage } from './R1ReviewPage';
import { rememberReturnTo, resetReturnToReplay } from '../lib/return-to';

const mockApi = vi.hoisted(() => ({
  getCandidate: vi.fn(),
  getMe: vi.fn(),
  listRoles: vi.fn(),
  getCandidateAshbyWorkflow: vi.fn(),
  getR1Review: vi.fn(),
  getSharedCandidate: vi.fn(),
  getSharedInterviewRound: vi.fn(),
}));

vi.mock('../api', () => ({
  api: mockApi,
  ApiError: class extends Error {
    status = 0;
  },
}));

vi.mock('../lib/supabase', () => ({ supabase: {} }));

class TestApiError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, code: string | null = null) {
    super(code ?? `status ${status}`);
    this.status = status;
    this.code = code;
  }
}

const CANDIDATE = '11111111-1111-4111-8111-111111111111';
const ROUND = '22222222-2222-4222-8222-222222222222';

const sharedView: SharedCandidateView = {
  candidate: { display_name: 'Ava Example', role_title: 'Sales Program Advisor' },
  withheld: false,
  phone: { scorecard: null },
  r1: { rounds: [] },
};

function openCandidate(id = CANDIDATE) {
  return render(
    <MemoryRouter initialEntries={[`/candidates/${id}`]}>
      <Routes>
        <Route path="/candidates/:id" element={<CandidateDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function openReview(id = ROUND) {
  return render(
    <MemoryRouter initialEntries={[`/interviews/${id}`]}>
      <Routes>
        <Route path="/interviews/:roundId" element={<R1ReviewPage />} />
        <Route path="/candidates" element={<div>Candidates</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetReturnToReplay();
  window.sessionStorage.clear();
  mockApi.getMe.mockResolvedValue({ userId: 'u-int', email: null, role: 'interviewer', active: true });
  mockApi.listRoles.mockResolvedValue([]);
  mockApi.getCandidateAshbyWorkflow.mockResolvedValue({ ok: true, workflow: null });
  mockApi.getSharedCandidate.mockResolvedValue(sharedView);
  mockApi.getSharedInterviewRound.mockResolvedValue(sharedView);
});

describe('CandidateDetailPage: D5 shared fallback', () => {
  it.each([404, 403])('a %i shows the shared scorecard view in place of the error, after one shared read', async (status) => {
    mockApi.getCandidate.mockRejectedValue(new TestApiError(status, 'Candidate not found'));
    openCandidate();
    expect(await screen.findByRole('heading', { level: 1, name: 'Ava Example' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Phone screening scorecard' })).toBeInTheDocument();
    expect(screen.queryByText('Candidate not found')).not.toBeInTheDocument();
    expect(mockApi.getSharedCandidate).toHaveBeenCalledTimes(1);
    expect(mockApi.getSharedCandidate).toHaveBeenCalledWith(CANDIDATE);
  });

  it.each([
    ['a 403', new TestApiError(403, 'authorization_error')],
    ['a 404', new TestApiError(404, 'not_found')],
    ['a 503', new TestApiError(503, 'service_unavailable')],
    ['a network error', new TestApiError(0)],
  ])('%s from the shared route leaves today\'s error state unchanged, Retry included', async (_label, failure) => {
    mockApi.getCandidate.mockRejectedValue(new TestApiError(404, 'Candidate not found'));
    mockApi.getSharedCandidate.mockRejectedValue(failure);
    openCandidate();
    expect(await screen.findByText('Candidate not found')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'Ava Example' })).not.toBeInTheDocument();
    expect(mockApi.getSharedCandidate).toHaveBeenCalledTimes(1);
  });

  it('any other failure is today\'s error state, and the shared route is never asked', async () => {
    mockApi.getCandidate.mockRejectedValue(new TestApiError(500, 'Internal server error'));
    openCandidate();
    expect(await screen.findByText('Internal server error')).toBeInTheDocument();
    expect(mockApi.getSharedCandidate).not.toHaveBeenCalled();
  });

  it('never asks the shared route while the staff read is out', async () => {
    mockApi.getCandidate.mockReturnValue(new Promise(() => undefined));
    openCandidate();
    expect(screen.getByText('Loading candidate…')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockApi.getSharedCandidate).not.toHaveBeenCalled();
  });

  it('does not ask the shared route for an address that is not a shared link', async () => {
    mockApi.getCandidate.mockRejectedValue(new TestApiError(404, 'Candidate not found'));
    openCandidate('c-123');
    expect(await screen.findByText('Candidate not found')).toBeInTheDocument();
    expect(mockApi.getSharedCandidate).not.toHaveBeenCalled();
  });

  it('consumes a parked sign-in return-to on mount', () => {
    rememberReturnTo(`/candidates/${CANDIDATE}`);
    mockApi.getCandidate.mockReturnValue(new Promise(() => undefined));
    openCandidate();
    expect(window.sessionStorage.getItem('ashby.returnTo')).toBeNull();
  });
});

describe('R1ReviewPage: D5 shared fallback', () => {
  it.each([404, 403])('a %i shows the shared scorecard view in place of "not available"', async (status) => {
    mockApi.getR1Review.mockRejectedValue(new TestApiError(status, 'not_found'));
    openReview();
    expect(await screen.findByRole('heading', { level: 1, name: 'Ava Example' })).toBeInTheDocument();
    expect(screen.queryByText('This interview is not available.')).not.toBeInTheDocument();
    expect(mockApi.getSharedInterviewRound).toHaveBeenCalledTimes(1);
    expect(mockApi.getSharedInterviewRound).toHaveBeenCalledWith(ROUND);
    expect(mockApi.getSharedCandidate).not.toHaveBeenCalled();
  });

  it.each([
    ['a 403', new TestApiError(403)],
    ['a 404', new TestApiError(404, 'not_found')],
    ['a 503', new TestApiError(503)],
  ])('%s from the shared route leaves today\'s "not available" unchanged', async (_label, failure) => {
    mockApi.getR1Review.mockRejectedValue(new TestApiError(404, 'not_found'));
    mockApi.getSharedInterviewRound.mockRejectedValue(failure);
    openReview();
    expect(await screen.findByText('This interview is not available.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to candidates' })).toBeInTheDocument();
    expect(mockApi.getSharedInterviewRound).toHaveBeenCalledTimes(1);
  });

  it('a 400 is today\'s "not available", and the shared route is never asked', async () => {
    mockApi.getR1Review.mockRejectedValue(new TestApiError(400, 'invalid_id'));
    openReview();
    expect(await screen.findByText('This interview is not available.')).toBeInTheDocument();
    expect(mockApi.getSharedInterviewRound).not.toHaveBeenCalled();
  });

  it('never asks the shared route while the review read is out', async () => {
    mockApi.getR1Review.mockReturnValue(new Promise(() => undefined));
    openReview();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockApi.getSharedInterviewRound).not.toHaveBeenCalled();
  });

  it('consumes a parked sign-in return-to on mount', async () => {
    rememberReturnTo(`/interviews/${ROUND}`);
    mockApi.getR1Review.mockReturnValue(new Promise(() => undefined));
    openReview();
    await waitFor(() => expect(window.sessionStorage.getItem('ashby.returnTo')).toBeNull());
  });
});
