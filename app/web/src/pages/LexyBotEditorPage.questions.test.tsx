/**
 * S8: the structured bot editor, Questions tab (design v3 sections 1.1 item 3, 2.3, 7.4).
 *
 *   - four blocks in a fixed order, each collapsible (`aria-expanded`);
 *   - the introduction's fields and hints, small talk, the all-interviews small-talk note, warm-ups;
 *   - must-have checks: kinds, "Counts as a pass when" and the always-visible note that a check
 *     without it cannot fail, depth limited to Light or Probing;
 *   - sections and topics: add, edit, remove, reorder with the pointer AND the keyboard, a polite
 *     live announcement on reorder, focus after add, remove and reorder;
 *   - each topic kind shows the right fields; "What you are looking for" is required for
 *     Competency and Yes/no criteria only;
 *   - typed against generated questions, the generate action, its failure (saving still works),
 *     "Fit it to each candidate's resume", follow-up depth, the rating levels and "Out of date";
 *   - ids made in the editor (`t_`/`s_` + 10 of [a-z0-9]) and stable across saves;
 *   - required-field errors tied to their fields; axe and names.
 *
 * Network: the global fetch is the API (test/lexy-bots-harness.tsx). Saves are asserted on the body
 * the API receives (`PUT /api/r1-bots/:id/draft` with `{revision, script, scorecard, settings}`).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── Assumed module (design 7.1): the editor page, a named export ──
import { LexyBotEditorPage } from './LexyBotEditorPage';
// ── Test harness ──
import {
  BOT_ID,
  INTERVIEWER_ME,
  LEVELS,
  SECTION_ID_RE,
  SHA_B,
  TOPIC_ID_RE,
  baseScript,
  blockPanel,
  choicesOf,
  chooseFromMenu,
  confirmPublish,
  control,
  deferred,
  fail,
  field,
  fields,
  installLexyApi,
  isOn,
  lexyAuth,
  liveText,
  namelessControls,
  openAllTopics,
  ok,
  pick,
  queryControl,
  savedTopics,
  section,
  sectionCard,
  sectionOrder,
  serveBot,
  toggle,
  topic,
  topicCard,
  topicOrder,
  withFlag,
  type LexyApi,
  type ScriptFx,
} from '../test/lexy-bots-harness';

// The editor tests type and wait for real debounced saves; on a loaded machine one case can pass
// 5 s, so each case here may take up to 20 s (a timeout is never what a case proves).
vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

const INTRO_FIELD = /^What Lexy says to introduce the role and the interview/;
const LOOKING_FOR = /^What you are looking for/;
const QUESTION = /^Question/;
const GENERATED = /^Write it from what I.m looking for/;
const PERSONALISE = /^Fit it to each candidate.s resume/;
const DEPTH = /^Follow-up depth/;
const RATED_HOW = /^How answers are rated/;
const BLOCKS = ['Introduction', 'Must-have checks', 'Main interview', 'Closing'];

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

/** Wait for the draft, then open every block and every topic card ("Open all"), so every field is on screen. */
async function loaded(): Promise<void> {
  await screen.findByDisplayValue(/talking with you today about the Applied AI Engineer role/, {}, { timeout: 4000 });
  for (const name of BLOCKS) {
    const t = screen.getAllByRole('button', { name: new RegExp(`^${name}`) }).find((b) => b.hasAttribute('aria-expanded'));
    if (t && t.getAttribute('aria-expanded') === 'false') await userEvent.click(t);
  }
  await openAllTopics();
}

/** The newest save's script, once a save that satisfies `check` has gone out (debounce or blur). */
async function savedScript(check: (s: ScriptFx) => boolean = () => true): Promise<ScriptFx> {
  let script: ScriptFx | null = null;
  await waitFor(
    () => {
      const hit = [...api.saves()].reverse().find((c) => c.body?.script && check(c.body.script));
      if (!hit) throw new Error('no matching save yet');
      script = hit.body.script as ScriptFx;
    },
    { timeout: 4000 },
  );
  return script!;
}

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  api = installLexyApi();
  serveBot(api);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the four blocks', () => {
  it('are in the fixed order Introduction, Must-have checks, Main interview, Closing', async () => {
    renderEditor();
    await loaded();
    const toggles = screen.getAllByRole('button').filter((b) => b.hasAttribute('aria-expanded'));
    const order = BLOCKS.map((name) => toggles.findIndex((b) => new RegExp(`^${name}`).test(b.getAttribute('aria-label') ?? b.textContent ?? '')));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it.each(BLOCKS)('"%s" collapses and opens again, saying so with aria-expanded', async (name) => {
    renderEditor();
    await loaded();
    const t = screen.getAllByRole('button', { name: new RegExp(`^${name}`) }).find((b) => b.hasAttribute('aria-expanded'))!;
    expect(t).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(t);
    expect(t).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(t);
    expect(t).toHaveAttribute('aria-expanded', 'true');
  });

  it('each block says what it is for', async () => {
    renderEditor();
    await loaded();
    expect(screen.getByText('How Lexy opens the interview. Nothing here is rated.')).toBeInTheDocument();
    expect(screen.getByText(/^Questions every candidate has to pass\./)).toBeInTheDocument();
    expect(screen.getByText('Group your topics into sections. Lexy goes through them in this order.')).toBeInTheDocument();
    expect(screen.getByText('How Lexy ends the interview. The candidate can ask their own questions here.')).toBeInTheDocument();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the introduction', () => {
  it('shows the TA text with its hint, and saves an edit', async () => {
    renderEditor();
    await loaded();
    const intro = field(INTRO_FIELD);
    expect(intro.value).toMatch(/^I'll be talking with you today about the Applied AI Engineer role/);
    expect(
      screen.getByText(
        'Lexy always starts with her own hello, which says she is an AI interviewer and, on Google Meet, that the call is recorded. This text comes right after it. Write it as you would say it.',
      ),
    ).toBeInTheDocument();
    await userEvent.clear(intro);
    await userEvent.type(intro, 'Thanks for joining. We will talk about your work on AI systems today.');
    const script = await savedScript((s) => s.intro.intro_text.startsWith('Thanks for joining'));
    expect(script.intro.intro_text).toBe('Thanks for joining. We will talk about your work on AI systems today.');
  });

  it('small talk is on by default here and switching it off is saved', async () => {
    renderEditor();
    await loaded();
    const smallTalk = toggle(/^Small talk before the questions/);
    expect(isOn(smallTalk)).toBe(true);
    expect(screen.getByText("A short 'How are you today?' before the interview starts.")).toBeInTheDocument();
    await userEvent.click(smallTalk);
    expect(isOn(smallTalk)).toBe(false);
    const script = await savedScript((s) => s.intro.small_talk === false);
    expect(script.intro.small_talk).toBe(false);
  });

  it('says so when small talk is switched off for all Lexy interviews (m9)', async () => {
    serveBot(api, { smallTalkOn: false });
    renderEditor();
    await loaded();
    expect(
      await screen.findByText('Small talk is switched off for all Lexy interviews right now, so it will not run.'),
    ).toBeInTheDocument();
  });

  it('does not show that note while small talk runs for all interviews', async () => {
    renderEditor();
    await loaded();
    expect(screen.queryByText(/Small talk is switched off for all Lexy interviews/)).toBeNull();
  });

  it('adds open-ended warm-up questions, at most 3, never rated', async () => {
    renderEditor();
    await loaded();
    const panel = blockPanel(/^Introduction/);
    const add = () => within(panel).getAllByRole('button').find((b) => /warm-up/i.test(b.textContent ?? b.getAttribute('aria-label') ?? '') && /^Add/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()));
    for (let i = 0; i < 3; i += 1) {
      const button = add();
      expect(button, `add warm-up ${i + 1}`).toBeTruthy();
      await userEvent.click(button!);
    }
    const after = add();
    expect(!after || (after as HTMLButtonElement).disabled || after.getAttribute('aria-disabled') === 'true').toBe(true);
    const script = await savedScript((s) => s.intro.topics.length === 3);
    expect(script.intro.topics.every((t) => t.kind === 'open_ended')).toBe(true);
    expect(script.intro.topics.every((t) => TOPIC_ID_RE.test(t.id))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('must-have checks', () => {
  async function addCheck(kind: 'Yes/no criteria' | 'Open-ended') {
    const panel = blockPanel(/^Must-have checks/);
    const add = within(panel)
      .getAllByRole('button')
      .find((b) => /^Add/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()));
    if (!add) throw new Error('no add button in Must-have checks');
    await chooseFromMenu(add, kind);
    return panel;
  }

  it('starts empty and offers only "Yes/no criteria" and "Open-ended"', async () => {
    renderEditor();
    await loaded();
    const panel = blockPanel(/^Must-have checks/);
    expect(fields(/^Topic name/, panel)).toHaveLength(0);
    const add = within(panel)
      .getAllByRole('button')
      .find((b) => /^Add/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()))!;
    await userEvent.click(add);
    expect(queryControl(/^Yes\/no criteria/)).not.toBeNull();
    expect(queryControl(/^Open-ended/)).not.toBeNull();
    expect(
      ['menuitem', 'option', 'menuitemradio'].flatMap((r) => screen.queryAllByRole(r as any, { name: /^Competency/ })),
    ).toHaveLength(0);
  });

  it('a check shows its fields, and the note that an empty pass rule can never fail, always', async () => {
    renderEditor();
    await loaded();
    const panel = await addCheck('Yes/no criteria');
    expect(fields(/^Topic name/, panel)).toHaveLength(1);
    expect(fields(QUESTION, panel).length).toBeGreaterThanOrEqual(1);
    const passWhen = field(/^Counts as a pass when/, panel);
    expect(toggle(PERSONALISE, panel)).toBeInTheDocument();
    const note = 'If you leave this empty, this check can never fail. Lexy only makes sure she gets an answer.';
    expect(within(panel).getByText(note)).toBeVisible();
    await userEvent.type(passWhen, 'Can join within 30 days.');
    // Still there once the rule is written: the note is always visible (ruling Q8).
    expect(within(panel).getByText(note)).toBeVisible();
  });

  it('the note is tied to the "Counts as a pass when" field for a screen reader', async () => {
    renderEditor();
    await loaded();
    const panel = await addCheck('Yes/no criteria');
    expect(field(/^Counts as a pass when/, panel)).toHaveAccessibleDescription(/this check can never fail/);
  });

  it('offers only Light and Probing follow-ups', async () => {
    renderEditor();
    await loaded();
    const panel = await addCheck('Open-ended');
    const names = await choicesOf(DEPTH, panel);
    expect(names.some((n) => n.startsWith('Light'))).toBe(true);
    expect(names.some((n) => n.startsWith('Probing'))).toBe(true);
    expect(names.some((n) => n.startsWith('Deep'))).toBe(false);
  });

  it('saves a check as a must-have topic with its kind, question, pass rule and an editor id', async () => {
    renderEditor();
    await loaded();
    const panel = await addCheck('Yes/no criteria');
    await userEvent.type(field(/^Topic name/, panel), 'Notice period');
    await userEvent.type(fields(QUESTION, panel)[0], 'How soon could you join us?');
    await userEvent.type(field(/^Counts as a pass when/, panel), 'Can join within 30 days.');
    const script = await savedScript((s) => s.qualifications.topics[0]?.pass_rule === 'Can join within 30 days.');
    const check = script.qualifications.topics[0];
    expect(check.kind).toBe('criteria');
    expect(check.title).toBe('Notice period');
    expect(check.question.text).toBe('How soon could you join us?');
    expect(['minimal', 'probing']).toContain(check.depth);
    expect(check.id).toMatch(TOPIC_ID_RE);
  }, 20000);

  it('allows at most 5 checks', async () => {
    renderEditor();
    await loaded();
    for (let i = 0; i < 5; i += 1) await addCheck('Open-ended');
    const panel = blockPanel(/^Must-have checks/);
    expect(fields(/^Topic name/, panel)).toHaveLength(5);
    const add = within(panel)
      .queryAllByRole('button')
      .find((b) => /^Add/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()));
    expect(!add || (add as HTMLButtonElement).disabled || add.getAttribute('aria-disabled') === 'true').toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('sections: add, edit, remove, reorder', () => {
  it('"Add section" adds a section, focuses its name, and saves it with a stable editor id', async () => {
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Add section/));
    const names = fields(/^Section name/);
    expect(names).toHaveLength(3);
    const fresh = names[2];
    await waitFor(() => expect(fresh).toHaveFocus());
    await userEvent.clear(fresh);
    await userEvent.type(fresh, 'System design');
    const first = await savedScript((s) => s.core.sections.some((x) => x.title === 'System design'));
    const added = first.core.sections.find((x) => x.title === 'System design')!;
    expect(added.id).toMatch(SECTION_ID_RE);
    expect(first.core.sections.map((x) => x.id).slice(0, 2)).toEqual(['s_python0001', 's_deliver001']);
    // Edit it again: the id does not change.
    await userEvent.type(fresh, ' basics');
    const second = await savedScript((s) => s.core.sections.some((x) => x.title === 'System design basics'));
    expect(second.core.sections.find((x) => x.title === 'System design basics')!.id).toBe(added.id);
  });

  it('a section has its name and the goal field with its hint', async () => {
    renderEditor();
    await loaded();
    const card = sectionCard('Python');
    const goal = field(/^What you want to learn in this section/, card);
    expect(
      within(card).getByText('Lexy uses this to write questions, to choose follow-ups, and when rating the topics in this section.'),
    ).toBeInTheDocument();
    await userEvent.type(goal, 'How well they build and test Python services.');
    const script = await savedScript((s) => s.core.sections[0].goal === 'How well they build and test Python services.');
    expect(script.core.sections[0].id).toBe('s_python0001');
  });

  it('"Move down" with the pointer reorders, announces it politely, and saves the order', async () => {
    renderEditor();
    await loaded();
    await userEvent.click(within(sectionCard('Python')).getByRole('button', { name: /^Move down: section/ }));
    expect(sectionOrder()).toEqual(['Delivery', 'Python']);
    await waitFor(() => expect(liveText()).toMatch(/Python/));
    const politeRegions = document.querySelectorAll('[aria-live="polite"], [role="status"]');
    expect(Array.from(politeRegions).some((n) => /Python/.test(n.textContent ?? ''))).toBe(true);
    const script = await savedScript((s) => s.core.sections[0].id === 's_deliver001');
    expect(script.core.sections.map((x) => x.id)).toEqual(['s_deliver001', 's_python0001']);
  });

  it('"Move up" from the keyboard reorders and keeps focus on the moved section', async () => {
    renderEditor();
    await loaded();
    const up = within(sectionCard('Delivery')).getByRole('button', { name: /^Move up: section/ });
    up.focus();
    await userEvent.keyboard('{Enter}');
    expect(sectionOrder()).toEqual(['Delivery', 'Python']);
    await waitFor(() => expect(sectionCard('Delivery').contains(document.activeElement)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
    await waitFor(() => expect(liveText()).toMatch(/Delivery/));
    // Space works as well, moving it back.
    const down = within(sectionCard('Delivery')).getByRole('button', { name: /^Move down: section/ });
    down.focus();
    await userEvent.keyboard(' ');
    expect(sectionOrder()).toEqual(['Python', 'Delivery']);
  });

  it('the first section cannot move up and the last cannot move down', async () => {
    renderEditor();
    await loaded();
    const up = within(sectionCard('Python')).queryByRole('button', { name: /^Move up: section/ });
    const down = within(sectionCard('Delivery')).queryByRole('button', { name: /^Move down: section/ });
    for (const b of [up, down]) {
      expect(!b || (b as HTMLButtonElement).disabled || b.getAttribute('aria-disabled') === 'true').toBe(true);
    }
  });

  it('"Delete section" removes it, saves without it, and leaves focus on the page, not lost', async () => {
    renderEditor();
    await loaded();
    await userEvent.click(within(sectionCard('Python')).getByRole('button', { name: /^Delete section/ }));
    // A confirmation is allowed (the section has topics); confirm it if there is one.
    const dialog = screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog');
    if (dialog) {
      await userEvent.click(
        within(dialog).getAllByRole('button').find((b) => /^(Delete|Remove|Yes)/.test(b.textContent ?? ''))!,
      );
    }
    await waitFor(() => expect(sectionOrder()).toEqual(['Delivery']));
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement?.isConnected).toBe(true);
    const script = await savedScript((s) => s.core.sections.length === 1);
    expect(script.core.sections[0].id).toBe('s_deliver001');
  });

  it('allows at most 8 sections', async () => {
    const sections = Array.from({ length: 8 }, (_, i) =>
      section(`s_full00000${i}`, `Part ${i + 1}`, [topic(`t_full00000${i}`, { title: `Topic ${i + 1}` })]),
    );
    serveBot(api, { script: baseScript({ core: { sections } }) });
    renderEditor();
    await loaded();
    const add = queryControl(/^Add section/);
    expect(!add || (add as HTMLButtonElement).disabled || add.getAttribute('aria-disabled') === 'true').toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('topics: add, edit, remove, reorder', () => {
  function addTopicButton(card: HTMLElement): HTMLElement {
    const hit = within(card)
      .getAllByRole('button')
      .find((b) => /^Add topic/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()));
    if (!hit) throw new Error('no Add topic in the section');
    return hit;
  }

  it('"Add topic" offers the three kinds with what each one is', async () => {
    renderEditor();
    await loaded();
    await userEvent.click(addTopicButton(sectionCard('Python')));
    expect(await screen.findByText('Rate how strong the candidate is in one skill or area.')).toBeInTheDocument();
    expect(
      screen.getByText('A condition the candidate must meet. What happens when it is not met is set on the Scorecard tab.'),
    ).toBeInTheDocument();
    expect(screen.getByText('A free answer. Rated only if you say what you are looking for.')).toBeInTheDocument();
  });

  it('adding a Competency puts focus in its name and saves it in that section with an editor id', async () => {
    renderEditor();
    await loaded();
    await chooseFromMenu(addTopicButton(sectionCard('Python')), 'Competency');
    const names = fields(/^Topic name/, sectionCard('Python'));
    expect(names).toHaveLength(2);
    await waitFor(() => expect(names[1]).toHaveFocus());
    await userEvent.type(names[1], 'Testing habits');
    const script = await savedScript((s) => s.core.sections[0].topics.some((t) => t.title === 'Testing habits'));
    const added = script.core.sections[0].topics.find((t) => t.title === 'Testing habits')!;
    expect(added.kind).toBe('competency');
    expect(added.id).toMatch(TOPIC_ID_RE);
    expect(new Set(savedTopics(script).map((t) => t.id)).size).toBe(savedTopics(script).length);
  });

  it('a Competency card: name, required "What you are looking for", question with both switches, depth, rating levels', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Python depth');
    expect(field(LOOKING_FOR, card)).toBeRequired();
    expect(fields(QUESTION, card).length).toBeGreaterThanOrEqual(1);
    expect(toggle(GENERATED, card)).toBeInTheDocument();
    expect(toggle(PERSONALISE, card)).toBeInTheDocument();
    const depths = await choicesOf(DEPTH, card);
    expect(depths.map((d) => d.split(/\s/)[0])).toEqual(expect.arrayContaining(['Light', 'Probing', 'Deep']));
    const levels = within(card).getByRole('radiogroup', { name: RATED_HOW });
    expect(within(levels).getAllByRole('radio').map((r) => (r.getAttribute('aria-label') ?? r.textContent ?? '').trim())).toEqual([
      'Strong no',
      'No',
      'Mixed',
      'Yes',
      'Strong yes',
    ]);
    expect(within(card).queryByRole('textbox', { name: /^Counts as a pass when/ })).toBeNull();
  });

  it('a Yes/no criteria card requires "What you are looking for" and has no pass rule in the main interview', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Can work from Bengaluru');
    expect(field(LOOKING_FOR, card)).toBeRequired();
    expect(within(card).queryByRole('textbox', { name: /^Counts as a pass when/ })).toBeNull();
  });

  it('an Open-ended card has "What you are looking for", but not required', async () => {
    renderEditor();
    await loaded();
    await chooseFromMenu(addTopicButton(sectionCard('Delivery')), 'Open-ended');
    const names = fields(/^Topic name/, sectionCard('Delivery'));
    await userEvent.type(names[names.length - 1], 'Anything else');
    const card = topicCard('Anything else');
    expect(field(LOOKING_FOR, card)).not.toBeRequired();
    const script = await savedScript((s) => s.core.sections[1].topics.some((t) => t.title === 'Anything else'));
    expect(script.core.sections[1].topics.find((t) => t.title === 'Anything else')!.kind).toBe('open_ended');
  });

  it('shows each topic\'s time ("About 4 min" for a Probing competency, design 2.4)', async () => {
    renderEditor();
    await loaded();
    expect(within(topicCard('Python depth')).getByText(/About 4 min/)).toBeInTheDocument();
    expect(within(topicCard('Shipping work')).getByText(/About 2 min/)).toBeInTheDocument();
    expect(within(topicCard('Can work from Bengaluru')).getByText(/About 1 min/)).toBeInTheDocument();
  });

  it('"Move up" with the pointer reorders topics in a section, announces it, and saves the order', async () => {
    renderEditor();
    await loaded();
    await userEvent.click(within(topicCard('Can work from Bengaluru')).getByRole('button', { name: /^Move up/ }));
    expect(topicOrder(sectionCard('Delivery'))).toEqual(['Can work from Bengaluru', 'Shipping work']);
    await waitFor(() => expect(liveText()).toMatch(/Can work from Bengaluru/));
    const script = await savedScript((s) => s.core.sections[1].topics[0].id === 't_deliver002');
    expect(script.core.sections[1].topics.map((t) => t.id)).toEqual(['t_deliver002', 't_deliver001']);
  });

  it('"Move down" from the keyboard reorders topics and keeps focus in the moved topic', async () => {
    renderEditor();
    await loaded();
    const down = within(topicCard('Shipping work')).getByRole('button', { name: /^Move down/ });
    down.focus();
    await userEvent.keyboard('{Enter}');
    expect(topicOrder(sectionCard('Delivery'))).toEqual(['Can work from Bengaluru', 'Shipping work']);
    await waitFor(() => expect(topicCard('Shipping work').contains(document.activeElement)).toBe(true));
    await waitFor(() => expect(liveText()).toMatch(/Shipping work/));
  });

  it('deleting a topic removes it, saves without it, and moves focus somewhere sensible', async () => {
    renderEditor();
    await loaded();
    const remove = within(topicCard('Shipping work'))
      .getAllByRole('button')
      .find((b) => /^(Delete|Remove) topic/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()))!;
    await userEvent.click(remove);
    const dialog = screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog');
    if (dialog) {
      await userEvent.click(within(dialog).getAllByRole('button').find((b) => /^(Delete|Remove|Yes)/.test(b.textContent ?? ''))!);
    }
    await waitFor(() => expect(topicOrder(sectionCard('Delivery'))).toEqual(['Can work from Bengaluru']));
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement?.isConnected).toBe(true);
    const script = await savedScript((s) => s.core.sections[1].topics.length === 1);
    expect(script.core.sections[1].topics[0].id).toBe('t_deliver002');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('questions: typed and generated', () => {
  it('a typed question is saved as typed, with no source sha', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Shipping work');
    expect(isOn(toggle(GENERATED, card))).toBe(false);
    const question = fields(QUESTION, card)[0];
    await userEvent.clear(question);
    await userEvent.type(question, 'What did you ship last quarter?');
    const script = await savedScript((s) => s.core.sections[1].topics[0].question.text === 'What did you ship last quarter?');
    expect(script.core.sections[1].topics[0].question).toEqual({ mode: 'typed', text: 'What did you ship last quarter?', from_sha: null });
  });

  async function generateIn(card: HTMLElement) {
    await userEvent.click(toggle(GENERATED, card));
    // The design does not say whether switching on writes at once or offers a button: accept both.
    await new Promise((r) => setTimeout(r, 20));
    if (!api.callsTo('POST', /\/generate\/question$/).length) {
      const write = within(card)
        .getAllByRole('button')
        .find((b) => /^(Write|Generate)/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()) && !/again/i.test(b.textContent ?? ''));
      if (write) await userEvent.click(write);
    }
    // Replacing a question the TA already has may ask first (it protects their text); accept it.
    const ask = await waitFor(() => screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog') ?? null, { timeout: 300 }).catch(() => null);
    if (ask) {
      const yes = within(ask)
        .getAllByRole('button')
        .find((b) => /^(Write|Replace|Yes)/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()));
      if (yes) await userEvent.click(yes);
    }
    await waitFor(() => expect(api.callsTo('POST', /\/generate\/question$/)).toHaveLength(1));
  }

  it('"Write it from what I\'m looking for" asks the API with the text itself (m5) and saves the generated question', async () => {
    api.on('POST', '/api/r1-bots/:id/generate/question', ok({ text: 'Walk me through a Python service you built?', from_sha: SHA_B }));
    renderEditor();
    await loaded();
    const card = topicCard('Python depth');
    await generateIn(card);
    const call = api.callsTo('POST', /\/generate\/question$/)[0];
    expect(call.path).toBe(`/api/r1-bots/${BOT_ID}/generate/question`);
    expect(JSON.stringify(call.body.topic)).toContain('Has done this work and can explain the choices made.');
    expect(call.body.role_name).toBe('Applied AI Engineer');
    expect(call.body).toHaveProperty('section_goal');
    expect(call.body).toHaveProperty('job_description');
    expect(call.body).not.toHaveProperty('revision');
    expect(await within(card).findByDisplayValue('Walk me through a Python service you built?')).toBeInTheDocument();
    const script = await savedScript((s) => s.core.sections[0].topics[0].question.mode === 'generated');
    expect(script.core.sections[0].topics[0].question).toEqual({
      mode: 'generated',
      text: 'Walk me through a Python service you built?',
      from_sha: SHA_B,
    });
  });

  it('a failed generation says so in the card, keeps what was there, and saving still works', async () => {
    api.on('POST', '/api/r1-bots/:id/generate/question', fail(502, { error: 'generation_failed' }));
    renderEditor();
    await loaded();
    const card = topicCard('Python depth');
    await generateIn(card);
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent(/\S/));
    expect(within(card).getByDisplayValue('Can you tell me about your recent work?')).toBeInTheDocument();
    // An unrelated edit still saves, and the page says it is saved.
    const intro = field(INTRO_FIELD);
    await userEvent.type(intro, ' Thanks.');
    await savedScript((s) => s.intro.intro_text.endsWith('Thanks.'));
    expect(await screen.findByText(/All changes saved/, {}, { timeout: 4000 })).toBeInTheDocument();
    // No save ever claims a generated question that the API never wrote.
    for (const save of api.saves()) {
      const q = (save.body.script as ScriptFx).core.sections[0].topics[0].question;
      expect(q.mode === 'generated' && q.from_sha === null).toBe(false);
    }
  });

  it('"Fit it to each candidate\'s resume" is saved on the topic', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Shipping work');
    const personalise = toggle(PERSONALISE, card);
    expect(isOn(personalise)).toBe(false);
    await userEvent.click(personalise);
    const script = await savedScript((s) => s.core.sections[1].topics[0].personalise === true);
    expect(script.core.sections[1].topics[0].personalise).toBe(true);
  });

  it('follow-up depth: choosing Deep saves deep_dive', async () => {
    renderEditor();
    await loaded();
    await pick(DEPTH, 'Deep', topicCard('Shipping work'));
    const script = await savedScript((s) => s.core.sections[1].topics[0].depth === 'deep_dive');
    expect(script.core.sections[1].topics[0].depth).toBe('deep_dive');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('how answers are rated', () => {
  it('the five levels are a radio group; choosing one shows its description', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Python depth');
    const group = within(card).getByRole('radiogroup', { name: RATED_HOW });
    await userEvent.click(within(group).getByRole('radio', { name: 'Strong yes' }));
    expect(within(card).getByText(LEVELS.strong_yes)).toBeInTheDocument();
    await userEvent.click(within(group).getByRole('radio', { name: 'No' }));
    expect(within(card).getByText(LEVELS.no)).toBeInTheDocument();
  });

  it('the level chips move with the arrow keys, as a radio group does', async () => {
    renderEditor();
    await loaded();
    const group = within(topicCard('Python depth')).getByRole('radiogroup', { name: RATED_HOW });
    const radios = within(group).getAllByRole('radio');
    await userEvent.click(radios[0]);
    expect(radios[0]).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    expect(radios[1]).toHaveFocus();
  });

  it('"Write again" asks for levels with the topic and section goal, and shows the new texts', async () => {
    const fresh = { ...LEVELS, strong_yes: 'Built and ran a Python service at scale, with its trade-offs.', from_sha: SHA_B };
    api.on('POST', '/api/r1-bots/:id/generate/levels', ok({ levels: fresh }));
    renderEditor();
    await loaded();
    const card = topicCard('Python depth');
    await userEvent.click(within(card).getByRole('button', { name: /^Write again/ }));
    await waitFor(() => expect(api.callsTo('POST', /\/generate\/levels$/)).toHaveLength(1));
    const call = api.callsTo('POST', /\/generate\/levels$/)[0];
    expect(JSON.stringify(call.body.topic)).toContain('Has done this work and can explain the choices made.');
    expect(call.body).toHaveProperty('section_goal');
    await userEvent.click(within(within(card).getByRole('radiogroup', { name: RATED_HOW })).getByRole('radio', { name: 'Strong yes' }));
    expect(await within(card).findByText(fresh.strong_yes)).toBeInTheDocument();
  });

  it('says "Out of date" when the requirements changed after the levels were written', async () => {
    serveBot(api, { warnings: [{ path: 'script.core.sections[0].topics[0].levels', code: 'levels_stale' }] });
    renderEditor();
    await loaded();
    expect(within(topicCard('Python depth')).getByText(/Out of date/)).toBeInTheDocument();
    expect(within(topicCard('Shipping work')).queryByText(/Out of date/)).toBeNull();
  });

  it('signal chips always show the word', async () => {
    renderEditor();
    await loaded();
    const group = within(topicCard('Python depth')).getByRole('radiogroup', { name: RATED_HOW });
    for (const radio of within(group).getAllByRole('radio')) {
      const visible = (radio.closest('label')?.textContent ?? radio.textContent ?? '').trim();
      expect(visible.length, 'a chip shows its word, not a colour alone').toBeGreaterThan(0);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('required fields', () => {
  it('an error the save reports is tied to its field, after blur', async () => {
    api.on('PUT', '/api/r1-bots/:id/draft', (call) =>
      ok({
        revision: Number(call.body.revision) + 1,
        valid: false,
        errors: [{ path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' }],
        warnings: [],
        estimate_seconds: 620,
      }),
    );
    renderEditor();
    await loaded();
    const lookingFor = field(LOOKING_FOR, topicCard('Shipping work'));
    await userEvent.clear(lookingFor);
    fireEvent.blur(lookingFor);
    await waitFor(() => expect(lookingFor).toHaveAttribute('aria-invalid', 'true'), { timeout: 4000 });
    expect(lookingFor).toHaveAccessibleDescription(/\S/);
    // Only that field: its neighbours are not marked.
    expect(field(LOOKING_FOR, topicCard('Python depth'))).not.toHaveAttribute('aria-invalid', 'true');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the closing', () => {
  it('shows the closing topics, the answer switch with its hint, and the closing words field', async () => {
    renderEditor();
    await loaded();
    const panel = blockPanel(/^Closing/);
    expect(fields(/^Topic name/, panel).map((f) => f.value)).toEqual(['Your questions']);
    expect(isOn(toggle(/^Answer the candidate.s questions/, panel))).toBe(true);
    expect(within(panel).getByText(/Lexy answers only with sentences from 'Facts Lexy may share'/)).toBeInTheDocument();
    const closing = field(/^What Lexy says at the end/, panel);
    await userEvent.type(closing, 'Thank you for your time today.');
    const script = await savedScript((s) => s.wrapup.closing_note === 'Thank you for your time today.');
    expect(script.wrapup.answer_candidate_questions).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('topic cards open as a compact outline', () => {
  async function loadedFolded(): Promise<void> {
    await screen.findByDisplayValue(/talking with you today about the Applied AI Engineer role/, {}, { timeout: 4000 });
  }
  const foldButton = (name: string) => screen.getByRole('button', { name: new RegExp(`^(Open|Fold): .*${name}$`) });

  it('an opened bot shows every topic folded to one row: name, kind, level, time and the question\'s first line', async () => {
    renderEditor();
    await loadedFolded();
    expect(screen.queryAllByRole('textbox', { name: /^Topic name/ })).toEqual([]);
    const toggle = foldButton('Python depth');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const row = toggle.closest('li') as HTMLElement;
    expect(row.textContent).toContain('Python depth');
    expect(row.textContent).toContain('Competency');
    expect(row.textContent).toContain('Probing follow-ups');
    expect(row.textContent).toContain('About 4 min');
    expect(within(row).getAllByText('Can you tell me about your recent work?').find((el) => el.tagName === 'P')).toBeVisible();
    // Sections stay open, so the outline shows.
    expect(screen.getAllByRole('textbox', { name: /^Section name/ })).toHaveLength(2);
  });

  it('a card opens on its own control, and "Open all" / "Fold all" move every card', async () => {
    renderEditor();
    await loadedFolded();
    await userEvent.click(foldButton('Shipping work'));
    expect(foldButton('Shipping work')).toHaveAttribute('aria-expanded', 'true');
    expect(fields(/^Topic name/).map((f) => f.value)).toEqual(['Shipping work']);
    await userEvent.click(screen.getByRole('button', { name: 'Open all' }));
    expect(fields(/^Topic name/)).toHaveLength(4);
    const foldAll = screen.getByRole('button', { name: 'Fold all' });
    await userEvent.click(foldAll);
    expect(screen.queryAllByRole('textbox', { name: /^Topic name/ })).toEqual([]);
    expect(screen.getByRole('button', { name: 'Open all' })).toHaveFocus();
  });

  it('a newly added topic is open, with focus in its name', async () => {
    renderEditor();
    await loadedFolded();
    const add = within(sectionCard('Python')).getAllByRole('button').find((b) => /^Add topic/.test(b.textContent ?? ''))!;
    await chooseFromMenu(add, 'Competency');
    const names = fields(/^Topic name/);
    expect(names).toHaveLength(1);
    await waitFor(() => expect(names[0]).toHaveFocus());
  });

  it('a card with a problem in the bot as it loads is open', async () => {
    serveBot(api, { errors: [{ path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' }] });
    renderEditor();
    await loadedFolded();
    expect(foldButton('Shipping work')).toHaveAttribute('aria-expanded', 'true');
    expect(foldButton('Python depth')).toHaveAttribute('aria-expanded', 'false');
  });

  it('a "things to fix" line opens its folded card and focuses the field', async () => {
    api.on('POST', '/api/r1-bots/:id/publish', fail(409, {
      error: 'draft_invalid',
      errors: [{ path: 'script.core.sections[0].topics[0].requirements', code: 'requirements_required' }],
      warnings: [],
    }));
    renderEditor();
    await loadedFolded();
    await userEvent.click(foldButton('Python depth'));
    await userEvent.click(foldButton('Python depth'));
    expect(foldButton('Python depth')).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(control(/^Go live/));
    await confirmPublish();
    const link = await screen.findByRole('link', { name: /^Main interview, Python, Python depth:/ });
    await userEvent.click(foldButton('Python depth'));
    expect(foldButton('Python depth')).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(link);
    await waitFor(() => expect(field(LOOKING_FOR, topicCard('Python depth'))).toHaveFocus());
  });
});

describe("a topic's kind in the card", () => {
  it('a main-interview topic offers the three kinds; a change keeps the name, question, requirements and level', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Shipping work');
    expect(await choicesOf(/^Kind/, card)).toEqual(['Competency', 'Yes/no criteria', 'Open-ended']);
    await pick(/^Kind/, 'Open-ended', card);
    const script = await savedScript((sc) => sc.core.sections[1].topics[0].kind === 'open_ended');
    const t = script.core.sections[1].topics[0];
    expect(t).toMatchObject({
      id: 't_deliver001',
      title: 'Shipping work',
      requirements: 'Has done this work and can explain the choices made.',
      depth: 'minimal',
      question: { mode: 'typed', text: 'Can you tell me about your recent work?', from_sha: null },
    });
  });

  it('becoming Yes/no criteria says the rating levels are removed first, then saves levels: null', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Python depth');
    await pick(/^Kind/, 'Yes/no criteria', card);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/rating levels are removed/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change kind' }));
    const script = await savedScript((sc) => sc.core.sections[0].topics[0].kind === 'criteria');
    const t = script.core.sections[0].topics[0];
    expect(t.levels).toBeNull();
    expect(t).toMatchObject({ title: 'Python depth', depth: 'probing' });
  });

  it('cancelling keeps the kind and the levels', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Python depth');
    await pick(/^Kind/, 'Yes/no criteria', card);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getAllByRole('button').find((b) => /^(Cancel|Keep|No)/.test(b.textContent ?? ''))!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const kind = within(topicCard('Python depth')).getByRole('group', { name: /^Kind/ });
    expect(within(kind).getByRole('button', { name: 'Competency' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(topicCard('Python depth')).getByRole('radiogroup', { name: /^How answers are rated/ })).toBeInTheDocument();
    expect(api.saves().some((c) => c.body?.script?.core?.sections?.[0]?.topics?.[0]?.kind === 'criteria')).toBe(false);
  });

  it('a must-have check offers Yes/no criteria and Open-ended only; warm-ups and closing questions have no kind control', async () => {
    serveBot(api, {
      script: baseScript({
        qualifications: { topics: [topic('t_check00001', { kind: 'criteria', title: 'Notice period', requirements: '', depth: 'minimal' })] },
      }),
    });
    renderEditor();
    await loaded();
    expect(await choicesOf(/^Kind/, topicCard('Notice period'))).toEqual(['Yes/no criteria', 'Open-ended']);
    expect(within(topicCard('Your questions')).queryByRole('group', { name: /^Kind/ })).toBeNull();
  });
});

describe('follow-up help, one line', () => {
  it('only the selected level\'s sentence is shown, with no time claim, and it follows the choice', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Shipping work');
    const light = 'Follows up only when an answer is vague or misses something. 0 to 1 follow-ups.';
    const deep = 'Keeps digging, each question building on the last answer. 2 to 4 follow-ups.';
    expect(within(card).getByText(light)).toBeInTheDocument();
    expect(within(card).queryByText(deep)).toBeNull();
    expect(within(card).queryByText(/Always goes one level deeper/)).toBeNull();
    expect(within(card).queryByText(/Takes about/)).toBeNull();
    await pick(DEPTH, 'Deep', card);
    expect(await within(card).findByText(deep)).toBeInTheDocument();
    expect(within(card).queryByText(light)).toBeNull();
    expect(within(topicCard('Python depth')).getByText(
      'Always goes one level deeper, and asks again if something is still missing. 1 to 2 follow-ups.',
    )).toBeInTheDocument();
  });

  it('a Yes/no criteria topic says Lexy asks again only while the answer is not a clear yes or no', async () => {
    renderEditor();
    await loaded();
    const card = topicCard('Can work from Bengaluru');
    expect(within(card).getByText('Light: asks once more if the answer is not a clear yes or no.')).toBeInTheDocument();
    await pick(DEPTH, 'Probing', card);
    expect(await within(card).findByText('Probing: asks up to twice more if the answer is not a clear yes or no.')).toBeInTheDocument();
  });
});

describe('small fixes', () => {
  it('a closing card\'s summary starts with its time, not a stray separator', async () => {
    renderEditor();
    await loaded();
    // The summary line holds only the time: no separator before it.
    const time = within(topicCard('Your questions')).getByText('About 2 min');
    expect((time.parentElement?.textContent ?? '').trim()).toBe('About 2 min');
  });

  it('"Add topic" sits below the section\'s topics', async () => {
    renderEditor();
    await loaded();
    const card = sectionCard('Delivery');
    const add = within(card).getAllByRole('button').find((b) => /^Add topic/.test(b.textContent ?? ''))!;
    const lastTopic = topicCard('Can work from Bengaluru');
    expect(lastTopic.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('an error from an earlier save is not shown under a field typed in since', async () => {
    const later = deferred();
    let first = true;
    api.on('PUT', '/api/r1-bots/:id/draft', (call) => {
      const answer = {
        revision: Number(call.body.revision) + 1,
        valid: false,
        errors: first ? [{ path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' }] : [],
        warnings: [],
        estimate_seconds: 620,
      };
      if (first) {
        first = false;
        return ok(answer);
      }
      return later.promise.then(() => ok(answer));
    });
    renderEditor();
    await loaded();
    const lookingFor = field(LOOKING_FOR, topicCard('Shipping work'));
    await userEvent.clear(lookingFor);
    fireEvent.blur(lookingFor);
    await waitFor(() => expect(lookingFor).toHaveAttribute('aria-invalid', 'true'), { timeout: 4000 });
    await userEvent.type(lookingFor, 'Has shipped work to users and can explain the trade-offs.');
    // The next save has not answered yet: the old error is already gone.
    expect(lookingFor).not.toHaveAttribute('aria-invalid', 'true');
    expect(within(topicCard('Shipping work')).queryByText('Say what you are looking for: 10 to 1,500 characters.')).toBeNull();
    later.resolve(ok({}));
  });
});

describe('accessibility of the Questions tab', () => {
  it('every control has a name and axe finds nothing', async () => {
    const { container } = renderEditor();
    await loaded();
    expect(namelessControls(container)).toEqual([]);
    await expect(container).toHaveNoViolations();
  }, 20000);
});
