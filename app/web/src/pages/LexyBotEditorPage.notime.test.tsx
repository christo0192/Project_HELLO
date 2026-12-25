/**
 * No time pressure (rulings-notime R3, ux-refinements U1 to U4 and part of U6): the structured bot
 * editor's Questions and Settings tabs.
 *
 *   U1    one read-out, "Estimated length: about N minutes", on the Questions tab only; it follows the
 *         draft; no "of 30", no maximum-length field, no pacing sentence.
 *   R3.2  every save sends `max_minutes: 30`, whatever the server sent.
 *   U2    an opened bot shows its topics folded as rows (name, kind, level, "About N min", the first
 *         line of the question); a row opens on a click; a new topic and a topic with a problem are
 *         open; "Open all" / "Fold all"; a "things to fix" link still opens the card and focuses the
 *         field.
 *   U3    only the selected follow-up level's sentence is shown, with the exact words.
 *   U4    (OPTIONAL: the builder may skip U4 when the stored script or the validator does not allow it)
 *         a topic's kind can be changed in its card, keeping what the new kind can hold.
 *   U6    no stray leading "·" on warm-up and closing rows; "Add topic" after a section's topics; the
 *         out-of-date question line after the role details change; no stale server error under a field
 *         whose text changed since that save.
 *
 * Written from the rulings and the refinements, not from the builder's code. Everything is found by
 * role, accessible name and visible text; the network is the fake API of test/lexy-bots-harness.tsx.
 * A topic card is found by its fold control (a button with `aria-expanded` whose name holds the topic
 * name), because a folded card need not show its "Topic name" field.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LexyBotEditorPage } from './LexyBotEditorPage';
import {
  BOT_ID,
  INTERVIEWER_ME,
  SHA_B,
  accessibleName,
  allByRoles,
  baseScript,
  chooseFromMenu,
  control,
  deferred,
  estimateSeconds,
  field,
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
  type LexyApi,
  type ScriptFx,
} from '../test/lexy-bots-harness';

// The editor tests type and wait for real debounced saves; a case may take a few seconds.
vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

const BLOCKS = ['Introduction', 'Must-have checks', 'Main interview', 'Closing'];
const DEPTH = /^Follow-up (depth|level)/;
const LOOKING_FOR = /^What you are looking for/;
const KIND_CONTROL = /^(Kind|Topic kind|Type)/i;

// U3, verbatim.
const HELP_LIGHT = 'Follows up only when an answer is vague or misses something. 0 to 1 follow-ups.';
const HELP_PROBING = 'Always goes one level deeper, and asks again if something is still missing. 1 to 2 follow-ups.';
const HELP_DEEP = 'Keeps digging, each question building on the last answer. 2 to 4 follow-ups.';
const CHECK_LIGHT = /asks once more if the answer is not a clear yes or no\./i;
const CHECK_PROBING = /asks up to twice more if the answer is not a clear yes or no\./i;

let api: LexyApi;

function renderEditor(path = `/roles/lexy/${BOT_ID}`) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/roles/lexy/:botId" element={<LexyBotEditorPage />} />
        <Route path="/roles/lexy" element={<p>Bot list</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Wait for the draft, then open every block (blocks are not topic cards; they stay as today). */
async function loaded(): Promise<void> {
  await screen.findByDisplayValue(/talking with you today about the Applied AI Engineer role/, {}, { timeout: 4000 });
  for (const name of BLOCKS) {
    const t = screen.getAllByRole('button', { name: new RegExp(`^${name}`) }).find((b) => b.hasAttribute('aria-expanded'));
    if (t && t.getAttribute('aria-expanded') === 'false') await userEvent.click(t);
  }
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
const includes = (part: string) => (text: string) => text.includes(part);

/** The fold controls of one topic card: buttons with `aria-expanded` whose name holds the topic name. */
function foldControls(name: string): HTMLElement[] {
  return screen
    .getAllByRole('button')
    .filter((b) => b.hasAttribute('aria-expanded') && accessibleName(b).includes(name) && !/^Add /.test(accessibleName(b)));
}

function foldControl(name: string): HTMLElement {
  const hits = foldControls(name);
  if (!hits.length) throw new Error(`no fold control for the topic ${name}`);
  return hits[0];
}

const expanded = (name: string) => foldControl(name).getAttribute('aria-expanded') === 'true';

/** The card of one topic: the list item around its fold control (else the nearest block with its time). */
function cardOf(name: string): HTMLElement {
  const toggle = foldControl(name);
  const item = toggle.closest('li, [role="listitem"], article');
  if (item) return item as HTMLElement;
  let node: HTMLElement | null = toggle.parentElement;
  while (node && node !== document.body) {
    if (/About \d+ min/.test(node.textContent ?? '')) return node;
    node = node.parentElement;
  }
  throw new Error(`no card for the topic ${name}`);
}

async function openCard(name: string): Promise<HTMLElement> {
  if (!expanded(name)) await userEvent.click(foldControl(name));
  await waitFor(() => expect(expanded(name)).toBe(true));
  return cardOf(name);
}

/** The visible fields of a card, by name (hidden fields of a folded card are not returned). */
const visibleFields = (name: RegExp, container: HTMLElement) => allByRoles(['textbox'], name, container);

function addTopicButton(card: HTMLElement): HTMLElement {
  const hit = within(card)
    .getAllByRole('button')
    .find((b) => /^Add topic/.test(accessibleName(b)));
  if (!hit) throw new Error('no Add topic in the section');
  return hit;
}

/** The newest save's script, once a save that satisfies `check` has gone out. */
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

describe('U1: the estimated length read-out', () => {
  it('says "Estimated length: about 11 minutes", once, with no "of 30"', async () => {
    renderEditor();
    await loaded();
    // 620 seconds (harness baseScript): 11 minutes.
    expect(Math.ceil(estimateSeconds(baseScript()) / 60)).toBe(11);
    await waitFor(() => expect(deepest(document.body, (t) => /Estimated length: about 11 minutes/.test(t))).toHaveLength(1));
    expect(deepest(document.body, (t) => /Estimated length/.test(t))).toHaveLength(1);
    expect(document.body.textContent ?? '').not.toMatch(/of 30 min/);
    expect(document.body.textContent ?? '').not.toMatch(/\d+ min of \d+ min/);
  });

  it('follows the draft: a new topic and a new follow-up level change the number', async () => {
    renderEditor();
    await loaded();
    await chooseFromMenu(addTopicButton(sectionCard('Python')), 'Competency');
    // + a Light Competency (90 s): 710 s, 12 minutes.
    await waitFor(() => expect(deepest(document.body, (t) => /Estimated length: about 12 minutes/.test(t))).toHaveLength(1));
    const card = await openCard('Shipping work');
    await pick(DEPTH, 'Deep', card);
    // Shipping work Light (90 s) to Deep (420 s): 1040 s, 18 minutes.
    await waitFor(() => expect(deepest(document.body, (t) => /Estimated length: about 18 minutes/.test(t))).toHaveLength(1));
    expect(deepest(document.body, (t) => /Estimated length/.test(t))).toHaveLength(1);
  });

  it('over 60 minutes it still reads "Estimated length: about N minutes" and never "of"', async () => {
    const deep = (id: string, title: string) => topic(id, { title, depth: 'deep_dive' });
    const script = baseScript({
      core: {
        sections: [
          section('s_long000001', 'Part one', [1, 2, 3, 4, 5].map((i) => deep(`t_longa0000${i}`, `Area A${i}`))),
          section('s_long000002', 'Part two', [1, 2, 3, 4, 5].map((i) => deep(`t_longb0000${i}`, `Area B${i}`))),
        ],
      },
    });
    const minutes = Math.ceil(estimateSeconds(script) / 60);
    expect(minutes).toBeGreaterThan(60);
    serveBot(api, { script });
    renderEditor();
    await loaded();
    await waitFor(() =>
      expect(deepest(document.body, (t) => new RegExp(`^Estimated length: about ${minutes} minutes`).test(t)).length).toBe(1),
    );
    expect(document.body.textContent ?? '').not.toMatch(/\d+ min of \d+ min|of 30 min/);
  });

  it('the Settings tab has no maximum length field, no pacing sentence and no second read-out', async () => {
    renderEditor();
    await loaded();
    await userEvent.click(await findControl(/^Settings$/));
    await screen.findByRole('textbox', { name: /^Role name Lexy says/ });
    expect(allByRoles(['textbox', 'spinbutton', 'combobox', 'slider'], /Maximum length/i)).toEqual([]);
    expect(document.body.textContent ?? '').not.toMatch(/Lexy paces the interview/);
    expect(document.body.textContent ?? '').not.toMatch(/Estimated length/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('R3.2: max_minutes is always 30 on save', () => {
  it('a bot the server holds at 20 minutes is saved with max_minutes 30', async () => {
    serveBot(api, { maxMinutes: 20 });
    renderEditor();
    await loaded();
    const intro = field(/^What Lexy says to introduce the role and the interview/);
    await userEvent.type(intro, ' Thanks.');
    fireEvent.blur(intro);
    await savedScript((s) => s.intro.intro_text.endsWith('Thanks.'));
    expect(api.saves().length).toBeGreaterThan(0);
    for (const save of api.saves()) expect(save.body?.settings?.max_minutes).toBe(30);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('U2: topic cards open as a compact outline', () => {
  const MULTI = 'Tell me about a Python service you built.\nWhat part did you own yourself?';

  it('every topic is folded to one row: name, kind, level, "About N min", the question\'s first line; sections stay open', async () => {
    const script = baseScript();
    script.core.sections[0].topics[0].question = { mode: 'typed', text: MULTI, from_sha: null };
    serveBot(api, { script });
    renderEditor();
    await loaded();
    for (const name of ['Python depth', 'Shipping work', 'Can work from Bengaluru', 'Your questions']) {
      expect(expanded(name), `${name} is folded`).toBe(false);
      expect(visibleFields(/^Question/, cardOf(name)), `${name} shows no question field`).toEqual([]);
    }
    const python = cardOf('Python depth');
    expect(python.textContent).toMatch(/Competency/);
    expect(python.textContent).toMatch(/Probing/);
    expect(python.textContent).toMatch(/About 4 min/);
    // The first line of the question, as text (not inside a field). Whether the second line is cut in
    // the DOM or only by CSS is the builder's choice, so it is not asserted.
    expect(deepest(python, includes('Tell me about a Python service you built.')).length).toBeGreaterThan(0);
    const shipping = cardOf('Shipping work');
    expect(shipping.textContent).toMatch(/Competency/);
    expect(shipping.textContent).toMatch(/Light/);
    expect(shipping.textContent).toMatch(/About 2 min/);
    expect(deepest(shipping, includes('Can you tell me about your recent work?')).length).toBeGreaterThan(0);
    const check = cardOf('Can work from Bengaluru');
    expect(check.textContent).toMatch(/Yes\/no criteria/);
    expect(check.textContent).toMatch(/Light/);
    expect(check.textContent).toMatch(/About 1 min/);
    expect(cardOf('Your questions').textContent).toMatch(/About 2 min/);
    // Sections stay open, so the outline is visible.
    for (const name of ['Python', 'Delivery']) {
      const t = screen.getAllByRole('button').find((b) => b.hasAttribute('aria-expanded') && /section/i.test(accessibleName(b)) && accessibleName(b).includes(name));
      if (t) expect(t).toHaveAttribute('aria-expanded', 'true');
    }
    expect(screen.getAllByRole('textbox', { name: /^Section name/ }).map((f) => (f as HTMLInputElement).value)).toEqual(['Python', 'Delivery']);
  });

  it('clicking a folded row opens it, and its fields appear', async () => {
    renderEditor();
    await loaded();
    expect(expanded('Shipping work')).toBe(false);
    await userEvent.click(foldControl('Shipping work'));
    await waitFor(() => expect(expanded('Shipping work')).toBe(true));
    const card = cardOf('Shipping work');
    expect(visibleFields(/^Question/, card).length).toBeGreaterThan(0);
    expect(visibleFields(LOOKING_FOR, card).length).toBeGreaterThan(0);
    // The others stay folded: the fold state is per card.
    expect(expanded('Python depth')).toBe(false);
  });

  it('a topic just added is open, with focus in its name; the others stay folded', async () => {
    renderEditor();
    await loaded();
    await chooseFromMenu(addTopicButton(sectionCard('Python')), 'Competency');
    await waitFor(() => {
      const focused = document.activeElement as HTMLElement | null;
      expect(focused?.getAttribute('role') === 'textbox' || focused instanceof HTMLInputElement).toBe(true);
      expect(accessibleName(focused!)).toMatch(/^Topic name/);
    });
    const fresh = screen
      .getAllByRole('button')
      .filter((b) => b.hasAttribute('aria-expanded') && /New topic/.test(accessibleName(b)));
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh[0]).toHaveAttribute('aria-expanded', 'true');
    expect(expanded('Python depth')).toBe(false);
    expect(expanded('Shipping work')).toBe(false);
  });

  it('a topic with a problem to fix is open when the bot opens; the others are folded', async () => {
    serveBot(api, { errors: [{ path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' }] });
    renderEditor();
    await loaded();
    expect(expanded('Shipping work')).toBe(true);
    expect(expanded('Python depth')).toBe(false);
    expect(expanded('Can work from Bengaluru')).toBe(false);
  });

  it('"Open all" opens every topic and "Fold all" folds them all again', async () => {
    renderEditor();
    await loaded();
    const names = ['Python depth', 'Shipping work', 'Can work from Bengaluru', 'Your questions'];
    await userEvent.click(control(/^Open all$/));
    await waitFor(() => expect(names.map(expanded)).toEqual(names.map(() => true)));
    await userEvent.click(await findControl(/^Fold all$/));
    await waitFor(() => expect(names.map(expanded)).toEqual(names.map(() => false)));
  });

  it('[unchanged rule] a "things to fix" link opens a card the recruiter folded and focuses the field', async () => {
    serveBot(api, { errors: [{ path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' }] });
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
    if (expanded('Shipping work')) await userEvent.click(foldControl('Shipping work'));
    await waitFor(() => expect(expanded('Shipping work')).toBe(false));
    await userEvent.click(control(/^Go live$/));
    const link = await waitFor(() => {
      const hit = screen.getAllByRole('link').find((a) => /Shipping work/.test(a.textContent ?? ''));
      if (!hit) throw new Error('no fix link for Shipping work');
      return hit;
    });
    expect(api.callsTo('POST', `/api/r1-bots/${BOT_ID}/publish`)).toHaveLength(0);
    await userEvent.click(link);
    await waitFor(() => expect(expanded('Shipping work')).toBe(true));
    await waitFor(() => {
      const focused = document.activeElement as HTMLElement;
      expect(cardOf('Shipping work').contains(focused)).toBe(true);
      expect(accessibleName(focused)).toMatch(LOOKING_FOR);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('U3: one follow-up sentence, for the selected level', () => {
  it('a Probing topic shows only the Probing sentence, with no time claim', async () => {
    renderEditor();
    await loaded();
    const card = await openCard('Python depth');
    expect(deepest(card, includes(HELP_PROBING))).toHaveLength(1);
    expect(deepest(card, includes(HELP_LIGHT))).toEqual([]);
    expect(deepest(card, includes(HELP_DEEP))).toEqual([]);
    expect(card.textContent).not.toMatch(/Takes about \d+ min/);
  });

  it('the sentence changes with the level', async () => {
    renderEditor();
    await loaded();
    const card = await openCard('Shipping work');
    expect(deepest(card, includes(HELP_LIGHT))).toHaveLength(1);
    expect(deepest(card, includes(HELP_PROBING))).toEqual([]);
    await pick(DEPTH, 'Deep', card);
    await waitFor(() => expect(deepest(cardOf('Shipping work'), includes(HELP_DEEP))).toHaveLength(1));
    expect(deepest(cardOf('Shipping work'), includes(HELP_LIGHT))).toEqual([]);
    expect(deepest(cardOf('Shipping work'), includes(HELP_PROBING))).toEqual([]);
  });

  it('a must-have Yes/no check says how often Lexy asks again, for the selected level only', async () => {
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
    serveBot(api, { script });
    renderEditor();
    await loaded();
    const card = await openCard('Notice period');
    expect(deepest(card, (t) => CHECK_LIGHT.test(t))).toHaveLength(1);
    expect(deepest(card, (t) => CHECK_PROBING.test(t))).toEqual([]);
    await pick(DEPTH, 'Probing', card);
    await waitFor(() => expect(deepest(cardOf('Notice period'), (t) => CHECK_PROBING.test(t))).toHaveLength(1));
    expect(deepest(cardOf('Notice period'), (t) => CHECK_LIGHT.test(t))).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('U4, optional: the kind can be changed in the card', () => {
  it('U4, optional: Competency to Open-ended keeps name, question, what you are looking for and level', async () => {
    renderEditor();
    await loaded();
    const card = await openCard('Shipping work');
    await pick(KIND_CONTROL, 'Open-ended', card);
    const ask = screen.queryByRole('alertdialog') ?? screen.queryByRole('dialog');
    if (ask) {
      const yes = within(ask).getAllByRole('button').find((b) => /^(Change|Yes|Continue|Switch|OK|Make)/i.test(accessibleName(b)));
      if (yes) await userEvent.click(yes);
    }
    const script = await savedScript((s) => s.core.sections[1].topics[0].kind === 'open_ended');
    const t = script.core.sections[1].topics[0];
    expect(t.id).toBe('t_deliver001');
    expect(t.title).toBe('Shipping work');
    expect(t.question.text).toBe('Can you tell me about your recent work?');
    expect(t.requirements).toBe('Has done this work and can explain the choices made.');
    expect(t.depth).toBe('minimal');
  });

  it('U4, optional: Competency with rating levels to Yes/no criteria says the levels go, then drops only them', async () => {
    renderEditor();
    await loaded();
    const card = await openCard('Python depth');
    await pick(KIND_CONTROL, 'Yes/no criteria', card);
    const said = (text: string) => /level/i.test(text) && /(drop|remov|delet|lost|not kept|clear|go away|will go)/i.test(text);
    const ask = screen.queryByRole('alertdialog') ?? screen.queryByRole('dialog');
    if (ask) {
      expect(said(norm(ask.textContent))).toBe(true);
      const yes = within(ask).getAllByRole('button').find((b) => /^(Change|Yes|Continue|Switch|Drop|OK|Make)/i.test(accessibleName(b)));
      if (!yes) throw new Error('no button to go on with the change');
      await userEvent.click(yes);
    } else {
      expect(deepest(document.body, said).length).toBeGreaterThan(0);
    }
    const script = await savedScript((s) => s.core.sections[0].topics[0].kind === 'criteria');
    const t = script.core.sections[0].topics[0];
    expect(t.id).toBe('t_python0001');
    expect(t.title).toBe('Python depth');
    expect(t.question.text).toBe('Can you tell me about your recent work?');
    expect(t.requirements).toBe('Has done this work and can explain the choices made.');
    expect(t.depth).toBe('probing');
    expect(t.levels).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('U6: small fixes on the Questions tab', () => {
  it('warm-up and closing rows have no stray leading "·" before "About 2 min"', async () => {
    const script = baseScript({
      intro: {
        intro_text: baseScript().intro.intro_text,
        small_talk: true,
        topics: [
          topic('t_warmup0001', {
            kind: 'open_ended',
            title: 'Your week',
            requirements: '',
            question: { mode: 'typed', text: 'How has your week been?', from_sha: null },
          }),
        ],
      },
    });
    serveBot(api, { script });
    renderEditor();
    await loaded();
    for (const name of ['Your week', 'Your questions']) {
      const times = deepest(cardOf(name), (t) => /About 2 min/.test(t));
      expect(times.length, `${name} shows its time`).toBeGreaterThan(0);
      for (const time of times) {
        const line = norm(time.parentElement?.textContent);
        expect(line.startsWith('·'), `${name}: "${line}"`).toBe(false);
        expect(line).not.toMatch(/·\s*·/);
      }
    }
  });

  it('"Add topic" comes after the section\'s topics', async () => {
    renderEditor();
    await loaded();
    const card = sectionCard('Python');
    const add = addTopicButton(card);
    const lastTopic = foldControl('Python depth');
    expect(lastTopic.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const delivery = sectionCard('Delivery');
    const addDelivery = addTopicButton(delivery);
    expect(foldControl('Can work from Bengaluru').compareDocumentPosition(addDelivery) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a question written by Hiku says it is out of date after the role name changes', async () => {
    const script = baseScript();
    script.core.sections[0].topics[0].question = { mode: 'generated', text: 'Walk me through a Python service you built?', from_sha: SHA_B };
    serveBot(api, { script });
    // The API marks it stale once the role details it was written from have changed.
    api.on('PUT', '/api/r1-bots/:id/draft', (call) =>
      ok({
        revision: Number(call.body.revision) + 1,
        valid: true,
        errors: [],
        warnings:
          call.body?.settings?.role_name && call.body.settings.role_name !== 'Applied AI Engineer'
            ? [{ path: 'script.core.sections[0].topics[0].question', code: 'question_stale' }]
            : [],
        estimate_seconds: 620,
      }),
    );
    renderEditor();
    await loaded();
    await userEvent.click(await findControl(/^Settings$/));
    const role = await screen.findByRole('textbox', { name: /^Role name Lexy says/ });
    await userEvent.clear(role);
    await userEvent.type(role, 'Data Engineer');
    fireEvent.blur(role);
    await waitFor(() => expect(api.saves().some((c) => c.body?.settings?.role_name === 'Data Engineer')).toBe(true), { timeout: 4000 });
    await userEvent.click(await findControl(/^Questions$/));
    await loaded();
    await waitFor(
      () => expect(deepest(cardOf('Python depth'), includes('Written before the role details changed. Write again?')).length).toBeGreaterThan(0),
      { timeout: 4000 },
    );
    // Only on the card whose question Hiku wrote.
    expect(deepest(cardOf('Shipping work'), includes('Written before the role details changed.'))).toEqual([]);
  });

  it('no stale server error shows under a field whose text changed since that save', async () => {
    let first = true;
    const hold = deferred();
    api.on('PUT', '/api/r1-bots/:id/draft', (call) => {
      if (!first) return hold.promise;
      first = false;
      return ok({
        revision: Number(call.body.revision) + 1,
        valid: false,
        errors: [{ path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' }],
        warnings: [],
        estimate_seconds: 620,
      });
    });
    renderEditor();
    await loaded();
    const card = await openCard('Shipping work');
    const lookingFor = visibleFields(LOOKING_FOR, card)[0];
    await userEvent.clear(lookingFor);
    fireEvent.blur(lookingFor);
    await waitFor(() => expect(lookingFor).toHaveAttribute('aria-invalid', 'true'), { timeout: 4000 });
    const errorText = norm(lookingFor.getAttribute('aria-describedby')
      ?.split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' '));
    expect(errorText).toMatch(/\S/);
    // The next save has not come back yet: the error belongs to text that is no longer there.
    await userEvent.type(lookingFor, 'Has shipped work to production and can say what went wrong.');
    expect(lookingFor).not.toHaveAttribute('aria-invalid', 'true');
    expect(deepest(cardOf('Shipping work'), includes('Say what you are looking for'))).toEqual([]);
  });
});
