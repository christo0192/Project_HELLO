/**
 * No time pressure, second round (review-web.md, the ChangeJobInterviewDialog gap): the job dialog of
 * Ashby Live Jobs ("Change" on an AI screening row) shows the public booking slot warning as ONE line
 * with both numbers when its attach answer carries it (rulings R2.3, R3.3). The switch still happens.
 *
 * Driven the way AshbyMissionControlPage.lexy-bots.test.tsx drives the page. Written from the
 * orchestrator's specification, not from the builder's code.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AshbyMissionControlPage } from './AshbyMissionControlPage';
import {
  ADMIN_ME,
  accessibleName,
  botRow,
  created,
  installLexyApi,
  lexyAuth,
  listBody,
  ok,
  pick,
  withFlag,
  type LexyApi,
} from '../test/lexy-bots-harness';

vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

// The page's own reads, stubbed as AshbyMissionControlPage.lexy-bots.test.tsx does.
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
  { id: 'job_3', title: 'Inside Sales', status: 'Open', openedAt: '2026-09-03T00:00:00Z' },
] };
const LIVE_BOT = botRow({ id: 'b-live', name: 'Applied AI screen', status: 'live', jobCount: 1 });
// 3000 s: a 50-minute bot, over a 45-minute public slot.
const LONG_BOT = botRow({ id: 'b-long', name: 'Data screen', status: 'live', jobCount: 0, estimate: 3000 });
const JOB_OPTIONS = {
  jobs: [
    { external_job_id: 'job_3', job_label: 'Inside Sales', mapping_kind: 'r1_interview', mapping_status: 'enabled', bot: { id: 'b-live', name: 'Applied AI screen' } },
    { external_job_id: 'job_1', job_label: 'Sales Advisor', mapping_kind: 'screening', mapping_status: 'enabled', bot: null },
  ],
};

let api: LexyApi;

const norm = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const SKIP_TAGS = new Set(['TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'SCRIPT', 'STYLE']);
function deepest(container: HTMLElement, test: (text: string) => boolean): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('*')).filter(
    (el) =>
      !SKIP_TAGS.has(el.tagName) &&
      test(norm(el.textContent)) &&
      !Array.from(el.children).some((child) => !SKIP_TAGS.has(child.tagName) && test(norm(child.textContent))),
  );
}
const slotLine = (text: string) => /booking slot/i.test(text) && /\b50\b/.test(text) && /\b45\b/.test(text);

async function switchInsideSalesToDataScreen() {
  render(
    <MemoryRouter>
      <AshbyMissionControlPage />
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'AI Screening · Lexy' }));
  await screen.findByRole('heading', { name: 'AI screening jobs' });
  const list = screen.getByRole('list', { name: 'AI screening jobs' });
  const row = within(list)
    .getAllByRole('listitem')
    .find((li) => within(li).queryByText('Inside Sales'))!;
  await userEvent.click(await within(row).findByRole('button', { name: /^Change/ }));
  const dialog = await screen.findByRole('dialog');
  await pick(/^Interview\b/, /Data screen/, dialog);
  const press = (name: RegExp) => within(dialog).getAllByRole('button').find((b) => name.test(accessibleName(b)));
  await userEvent.click(press(/^Save$/)!);
  // Replacing another bot asks first.
  const confirm = await waitFor(() => {
    const hit = press(/^Switch it$/);
    if (!hit) throw new Error('no Switch it');
    return hit;
  }).catch(() => null);
  if (confirm) await userEvent.click(confirm);
  await waitFor(() => expect(api.callsTo('POST', '/api/r1-bots/b-long/jobs')).toHaveLength(1));
}

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(ADMIN_ME);
  h.listAshbyMappings.mockResolvedValue({ ok: true, mappings: [SCREEN_ROW, INTERVIEW_LIVE] });
  h.listAshbyWorkflows.mockResolvedValue({ ok: true, workflows: [] });
  h.listAshbyJobs.mockResolvedValue(JOBS);
  h.listRoles.mockResolvedValue([{ id: ROLE, title: 'Sales Advisor', jd: '', required_skills: [], screening_template: [], is_active: true, created_at: '2026-09-01T00:00:00Z' }]);
  api = installLexyApi();
  api.on('GET', '/api/r1-bots', ok(listBody([LIVE_BOT, LONG_BOT])));
  api.on('GET', '/api/r1-bots/job-options', ok(JOB_OPTIONS));
});

describe('the Ashby job dialog ("Change") and the public booking slot', () => {
  it('an attach answered with the slot warning shows one line with both numbers, and the switch is made', async () => {
    api.on('POST', '/api/r1-bots/:id/jobs', () =>
      created({
        tied: 0,
        unchanged: false,
        replaced_bot_id: 'b-live',
        estimate_minutes: 50,
        slot_minutes: 45,
        warnings: [{ path: 'script', code: 'public_slot_too_short', estimate_minutes: 50, slot_minutes: 45 }],
      }),
    );
    await switchInsideSalesToDataScreen();
    expect(api.callsTo('POST', '/api/r1-bots/b-long/jobs')[0].body).toMatchObject({ external_job_id: 'job_3', replace: true });
    await waitFor(() => expect(deepest(document.body, slotLine)).toHaveLength(1));
    // No failure was said: the switch is made.
    expect(screen.queryAllByRole('alert').map((a) => norm(a.textContent)).filter((t) => /not changed/i.test(t))).toEqual([]);
  });

  it('[unchanged rule] an attach with no warning shows no slot line', async () => {
    api.on('POST', '/api/r1-bots/:id/jobs', created({ tied: 0, unchanged: false, replaced_bot_id: 'b-live' }));
    await switchInsideSalesToDataScreen();
    await new Promise((r) => setTimeout(r, 100));
    expect(document.body.textContent ?? '').not.toMatch(/booking slot/i);
  });
});
