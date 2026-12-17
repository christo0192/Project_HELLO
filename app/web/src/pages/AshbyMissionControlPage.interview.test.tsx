/**
 * 0152: the "TA Screening | AI Screening" toggle on Ashby Live Jobs.
 *
 * TA Screening is the default and the page as before (the 156 tests of
 * AshbyMissionControlPage.test.tsx run unchanged and prove it). These tests cover the toggle and
 * the AI Screening side: its own list and empty state, the add dialog with ONLY the job picker
 * (open jobs; a job live in either list disabled with the reason), live at once, Pause/Resume,
 * and Delete only when paused. An AI Screening row never shows a role, stage warnings, or the
 * form, binding or backlog actions, and never appears in the TA Screening list.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AshbyMissionControlPage } from './AshbyMissionControlPage';

const h = vi.hoisted(() => ({
  listAshbyMappings: vi.fn(), listAshbyWorkflows: vi.fn(), listAshbyJobs: vi.fn(), pauseAshbyMapping: vi.fn(),
  resumeAshbyMapping: vi.fn(), archiveAshbyMapping: vi.fn(), createAshbyMapping: vi.fn(), createAshbyInterviewMapping: vi.fn(),
  listRoles: vi.fn(), getMe: vi.fn(),
}));
// 0208: the Calling rules read goes through `apiClient.request`, not `api`: one more read on the
// TA Screening view (once per visit). Stubbed here; calling-rules.test.tsx and the e2e cover it.
vi.mock('../lib/phone-routing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/phone-routing')>()),
  getPhoneRouting: vi.fn(async () => ({ available: false, lanesEnabled: true, reason: 'database_not_ready' })),
}));

vi.mock('../api', () => ({
  api: h,
  ApiError: class ApiError extends Error {
    status: number;
    constructor(m: string, s: number) { super(m); this.status = s; }
  },
}));

const ROLE = '11111111-1111-4111-8111-111111111111';
const SCREEN_ROW = { id: 'm1', externalJobId: 'job_1', status: 'enabled', statusReason: null, deliveryMode: 'both', hasAiStage: true,
  hasTaStage: true, label: null, roleId: ROLE, kind: 'screening', updatedAt: '2026-08-13T00:00:00Z' };
const INTERVIEW_LIVE = { id: 'i1', externalJobId: 'job_3', status: 'enabled', statusReason: null, deliveryMode: 'manual', hasAiStage: false,
  hasTaStage: false, label: 'Inside Sales', roleId: null, kind: 'r1_interview', updatedAt: '2026-12-01T00:00:00Z' };
const INTERVIEW_PAUSED = { ...INTERVIEW_LIVE, id: 'i2', externalJobId: 'job_4', status: 'paused', label: 'Field Sales' };
const JOBS = { ok: true, truncated: false, withheld: 0, jobs: [
  { id: 'job_1', title: 'Sales Advisor', status: 'Open', openedAt: '2026-09-01T00:00:00Z' },
  { id: 'job_2', title: 'Account Executive', status: 'Open', openedAt: '2026-09-02T00:00:00Z' },
  { id: 'job_3', title: 'Inside Sales', status: 'Open', openedAt: '2026-09-03T00:00:00Z' },
  { id: 'job_4', title: 'Field Sales', status: 'Open', openedAt: '2026-09-04T00:00:00Z' },
  { id: 'job_9', title: 'Closed Role', status: 'Closed', openedAt: null },
] };

function renderPage() {
  return render(<MemoryRouter><AshbyMissionControlPage /></MemoryRouter>);
}
async function toInterview() {
  await userEvent.click(await screen.findByRole('button', { name: 'AI Screening · Lexy' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.listAshbyMappings.mockResolvedValue({ ok: true, mappings: [SCREEN_ROW, INTERVIEW_LIVE, INTERVIEW_PAUSED] });
  h.listAshbyWorkflows.mockResolvedValue({ ok: true, workflows: [] });
  h.listAshbyJobs.mockResolvedValue(JOBS);
  h.listRoles.mockResolvedValue([{ id: ROLE, title: 'Sales Advisor', jd: '', required_skills: [], screening_template: [], is_active: true, created_at: '2026-09-01T00:00:00Z' }]);
  h.getMe.mockResolvedValue({ userId: 'u1', role: 'admin', active: true, email: 'a@example.test' });
  h.createAshbyInterviewMapping.mockResolvedValue({ ok: true, id: 'i3', status: 'enabled', kind: 'r1_interview' });
  h.pauseAshbyMapping.mockResolvedValue({ ok: true, status: 'paused' });
  h.resumeAshbyMapping.mockResolvedValue({ ok: true, status: 'enabled' });
  h.archiveAshbyMapping.mockResolvedValue({ ok: true });
});

// M045 S8: the page never asks /api/me itself; the sign-in check already holds the answer.
afterEach(() => {
  expect(h.getMe).not.toHaveBeenCalled();
});

describe('the pipeline toggle', () => {
  it('defaults to TA Screening: the screening list only, without the AI Screening rows', async () => {
    renderPage();
    const toggle = await screen.findByRole('group', { name: 'Pipeline' });
    expect(within(toggle).getByRole('button', { name: 'TA Screening · Christy' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(toggle).getByRole('button', { name: 'AI Screening · Lexy' })).toHaveAttribute('aria-pressed', 'false');
    await screen.findByRole('heading', { name: 'Job mappings' });
    expect(screen.queryByText('Inside Sales')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'AI screening jobs' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Application workflows' })).toBeInTheDocument();
  });

  it('AI Screening shows its own list and helper line, and hides the screening lists', async () => {
    renderPage();
    await toInterview();
    expect(await screen.findByRole('heading', { name: 'AI screening jobs' })).toBeInTheDocument();
    expect(screen.getByText(/No phone screening runs for them\./)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Job mappings' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Application workflows' })).toBeNull();
    const list = screen.getByRole('list', { name: 'AI screening jobs' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText('Inside Sales')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Live')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Paused')).toBeInTheDocument();
    // A job live in TA Screening is open for Lexy too: listed live, managed there (no buttons).
    expect(within(rows[2]).getByText('Live')).toBeInTheDocument();
    expect(within(rows[2]).getByText(/Pause it in TA Screening to stop both/)).toBeInTheDocument();
    expect(within(rows[2]).queryByRole('button')).toBeNull();
    // No role line, no stage warning on an AI Screening row.
    expect(within(list).queryByText(/Role:/)).toBeNull();
    expect(within(list).queryByText(/stage/i)).toBeNull();
  });

  it('the AI Screening empty state: a job paused in TA Screening is not open for Lexy', async () => {
    h.listAshbyMappings.mockResolvedValue({ ok: true, mappings: [{ ...SCREEN_ROW, status: 'paused' }] });
    renderPage();
    await toInterview();
    expect(await screen.findByText('No jobs are open for AI screening yet.')).toBeInTheDocument();
  });
});

describe('adding an AI screening job', () => {
  it('offers only open jobs, no role picker; a job live in either list is disabled with the reason; saving makes it live', async () => {
    renderPage();
    await toInterview();
    await userEvent.click(await screen.findByRole('button', { name: 'Add mapping' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add AI screening job' });
    expect(within(dialog).queryByRole('button', { name: /^Role\b/ })).toBeNull();
    const trigger = await within(dialog).findByRole('button', { name: /^Ashby job\b/ });
    await waitFor(() => expect(trigger).toBeEnabled());
    await userEvent.click(trigger);
    const list = within(dialog).getByRole('listbox');
    const names = within(list).getAllByRole('option').map((o) => o.textContent ?? '');
    expect(names.some((n) => n.startsWith('Closed Role'))).toBe(false);
    const option = (title: string) => within(list).getAllByRole('option').find((o) => (o.textContent ?? '').startsWith(title))!;
    expect(option('Sales Advisor')).toHaveAttribute('aria-disabled', 'true');
    expect(option('Inside Sales')).toHaveAttribute('aria-disabled', 'true');
    expect(within(list).getByText('Already live for Lexy, through TA Screening')).toBeInTheDocument();
    expect(within(list).getByText('Already in AI Screening')).toBeInTheDocument();
    await userEvent.click(option('Account Executive'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make it live' }));
    await waitFor(() => expect(h.createAshbyInterviewMapping).toHaveBeenCalledWith({ external_job_id: 'job_2', label: 'Account Executive' }));
    expect(h.createAshbyMapping).not.toHaveBeenCalled();
    expect(await screen.findByText('Account Executive is live for AI screening.')).toBeInTheDocument();
  });

  it('a refusal stays in the dialog in plain English', async () => {
    const { ApiError } = await import('../api');
    h.createAshbyInterviewMapping.mockRejectedValue(new (ApiError as unknown as new (m: string, s: number) => Error)('job_not_open', 409));
    renderPage();
    await toInterview();
    await userEvent.click(await screen.findByRole('button', { name: 'Add mapping' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add AI screening job' });
    const trigger = await within(dialog).findByRole('button', { name: /^Ashby job\b/ });
    await waitFor(() => expect(trigger).toBeEnabled());
    await userEvent.click(trigger);
    const list = within(dialog).getByRole('listbox');
    await userEvent.click(within(list).getAllByRole('option').find((o) => (o.textContent ?? '').startsWith('Account Executive'))!);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make it live' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('not open in Ashby');
  });
});

describe('the actions on an AI screening row', () => {
  it('Pause a live row and Resume a paused one; Delete only when paused', async () => {
    renderPage();
    await toInterview();
    const list = await screen.findByRole('list', { name: 'AI screening jobs' });
    const [live, paused] = within(list).getAllByRole('listitem');
    await userEvent.click(within(live).getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(h.pauseAshbyMapping).toHaveBeenCalledWith('i1'));
    await userEvent.click(within(paused).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(h.resumeAshbyMapping).toHaveBeenCalledWith('i2'));
    // The live row's Delete is off; the paused row's Delete archives after a confirmation.
    await userEvent.click(within(live).getByRole('button', { name: 'More actions for Inside Sales' }));
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Delete/ })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(paused).getByRole('button', { name: 'More actions for Field Sales' }));
    await userEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Delete/ }));
    const confirm = await screen.findByRole('dialog', { name: 'Delete this AI screening job?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(h.archiveAshbyMapping).toHaveBeenCalledWith('i2'));
  });

  it('offers no form, binding or backlog actions on an AI screening row', async () => {
    renderPage();
    await toInterview();
    const list = await screen.findByRole('list', { name: 'AI screening jobs' });
    const [live] = within(list).getAllByRole('listitem');
    await userEvent.click(within(live).getByRole('button', { name: 'More actions for Inside Sales' }));
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem').map((i) => i.textContent ?? '');
    expect(items.every((t) => t.startsWith('Delete'))).toBe(true);
  });
});
