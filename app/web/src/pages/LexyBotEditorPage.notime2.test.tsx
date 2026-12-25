/**
 * No time pressure, second round (the adversarial review of the web pages, review-web.md findings
 * MAJOR 1, MAJOR 2, MINOR 3, 4 and 6, as the orchestrator specified them).
 *
 *   1  Against TODAY's API shape: a bot held at `max_minutes` 20, opened and sent live with no edit,
 *      gets a save carrying `max_minutes: 30` BEFORE the publish request (opening alone saves nothing).
 *      The old warning codes `estimate_over_limit` / `max_minutes_over_limit` read "The estimated length
 *      is over this bot's 30-minute limit. Until the interview engine is updated, Lexy closes at 30
 *      minutes.", never "Something here needs a change before publishing."; an unknown warning code
 *      reads "One more thing to check before going live." and does not block.
 *   2  Changing a topic's kind resets its scorecard entry to what a topic of that kind added through
 *      "Add topic" gets, and the card says so before the change.
 *   3  An edit typed just before Go live is saved before the publish, and the dialog's count and
 *      estimate are what is published; a publish that fails after the confirmation closes the dialog
 *      and shows the failure with nothing left "publishing"; after "Not yet" focus is on Go live.
 *   4  The "booked before" line after an attach: only when `booked_before_attach` > 0 AND the
 *      estimated length is over 30 minutes, in the exact words.
 *
 * Written from the orchestrator's specification, not from the builder's code; found by role, name and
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
  chooseFromMenu,
  control,
  created,
  estimateSeconds,
  fail,
  findControl,
  installLexyApi,
  lexyAuth,
  ok,
  pick,
  section,
  sectionCard,
  serveBot,
  topic,
  withFlag,
  type Call,
  type LexyApi,
  type ScorecardFx,
  type ScriptFx,
} from '../test/lexy-bots-harness';

vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

const BLOCKS = ['Introduction', 'Must-have checks', 'Main interview', 'Closing'];
const KIND_CONTROL = /^(Kind|Topic kind|Type)/i;
const OLD_LIMIT_WORDS =
  "The estimated length is over this bot's 30-minute limit. Until the interview engine is updated, Lexy closes at 30 minutes.";
const UNKNOWN_WORDS = 'One more thing to check before going live.';
const NEEDS_A_CHANGE = 'Something here needs a change before publishing.';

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
  for (const name of BLOCKS) {
    const t = screen.getAllByRole('button', { name: new RegExp(`^${name}`) }).find((b) => b.hasAttribute('aria-expanded'));
    if (t && t.getAttribute('aria-expanded') === 'false') await userEvent.click(t);
  }
}

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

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

async function findDialog(timeout = 1000): Promise<HTMLElement> {
  return waitFor(
    () => {
      const d = openDialog();
      if (!d) throw new Error('no dialog');
      return d;
    },
    { timeout },
  );
}

function button(scope: HTMLElement, name: RegExp): HTMLElement {
  const hit = within(scope).getAllByRole('button').find((b) => name.test(accessibleName(b)));
  if (!hit) throw new Error(`no button ${String(name)}`);
  return hit;
}

const publishPath = `/api/r1-bots/${BOT_ID}/publish`;
const publishes = () => api.callsTo('POST', publishPath);
const indexOf = (call: Call) => api.calls.indexOf(call);

/** Press Go live; confirm in the U5 dialog when there is one. */
async function goLive(): Promise<void> {
  await userEvent.click(control(/^Go live$/));
  const dialog = await findDialog(1500).catch(() => null);
  if (dialog) await userEvent.click(button(dialog, /^Go live$/));
}

/** The fold control of one topic card, and the card around it (as in the first notime file). */
function foldControl(name: string): HTMLElement {
  const hit = screen
    .getAllByRole('button')
    .find((b) => b.hasAttribute('aria-expanded') && accessibleName(b).includes(name) && !/^Add /.test(accessibleName(b)));
  if (!hit) throw new Error(`no fold control for the topic ${name}`);
  return hit;
}

async function openCard(name: string): Promise<HTMLElement> {
  const toggle = foldControl(name);
  if (toggle.getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle);
  await waitFor(() => expect(foldControl(name)).toHaveAttribute('aria-expanded', 'true'));
  const item = foldControl(name).closest('li, [role="listitem"], article');
  if (!item) throw new Error(`no card for the topic ${name}`);
  return item as HTMLElement;
}

function addTopicButton(card: HTMLElement): HTMLElement {
  const hit = within(card)
    .getAllByRole('button')
    .find((b) => /^Add topic/.test(accessibleName(b)));
  if (!hit) throw new Error('no Add topic in the section');
  return hit;
}

/** Add a topic of `kind` to the Delivery section and name it (focus lands in its name). */
async function addFresh(kind: 'Competency' | 'Yes/no criteria', title: string): Promise<void> {
  await chooseFromMenu(addTopicButton(sectionCard('Delivery')), kind);
  await waitFor(() => expect(accessibleName(document.activeElement as HTMLElement)).toMatch(/^Topic name/));
  await userEvent.type(document.activeElement as HTMLElement, title);
}

/** A ~38-minute script: one section of five Deep competencies, no closing topic. */
function longScript(): ScriptFx {
  return baseScript({
    core: {
      sections: [section('s_long000001', 'Part one', [1, 2, 3, 4, 5].map((i) => topic(`t_longa0000${i}`, { title: `Area A${i}`, depth: 'deep_dive' })))],
    },
    wrapup: { topics: [], answer_candidate_questions: true, closing_note: '' },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  api = installLexyApi();
  serveBot(api);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('1: today\'s API, a bot held at 20 minutes, and the old length warnings', () => {
  it('opening the bot sends no save; Go live with no edit sends a save with max_minutes 30 BEFORE the publish', async () => {
    serveBot(api, { maxMinutes: 20 });
    renderEditor();
    await loaded();
    await wait(1600); // past the 1.2 s autosave delay
    expect(api.saves()).toEqual([]);
    await goLive();
    await waitFor(() => expect(publishes()).toHaveLength(1));
    const publish = publishes()[0];
    const before = api.saves().filter((s) => indexOf(s) < indexOf(publish));
    expect(before.length).toBeGreaterThan(0);
    expect(before.at(-1)!.body.settings.max_minutes).toBe(30);
    for (const save of api.saves()) expect(save.body.settings.max_minutes).toBe(30);
  });

  it.each(['estimate_over_limit', 'max_minutes_over_limit'])(
    'the old warning %s reads as the 30-minute limit, never "needs a change", and does not block',
    async (code) => {
      const script = longScript();
      expect(Math.ceil(estimateSeconds(script) / 60)).toBeGreaterThan(30);
      const warnings = [{ path: 'script', code }];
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
      expect(norm(dialog.textContent)).toContain(OLD_LIMIT_WORDS);
      expect(document.body.textContent ?? '').not.toContain(NEEDS_A_CHANGE);
      await userEvent.click(button(dialog, /^Go live$/));
      await waitFor(() => expect(publishes()).toHaveLength(1));
      await screen.findByText(/is live, as version 1\./);
      expect(document.body.textContent ?? '').not.toContain(NEEDS_A_CHANGE);
    },
  );

  it('an unknown warning code reads "One more thing to check before going live." and does not block', async () => {
    const warnings = [{ path: 'script', code: 'brand_new_check' }];
    serveBot(api, { warnings });
    api.on('PUT', '/api/r1-bots/:id/draft', (call) =>
      ok({ revision: Number(call.body.revision) + 1, valid: true, errors: [], warnings, estimate_seconds: 620 }),
    );
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    const dialog = await findDialog();
    expect(norm(dialog.textContent)).toContain(UNKNOWN_WORDS);
    expect(document.body.textContent ?? '').not.toContain(NEEDS_A_CHANGE);
    await userEvent.click(button(dialog, /^Go live$/));
    await waitFor(() => expect(publishes()).toHaveLength(1));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('2: changing a topic\'s kind resets its scorecard entry', () => {
  // "Scoring" or "rated", with "reset" or "default" (so "How answers are rated … Write again" does not count).
  const resetSaid = (text: string) => /(scor|rated)/i.test(text) && /(reset|default)/i.test(text);

  /** Change the kind in the open card, accepting a confirmation; returns whether the reset was said first. */
  async function changeKind(card: HTMLElement, to: 'Competency' | 'Yes/no criteria'): Promise<boolean> {
    const saidBefore = deepest(card, resetSaid).length > 0;
    await pick(KIND_CONTROL, to, card);
    const ask = openDialog();
    if (ask) {
      const said = saidBefore || resetSaid(norm(ask.textContent));
      const yes = within(ask).getAllByRole('button').find((b) => /^(Change|Yes|Continue|Switch|Reset|OK|Make)/i.test(accessibleName(b)));
      if (!yes) throw new Error('no button to go on with the change');
      await userEvent.click(yes);
      return said;
    }
    return saidBefore || deepest(document.body, resetSaid).length > 0;
  }

  async function savedScorecard(check: (s: ScriptFx) => boolean): Promise<ScorecardFx> {
    let scorecard: ScorecardFx | null = null;
    await waitFor(
      () => {
        const hit = [...api.saves()].reverse().find((c) => c.body?.script && check(c.body.script));
        if (!hit) throw new Error('no matching save yet');
        scorecard = hit.body.scorecard as ScorecardFx;
      },
      { timeout: 4000 },
    );
    return scorecard!;
  }

  const itemOf = (sc: ScorecardFx, id: string) => sc.items.find((i) => i.topic_id === id);
  const criteriaOf = (sc: ScorecardFx, id: string) => sc.criteria.find((c) => c.topic_id === id);
  const shape = (sc: ScorecardFx, id: string) => ({
    item: itemOf(sc, id) ? { rated: itemOf(sc, id)!.rated, weighted: itemOf(sc, id)!.weight_bps > 0 } : null,
    criteria: criteriaOf(sc, id) ? { when_not_met: criteriaOf(sc, id)!.when_not_met, rated: criteriaOf(sc, id)!.rated } : null,
  });
  const ratedTotal = (sc: ScorecardFx) => sc.items.filter((i) => i.rated).reduce((sum, i) => sum + i.weight_bps, 0);
  const freshId = (s: ScriptFx, title: string) => s.core.sections[1].topics.find((t) => t.title === title)?.id;

  it('Yes/no criteria to Competency: rated and counted like a Competency added with "Add topic"; weights total 100', async () => {
    renderEditor();
    await loaded();
    const card = await openCard('Can work from Bengaluru');
    expect(await changeKind(card, 'Competency'), 'the card says the scoring is reset').toBe(true);
    await addFresh('Competency', 'Fresh skill');
    const ready = (s: ScriptFx) =>
      s.core.sections[1].topics.find((t) => t.id === 't_deliver002')?.kind === 'competency' && Boolean(freshId(s, 'Fresh skill'));
    const sc = await savedScorecard(ready);
    const script = [...api.saves()].reverse().find((c) => ready(c.body.script))!.body.script as ScriptFx;
    const fresh = freshId(script, 'Fresh skill')!;
    expect(shape(sc, 't_deliver002')).toEqual({ item: { rated: true, weighted: true }, criteria: null });
    expect(shape(sc, 't_deliver002')).toEqual(shape(sc, fresh));
    expect(sc.weights_mode).toBe('equal');
    expect(ratedTotal(sc)).toBe(10000);
  });

  it('Competency to Yes/no criteria: leaves the rated weights and gets "If not met: At most Borderline", like a new criteria topic', async () => {
    renderEditor();
    await loaded();
    const card = await openCard('Shipping work');
    expect(await changeKind(card, 'Yes/no criteria'), 'the card says the scoring is reset').toBe(true);
    await addFresh('Yes/no criteria', 'Fresh condition');
    const ready = (s: ScriptFx) =>
      s.core.sections[1].topics.find((t) => t.id === 't_deliver001')?.kind === 'criteria' && Boolean(freshId(s, 'Fresh condition'));
    const sc = await savedScorecard(ready);
    const script = [...api.saves()].reverse().find((c) => ready(c.body.script))!.body.script as ScriptFx;
    const fresh = freshId(script, 'Fresh condition')!;
    expect(criteriaOf(sc, 't_deliver001')).toMatchObject({ when_not_met: 'at_most_borderline', rated: false });
    expect(itemOf(sc, 't_deliver001')?.rated ?? false).toBe(false);
    expect(itemOf(sc, 't_deliver001')?.weight_bps ?? 0).toBe(0);
    expect(shape(sc, 't_deliver001')).toEqual(shape(sc, fresh));
    expect(ratedTotal(sc)).toBe(10000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Three main-interview topics and nothing else: "3 topics", 530 s (9 minutes). */
function threeTopics(): ScriptFx {
  return baseScript({ wrapup: { topics: [], answer_candidate_questions: true, closing_note: '' } });
}

describe('3: the go-live dialog and the publish', () => {
  it('an edit typed just before Go live is saved first, and the dialog shows what is published', async () => {
    serveBot(api, { script: threeTopics() });
    renderEditor();
    await loaded();
    await chooseFromMenu(addTopicButton(sectionCard('Python')), 'Competency');
    await waitFor(() => expect(accessibleName(document.activeElement as HTMLElement)).toMatch(/^Topic name/));
    await userEvent.type(document.activeElement as HTMLElement, 'Testing habits');
    // Straight to Go live: the autosave has not fired yet.
    await userEvent.click(control(/^Go live$/));
    const dialog = await findDialog(4000);
    // 530 + 90 = 620 s: 4 topics, about 11 minutes.
    await waitFor(() => expect(norm(dialog.textContent)).toMatch(/\b4 topics\b/));
    expect(norm(dialog.textContent)).toMatch(/estimated length about 11 minutes/i);
    await userEvent.click(button(dialog, /^Go live$/));
    await waitFor(() => expect(publishes()).toHaveLength(1));
    const publish = publishes()[0];
    const before = api.saves().filter((s) => indexOf(s) < indexOf(publish));
    const last = before.at(-1);
    expect(last, 'a save went out before the publish').toBeTruthy();
    const script = last!.body.script as ScriptFx;
    expect(script.core.sections[0].topics.map((t) => t.title)).toEqual(['Python depth', 'Testing habits']);
    expect(estimateSeconds(script)).toBe(620);
    // The publish names the revision that save produced (the fake API answers revision + 1).
    expect(publish.body.revision).toBe(Number(last!.body.revision) + 1);
    expect(api.saves().filter((s) => indexOf(s) > indexOf(publish))).toEqual([]);
  });

  it.each([
    ['refused with the fix list', () => fail(409, { error: 'draft_invalid', errors: [{ path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' }], warnings: [] }), 'list'],
    ['failing on the server', () => fail(500, { error: 'internal_error' }), 'error'],
  ] as const)('a publish %s after the confirmation closes the dialog and leaves nothing "publishing"', async (_label, reply, shows) => {
    serveBot(api, { script: threeTopics() });
    api.on('POST', '/api/r1-bots/:id/publish', reply);
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live$/));
    const dialog = await findDialog();
    await userEvent.click(button(dialog, /^Go live$/));
    await waitFor(() => expect(publishes()).toHaveLength(1));
    await waitFor(() => expect(openDialog()).toBeNull());
    if (shows === 'list') {
      expect(await screen.findByText(/things? to fix before publishing/)).toBeInTheDocument();
    } else {
      await waitFor(() => expect(screen.getAllByRole('alert').some((a) => /\S/.test(a.textContent ?? ''))).toBe(true));
    }
    await wait(50);
    const goLiveButton = control(/^Go live$/);
    expect(goLiveButton).not.toHaveAttribute('aria-busy', 'true');
    expect(goLiveButton).not.toHaveAttribute('aria-disabled', 'true');
    expect((goLiveButton as HTMLButtonElement).disabled).toBe(false);
    expect(document.body.textContent ?? '').not.toMatch(/Publishing…|Publishing\.\.\./);
    expect(screen.queryByText(/is live, as version/)).toBeNull();
  });

  it('after "Not yet" focus is back on the Go live button', async () => {
    serveBot(api, { script: threeTopics() });
    renderEditor();
    await loaded();
    const goLiveButton = control(/^Go live$/);
    // Pressed from the keyboard, so the test does not lean on a click focusing the button.
    goLiveButton.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = await findDialog();
    await userEvent.click(button(dialog, /^Not yet$/));
    await waitFor(() => expect(openDialog()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(control(/^Go live$/)));
    expect(publishes()).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

const OPTIONS = [
  { external_job_id: 'job_2', job_label: 'Account Executive', mapping_kind: 'screening', mapping_status: 'enabled', bot: null },
];
const ATTACHED_JOB = { external_job_id: 'job_2', job_label: 'Account Executive', mapping_kind: 'screening', mapping_status: 'enabled', attached_at: '2026-12-25T05:00:00.000Z' };
const BOOKED_MANY = (n: number) =>
  `${n} interviews already booked for this job keep the 45-minute Meet call limit. A longer interview would be cut off there.`;
const BOOKED_ONE = '1 interview already booked for this job keeps the 45-minute Meet call limit. A longer interview would be cut off there.';

/** A ~19-minute script: the base script with two more Probing competencies. */
function nineteenMinutes(): ScriptFx {
  const script = baseScript();
  script.core.sections[0].topics.push(
    topic('t_python0002', { title: 'Python testing', depth: 'probing' }),
    topic('t_python0003', { title: 'Python packaging', depth: 'probing' }),
  );
  return script;
}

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

describe('4: the "booked before" line after an attach', () => {
  async function attachWith(script: ScriptFx, booked: number | null) {
    expect(script).toBeTruthy();
    serveBot(api, { script, status: 'live', latestVersion: 1, jobCount: 0 });
    let attached = false;
    api.on('GET', '/api/r1-bots/:id/jobs', () => ok({ jobs: attached ? [ATTACHED_JOB] : [] }));
    api.on('GET', '/api/r1-bots/job-options', ok({ jobs: OPTIONS }));
    api.on('POST', '/api/r1-bots/:id/jobs', () => {
      attached = true;
      return created({ tied: 0, unchanged: false, replaced_bot_id: null, booked_before_attach: booked, warnings: [] });
    });
    renderEditor();
    await screen.findByDisplayValue(/talking with you today about the Applied AI Engineer role/, {}, { timeout: 4000 });
    await userEvent.click(await findControl(/^Jobs$/));
    await userEvent.click(await findControl(/^Add a job/));
    const dialog = await findDialog();
    await chooseJob(dialog, 'Account Executive');
    await userEvent.click(button(dialog, /^(Add|Attach|Use|Save|Set)/));
    await waitFor(() => expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/jobs`)).toHaveLength(1));
    // The attach is done once the job is listed or the page said so.
    await waitFor(() =>
      expect(
        screen.queryAllByText('Account Executive').some((el) => !el.closest('[role="dialog"], [role="alertdialog"]')) ||
          /now uses/.test(document.body.textContent ?? ''),
      ).toBe(true),
    );
    await wait(50);
  }

  it('over 30 minutes, 2 booked: "2 interviews already booked for this job keep the 45-minute Meet call limit. …"', async () => {
    expect(Math.ceil(estimateSeconds(longScript()) / 60)).toBeGreaterThan(30);
    await attachWith(longScript(), 2);
    expect(deepest(document.body, (t) => t.includes(BOOKED_MANY(2)))).toHaveLength(1);
  });

  it('over 30 minutes, 1 booked: the singular sentence', async () => {
    await attachWith(longScript(), 1);
    expect(deepest(document.body, (t) => t.includes(BOOKED_ONE))).toHaveLength(1);
  });

  it.each([
    ['a 19-minute bot with 2 booked', () => nineteenMinutes(), 2],
    ['over 30 minutes with 0 booked', () => longScript(), 0],
    ['over 30 minutes with booked null', () => longScript(), null],
  ] as const)('not shown for %s', async (_label, script, booked) => {
    if (booked === 2) expect(Math.ceil(estimateSeconds(script()) / 60)).toBeLessThanOrEqual(30);
    await attachWith(script(), booked);
    expect(document.body.textContent ?? '').not.toMatch(/Meet call limit/);
    expect(document.body.textContent ?? '').not.toMatch(/already booked for this job/);
  });
});
