/**
 * S8: the editor's Settings, Jobs and Changes tabs, and the bot actions (design v3 sections 1.1
 * items 6, 8, 9 and 10, 3.2, 7.2).
 *
 *   SETTINGS  "Bot name", "Role name Lexy says" (required), "Job description" (up to 6000), "Facts Lexy
 *             may share" (up to 2000), each with its help. No maximum length: the retired
 *             `max_minutes` is always sent as 30 and the length is shown only on the Questions tab.
 *   JOBS      attached jobs with "TA screening job" / "AI screening job" and Live / Paused / No live
 *             mapping; an admin or an interviewer adds a job (each option shows its current interview), replacing another
 *             bot asks first and sends `replace`; Remove asks what booked interviews get ("Keep …
 *             (recommended)" or "Give them the mock call role-play") with the count, and sends
 *             `keep_booked`; refusals are said; a viewer changes nothing. Only an
 *             admin's page reads the live job names of Ashby Live Jobs.
 *   ACTIONS   Archive and Take offline are refused while attached ("Remove it from its jobs
 *             first."); the dialog says pinned interviews are not stopped; Duplicate opens the copy.
 *   CHANGES   versions with number, who, when and summary; events; "Copy into draft" puts that
 *             version into the draft through the normal draft save with the current revision (the design has
 *             no copy route; the web copies the version's content).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── Assumed module (design 7.1): the editor page, a named export ──
import { LexyBotEditorPage } from './LexyBotEditorPage';
import { BotJobsTab } from '../components/lexy-bots/BotJobsTab';
// ── Test harness ──
import {
  ADMIN_ME,
  BOT_ID,
  INTERVIEWER_ME,
  VIEWER_ME,
  baseScript,
  botBody,
  control,
  created,
  defaultScorecardFor,
  fail,
  field,
  findControl,
  installLexyApi,
  lexyAuth,
  namelessControls,
  ok,
  queryControl,
  section,
  serveBot,
  topic,
  withFlag,
  YOUR_QUESTIONS,
  type LexyApi,
} from '../test/lexy-bots-harness';

// The editor tests type and wait for real debounced saves; on a loaded machine one case can pass
// 5 s, so each case here may take up to 20 s (a timeout is never what a case proves).
vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

let api: LexyApi;

function LocationProbe() {
  const { pathname } = useLocation();
  return (
    <div data-testid="location" hidden>
      {pathname}
    </div>
  );
}

function renderEditor() {
  return render(
    <MemoryRouter initialEntries={[`/roles/lexy/${BOT_ID}`]}>
      <Routes>
        <Route path="/roles/lexy/:botId" element={<LexyBotEditorPage />} />
        <Route path="/roles/lexy" element={<p>Bot list</p>} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
}

async function loaded() {
  await screen.findByDisplayValue(/talking with you today about the Applied AI Engineer role/, {}, { timeout: 4000 });
}

async function openTab(name: RegExp) {
  await loaded();
  await userEvent.click(await findControl(name));
}

/** Confirm a dialog if one is open, with its button whose name matches `name`. */
async function confirmIfAsked(name: RegExp) {
  const dialog = screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog');
  if (!dialog) return;
  const button = within(dialog)
    .getAllByRole('button')
    .find((b) => name.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()));
  if (button) await userEvent.click(button);
}

function settingsValues(body: any): unknown[] {
  const s = body?.settings ?? {};
  return Object.values(s);
}

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  api = installLexyApi();
  serveBot(api);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('settings', () => {
  it('shows the bot name, role name, job description and facts with their help', async () => {
    renderEditor();
    await openTab(/^Settings$/);
    expect(field(/^Bot name/)).toHaveValue('Applied AI screen');
    expect(field(/^Role name Lexy says/)).toHaveValue('Applied AI Engineer');
    expect(field(/^Role name Lexy says/)).toBeRequired();
    const jd = field(/^Job description/);
    const facts = field(/^Facts Lexy may share/);
    expect(document.body.textContent).toContain(
      "Used to write questions and, in the closing, to answer candidates' questions about the role with its own sentences. Sentences with figures, pay or dates are never read out.",
    );
    expect(document.body.textContent).toContain(
      'One fact per line: salary range, location, team, hiring steps. Lexy reads these lines as written. Pay, joining dates and other figures are said only if they are written here.',
    );
    expect(jd).toHaveAccessibleDescription(/\S/);
    expect(facts).toHaveAccessibleDescription(/\S/);
  });

  it('saves the role name, job description and facts in the draft settings', async () => {
    renderEditor();
    await openTab(/^Settings$/);
    await userEvent.clear(field(/^Role name Lexy says/));
    await userEvent.type(field(/^Role name Lexy says/), 'Data Engineer');
    await userEvent.type(field(/^Job description/), 'You will build data pipelines.');
    await userEvent.type(field(/^Facts Lexy may share/), 'The team is in Bengaluru.');
    await waitFor(
      () => {
        const last = api.saves().at(-1);
        expect(last).toBeTruthy();
        const values = settingsValues(last!.body);
        expect(values).toContain('Data Engineer');
        expect(values).toContain('You will build data pipelines.');
        expect(values).toContain('The team is in Bengaluru.');
      },
      { timeout: 4000 },
    );
  });

  it('caps the job description at 6000 characters and the facts at 2000', async () => {
    renderEditor();
    await openTab(/^Settings$/);
    const jd = field(/^Job description/) as HTMLTextAreaElement;
    const facts = field(/^Facts Lexy may share/) as HTMLTextAreaElement;
    const capped = (el: HTMLTextAreaElement, max: number) => el.maxLength === max;
    if (!capped(jd, 6000)) {
      fireEvent.change(jd, { target: { value: 'a'.repeat(6001) } });
      await waitFor(() => expect(jd).toHaveAttribute('aria-invalid', 'true'));
    }
    if (!capped(facts, 2000)) {
      fireEvent.change(facts, { target: { value: 'a'.repeat(2001) } });
      await waitFor(() => expect(facts).toHaveAttribute('aria-invalid', 'true'));
    }
  });

  it('there is no maximum length on Settings, and no length read-out there', async () => {
    renderEditor();
    await openTab(/^Settings$/);
    expect(screen.queryByLabelText(/Maximum length/)).toBeNull();
    expect(screen.queryByText(/Lexy paces the interview/)).toBeNull();
    expect(screen.queryByText(/Estimated length/)).toBeNull();
  });

  it('every save sends max_minutes 30, whatever the server last had', async () => {
    serveBot(api, { maxMinutes: 20 });
    renderEditor();
    await openTab(/^Settings$/);
    const role = field(/^Role name Lexy says/);
    await userEvent.clear(role);
    await userEvent.type(role, 'Sales Associate');
    fireEvent.blur(role);
    await waitFor(() => expect(api.saves().length).toBeGreaterThan(0), { timeout: 4000 });
    for (const save of api.saves()) expect(save.body?.settings?.max_minutes).toBe(30);
  }, 15000);

  it('every control on the Settings tab has a name and axe finds nothing', async () => {
    const { container } = renderEditor();
    await openTab(/^Settings$/);
    expect(namelessControls(container)).toEqual([]);
    await expect(container).toHaveNoViolations();
  }, 20000);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

// The S4 shapes (lib/r1/structured/jobs.ts): `BotJob` and `JobOption`. A mapping's status is
// enabled | paused | drift; a job with no live mapping has both mapping fields null.
const ATTACHED = [
  { external_job_id: 'job_3', job_label: 'Inside Sales', mapping_kind: 'r1_interview', mapping_status: 'enabled', attached_at: '2026-12-20T05:00:00.000Z' },
  { external_job_id: 'job_1', job_label: 'Sales Advisor', mapping_kind: 'screening', mapping_status: 'paused', attached_at: '2026-12-19T05:00:00.000Z' },
  { external_job_id: 'job_9', job_label: 'Old Role', mapping_kind: null, mapping_status: null, attached_at: '2026-12-18T05:00:00.000Z' },
];
const OPTIONS = [
  { external_job_id: 'job_2', job_label: 'Account Executive', mapping_kind: 'screening', mapping_status: 'enabled', bot: null },
  { external_job_id: 'job_4', job_label: 'Field Sales', mapping_kind: 'r1_interview', mapping_status: 'enabled', bot: { id: 'b-field', name: 'Field screen' } },
];

function jobRow(title: string): HTMLElement {
  const hit = screen.getAllByText(title)[0];
  const row = hit.closest('li, tr, [role="row"], [role="listitem"], article');
  if (!row) throw new Error(`no row for ${title}`);
  return row as HTMLElement;
}

/**
 * The job choices the add dialog shows, with each job's current interview: opens the picker when it
 * is a collapsed list (it stays open, so `chooseJob` then picks from it), else reads the dialog.
 */
async function pickerText(dialog: HTMLElement): Promise<string> {
  await waitFor(() => expect(api.callsTo('GET', '/api/r1-bots/job-options')).toHaveLength(1));
  const trigger = within(dialog)
    .queryAllByRole('button')
    .find((b) => b.getAttribute('aria-haspopup') === 'listbox');
  if (trigger && trigger.getAttribute('aria-expanded') !== 'true') {
    await waitFor(() => expect(trigger).toBeEnabled());
    await userEvent.click(trigger);
  }
  const list = within(dialog).queryByRole('listbox');
  return (list ?? dialog).textContent ?? '';
}

/** Choose a job in the add dialog, whatever the picker is (radio list, buttons, select or combobox). */
async function chooseJob(dialog: HTMLElement, title: string) {
  const re = new RegExp(title);
  const direct = ['radio', 'option'].flatMap((r) => within(dialog).queryAllByRole(r as any, { name: re }))[0];
  if (direct) {
    await userEvent.click(direct);
    return;
  }
  const trigger = within(dialog)
    .queryAllByRole('button')
    .find((b) => b.getAttribute('aria-haspopup') === 'listbox');
  if (trigger) {
    await userEvent.click(trigger);
    const list = await within(dialog).findByRole('listbox');
    await userEvent.click(within(list).getAllByRole('option').find((o) => re.test(o.textContent ?? ''))!);
    return;
  }
  const select = within(dialog).queryAllByRole('combobox')[0];
  if (select instanceof HTMLSelectElement) {
    await userEvent.selectOptions(select, Array.from(select.options).find((o) => re.test(o.text))!);
    return;
  }
  await userEvent.click(within(dialog).getAllByRole('button', { name: re })[0]);
}

function primary(dialog: HTMLElement, name = /^(Add|Attach|Use|Save|Switch|Set)/): HTMLElement {
  const hit = within(dialog)
    .getAllByRole('button')
    .find((b) => name.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()));
  if (!hit) throw new Error('no primary button in the dialog');
  return hit;
}

describe.each([['an admin', ADMIN_ME], ['an interviewer', INTERVIEWER_ME]] as const)('jobs tab, %s', (_who, me) => {
  beforeEach(() => {
    lexyAuth.me = withFlag(me);
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 3 });
    api.on('GET', '/api/r1-bots/:id/jobs', ok({ jobs: ATTACHED }));
    api.on('GET', '/api/r1-bots/job-options', ok({ jobs: OPTIONS }));
    api.on('POST', '/api/r1-bots/:id/jobs', created({ tied: 2, unchanged: false, replaced_bot_id: null }));
    api.on('GET', '/api/r1-bots/jobs/:jobId/booked', ok({ booked: 3, job_tied: 3, send_tied: 0 }));
    api.on('DELETE', '/api/r1-bots/:id/jobs/:jobId', ok({ kept: 3, untied: 0 }));
  });

  it('lists the attached jobs with their kind and mapping status in words', async () => {
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    expect(within(jobRow('Inside Sales')).getByText(/AI screening job/)).toBeInTheDocument();
    expect(within(jobRow('Inside Sales')).getByText('Live')).toBeInTheDocument();
    expect(within(jobRow('Sales Advisor')).getByText(/TA screening job/)).toBeInTheDocument();
    expect(within(jobRow('Sales Advisor')).getByText('Paused')).toBeInTheDocument();
    expect(within(jobRow('Old Role')).getByText('No live mapping')).toBeInTheDocument();
  });

  it('"Add a job" offers jobs with their current interview and attaches without replace', async () => {
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    await userEvent.click(control(/^Add a job/));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(api.callsTo('GET', '/api/r1-bots/job-options')).toHaveLength(1));
    const shown = await pickerText(dialog);
    expect(shown).toMatch(/Field screen/);
    expect(shown).toMatch(/Mock call role-play/);
    await chooseJob(dialog, 'Account Executive');
    await userEvent.click(primary(dialog));
    await waitFor(() => expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/jobs`)).toHaveLength(1));
    const body = api.callsTo('POST', `/api/r1-bots/${BOT_ID}/jobs`)[0].body;
    expect(body.external_job_id).toBe('job_2');
    expect(body.replace ?? false).toBe(false);
  });

  it('replacing another bot asks first, in the design words, and sends replace', async () => {
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    await userEvent.click(control(/^Add a job/));
    const dialog = await screen.findByRole('dialog');
    await pickerText(dialog);
    await chooseJob(dialog, 'Field Sales');
    await userEvent.click(primary(dialog));
    expect(
      await screen.findByText(
        "This job uses 'Field screen'. Switch it to 'Applied AI screen'? Interviews for this job that have not started yet will use 'Applied AI screen'.",
      ),
    ).toBeInTheDocument();
    expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/jobs`)).toHaveLength(0);
    const confirmScope = (screen.queryAllByRole('alertdialog')[0] ?? screen.getAllByRole('dialog').at(-1)) as HTMLElement;
    await userEvent.click(primary(confirmScope, /^(Switch|Yes|Replace|Confirm)/));
    await waitFor(() => expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/jobs`)).toHaveLength(1));
    expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/jobs`)[0].body).toEqual({ external_job_id: 'job_4', replace: true });
  });

  it('an attach with warnings goes through and says each in one plain line, then Done', async () => {
    api.on('POST', '/api/r1-bots/:id/jobs', created({
      tied: 0,
      unchanged: false,
      replaced_bot_id: null,
      warnings: [{ code: 'public_slot_too_short', estimate_minutes: 50, slot_minutes: 45 }, { code: 'estimate_over_safety_stop' }],
      booked_before_attach: 2,
    }));
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    await userEvent.click(control(/^Add a job/));
    const dialog = await screen.findByRole('dialog');
    await pickerText(dialog);
    await chooseJob(dialog, 'Account Executive');
    await userEvent.click(primary(dialog));
    expect(await within(dialog).findByText(
      'The estimated length is longer than the public booking slot: about 50 minutes, and the slot is 45 minutes. A long interview can run into the next slot.',
    )).toBeInTheDocument();
    expect(within(dialog).getByText(
      'The estimated length is over 60 minutes. Lexy closes the interview at 60 minutes, and topics she did not reach are not rated.',
    )).toBeInTheDocument();
    expect(within(dialog).getByText('2 interviews already booked for this job were scheduled before the bot was attached. Their Meet calls end 45 minutes after the candidate joins.')).toBeInTheDocument();
    const done = within(dialog).getByRole('button', { name: 'Done' });
    await waitFor(() => expect(done).toHaveFocus());
    await userEvent.click(done);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText(/Account Executive now uses Applied AI screen\./)).toBeInTheDocument();
  });

  it('a slot warning without numbers still reads as one plain line', async () => {
    api.on('POST', '/api/r1-bots/:id/jobs', created({ tied: 0, unchanged: false, replaced_bot_id: null, warnings: ['public_slot_too_short'] }));
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    await userEvent.click(control(/^Add a job/));
    const dialog = await screen.findByRole('dialog');
    await pickerText(dialog);
    await chooseJob(dialog, 'Account Executive');
    await userEvent.click(primary(dialog));
    expect(await within(dialog).findByText(
      'The estimated length is longer than the public booking slot. A long interview can run into the next slot.',
    )).toBeInTheDocument();
  });

  it.each([
    ['structured_off'],
    ['bot_longer_than_public_slot'],
    ['no_live_mapping'],
    ['bot_not_live'],
  ])('a refused attach (%s) is said, and nothing is added', async (code) => {
    api.on('POST', '/api/r1-bots/:id/jobs', fail(409, { error: code }));
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    await userEvent.click(control(/^Add a job/));
    const dialog = await screen.findByRole('dialog');
    await pickerText(dialog);
    await chooseJob(dialog, 'Account Executive');
    await userEvent.click(primary(dialog));
    await waitFor(() => expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/jobs`)).toHaveLength(1));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /\S/.test(a.textContent ?? ''))).toBe(true);
    // Nothing was added to the attached list (the name may still show inside the open dialog).
    expect(screen.queryAllByText('Account Executive').filter((el) => !el.closest('[role="dialog"], [role="alertdialog"]'))).toEqual([]);
  });

  it('Remove asks what booked interviews get, with the count; keeping them is the default', async () => {
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    await userEvent.click(within(jobRow('Inside Sales')).getByRole('button', { name: /^Remove/ }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(api.callsTo('GET', '/api/r1-bots/jobs/job_3/booked')).toHaveLength(1));
    await waitFor(() => expect(dialog.textContent).toMatch(/\b3\b/));
    const keep = within(dialog).getByRole('radio', { name: /Keep interviews already booked on 'Applied AI screen' \(recommended\)/ });
    const mock = within(dialog).getByRole('radio', { name: /Give them the mock call role-play/ });
    expect(keep).toBeChecked();
    expect(mock).not.toBeChecked();
    await userEvent.click(primary(dialog, /^Remove/));
    await waitFor(() => expect(api.callsTo('DELETE', `/api/r1-bots/${BOT_ID}/jobs/job_3`)).toHaveLength(1));
    const call = api.callsTo('DELETE', `/api/r1-bots/${BOT_ID}/jobs/job_3`)[0];
    expect([null, '1']).toContain(call.query.get('keep_booked'));
  });

  it('Remove with "Give them the mock call role-play" sends keep_booked=0', async () => {
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    await userEvent.click(within(jobRow('Inside Sales')).getByRole('button', { name: /^Remove/ }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('radio', { name: /Give them the mock call role-play/ }));
    await userEvent.click(primary(dialog, /^Remove/));
    await waitFor(() => expect(api.callsTo('DELETE', `/api/r1-bots/${BOT_ID}/jobs/job_3`)).toHaveLength(1));
    expect(api.callsTo('DELETE', `/api/r1-bots/${BOT_ID}/jobs/job_3`)[0].query.get('keep_booked')).toBe('0');
  });

  it("somebody else's bot has the same controls", async () => {
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 3, ownerId: 'u-somebody-else' });
    api.on('GET', '/api/r1-bots/:id/jobs', ok({ jobs: ATTACHED }));
    renderEditor();
    await openTab(/^Jobs$/);
    await screen.findByText('Inside Sales');
    expect(control(/^Add a job/)).toBeInTheDocument();
    for (const name of ['Inside Sales', 'Sales Advisor', 'Old Role']) expect(within(jobRow(name)).getByRole('button', { name: /^Remove/ })).toBeInTheDocument();
    expect(screen.queryByText(/can change which jobs use this bot/)).toBeNull();
  });
});

describe('jobs tab, who gets what', () => {
  const LIVE_NAMES = '/api/integrations/ashby/mission-control/jobs';
  beforeEach(() => {
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 3 });
    api.on('GET', '/api/r1-bots/:id/jobs', ok({ jobs: ATTACHED }));
    api.on('GET', '/api/r1-bots/job-options', ok({ jobs: OPTIONS }));
  });

  it('a viewer cannot add or remove: the editor shows and reads nothing, and the tab itself has no control', async () => {
    lexyAuth.me = withFlag(VIEWER_ME);
    const page = renderEditor();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(page.container.querySelectorAll('button, a, input')).toHaveLength(0);
    expect(api.calls).toEqual([]);
    page.unmount();

    render(<MemoryRouter><BotJobsTab botId={BOT_ID} botName="Applied AI screen" status="live" canChange={false} /></MemoryRouter>);
    await screen.findByText('Inside Sales');
    expect(queryControl(/^Add a job/)).toBeNull();
    expect(within(jobRow('Inside Sales')).queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(screen.getByText('Only an admin or an interviewer can change which jobs use this bot.')).toBeInTheDocument();
    expect(api.callsTo('GET', LIVE_NAMES)).toEqual([]);
  });

  it.each([['an admin', ADMIN_ME, true], ['an interviewer', INTERVIEWER_ME, false]] as const)("%s: the live job names of Mission Control are read only for an admin, in the tab and in the dialog", async (_who, me, reads) => {
    lexyAuth.me = withFlag(me);
    api.on('GET', LIVE_NAMES, ok({ jobs: [] }));
    renderEditor();
    await openTab(/^Jobs$/);
    // The names saved with the jobs show either way.
    for (const name of ['Inside Sales', 'Sales Advisor', 'Old Role']) expect(await screen.findByText(name)).toBeInTheDocument();
    if (reads) await waitFor(() => expect(api.callsTo('GET', LIVE_NAMES).length).toBeGreaterThan(0));
    await userEvent.click(control(/^Add a job/));
    const shown = await pickerText(await screen.findByRole('dialog'));
    expect(shown).toMatch(/Account Executive/);
    expect(shown).toMatch(/Field Sales/);
    if (!reads) expect(api.calls.filter((c) => c.path.includes('mission-control'))).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('bot actions', () => {
  it('Archive while attached is refused with "Remove it from its jobs first." and the dialog says pinned interviews go on', async () => {
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 1 });
    api.on('POST', '/api/r1-bots/:id/archive', fail(409, { error: 'attached_to_jobs' }));
    renderEditor();
    await loaded();
    const archive = queryControl(/^Archive/) ?? (await (async () => {
      await userEvent.click(control(/^(More|Actions|Bot actions)/));
      return findControl(/^Archive/);
    })());
    await userEvent.click(archive);
    const dialog = screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog');
    if (dialog) {
      // m13: archiving never stops interviews already pinned or sent with this bot; the dialog says so.
      expect(dialog.textContent).toMatch(/interview/i);
      await confirmIfAsked(/^(Archive|Yes)/);
    }
    await waitFor(() => expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/archive`)).toHaveLength(1));
    expect(await screen.findByText(/Remove it from its jobs first\./)).toBeInTheDocument();
    expect(screen.queryByText(/^Archived$/)).toBeNull();
  });

  it('Take offline while attached is refused the same way, through the status route', async () => {
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 1 });
    api.on('POST', '/api/r1-bots/:id/status', fail(409, { error: 'attached_to_jobs' }));
    renderEditor();
    await loaded();
    const offline = queryControl(/^Take offline/) ?? (await (async () => {
      await userEvent.click(control(/^(More|Actions|Bot actions)/));
      return findControl(/^Take offline/);
    })());
    await userEvent.click(offline);
    await confirmIfAsked(/^(Take offline|Yes)/);
    await waitFor(() => expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/status`)).toHaveLength(1));
    expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/status`)[0].body).toEqual({ status: 'draft' });
    expect(await screen.findByText(/Remove it from its jobs first\./)).toBeInTheDocument();
  });

  it('while the bot is on a job, Archive and Take offline say why and do nothing', async () => {
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 1 });
    api.on('GET', '/api/r1-bots/:id/jobs', ok({ jobs: ATTACHED }));
    renderEditor();
    await loaded();
    await waitFor(() => expect(api.callsTo('GET', `/api/r1-bots/${BOT_ID}/jobs`).length).toBeGreaterThan(0));
    await userEvent.click(control(/^More/));
    for (const name of [/^Archive/, /^Take offline/]) {
      const item = await screen.findByRole('menuitem', { name });
      await waitFor(() => expect(item).toHaveAttribute('aria-disabled', 'true'));
      expect(item).toHaveAccessibleDescription('Remove it from its jobs first');
    }
    await userEvent.click(screen.getByRole('menuitem', { name: /^Archive/ }));
    expect(screen.queryByRole('dialog', { name: 'Archive this bot?' })).toBeNull();
    expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/archive`)).toHaveLength(0);
  });

  it('Duplicate makes a copy and opens it', async () => {
    api.on('POST', '/api/r1-bots/:id/duplicate', created(botBody({ id: 'b-copy', name: 'Copy of Applied AI screen' })));
    renderEditor();
    await loaded();
    const duplicate = queryControl(/^Duplicate/) ?? (await (async () => {
      await userEvent.click(control(/^(More|Actions|Bot actions)/));
      return findControl(/^Duplicate/);
    })());
    await userEvent.click(duplicate);
    await confirmIfAsked(/^(Duplicate|Yes|Make a copy)/);
    await waitFor(() => expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/duplicate`)).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/roles/lexy/b-copy'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('changes tab', () => {
  const V1_SCRIPT = baseScript({
    core: { sections: [section('s_v1sect0001', 'First pass', [topic('t_v1topic001', { title: 'Early topic' })])] },
    wrapup: { topics: [YOUR_QUESTIONS], answer_candidate_questions: true, closing_note: '' },
  });
  const V1_SCORECARD = defaultScorecardFor(V1_SCRIPT);
  const AUTHOR_ID = '55555555-5555-4555-8555-555555555555';
  const CHANGES = {
    first: false,
    compared: true,
    topics_added: 2,
    topics_removed: 0,
    topics_changed: 0,
    sections_added: 1,
    sections_removed: 0,
    scorecard_changed: true,
    settings_changed: [],
    intro_or_closing_changed: false,
  };
  // The S4 shapes (lib/r1/structured/history.ts): `HistoryVersion` and `HistoryEvent`.
  const HISTORY = {
    versions: [
      {
        id: 'v-2',
        version: 2,
        created_at: '2026-12-21T05:12:00.000Z',
        created_by: AUTHOR_ID,
        content_sha: 'c'.repeat(64),
        scorecard_sha: 'd'.repeat(64),
        changes: CHANGES,
        summary: 'Added the Delivery section',
        script: baseScript(),
        scorecard: defaultScorecardFor(baseScript()),
        spoken: { role_name: 'Applied AI Engineer', max_minutes: 30, job_description: '', candidate_facts: '' },
      },
      {
        id: 'v-1',
        version: 1,
        created_at: '2026-12-19T05:12:00.000Z',
        created_by: AUTHOR_ID,
        content_sha: 'e'.repeat(64),
        scorecard_sha: 'f'.repeat(64),
        changes: { ...CHANGES, first: true, topics_added: 0, sections_added: 0, scorecard_changed: false },
        summary: 'First version',
        script: V1_SCRIPT,
        scorecard: V1_SCORECARD,
        spoken: { role_name: 'Applied AI Engineer', max_minutes: 30, job_description: '', candidate_facts: '' },
      },
    ],
    events: [
      {
        at: '2026-12-19T05:13:00.000Z',
        text: 'Published version 1; live.',
        actor_id: AUTHOR_ID,
        event: 'publish',
        version: 1,
        status: 'live',
        external_job_id: null,
        tied: null,
        kept: null,
        untied: null,
      },
    ],
  };

  beforeEach(() => {
    serveBot(api, { status: 'live', latestVersion: 2 });
    api.on('GET', '/api/r1-bots/:id/history', ok(HISTORY));
  });

  it('lists the versions with number and summary, and the events', async () => {
    renderEditor();
    await openTab(/^Changes$/);
    expect(await screen.findByText('Added the Delivery section')).toBeInTheDocument();
    expect(screen.getByText('First version')).toBeInTheDocument();
    expect(document.body.textContent).toMatch(/Version 2/);
    expect(document.body.textContent).toMatch(/Version 1/);
    expect(screen.getByText(/Published version 1; live\./)).toBeInTheDocument();
  });

  it('"Copy into draft" saves that version as the draft with the current revision', async () => {
    renderEditor();
    await openTab(/^Changes$/);
    await screen.findByText('First version');
    const copies = screen.getAllByRole('button', { name: /^Copy into draft/ });
    expect(copies).toHaveLength(2);
    // The second listed version is version 1.
    await userEvent.click(copies[1]);
    await confirmIfAsked(/^(Copy|Yes|Replace)/);
    await waitFor(() => expect(api.saves().length).toBeGreaterThan(0), { timeout: 4000 });
    const save = api.saves().at(-1)!;
    expect(save.body.revision).toBe(3);
    expect(save.body.script).toEqual(V1_SCRIPT);
    expect(save.body.scorecard).toEqual(V1_SCORECARD);
    // No route outside the design (3.2) is called for it.
    expect(api.calls.filter((c) => /\/history\/[^/]+\/copy$/.test(c.path))).toEqual([]);
  });

  it('shows no author id: history carries only ids, so no name and never the raw id', async () => {
    renderEditor();
    await openTab(/^Changes$/);
    await screen.findByText('First version');
    expect(document.body.textContent).not.toContain(AUTHOR_ID);
  });
});
