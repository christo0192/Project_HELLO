/**
 * The job description box on a phone agent: the 1,500-character counter, "Shorten with Ask
 * Hiku" (busy state, keyboard, Undo, the check line) and Save held only when the JD was
 * CHANGED in this edit and runs past the limit. R1 agents get none of it.
 */
import { fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RolesPage } from './RolesPage';
import { mockRole } from '../test/helpers';
import { ApiError } from '../api';

let mockAuth: { role: string | null } = { role: 'interviewer' };

vi.mock('../lib/auth', () => ({
  useAuth: () => mockAuth,
  useAuthUserId: () => 'user-1',
  useAuthMe: () => null,
  useIsSharedViewer: () => false,
  ALLOWED_EMAIL_DOMAINS: ['interviewkickstart.com', 'dexity.com'],
  COMPANY_EMAIL_DOMAINS_LABEL: '@interviewkickstart.com or @dexity.com',
  isCompanyEmail: () => true,
}));

const mockApi = {
  listRoles: vi.fn(),
  createRole: vi.fn(),
  updateRole: vi.fn(),
  getRoleScorecard: vi.fn(),
  listScorecardMetrics: vi.fn(),
  putRoleScorecard: vi.fn(),
  getActiveRoleDraft: vi.fn(),
  startRoleDraft: vi.fn(),
  getRoleDraft: vi.fn(),
  cancelRoleDraft: vi.fn(),
  rephraseQuestion: vi.fn(),
  shortenJobDescription: vi.fn(),
  getRoleQuestionParts: vi.fn(async (..._args: unknown[]) => ({ questions: [] as unknown[] })),
  deleteRole: vi.fn(),
  duplicateRole: vi.fn(),
  archiveRole: vi.fn(),
  draftMetricRubric: vi.fn(),
  createScorecardMetric: vi.fn(),
  updateScorecardMetric: vi.fn(),
  archiveScorecardMetric: vi.fn(),
};

vi.mock('../api', () => ({
  api: new Proxy(
    {},
    { get: (_t, key: string) => (...args: unknown[]) => (mockApi as Record<string, (...a: unknown[]) => unknown>)[key](...args) },
  ),
  ApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) {
      super(m);
      this.status = s;
    }
  },
}));

const LONG = 'Night shift sales role. '.repeat(70).trim(); // 1,679 characters
const SHORT = 'Role: sales advisor.\nShift: 6:30 PM to 3:30 AM IST.\nPay: up to ₹12,00,000 a year.';

beforeEach(() => {
  mockAuth = { role: 'interviewer' };
  for (const fn of Object.values(mockApi)) fn.mockReset();
  mockApi.getRoleQuestionParts.mockResolvedValue({ questions: [] });
  mockApi.getRoleScorecard.mockResolvedValue({ scorecard: { metrics: [] } });
  mockApi.listScorecardMetrics.mockResolvedValue([]);
  mockApi.getActiveRoleDraft.mockResolvedValue({ active: null });
  mockApi.updateRole.mockResolvedValue({ ...mockRole });
});

async function openEditor(role: Record<string, unknown>) {
  mockApi.listRoles.mockResolvedValue([role]);
  rtlRender(
    <MemoryRouter initialEntries={['/roles']}>
      <RolesPage />
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  return (await screen.findByLabelText('Job description')) as HTMLTextAreaElement;
}

const counter = () => document.querySelector('[data-role-jd-count]') as HTMLElement;
const shortenButton = () => screen.getByRole('button', { name: /(Shorten|Rewrite) with Ask Hiku|Rewriting…/ });

describe('the job description counter', () => {
  it('reads "556 of 1,500 characters" for today\'s agents, counts an emoji once, and is tied to the box', async () => {
    const box = await openEditor({ ...mockRole, jd: 's'.repeat(556), bot_type: 'warm' });
    expect(counter()).toHaveTextContent('556 of 1,500 characters');
    expect(box).toHaveAttribute('aria-describedby', 'role-jd-count');
    fireEvent.change(box, { target: { value: '😀'.repeat(10) } });
    expect(counter()).toHaveTextContent('10 of 1,500 characters');
    expect(screen.getByRole('button', { name: 'Rewrite with Ask Hiku' })).toBeInTheDocument();
  });

  it('over the limit: a warning that Christy reads only the first 1,500, and the button says Shorten', async () => {
    const box = await openEditor({ ...mockRole, jd: 'short', bot_type: 'warm' });
    fireEvent.change(box, { target: { value: LONG } });
    expect(counter()).toHaveTextContent(`${LONG.length.toLocaleString('en-US')} of 1,500 characters. Christy reads only the first 1,500.`);
    expect(screen.getByText(/Over the limit\. Christy reads only the first 1,500 characters/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Shorten with Ask Hiku' })).toBeInTheDocument();
    expect(box).toHaveAttribute('aria-invalid', 'true');
  });

  it('an R1 (Lexy) agent gets no counter, no limit and no button: the mock call does not read the JD', async () => {
    await openEditor({ ...mockRole, jd: LONG, interview_kind: 'sales_r1' });
    expect(counter()).toBeNull();
    expect(screen.queryByRole('button', { name: /with Ask Hiku/ })).toBeNull();
  });
});

describe('Shorten with Ask Hiku', () => {
  it('busy state, then the rewrite in the box with Undo and the check line; Undo brings the person\'s own text back', async () => {
    let release: (v: { jd: string; dropped_numbers?: string[] }) => void = () => {};
    mockApi.shortenJobDescription.mockReturnValue(new Promise((r) => { release = r; }));
    const box = await openEditor({ ...mockRole, title: 'Sales Advisor', jd: 'short', bot_type: 'warm' });
    fireEvent.change(box, { target: { value: LONG } });
    await userEvent.click(screen.getByRole('button', { name: 'Shorten with Ask Hiku' }));
    expect(mockApi.shortenJobDescription).toHaveBeenCalledWith(LONG, 'Sales Advisor');
    const busy = shortenButton();
    expect(busy).toHaveTextContent('Rewriting…');
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    // A second press while busy sends nothing.
    await userEvent.click(busy);
    expect(mockApi.shortenJobDescription).toHaveBeenCalledTimes(1);

    release({ jd: SHORT, dropped_numbers: ['45', '3,000'] });
    await waitFor(() => expect(box.value).toBe(SHORT));
    expect(document.querySelector('[data-role-jd-dropped]')).toHaveTextContent('left out: 45, 3,000.');
    expect(screen.getByText(/She does not quote pay or joining dates/)).toBeInTheDocument();
    expect(counter()).toHaveTextContent(`${Array.from(SHORT).length} of 1,500 characters`);
    expect(screen.getByText(/Check it before you save\. Christy answers candidates from this text\./)).toBeInTheDocument();
    expect(document.querySelector('[data-role-jd-status]')).toHaveTextContent(/Ask Hiku rewrote the job description/);

    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(box.value).toBe(LONG);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(document.querySelector('[data-role-jd-dropped]')).toBeNull();
    expect(document.querySelector('[data-role-jd-status]')).toHaveTextContent('Your own job description is back.');
  });

  it('works from the keyboard', async () => {
    mockApi.shortenJobDescription.mockResolvedValue({ jd: SHORT });
    const box = await openEditor({ ...mockRole, jd: 'short', bot_type: 'warm' });
    fireEvent.change(box, { target: { value: LONG } });
    const button = screen.getByRole('button', { name: 'Shorten with Ask Hiku' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(box.value).toBe(SHORT));
    const undo = screen.getByRole('button', { name: 'Undo' });
    undo.focus();
    await userEvent.keyboard(' ');
    expect(box.value).toBe(LONG);
  });

  it('a refusal shows the plain reason and leaves the text exactly as typed', async () => {
    mockApi.shortenJobDescription.mockRejectedValue(
      new ApiError('Ask Hiku could not fit this into 1,500 characters without dropping facts. Your text is unchanged.', 422),
    );
    const box = await openEditor({ ...mockRole, jd: 'short', bot_type: 'warm' });
    fireEvent.change(box, { target: { value: LONG } });
    await userEvent.click(screen.getByRole('button', { name: 'Shorten with Ask Hiku' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Your text is unchanged/);
    expect(box.value).toBe(LONG);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('typing while Hiku rewrites wins: the rewrite is dropped', async () => {
    let release: (v: { jd: string }) => void = () => {};
    mockApi.shortenJobDescription.mockReturnValue(new Promise((r) => { release = r; }));
    const box = await openEditor({ ...mockRole, jd: 'short', bot_type: 'warm' });
    fireEvent.change(box, { target: { value: LONG } });
    await userEvent.click(screen.getByRole('button', { name: 'Shorten with Ask Hiku' }));
    fireEvent.change(box, { target: { value: `${LONG} More.` } });
    release({ jd: SHORT });
    await waitFor(() => expect(document.querySelector('[data-role-jd-status]')).toHaveTextContent(/changed while Ask Hiku was rewriting/));
    expect(box.value).toBe(`${LONG} More.`);
  });
});

describe('Save and the limit', () => {
  it('a phone agent whose JD was CHANGED to over 1,500 is not saved, with the reason beside Save', async () => {
    const box = await openEditor({ ...mockRole, jd: 'short', bot_type: 'warm' });
    fireEvent.change(box, { target: { value: LONG } });
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/Christy reads only the first 1,500, so shorten it before saving/)).toBeInTheDocument();
    expect(mockApi.updateRole).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(box);
  });

  it('an UNTOUCHED long JD on an older agent does not block other edits', async () => {
    await openEditor({ ...mockRole, jd: LONG, bot_type: 'warm' });
    expect(screen.getByText(/Shorten it when you can\./)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Job role'), { target: { value: 'Senior Sales Advisor' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockApi.updateRole).toHaveBeenCalledTimes(1));
    expect(mockApi.updateRole.mock.calls[0][1]).toMatchObject({ title: 'Senior Sales Advisor', jd: LONG });
  });

  it('exactly 1,500 characters (emoji counted once) saves', async () => {
    const box = await openEditor({ ...mockRole, jd: 'short', bot_type: 'warm' });
    const fits = '😀'.repeat(10) + 'y'.repeat(1490);
    fireEvent.change(box, { target: { value: fits } });
    expect(counter()).toHaveTextContent('1,500 of 1,500 characters');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mockApi.updateRole).toHaveBeenCalledTimes(1));
    expect(within(document.body).queryByText(/shorten it before saving/)).toBeNull();
  });
});
