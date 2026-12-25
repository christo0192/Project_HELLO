/**
 * S8: the Lexy side of the Agents page (design v3 sections 1.1 items 1 and 2, 3.2, 7.1, 7.4).
 *
 *   - VISIBILITY. With `/api/me` saying nothing or `lexy_bots: false`, the Agents page renders as
 *     today: no Christy/Lexy control, and the Lexy list shows nothing and asks nothing. With the
 *     flag on, the two-way control ("Christy · TA screening" | "Lexy · AI screening") appears on
 *     both pages and moves between `/roles` and `/roles/lexy`.
 *   - THE LIST. The built-in "Mock call role-play" (read only, "Built in", "Used on every job that
 *     has no interview bot"); each structured bot with name, status word, its estimate ("About N
 *     min", no maximum), "Used on N jobs"; "Show archived" off by default; loading and error with retry.
 *   - BOT TYPE FIRST. "New interview bot" asks "What kind of interview?" and shows exactly two
 *     types: the role-play, shown and locked, and "Structured interview", selectable. Nothing else
 *     (no name field, no Create) before a type is picked. Create sends `{name, bot_type}` and opens
 *     the editor.
 *
 * Network: the global fetch is the API (see test/lexy-bots-harness.tsx); the Agents page's own
 * reads keep their existing `api` mocks.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── Assumed modules (design 7.1): named page exports ──
import { LexyBotsPage } from './LexyBotsPage';
import { RolesPage } from './RolesPage';
// ── Test harness ──
import {
  ADMIN_ME,
  INTERVIEWER_ME,
  botBody,
  botRow,
  created,
  fail,
  installLexyApi,
  isOn,
  lexyAuth,
  listBody,
  namelessControls,
  ok,
  queryControl,
  toggle,
  withFlag,
  type LexyApi,
} from '../test/lexy-bots-harness';
import { mockRole } from '../test/helpers';

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

// The Agents page's own reads, as RolesPage.test.tsx stubs them. Every other `api` method stays real
// (it reaches the fetch router, so a Lexy fetcher placed on `api` is served too).
const rolesApi = vi.hoisted(() => ({
  listRoles: vi.fn(),
  getRoleScorecard: vi.fn(),
  listScorecardMetrics: vi.fn(),
  getActiveRoleDraft: vi.fn(),
  getRoleQuestionParts: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, ...rolesApi } };
});

function LocationProbe() {
  const { pathname, search } = useLocation();
  return (
    <div data-testid="location" hidden>
      {pathname}
      {search}
    </div>
  );
}
const location = () => screen.getByTestId('location').textContent ?? '';

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/roles" element={<RolesPage />} />
        <Route path="/roles/lexy" element={<LexyBotsPage />} />
        <Route path="/roles/lexy/:botId" element={<p>Editor page</p>} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
}

/** The two-way control's lane (a link, a tab, a radio or a pressed button). */
function lane(name: RegExp): HTMLElement | null {
  return queryControl(name);
}
const CHRISTY = /Christy · TA screening/;
const LEXY = /Lexy · AI screening/;

function isCurrent(el: HTMLElement): boolean {
  return (
    el.getAttribute('aria-current') === 'page' ||
    el.getAttribute('aria-current') === 'true' ||
    el.getAttribute('aria-selected') === 'true' ||
    el.getAttribute('aria-pressed') === 'true' ||
    el.getAttribute('aria-checked') === 'true'
  );
}

function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true';
}

/** The row (list item or table row) that holds `text`. */
function rowOf(text: string | RegExp): HTMLElement {
  const hit = screen.getAllByText(text)[0];
  const row = hit.closest('li, tr, [role="row"], [role="listitem"], article');
  if (!row) throw new Error(`no row around ${String(text)}`);
  return row as HTMLElement;
}

const LIVE = botRow({ id: 'b-live', name: 'Applied AI screen', status: 'live', maxMinutes: 30, jobCount: 2, estimate: 1620 });
const LONG = botRow({ id: 'b-long', name: 'Data screen', status: 'draft', maxMinutes: 30, jobCount: 0, estimate: 2160 });
const OLD = botRow({ id: 'b-old', name: 'Old screen', status: 'archived', maxMinutes: 20, jobCount: 0, estimate: 900 });

let api: LexyApi;

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  rolesApi.listRoles.mockResolvedValue([mockRole]);
  rolesApi.getRoleScorecard.mockResolvedValue({ scorecard: { metrics: [] } });
  rolesApi.listScorecardMetrics.mockResolvedValue([]);
  rolesApi.getActiveRoleDraft.mockResolvedValue({ active: null });
  rolesApi.getRoleQuestionParts.mockResolvedValue({ questions: [] });
  api = installLexyApi();
  api.on('GET', '/api/r1-bots', (call) =>
    ok(listBody(call.query.get('archived') === '1' ? [LIVE, LONG, OLD] : [LIVE, LONG])),
  );
  api.on('POST', '/api/r1-bots', (call) =>
    created(botBody({ id: 'b-new', name: String(call.body?.name ?? ''), status: 'draft' })),
  );
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('visibility: the Agents page is unchanged without the flag', () => {
  it.each([
    ['absent (an older API)', () => ({ ...INTERVIEWER_ME })],
    ['false', () => withFlag(INTERVIEWER_ME, false)],
    ['false, admin', () => withFlag(ADMIN_ME, false)],
  ])('flag %s: no Christy/Lexy control, the page as today, nothing asked of the bot API', async (_label, me) => {
    lexyAuth.me = me();
    renderAt('/roles');
    expect(await screen.findByRole('heading', { level: 1, name: 'Agents' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 2, name: 'All agents' })).toBeInTheDocument();
    expect(lane(CHRISTY)).toBeNull();
    expect(lane(LEXY)).toBeNull();
    expect(screen.queryByText(/AI screening/)).toBeNull();
    expect(screen.queryByText(/Lexy/)).toBeNull();
    expect(api.callsTo('GET', /^\/api\/r1-bots/)).toEqual([]);
  });

  it('flag off: the Lexy page shows no bot list and asks the bot API nothing', async () => {
    lexyAuth.me = withFlag(INTERVIEWER_ME, false);
    renderAt('/roles/lexy');
    // Either it sends the person back to the Agents page or it shows nothing of the builder.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByText('Mock call role-play')).toBeNull();
    expect(queryControl(/New interview bot/)).toBeNull();
    expect(api.callsTo('GET', /^\/api\/r1-bots/)).toEqual([]);
  });
});

describe('visibility: the lane control with the flag on', () => {
  it('the Agents page shows the control with Christy current, and the agent list as today', async () => {
    renderAt('/roles');
    expect(await screen.findByRole('heading', { level: 2, name: 'All agents' })).toBeInTheDocument();
    const christy = await waitFor(() => {
      const el = lane(CHRISTY);
      if (!el) throw new Error('no Christy lane');
      return el;
    });
    expect(isCurrent(christy)).toBe(true);
    const lexy = lane(LEXY)!;
    expect(lexy).not.toBeNull();
    expect(isCurrent(lexy)).toBe(false);
    // The Agents page never reads the bot list itself.
    expect(api.callsTo('GET', /^\/api\/r1-bots/)).toEqual([]);
  });

  it('choosing "Lexy · AI screening" opens /roles/lexy, where Lexy is current', async () => {
    renderAt('/roles');
    const lexy = await waitFor(() => {
      const el = lane(LEXY);
      if (!el) throw new Error('no Lexy lane');
      return el;
    });
    await userEvent.click(lexy);
    await waitFor(() => expect(location()).toBe('/roles/lexy'));
    expect(await screen.findByText('Mock call role-play')).toBeInTheDocument();
    expect(isCurrent(lane(LEXY)!)).toBe(true);
    expect(isCurrent(lane(CHRISTY)!)).toBe(false);
  });

  it('choosing "Christy · TA screening" on the Lexy page goes back to /roles', async () => {
    renderAt('/roles/lexy');
    await screen.findByText('Mock call role-play');
    await userEvent.click(lane(CHRISTY)!);
    await waitFor(() => expect(location()).toBe('/roles'));
  });

  it('the control is operable from the keyboard', async () => {
    renderAt('/roles');
    const lexy = await waitFor(() => {
      const el = lane(LEXY);
      if (!el) throw new Error('no Lexy lane');
      return el;
    });
    lexy.focus();
    expect(lexy).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(location()).toBe('/roles/lexy'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the bot list', () => {
  it('shows the built-in mock call role-play, read only', async () => {
    renderAt('/roles/lexy');
    await screen.findByText('Mock call role-play');
    const row = rowOf('Mock call role-play');
    expect(within(row).getByText('Built in')).toBeInTheDocument();
    expect(within(row).getByText('Used on every job that has no interview bot')).toBeInTheDocument();
    for (const name of [/^Edit/, /^Delete/, /^Archive/, /^Duplicate/, /^Take offline/, /^Go live/]) {
      expect(within(row).queryByRole('button', { name })).toBeNull();
    }
  });

  it('shows each structured bot with its name, status word, estimate (no maximum) and job count', async () => {
    renderAt('/roles/lexy');
    await screen.findByText('Applied AI screen');
    const live = rowOf('Applied AI screen');
    expect(within(live).getByText('Live')).toBeInTheDocument();
    expect(live.textContent).toMatch(/About 27 min/);
    expect(live.textContent).not.toMatch(/30\s*min/);
    expect(live.textContent).toMatch(/Used on 2 jobs/);
    const long = rowOf('Data screen');
    expect(within(long).getByText('Draft')).toBeInTheDocument();
    expect(long.textContent).toMatch(/About 36 min/);
    expect(long.textContent).not.toMatch(/limit/);
    expect(long.textContent).toMatch(/Used on 0 jobs|Not used on any job|Used on no jobs/);
  });

  it('a bot name opens its editor', async () => {
    renderAt('/roles/lexy');
    const name = await screen.findByText('Applied AI screen');
    const link = name.closest('a, button') ?? screen.getByRole('link', { name: /Applied AI screen/ });
    await userEvent.click(link as HTMLElement);
    await waitFor(() => expect(location()).toBe('/roles/lexy/b-live'));
  });

  it('"Show archived" is off by default; switching it on asks for and shows archived bots', async () => {
    renderAt('/roles/lexy');
    await screen.findByText('Applied AI screen');
    const show = toggle(/Show archived/);
    expect(isOn(show)).toBe(false);
    expect(screen.queryByText('Old screen')).toBeNull();
    const first = api.callsTo('GET', '/api/r1-bots');
    expect(first.length).toBeGreaterThanOrEqual(1);
    expect(first.every((c) => c.query.get('archived') !== '1')).toBe(true);
    await userEvent.click(show);
    expect(await screen.findByText('Old screen')).toBeInTheDocument();
    expect(api.callsTo('GET', '/api/r1-bots').some((c) => c.query.get('archived') === '1')).toBe(true);
    expect(within(rowOf('Old screen')).getByText('Archived')).toBeInTheDocument();
  });

  it('every status is a word, never a colour alone', async () => {
    api.on('GET', '/api/r1-bots', ok(listBody([LIVE, LONG, OLD])));
    renderAt('/roles/lexy');
    await screen.findByText('Old screen');
    expect(within(rowOf('Applied AI screen')).getByText('Live')).toBeInTheDocument();
    expect(within(rowOf('Data screen')).getByText('Draft')).toBeInTheDocument();
    expect(within(rowOf('Old screen')).getByText('Archived')).toBeInTheDocument();
  });

  it('with no structured bot yet, the mock call row and "New interview bot" are still there', async () => {
    api.on('GET', '/api/r1-bots', ok(listBody([])));
    renderAt('/roles/lexy');
    expect(await screen.findByText('Mock call role-play')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New interview bot/ })).toBeInTheDocument();
  });

  it('shows a loading state, then an error with a retry that reads again', async () => {
    let attempt = 0;
    api.on('GET', '/api/r1-bots', () => {
      attempt += 1;
      return attempt === 1 ? fail(500, { error: 'internal' }) : ok(listBody([LIVE]));
    });
    renderAt('/roles/lexy');
    const retry = await waitFor(() => {
      const el = queryControl(/^(Retry|Try again)/);
      if (!el) throw new Error('no retry');
      return el;
    });
    expect(screen.queryByText('Applied AI screen')).toBeNull();
    await userEvent.click(retry);
    expect(await screen.findByText('Applied AI screen')).toBeInTheDocument();
    expect(attempt).toBe(2);
  });

  it('has no axe violations and every control has a name', async () => {
    const { container } = renderAt('/roles/lexy');
    await screen.findByText('Applied AI screen');
    expect(namelessControls(container)).toEqual([]);
    await expect(container).toHaveNoViolations();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('new interview bot: the type first', () => {
  async function openDialog() {
    renderAt('/roles/lexy');
    await userEvent.click(await screen.findByRole('button', { name: /New interview bot/ }));
    return screen.findByRole('dialog');
  }

  function typeChoices(dialog: HTMLElement): HTMLElement[] {
    return ['button', 'radio', 'option', 'menuitemradio']
      .flatMap((role) => within(dialog).queryAllByRole(role as any))
      .filter((el) => /^(Mock call role-play|Structured interview)/.test((el.getAttribute('aria-label') ?? el.textContent ?? '').trim()));
  }

  it('asks "What kind of interview?" and shows exactly the two types', async () => {
    const dialog = await openDialog();
    expect(within(dialog).getByText('What kind of interview?')).toBeInTheDocument();
    const choices = typeChoices(dialog);
    const names = choices.map((c) => (c.getAttribute('aria-label') ?? c.textContent ?? '').trim());
    expect(names.some((n) => n.startsWith('Mock call role-play'))).toBe(true);
    expect(names.some((n) => n.startsWith('Structured interview'))).toBe(true);
    expect(choices).toHaveLength(2);
  });

  it('the role-play is shown and locked, with the reason', async () => {
    const dialog = await openDialog();
    const roleplay = typeChoices(dialog).find((c) => /Mock call role-play/.test(c.textContent ?? c.getAttribute('aria-label') ?? ''))!;
    expect(isDisabled(roleplay)).toBe(true);
    expect(within(dialog).getByText('Already set up. There is one, and it cannot be edited.')).toBeInTheDocument();
    expect(
      within(dialog).getByText('Lexy plays a learner and the candidate sells the course. It is built in and already set up.'),
    ).toBeInTheDocument();
    await userEvent.click(roleplay);
    expect(within(dialog).queryByRole('textbox', { name: /Bot name/ })).toBeNull();
  });

  it('nothing else before a type is picked: no name field, no Create', async () => {
    const dialog = await openDialog();
    expect(within(dialog).queryByRole('textbox', { name: /Bot name/ })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /^Create/ })).toBeNull();
  });

  it('"Structured interview" is selectable, says what it is, then asks for the name', async () => {
    const dialog = await openDialog();
    expect(
      within(dialog).getByText('Lexy asks the questions you set, follows up on each answer, and rates every topic.'),
    ).toBeInTheDocument();
    const structured = typeChoices(dialog).find((c) => /Structured interview/.test(c.textContent ?? c.getAttribute('aria-label') ?? ''))!;
    expect(isDisabled(structured)).toBe(false);
    await userEvent.click(structured);
    expect(await within(dialog).findByRole('textbox', { name: /Bot name/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^Create/ })).toBeInTheDocument();
  });

  it('Create with no name says so at the field and sends nothing', async () => {
    const dialog = await openDialog();
    await userEvent.click(typeChoices(dialog).find((c) => /Structured interview/.test(c.textContent ?? c.getAttribute('aria-label') ?? ''))!);
    const name = await within(dialog).findByRole('textbox', { name: /Bot name/ });
    await userEvent.click(within(dialog).getByRole('button', { name: /^Create/ }));
    await waitFor(() => expect(name).toHaveAttribute('aria-invalid', 'true'));
    expect(name).toHaveAccessibleDescription(/\S/);
    expect(api.callsTo('POST', '/api/r1-bots')).toEqual([]);
  });

  it('Create sends the name and the structured type, then opens the editor', async () => {
    const dialog = await openDialog();
    await userEvent.click(typeChoices(dialog).find((c) => /Structured interview/.test(c.textContent ?? c.getAttribute('aria-label') ?? ''))!);
    await userEvent.type(await within(dialog).findByRole('textbox', { name: /Bot name/ }), 'Applied AI screen');
    await userEvent.click(within(dialog).getByRole('button', { name: /^Create/ }));
    await waitFor(() => expect(api.callsTo('POST', '/api/r1-bots')).toHaveLength(1));
    expect(api.callsTo('POST', '/api/r1-bots')[0].body).toEqual({ name: 'Applied AI screen', bot_type: 'structured' });
    await waitFor(() => expect(location()).toBe('/roles/lexy/b-new'));
  });

  it('a refused Create keeps the dialog and the name, and says it failed', async () => {
    api.on('POST', '/api/r1-bots', fail(500, { error: 'internal' }));
    const dialog = await openDialog();
    await userEvent.click(typeChoices(dialog).find((c) => /Structured interview/.test(c.textContent ?? c.getAttribute('aria-label') ?? ''))!);
    const name = await within(dialog).findByRole('textbox', { name: /Bot name/ });
    await userEvent.type(name, 'Applied AI screen');
    await userEvent.click(within(dialog).getByRole('button', { name: /^Create/ }));
    await waitFor(() => expect(api.callsTo('POST', '/api/r1-bots')).toHaveLength(1));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/\S/);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(name).toHaveValue('Applied AI screen');
    expect(location()).toBe('/roles/lexy');
  });

  it('focus moves into the dialog, Escape closes it and focus returns to "New interview bot"', async () => {
    renderAt('/roles/lexy');
    const opener = await screen.findByRole('button', { name: /New interview bot/ });
    await userEvent.click(opener);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(opener).toHaveFocus();
  });

  it('the dialog has a name and no axe violations', async () => {
    const dialog = await openDialog();
    expect(dialog).toHaveAccessibleName(/\S/);
    await expect(dialog).toHaveNoViolations();
  });
});
