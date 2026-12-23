/**
 * S8: Ashby Live Jobs with the structured Lexy bots (design v3 section 7.3).
 *
 *   - FLAG OFF (or absent): the AI Screening side renders exactly as today: the add dialog has only
 *     the job picker, the rows show no "Interview:" line and no "Change", and nothing is asked of
 *     the bot API. (AshbyMissionControlPage.interview.test.tsx keeps pinning today's behaviour.)
 *   - FLAG ON, admin: the add dialog gains an "Interview" select (the mock call role-play or a
 *     live bot); the bot is attached AFTER the mapping is created; an attach failure keeps the job
 *     and says "The job was added, but the interview could not be set. Set it from the job's row.";
 *     each AI screening row says "Interview: {name}" with "Change".
 *   - FLAG ON, interviewer: the line, no "Change".
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── The page under test (existing) ──
import { AshbyMissionControlPage } from './AshbyMissionControlPage';
// ── Test harness ──
import {
  ADMIN_ME,
  INTERVIEWER_ME,
  botRow,
  choicesOf,
  created,
  fail,
  installLexyApi,
  lexyAuth,
  listBody,
  ok,
  pick,
  withFlag,
  type LexyApi,
} from '../test/lexy-bots-harness';

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

// The page's existing reads and writes, stubbed exactly as AshbyMissionControlPage.interview.test.tsx
// does. Every other `api` method stays real and reaches the fetch router.
const h = vi.hoisted(() => ({
  listAshbyMappings: vi.fn(),
  listAshbyWorkflows: vi.fn(),
  listAshbyJobs: vi.fn(),
  pauseAshbyMapping: vi.fn(),
  resumeAshbyMapping: vi.fn(),
  archiveAshbyMapping: vi.fn(),
  createAshbyMapping: vi.fn(),
  createAshbyInterviewMapping: vi.fn(),
  listRoles: vi.fn(),
  getMe: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, ...h } };
});
vi.mock('../lib/phone-routing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/phone-routing')>()),
  getPhoneRouting: vi.fn(async () => ({ available: false, lanesEnabled: true, reason: 'database_not_ready' })),
}));

const ROLE = '11111111-1111-4111-8111-111111111111';
const SCREEN_ROW = { id: 'm1', externalJobId: 'job_1', status: 'enabled', statusReason: null, deliveryMode: 'both', hasAiStage: true,
  hasTaStage: true, label: null, roleId: ROLE, kind: 'screening', updatedAt: '2026-08-13T00:00:00Z' };
const INTERVIEW_LIVE = { id: 'i1', externalJobId: 'job_3', status: 'enabled', statusReason: null, deliveryMode: 'manual', hasAiStage: false,
  hasTaStage: false, label: 'Inside Sales', roleId: null, kind: 'r1_interview', updatedAt: '2026-12-01T00:00:00Z' };
const JOBS = { ok: true, truncated: false, withheld: 0, jobs: [
  { id: 'job_1', title: 'Sales Advisor', status: 'Open', openedAt: '2026-09-01T00:00:00Z' },
  { id: 'job_2', title: 'Account Executive', status: 'Open', openedAt: '2026-09-02T00:00:00Z' },
  { id: 'job_3', title: 'Inside Sales', status: 'Open', openedAt: '2026-09-03T00:00:00Z' },
] };
const LIVE_BOT = botRow({ id: 'b-live', name: 'Applied AI screen', status: 'live', jobCount: 1 });
const DRAFT_BOT = botRow({ id: 'b-draft', name: 'Data screen', status: 'draft' });
// `GET /api/r1-bots/job-options` in the S4 shape (lib/r1/structured/jobs.ts `JobOption`).
const JOB_OPTIONS = {
  jobs: [
    { external_job_id: 'job_3', job_label: 'Inside Sales', mapping_kind: 'r1_interview', mapping_status: 'enabled', bot: { id: 'b-live', name: 'Applied AI screen' } },
    { external_job_id: 'job_1', job_label: 'Sales Advisor', mapping_kind: 'screening', mapping_status: 'enabled', bot: null },
  ],
};
let api: LexyApi;

function renderPage() {
  return render(
    <MemoryRouter>
      <AshbyMissionControlPage />
    </MemoryRouter>,
  );
}
async function toInterview() {
  await userEvent.click(await screen.findByRole('button', { name: 'AI Screening · Lexy' }));
  await screen.findByRole('heading', { name: 'AI screening jobs' });
}
async function openAdd(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole('button', { name: 'Add mapping' }));
  return screen.findByRole('dialog', { name: 'Add AI screening job' });
}
async function chooseJob(dialog: HTMLElement, title: string) {
  const trigger = await within(dialog).findByRole('button', { name: /^Ashby job\b/ });
  await waitFor(() => expect(trigger).toBeEnabled());
  await userEvent.click(trigger);
  const list = within(dialog).getByRole('listbox');
  await userEvent.click(within(list).getAllByRole('option').find((o) => (o.textContent ?? '').startsWith(title))!);
}
function interviewControl(dialog: HTMLElement): HTMLElement | null {
  return (
    ['combobox', 'button', 'radiogroup', 'group']
      .flatMap((r) => within(dialog).queryAllByRole(r as any, { name: /^Interview\b/ }))[0] ?? null
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(ADMIN_ME);
  h.listAshbyMappings.mockResolvedValue({ ok: true, mappings: [SCREEN_ROW, INTERVIEW_LIVE] });
  h.listAshbyWorkflows.mockResolvedValue({ ok: true, workflows: [] });
  h.listAshbyJobs.mockResolvedValue(JOBS);
  h.listRoles.mockResolvedValue([{ id: ROLE, title: 'Sales Advisor', jd: '', required_skills: [], screening_template: [], is_active: true, created_at: '2026-09-01T00:00:00Z' }]);
  h.createAshbyInterviewMapping.mockResolvedValue({ ok: true, id: 'i3', status: 'enabled', kind: 'r1_interview' });
  api = installLexyApi();
  api.on('GET', '/api/r1-bots', ok(listBody([LIVE_BOT, DRAFT_BOT])));
  api.on('GET', '/api/r1-bots/job-options', ok(JOB_OPTIONS));
  api.on('POST', '/api/r1-bots/:id/jobs', created({ tied: 0, unchanged: false, replaced_bot_id: null }));
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('flag off: Ashby Live Jobs as today', () => {
  it.each([
    ['absent', () => ({ ...ADMIN_ME })],
    ['false', () => withFlag(ADMIN_ME, false)],
  ])('flag %s: the add dialog has only the job picker, and saving makes no bot call', async (_l, me) => {
    lexyAuth.me = me();
    renderPage();
    await toInterview();
    const dialog = await openAdd();
    expect(interviewControl(dialog)).toBeNull();
    await chooseJob(dialog, 'Account Executive');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make it live' }));
    await waitFor(() => expect(h.createAshbyInterviewMapping).toHaveBeenCalledWith({ external_job_id: 'job_2', label: 'Account Executive' }));
    expect(await screen.findByText('Account Executive is live for AI screening.')).toBeInTheDocument();
    expect(api.calls.filter((c) => c.path.startsWith('/api/r1-bots'))).toEqual([]);
  });

  it('flag off: the AI screening rows show no Interview line and no Change', async () => {
    lexyAuth.me = withFlag(ADMIN_ME, false);
    renderPage();
    await toInterview();
    const list = screen.getByRole('list', { name: 'AI screening jobs' });
    expect(within(list).queryByText(/^Interview:/)).toBeNull();
    expect(within(list).queryByRole('button', { name: /^Change/ })).toBeNull();
    expect(api.calls.filter((c) => c.path.startsWith('/api/r1-bots'))).toEqual([]);
  });

  it('flag off: the TA Screening side is untouched (no bot call at all)', async () => {
    lexyAuth.me = withFlag(ADMIN_ME, false);
    renderPage();
    await screen.findByRole('heading', { name: 'Job mappings' });
    expect(screen.queryByText(/^Interview:/)).toBeNull();
    expect(api.calls.filter((c) => c.path.startsWith('/api/r1-bots'))).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('flag on, admin', () => {
  it('the add dialog offers "Interview": the mock call role-play and the live bots', async () => {
    renderPage();
    await toInterview();
    const dialog = await openAdd();
    await waitFor(() => expect(interviewControl(dialog)).not.toBeNull());
    const names = await choicesOf(/^Interview\b/, dialog);
    expect(names.some((n) => /Mock call role-play/.test(n))).toBe(true);
    expect(names.some((n) => /Applied AI screen/.test(n))).toBe(true);
  });

  it('left on the mock call role-play, it creates the mapping and attaches nothing', async () => {
    renderPage();
    await toInterview();
    const dialog = await openAdd();
    await chooseJob(dialog, 'Account Executive');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make it live' }));
    await waitFor(() => expect(h.createAshbyInterviewMapping).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(api.callsTo('POST', /^\/api\/r1-bots\/[^/]+\/jobs$/)).toEqual([]);
  });

  it('with a bot chosen, it creates the mapping FIRST, then attaches the bot to that job', async () => {
    const order: string[] = [];
    h.createAshbyInterviewMapping.mockImplementation(async () => {
      order.push('mapping');
      return { ok: true, id: 'i3', status: 'enabled', kind: 'r1_interview' };
    });
    api.on('POST', '/api/r1-bots/:id/jobs', () => {
      order.push('attach');
      return created({ tied: 0, unchanged: false, replaced_bot_id: null });
    });
    renderPage();
    await toInterview();
    const dialog = await openAdd();
    await chooseJob(dialog, 'Account Executive');
    await pick(/^Interview\b/, /Applied AI screen/, dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make it live' }));
    await waitFor(() => expect(api.callsTo('POST', '/api/r1-bots/b-live/jobs')).toHaveLength(1));
    expect(order).toEqual(['mapping', 'attach']);
    expect(api.callsTo('POST', '/api/r1-bots/b-live/jobs')[0].body.external_job_id).toBe('job_2');
  });

  it('an attach failure keeps the job and says how to set the interview', async () => {
    api.on('POST', '/api/r1-bots/:id/jobs', fail(409, { error: 'structured_off' }));
    renderPage();
    await toInterview();
    const dialog = await openAdd();
    await chooseJob(dialog, 'Account Executive');
    await pick(/^Interview\b/, /Applied AI screen/, dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make it live' }));
    expect(
      await screen.findByText("The job was added, but the interview could not be set. Set it from the job's row."),
    ).toBeInTheDocument();
    expect(h.createAshbyInterviewMapping).toHaveBeenCalledTimes(1);
    expect(h.archiveAshbyMapping).not.toHaveBeenCalled();
  });

  it('an AI screening row says which interview runs on it, with "Change"', async () => {
    renderPage();
    await toInterview();
    const list = screen.getByRole('list', { name: 'AI screening jobs' });
    const row = within(list)
      .getAllByRole('listitem')
      .find((li) => within(li).queryByText('Inside Sales'))!;
    expect(await within(row).findByText(/Interview: Applied AI screen/)).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: /^Change/ })).toBeInTheDocument();
  });
});

describe('flag on, interviewer', () => {
  it('sees the Interview line but no Change', async () => {
    lexyAuth.me = withFlag(INTERVIEWER_ME);
    renderPage();
    await toInterview();
    const list = screen.getByRole('list', { name: 'AI screening jobs' });
    const row = within(list)
      .getAllByRole('listitem')
      .find((li) => within(li).queryByText('Inside Sales'))!;
    expect(await within(row).findByText(/Interview: Applied AI screen/)).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /^Change/ })).toBeNull();
  });
});
