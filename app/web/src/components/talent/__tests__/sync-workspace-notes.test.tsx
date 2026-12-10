/**
 * The phone screening's "Transcript | Notes" (0171), and the header's review mark that follows the
 * session on screen. A host that passes no `notes` (the scoped Ashby page, an older API) keeps the
 * transcript alone, as before.
 */
import { render, screen, waitFor, within, configure } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TranscriptionSyncWorkspace } from '../TranscriptionSyncWorkspace';
import { PhoneReviewMark } from '../../review/PhoneReviewMark';
import { sessionsCarryReviewMark } from '../../../lib/review-marks';
import type { Session } from '../../../types';

configure({ asyncUtilTimeout: 3000 });

const ME = 'user-me-0000-0000-0000-000000000001';

const SESSION: Session = {
  id: 'session-1', candidate_id: 'c1', role_id: null, status: 'completed', mode: 'live', duration_sec: 120,
  created_at: '2026-01-01T00:00:00.000Z', review_mark: null,
};
const OLDER: Session = { ...SESSION, id: 'session-0', created_at: '2025-12-01T00:00:00.000Z', review_mark: { reviewed_at: '2025-12-02T09:00:00.000Z', reviewed_by: ME } };

const mockApi = {
  getSession: vi.fn(),
  getCandidatePhoneAttempts: vi.fn(),
  listSessionNotes: vi.fn(),
  addNote: vi.fn(),
  markPhoneReviewed: vi.fn(),
  unmarkPhoneReviewed: vi.fn(),
};

vi.mock('../../../api', () => ({
  api: {
    getSession: (...args: any[]) => mockApi.getSession(...args),
    getCandidatePhoneAttempts: (...args: any[]) => mockApi.getCandidatePhoneAttempts(...args),
    listSessionNotes: (...args: any[]) => mockApi.listSessionNotes(...args),
    addNote: (...args: any[]) => mockApi.addNote(...args),
    markPhoneReviewed: (...args: any[]) => mockApi.markPhoneReviewed(...args),
    unmarkPhoneReviewed: (...args: any[]) => mockApi.unmarkPhoneReviewed(...args),
    getRecordingDownloadUrl: vi.fn(),
    getAttemptRecordingDownloadUrl: vi.fn(),
  },
  ApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) { super(m); this.status = s; }
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).__allowConsole?.(/inside a test was not wrapped in act/);
  mockApi.getSession.mockResolvedValue({ session: SESSION, transcript: [{ speaker: 'bot' as const, text: 'Hello!', start_offset_sec: 0 }], assessment: null });
  mockApi.getCandidatePhoneAttempts.mockResolvedValue({ attempts: [], next_before: null });
  mockApi.listSessionNotes.mockResolvedValue({
    notes: [{ id: 'n1', candidate_id: 'c1', author_id: ME, note: 'Clear on targets.', created_at: '2026-12-10T08:00:00.000Z', round_id: null, session_id: 'session-1', media_ms: 66000 }],
  });
});

describe('Transcript | Notes on the phone screening', () => {
  it('keeps the transcript alone when the host passes no notes', async () => {
    render(<TranscriptionSyncWorkspace sessions={[SESSION]} assessments={[]} blocked={false} candidateId="c1" />);
    expect(await screen.findByText('Hello!')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Notes/ })).toBeNull();
    expect(mockApi.listSessionNotes).not.toHaveBeenCalled();
  });

  it('lists the screening\'s notes under Notes, with time, author and date', async () => {
    render(
      <TranscriptionSyncWorkspace sessions={[SESSION]} assessments={[]} blocked={false} candidateId="c1" notes={{ reviewerId: ME, mayAdd: true }} />,
    );
    await waitFor(() => expect(mockApi.listSessionNotes).toHaveBeenCalledWith('session-1'));
    const notesTab = await screen.findByRole('tab', { name: /Notes/ });
    expect(screen.getByRole('tab', { name: /Transcript/ })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(notesTab);
    expect(notesTab).toHaveAttribute('aria-selected', 'true');
    const list = screen.getByRole('region', { name: 'Notes list' });
    expect(within(list).getByText('Clear on targets.')).toBeInTheDocument();
    expect(within(list).getByText('You')).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /Go to 1:06/ })).toBeInTheDocument();
  });

  it('adds a note on the phone screening: its session and no round', async () => {
    mockApi.addNote.mockResolvedValue({ id: 'n2', candidate_id: 'c1', author_id: ME, note: 'Second call on pricing.', created_at: '2026-12-10T09:00:00.000Z', round_id: null, session_id: 'session-1', media_ms: null });
    render(
      <TranscriptionSyncWorkspace sessions={[SESSION]} assessments={[]} blocked={false} candidateId="c1" notes={{ reviewerId: ME, mayAdd: true }} />,
    );
    await userEvent.click(await screen.findByRole('tab', { name: /Notes/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Add note/ }));
    await userEvent.type(screen.getByRole('textbox'), 'Second call on pricing.');
    await userEvent.click(screen.getByRole('button', { name: 'Save note' }));
    await waitFor(() => expect(mockApi.addNote).toHaveBeenCalledTimes(1));
    const [candidateId, text, anchor] = mockApi.addNote.mock.calls[0];
    expect(candidateId).toBe('c1');
    expect(text).toBe('Second call on pricing.');
    expect(anchor.session_id).toBe('session-1');
    expect(anchor).not.toHaveProperty('round_id');
    expect(await screen.findByText('Second call on pricing.')).toBeInTheDocument();
  });

  it('offers no Add note to a reader who may not write', async () => {
    render(
      <TranscriptionSyncWorkspace sessions={[SESSION]} assessments={[]} blocked={false} candidateId="c1" notes={{ reviewerId: ME, mayAdd: false }} />,
    );
    await userEvent.click(await screen.findByRole('tab', { name: /Notes/ }));
    await screen.findByText('Clear on targets.');
    expect(screen.queryByRole('button', { name: /^Add note/ })).toBeNull();
  });
});

describe('the header\'s review mark', () => {
  it('follows the session on screen: the latest by default', () => {
    render(<PhoneReviewMark sessions={[SESSION, OLDER]} sessionId={null} reviewerId={ME} canMark onChange={() => {}} />);
    expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeInTheDocument();
  });

  it('shows the chosen older session\'s mark', () => {
    render(<PhoneReviewMark sessions={[SESSION, OLDER]} sessionId="session-0" reviewerId={ME} canMark onChange={() => {}} />);
    expect(screen.getByText(/^Reviewed by you · /)).toBeInTheDocument();
  });

  it('marks the session on screen in one request', async () => {
    const onChange = vi.fn();
    mockApi.markPhoneReviewed.mockResolvedValue({ review_mark: { reviewed_at: '2026-12-10T09:00:00.000Z', reviewed_by: ME } });
    render(<PhoneReviewMark sessions={[SESSION, OLDER]} sessionId="session-1" reviewerId={ME} canMark onChange={onChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    expect(mockApi.markPhoneReviewed).toHaveBeenCalledWith('session-1');
    expect(onChange).toHaveBeenCalledWith('session-1', { reviewed_at: '2026-12-10T09:00:00.000Z', reviewed_by: ME });
  });

  it('is absent, and sends nothing, against an API that does not answer marks', () => {
    const older = [{ ...SESSION, review_mark: undefined }].map(({ review_mark: _m, ...session }) => session as Session);
    expect(sessionsCarryReviewMark(older)).toBe(false);
    const { container } = render(<PhoneReviewMark sessions={older} sessionId={null} reviewerId={ME} canMark onChange={() => {}} />);
    expect(container).toBeEmptyDOMElement();
    expect(mockApi.markPhoneReviewed).not.toHaveBeenCalled();
  });
});
