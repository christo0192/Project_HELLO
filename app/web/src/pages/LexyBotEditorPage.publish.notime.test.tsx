/**
 * No time pressure (rulings-notime R3.3, ux-refinements U5 and part of U6): going live, the job
 * dialog's length warnings, and the bot actions.
 *
 *   U5    "Go live" / "Publish changes" opens one small dialog: the bot's name, "N topics, estimated
 *         length about M minutes", the jobs it runs on or "Not on any job yet", the warnings; "Not yet"
 *         publishes nothing, "Go live" publishes once. An invalid draft shows the fix list, no dialog.
 *   R3.3  the go-live dialog shows the API's length warnings (`estimate_over_safety_stop`,
 *         `public_slot_too_short`) as plain lines and still goes live; an attach answered with the slot
 *         warning shows one line with both numbers and the job IS attached; the old API's refusal
 *         `bot_longer_than_public_slot` gets a plain message with no "maximum length" in it.
 *   U6    the "things to fix" list in page order; Archive disabled with "Remove it from its jobs first"
 *         while the bot is attached; the success sentence is in the page once.
 *
 * Written from the rulings and the refinements, not from the builder's code; found by role, name and
 * visible text; the network is the fake API of test/lexy-bots-harness.tsx.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LexyBotEditorPage } from './LexyBotEditorPage';
import {
  BOT_ID,
  INTERVIEWER_ME,
  accessibleName,
  baseScript,
  control,
  created,
  estimateSeconds,
  fail,
  findControl,
  installLexyApi,
  lexyAuth,
  ok,
  section,
  serveBot,
  topic,
  withFlag,
  type LexyApi,
  type ScriptFx,
} from '../test/lexy-bots-harness';

vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

let api: LexyApi;

function renderEditor() {
  return render(
    <MemoryRouter initialEntries={[`/roles/lexy/${BOT_ID}`]}>
      <Routes>
        <Route path="/roles/lexy/:botId" element={<LexyBotEditorPage />} />
        <Route path="/roles/lexy" element={<p>Bot list</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function loaded(): Promise<void> {
  await screen.findByDisplayValue(/talking with you today about the Applied AI Engineer role/, {}, { timeout: 4000 });
}

const norm = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const SKIP_TAGS = new Set(['TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'SCRIPT', 'STYLE']);

/** The deepest elements in `container` whose text passes `test` (text in fields does not count). */
function deepest(container: HTMLElement, test: (text: string) => boolean): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('*')).filter(
    (el) =>
      !SKIP_TAGS.has(el.tagName) &&
      test(norm(el.textContent)) &&
      !Array.from(el.children).some((child) => !SKIP_TAGS.has(child.tagName) && test(norm(child.textContent))),
  );
}

const openDialog = () => (screen.queryByRole('alertdialog') ?? screen.queryByRole('dialog')) as HTMLElement | null;

async function findDialog(): Promise<HTMLElement> {
  return waitFor(() => {
    const d = openDialog();
    if (!d) throw new Error('no dialog');
    return d;
  });
}

function button(scope: HTMLElement, name: RegExp): HTMLElement {
  const hit = within(scope).getAllByRole('button').find((b) => name.test(accessibleName(b)));
  if (!hit) throw new Error(`no button ${String(name)} in the dialog`);
  return hit;
}

const publishes = () => api.callsTo('POST', `/api/r1-bots/${BOT_ID}/publish`);

/** Three main-interview topics and nothing else: "3 topics" under any reading; 530 s, 9 minutes. */
function threeTopics(): ScriptFx {
  return baseScript({ wrapup: { topics: [], answer_candidate_questions: true, closing_note: '' } });
}

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  api = installLexyApi();
  serveBot(api);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('U5: a short confirmation before going live', () => {
  it('"Go live" opens a dialog with the name, topic count, estimate and "Not on any job yet"; nothing is published yet', async () => {
    const script = threeTopics();
    expect(Math.ceil(estimateSeconds(script) / 60)).toBe(9);
    serveBot(api, { script });
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    const dialog = await findDialog();
    const text = norm(dialog.textContent);
    expect(text).toContain('Applied AI screen');
    expect(text).toMatch(/\b3 topics\b/);
    expect(text).toMatch(/estimated length about 9 minutes/i);
    expect(text).toContain('Not on any job yet');
    expect(button(dialog, /^Go live$/)).toBeInTheDocument();
    expect(button(dialog, /^Not yet$/)).toBeInTheDocument();
    expect(publishes()).toHaveLength(0);
  });

  it('"Not yet" closes it and publishes nothing', async () => {
    serveBot(api, { script: threeTopics() });
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    const dialog = await findDialog();
    await userEvent.click(button(dialog, /^Not yet$/));
    await waitFor(() => expect(openDialog()).toBeNull());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(publishes()).toHaveLength(0);
    expect(control(/^Go live$/)).toBeInTheDocument();
  });

  it('"Go live" in the dialog publishes once, going live', async () => {
    serveBot(api, { script: threeTopics() });
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    const dialog = await findDialog();
    await userEvent.click(button(dialog, /^Go live$/));
    await waitFor(() => expect(publishes()).toHaveLength(1));
    expect(publishes()[0].body.go_live).toBe(true);
    await screen.findByText(/is live, as version 1\./);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(publishes()).toHaveLength(1);
  });

  it('"Publish changes" on a live bot names the jobs it runs on, and publishes once', async () => {
    serveBot(api, { status: 'live', latestVersion: 1, changes: true, jobCount: 1 });
    api.on(
      'GET',
      '/api/r1-bots/:id/jobs',
      ok({
        jobs: [
          { external_job_id: 'job_3', job_label: 'Inside Sales', mapping_kind: 'r1_interview', mapping_status: 'enabled', attached_at: '2026-12-20T05:00:00.000Z' },
        ],
      }),
    );
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Publish changes$/));
    const dialog = await findDialog();
    await waitFor(() => expect(norm(dialog.textContent)).toContain('Inside Sales'));
    expect(norm(dialog.textContent)).not.toContain('Not on any job yet');
    expect(publishes()).toHaveLength(0);
    await userEvent.click(button(dialog, /^(Go live|Publish)/));
    await waitFor(() => expect(publishes()).toHaveLength(1));
    expect(publishes()[0].body.go_live ?? false).toBe(false);
  });

  it('[unchanged rule] an invalid draft shows the fix list, no dialog, and publishes nothing', async () => {
    const errors = [{ path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' }];
    serveBot(api, { errors });
    api.on('PUT', '/api/r1-bots/:id/draft', (call) =>
      ok({ revision: Number(call.body.revision) + 1, valid: false, errors, warnings: [], estimate_seconds: 620 }),
    );
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    expect(await screen.findByText(/things? to fix before publishing/)).toBeInTheDocument();
    expect(openDialog()).toBeNull();
    expect(publishes()).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('R3.3: length warnings never block going live', () => {
  it('the go-live dialog shows the over-60 and public-slot warnings and the check warning, and can still go live', async () => {
    const deep = (id: string, title: string) => topic(id, { title, depth: 'deep_dive' });
    const script = baseScript({
      qualifications: {
        topics: [
          topic('t_check00001', {
            kind: 'criteria',
            title: 'Notice period',
            requirements: '',
            question: { mode: 'typed', text: 'How soon could you join us?', from_sha: null },
          }),
        ],
      },
      core: {
        sections: [
          section('s_long000001', 'Part one', [1, 2, 3, 4, 5].map((i) => deep(`t_longa0000${i}`, `Area A${i}`))),
          section('s_long000002', 'Part two', [1, 2, 3, 4, 5].map((i) => deep(`t_longb0000${i}`, `Area B${i}`))),
        ],
      },
    });
    const minutes = Math.ceil(estimateSeconds(script) / 60);
    expect(minutes).toBeGreaterThan(60);
    const warnings = [
      { path: 'script', code: 'estimate_over_safety_stop' },
      { path: 'script', code: 'public_slot_too_short' },
      { path: 'script.qualifications.topics[0].pass_rule', code: 'check_cannot_fail' },
    ];
    serveBot(api, { script, warnings });
    api.on('PUT', '/api/r1-bots/:id/draft', (call) =>
      ok({ revision: Number(call.body.revision) + 1, valid: true, errors: [], warnings, estimate_seconds: estimateSeconds(script) }),
    );
    api.on('POST', '/api/r1-bots/:id/publish', () =>
      ok({ version: 1, version_id: '44444444-4444-4444-8444-444444444444', created: true, status: 'live', warnings }),
    );
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    const dialog = await findDialog();
    const text = norm(dialog.textContent);
    expect(text).toMatch(new RegExp(`estimated length about ${minutes} minutes`, 'i'));
    expect(text).toMatch(/over 60 minutes/i);
    expect(text).toMatch(/booking slot/i);
    expect(text).toMatch(/can never fail/i);
    await userEvent.click(button(dialog, /^Go live$/));
    await waitFor(() => expect(publishes()).toHaveLength(1));
    expect(await screen.findByText(/is live, as version 1\./)).toBeInTheDocument();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

// The S4 shapes (lib/r1/structured/jobs.ts).
const OPTIONS = [
  { external_job_id: 'job_2', job_label: 'Account Executive', mapping_kind: 'screening', mapping_status: 'enabled', bot: null },
];
const ATTACHED_JOB = {
  external_job_id: 'job_2',
  job_label: 'Account Executive',
  mapping_kind: 'screening',
  mapping_status: 'enabled',
  attached_at: '2026-12-25T05:00:00.000Z',
};

/** Choose a job in the add dialog, whatever the picker is (radio list, buttons, select or combobox). */
async function chooseJob(dialog: HTMLElement, title: string) {
  await waitFor(() => expect(api.callsTo('GET', '/api/r1-bots/job-options')).toHaveLength(1));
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
    await waitFor(() => expect(trigger).toBeEnabled());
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

async function attachAccountExecutive() {
  renderEditor();
  await loaded();
  await userEvent.click(await findControl(/^Jobs$/));
  await userEvent.click(await findControl(/^Add a job/));
  const dialog = await findDialog();
  await chooseJob(dialog, 'Account Executive');
  await userEvent.click(button(dialog, /^(Add|Attach|Use|Save|Set)/));
  await waitFor(() => expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/jobs`)).toHaveLength(1));
}

describe('R3.3: attaching a bot longer than the public slot', () => {
  beforeEach(() => {
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 0 });
    api.on('GET', '/api/r1-bots/job-options', ok({ jobs: OPTIONS }));
  });

  it('the attach succeeds and one line says both numbers; the job is on the list', async () => {
    let attached = false;
    api.on('GET', '/api/r1-bots/:id/jobs', () => ok({ jobs: attached ? [ATTACHED_JOB] : [] }));
    api.on('POST', '/api/r1-bots/:id/jobs', () => {
      attached = true;
      // The numbers side by side: inside the warning and at the top level (the ruling fixes the
      // fields, not where they sit).
      return created({
        tied: 0,
        unchanged: false,
        replaced_bot_id: null,
        estimate_minutes: 50,
        slot_minutes: 45,
        warnings: [{ path: 'script', code: 'public_slot_too_short', estimate_minutes: 50, slot_minutes: 45 }],
      });
    });
    await attachAccountExecutive();
    const line = (text: string) => /booking slot/i.test(text) && /\b50\b/.test(text) && /\b45\b/.test(text);
    await waitFor(() => expect(deepest(document.body, line)).toHaveLength(1));
    // A dialog kept open to show the line may be closed; the job is attached either way.
    const still = openDialog();
    if (still) {
      const done = within(still).queryAllByRole('button').find((b) => /^(Done|Close|OK)$/i.test(accessibleName(b)));
      if (done) await userEvent.click(done);
    }
    await waitFor(() =>
      expect(
        screen.queryAllByText('Account Executive').filter((el) => !el.closest('[role="dialog"], [role="alertdialog"]')).length,
      ).toBeGreaterThan(0),
    );
    expect(screen.queryAllByRole('alert').map((a) => norm(a.textContent)).filter((t) => /not added/i.test(t))).toEqual([]);
  });

  it('[unchanged rule] an attach with no warning shows no slot line', async () => {
    let attached = false;
    api.on('GET', '/api/r1-bots/:id/jobs', () => ok({ jobs: attached ? [ATTACHED_JOB] : [] }));
    api.on('POST', '/api/r1-bots/:id/jobs', () => {
      attached = true;
      return created({ tied: 0, unchanged: false, replaced_bot_id: null });
    });
    await attachAccountExecutive();
    await waitFor(() =>
      expect(
        screen.queryAllByText('Account Executive').filter((el) => !el.closest('[role="dialog"], [role="alertdialog"]')).length,
      ).toBeGreaterThan(0),
    );
    expect(document.body.textContent ?? '').not.toMatch(/booking slot/i);
  });

  it('the old API\'s refusal bot_longer_than_public_slot gets a plain message with no "maximum length"', async () => {
    api.on('GET', '/api/r1-bots/:id/jobs', ok({ jobs: [] }));
    api.on('POST', '/api/r1-bots/:id/jobs', fail(409, { error: 'bot_longer_than_public_slot', max_minutes: 30 }));
    await attachAccountExecutive();
    const alerts = await screen.findAllByRole('alert');
    const said = alerts.map((a) => norm(a.textContent)).join(' | ');
    expect(said).toMatch(/booking slot/i);
    expect(said).not.toMatch(/maximum length/i);
    expect(document.body.textContent ?? '').not.toMatch(/maximum length/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('U6: the fix list, Archive, and the success sentence', () => {
  it('"things to fix" is listed in page order: Introduction, checks, sections and topics, Closing, Scorecard, Settings', async () => {
    const script = baseScript({
      qualifications: {
        topics: [
          topic('t_check00001', {
            kind: 'criteria',
            title: 'Notice period',
            requirements: '',
            pass_rule: 'Can join within 30 days.',
            question: { mode: 'typed', text: 'How soon could you join us?', from_sha: null },
          }),
        ],
      },
    });
    // The validator's own order, which is not the page's.
    const errors = [
      { path: 'spoken.role_name', code: 'role_name_required' },
      { path: 'scorecard.items', code: 'scorecard_weights_total' },
      { path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' },
      { path: 'script.wrapup.topics[0].question', code: 'question_required' },
      { path: 'script.core.sections[0].topics[0].question', code: 'question_required' },
      { path: 'script.qualifications.topics[0].question', code: 'question_required' },
      { path: 'script.intro.intro_text', code: 'intro_text_required' },
    ];
    serveBot(api, { script, errors });
    api.on('PUT', '/api/r1-bots/:id/draft', (call) =>
      ok({ revision: Number(call.body.revision) + 1, valid: false, errors, warnings: [], estimate_seconds: 650 }),
    );
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    await screen.findByText(/things? to fix before publishing/);
    const rank = (text: string): number => {
      if (/^Introduction/.test(text)) return 0;
      if (/^Must-have checks/.test(text)) return 1;
      if (/^Main interview, Python/.test(text)) return 2;
      if (/^Main interview, Delivery/.test(text)) return 3;
      if (/^Closing/.test(text)) return 4;
      if (/^Scorecard/.test(text)) return 5;
      if (/^Settings/.test(text)) return 6;
      return -1;
    };
    const order = screen
      .getAllByRole('link')
      .map((a) => rank(norm(a.textContent)))
      .filter((r) => r >= 0);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  async function openMenu() {
    await userEvent.click(control(/^(More|Actions|Bot actions)/));
    return findControl(/^Archive/);
  }

  it('Archive is disabled on an attached bot, with the reason "Remove it from its jobs first"', async () => {
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 1 });
    api.on(
      'GET',
      '/api/r1-bots/:id/jobs',
      ok({ jobs: [{ external_job_id: 'job_3', job_label: 'Inside Sales', mapping_kind: 'r1_interview', mapping_status: 'enabled', attached_at: '2026-12-20T05:00:00.000Z' }] }),
    );
    renderEditor();
    await loaded();
    const archive = await openMenu();
    expect((archive as HTMLButtonElement).disabled === true || archive.getAttribute('aria-disabled') === 'true').toBe(true);
    const describedBy = (archive.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    const reason = `${norm(archive.textContent)} ${norm(describedBy)} ${archive.getAttribute('title') ?? ''}`;
    expect(reason).toMatch(/Remove it from its jobs first/);
    await userEvent.click(archive);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByText('Archive this bot?')).toBeNull();
    expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/archive`)).toHaveLength(0);
  });

  it('[unchanged rule] Archive is offered on a bot on no job', async () => {
    serveBot(api, { status: 'live', latestVersion: 1, jobCount: 0 });
    renderEditor();
    await loaded();
    const archive = await openMenu();
    expect((archive as HTMLButtonElement).disabled === true || archive.getAttribute('aria-disabled') === 'true').toBe(false);
  });

  it('the success sentence is in the page once, not twice', async () => {
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    // U5's dialog, if it is there.
    const dialog = await waitFor(
      () => {
        const d = openDialog();
        if (!d) throw new Error('no dialog');
        return d;
      },
      { timeout: 1500 },
    ).catch(() => null);
    if (dialog) await userEvent.click(button(dialog, /^Go live$/));
    await screen.findAllByText(/is live, as version 1\./);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect((document.body.textContent ?? '').match(/is live, as version 1\./g) ?? []).toHaveLength(1);
  });
});
