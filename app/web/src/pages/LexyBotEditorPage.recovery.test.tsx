/**
 * S8: the editor recovers instead of hanging, and a problem that no longer exists never blocks
 * publishing (the reviewer's regression cases on the builder, design v3 section 7.4: loading, empty
 * and error states with retry; errors shown inline and in the summary, publish blocked only by real
 * problems).
 *
 *   NO ENDLESS SPINNER  The editor holds a cached bot (the app's data cache, as in the app); the next
 *                       read fails (500, a network failure, 404 `not_enabled`) on reopening the
 *                       editor, on Reload from the conflict banner, and after Discard. The page shows
 *                       an error with Retry (for `not_enabled`, that the bots are not available),
 *                       never "Loading the bot…" for ever; a Retry that succeeds shows the editor with
 *                       the fresh draft.
 *   NO STALE PROBLEM    A non-number typed into a topic's weight, an out-of-range maximum length or a
 *                       blank bot name is a problem; once the thing it is about is gone (equal
 *                       weights, the topic not rated, the topic deleted, a version copied into the
 *                       draft, the draft discarded), the problem is gone and publishing is not refused
 *                       for it.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// ── Assumed module (design 7.1): the editor page, a named export ──
import { LexyBotEditorPage } from './LexyBotEditorPage';
// ── Test harness and the app's data cache ──
import { createAppQueryClient } from '../lib/query/client';
import {
  BOT_ID,
  INTERVIEWER_ME,
  baseScript,
  botBody,
  defaultScorecardFor,
  fail,
  field,
  findControl,
  installLexyApi,
  lexyAuth,
  networkDown,
  ok,
  queryControl,
  section,
  serveBot,
  topic,
  topicCard,
  withFlag,
  YOUR_QUESTIONS,
  type BotOptions,
  type LexyApi,
  type Reply,
} from '../test/lexy-bots-harness';

// The editor tests type and wait for real debounced saves; on a loaded machine one case can pass
// 5 s, so each case here may take up to 20 s (a timeout is never what a case proves).
vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

const LOADING = 'Loading the bot…';
const INTRO = /talking with you today about the Applied AI Engineer role/;
const FRESH_INTRO = 'Hello again. Today we will talk about the Applied AI Engineer role and your work.';
const FRESH = baseScript({ intro: { intro_text: FRESH_INTRO, small_talk: true, topics: [] } });

let api: LexyApi;
let client: QueryClient;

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
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/roles/lexy/${BOT_ID}`]}>
        <Routes>
          <Route path="/roles/lexy/:botId" element={<LexyBotEditorPage />} />
          <Route path="/roles/lexy" element={<p>Bot list</p>} />
          <Route path="*" element={<p>Elsewhere</p>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function loaded() {
  await screen.findByDisplayValue(INTRO, {}, { timeout: 4000 });
}

async function wait(ms: number) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

async function confirmIfAsked(name: RegExp) {
  const dialog = screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog');
  if (!dialog) return;
  const button = within(dialog)
    .getAllByRole('button')
    .find((b) => name.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()));
  if (button) await userEvent.click(button);
}

const FAILURES: Array<[string, () => Reply]> = [
  ['a 500', () => fail(500, { error: 'internal' })],
  ['a network failure', () => networkDown()],
];

/** The read of the bot fails from now on with `reply`. */
function botReadFails(reply: () => Reply) {
  api.on('GET', '/api/r1-bots/:id', () => reply());
}

/** The read of the bot answers the fresh draft from now on. */
function botReadAnswersFresh(o: BotOptions = {}) {
  api.on('GET', '/api/r1-bots/:id', () => ok(botBody({ ...o, script: FRESH, revision: 9 })));
}

/** An error panel with Retry, and no loading panel left behind (waits up to 4 s, then once more). */
async function expectRetryPanel(): Promise<HTMLElement> {
  const retry = await waitFor(
    () => {
      const hit = queryControl(/^(Retry|Try again)/);
      if (!hit) throw new Error('no Retry');
      return hit;
    },
    { timeout: 4000 },
  );
  await wait(300);
  expect(screen.queryByText(LOADING)).toBeNull();
  return retry;
}

/**
 * The "not available" state for `not_enabled`: words saying the bots are not available, or the page
 * the flag-off route itself gives (the editor is left). Never the loading panel.
 */
async function expectNotAvailable() {
  await waitFor(
    () => {
      const words = /not available|switched off/i.test(document.body.textContent ?? '');
      const left = (screen.queryByTestId('location')?.textContent ?? '') !== `/roles/lexy/${BOT_ID}`;
      if (!words && !left) throw new Error('neither the not-available state nor away from the editor');
    },
    { timeout: 4000 },
  );
  await wait(300);
  expect(screen.queryByText(LOADING)).toBeNull();
}

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  client = createAppQueryClient();
  api = installLexyApi();
  serveBot(api);
});

afterEach(() => {
  client.clear();
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('no endless spinner: reopening the editor with a bot in the cache', () => {
  it.each(FAILURES)('a failed read (%s) shows an error with Retry; Retry shows the fresh draft', async (_l, reply) => {
    const first = renderEditor();
    await loaded();
    first.unmount();
    botReadFails(reply);
    renderEditor();
    const retry = await expectRetryPanel();
    botReadAnswersFresh();
    await userEvent.click(retry);
    expect(await screen.findByDisplayValue(FRESH_INTRO, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText(LOADING)).toBeNull();
  });

  it('a 404 not_enabled shows that the bots are not available, never the loading panel', async () => {
    const first = renderEditor();
    await loaded();
    first.unmount();
    botReadFails(() => fail(404, { error: 'not_enabled' }));
    renderEditor();
    await expectNotAvailable();
  });
});

describe('no endless spinner: Reload from the conflict banner', () => {
  async function toConflict() {
    api.on('PUT', '/api/r1-bots/:id/draft', fail(409, { error: 'revision_conflict', revision: 8 }));
    renderEditor();
    await loaded();
    const intro = field(/^What Lexy says to introduce the role and the interview/);
    await userEvent.type(intro, ' Mine.');
    intro.blur();
    await screen.findByText('This bot was changed somewhere else. Reload to see the latest version.', {}, { timeout: 4000 });
    return findControl(/^Reload/);
  }

  it.each(FAILURES)('a failed read (%s) after Reload shows an error with Retry; Retry shows the fresh draft', async (_l, reply) => {
    const reload = await toConflict();
    botReadFails(reply);
    await userEvent.click(reload);
    const retry = await expectRetryPanel();
    botReadAnswersFresh();
    await userEvent.click(retry);
    expect(await screen.findByDisplayValue(FRESH_INTRO, {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('a 404 not_enabled after Reload shows that the bots are not available', async () => {
    const reload = await toConflict();
    botReadFails(() => fail(404, { error: 'not_enabled' }));
    await userEvent.click(reload);
    await expectNotAvailable();
  });
});

describe('no endless spinner: after Discard', () => {
  const LIVE: BotOptions = { status: 'live', changes: true, latestVersion: 2 };

  async function discardWith(reply: () => Reply) {
    serveBot(api, LIVE);
    renderEditor();
    await loaded();
    botReadFails(reply);
    await userEvent.click(await findControl(/^Discard changes/));
    await confirmIfAsked(/^(Discard|Yes)/);
    await waitFor(() => expect(api.callsTo('POST', /\/discard$/)).toHaveLength(1));
  }

  it.each(FAILURES)('a failed read (%s) after Discard never leaves the loading panel; Retry shows the fresh draft', async (_l, reply) => {
    await discardWith(reply);
    // Either the editor is shown from the discard's own answer, or an error with Retry: never a spinner.
    await waitFor(
      () => {
        const retry = queryControl(/^(Retry|Try again)/);
        const editor = screen.queryAllByRole('textbox', { name: /^What Lexy says to introduce/ }).length > 0;
        if (!retry && !editor) throw new Error('still loading');
      },
      { timeout: 4000 },
    );
    await wait(300);
    expect(screen.queryByText(LOADING)).toBeNull();
    const retry = queryControl(/^(Retry|Try again)/);
    if (retry) {
      botReadAnswersFresh({ status: 'live', latestVersion: 2 });
      await userEvent.click(retry);
      expect(await screen.findByDisplayValue(FRESH_INTRO, {}, { timeout: 4000 })).toBeInTheDocument();
    }
  });

  it('a 404 not_enabled after Discard never leaves the loading panel', async () => {
    await discardWith(() => fail(404, { error: 'not_enabled' }));
    await wait(1500);
    expect(screen.queryByText(LOADING)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('no stale problem blocks publishing', () => {
  const V1_SCRIPT = baseScript({
    core: { sections: [section('s_v1sect0001', 'First pass', [topic('t_v1topic001', { title: 'Early topic' })])] },
    wrapup: { topics: [YOUR_QUESTIONS], answer_candidate_questions: true, closing_note: '' },
  });
  const VERSION = (version: number, script = V1_SCRIPT) => ({
    id: `v-${version}`,
    version,
    created_at: '2026-12-19T05:12:00.000Z',
    created_by: '55555555-5555-4555-8555-555555555555',
    content_sha: 'e'.repeat(64),
    scorecard_sha: 'f'.repeat(64),
    changes: {
      first: version === 1,
      compared: true,
      topics_added: 0,
      topics_removed: 0,
      topics_changed: 0,
      sections_added: 0,
      sections_removed: 0,
      scorecard_changed: false,
      settings_changed: [],
      intro_or_closing_changed: false,
    },
    summary: version === 1 ? 'First version' : 'Second version',
    script,
    scorecard: defaultScorecardFor(script),
    spoken: { role_name: 'Applied AI Engineer', max_minutes: 30, job_description: '', candidate_facts: '' },
  });

  beforeEach(() => {
    serveBot(api, { status: 'live', changes: true, latestVersion: 2 });
    // Version 2 (what candidates get) differs from the draft, so the draft has changes to publish.
    const published = baseScript({
      intro: { intro_text: 'An older introduction for the Applied AI Engineer role, before these changes.', small_talk: true, topics: [] },
    });
    api.on('GET', '/api/r1-bots/:id/history', ok({ versions: [VERSION(2, published), VERSION(1)], events: [] }));
  });

  async function openTab(name: RegExp) {
    await userEvent.click(await findControl(name));
  }

  /** A non-number in Python depth's weight, shown as a problem. */
  async function badWeight(): Promise<HTMLInputElement> {
    await openTab(/^Scorecard$/);
    await userEvent.click(await screen.findByRole('radio', { name: /^Set weights myself/ }));
    const row = screen.getByRole('switch', { name: /^Rate Python depth/ }).closest('li') as HTMLElement;
    const box = [...within(row).queryAllByRole('textbox'), ...within(row).queryAllByRole('spinbutton')][0] as HTMLInputElement;
    await userEvent.clear(box);
    await userEvent.type(box, 'abc');
    box.blur();
    await waitFor(() => expect(box).toHaveAttribute('aria-invalid', 'true'));
    return box;
  }

  async function copyVersionOne() {
    await openTab(/^Changes$/);
    await screen.findByText('First version', {}, { timeout: 4000 });
    const copies = screen.getAllByRole('button', { name: /^Copy into draft/ });
    await userEvent.click(copies[copies.length - 1]);
    await confirmIfAsked(/^(Copy|Yes|Replace)/);
  }

  /** Publishing goes out (the page does not refuse it for a problem that is gone). */
  async function expectPublishSent() {
    const publish = await findControl(/^(Publish changes|Go live)/);
    await userEvent.click(publish);
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1), { timeout: 4000 });
  }

  /** No field on screen is still marked with the problem, and no summary lists it. */
  function expectNoProblemShown(where: RegExp) {
    expect(screen.queryAllByText(where)).toEqual([]);
  }

  it('a bad weight, then "Equal weights": the problem is gone and publishing goes out', async () => {
    renderEditor();
    await loaded();
    const box = await badWeight();
    await userEvent.click(screen.getByRole('radio', { name: /^Equal weights/ }));
    if (box.isConnected) expect(box).not.toHaveAttribute('aria-invalid', 'true');
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    await expectPublishSent();
  });

  it('a bad weight, then the topic is not rated: the problem is gone and publishing goes out', async () => {
    renderEditor();
    await loaded();
    await badWeight();
    await userEvent.click(screen.getByRole('switch', { name: /^Rate Python depth/ }));
    await waitFor(() => expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0));
    await expectPublishSent();
  });

  it('a bad weight, then the topic is deleted: the problem is gone and publishing goes out', async () => {
    renderEditor();
    await loaded();
    await badWeight();
    await openTab(/^Questions$/);
    const card = topicCard('Python depth');
    const remove = within(card)
      .getAllByRole('button')
      .find((b) => /^Delete/.test((b.getAttribute('aria-label') ?? b.textContent ?? '').trim()) && !/section/.test(b.getAttribute('aria-label') ?? ''))!;
    await userEvent.click(remove);
    await confirmIfAsked(/^(Delete|Remove|Yes)/);
    await waitFor(() => expect(screen.queryAllByDisplayValue('Python depth')).toHaveLength(0));
    expectNoProblemShown(/Python depth.*weight|weight.*Python depth/i);
    await expectPublishSent();
  });

  it('a bad weight, then a version is copied into the draft: the problem is gone and publishing goes out', async () => {
    renderEditor();
    await loaded();
    await badWeight();
    await copyVersionOne();
    await waitFor(() => expect(api.saves().some((c) => c.body?.script?.core?.sections?.[0]?.id === 's_v1sect0001')).toBe(true), { timeout: 4000 });
    await openTab(/^Scorecard$/);
    await waitFor(() => expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0));
    await expectPublishSent();
  });

  async function badSetting(name: RegExp, value: string) {
    await openTab(/^Settings$/);
    const box = field(name);
    await userEvent.clear(box);
    if (value) await userEvent.type(box, value);
    box.blur();
    await waitFor(() => expect(box).toHaveAttribute('aria-invalid', 'true'));
  }

  it.each([
    ['an out-of-range maximum length', /^Maximum length/, '45'],
    ['a blank bot name', /^Bot name/, ''],
  ])('%s, then a version is copied into the draft: the problem is gone and publishing goes out', async (_l, name, value) => {
    renderEditor();
    await loaded();
    await badSetting(name, value);
    await copyVersionOne();
    await waitFor(() => expect(api.saves().some((c) => c.body?.script?.core?.sections?.[0]?.id === 's_v1sect0001')).toBe(true), { timeout: 4000 });
    await openTab(/^Settings$/);
    await waitFor(() => expect(field(name)).not.toHaveAttribute('aria-invalid', 'true'));
    await expectPublishSent();
  });

  it.each([
    ['an out-of-range maximum length', /^Maximum length/, '45'],
    ['a blank bot name', /^Bot name/, ''],
  ])('%s, then Discard changes: the problem is gone', async (_l, name, value) => {
    renderEditor();
    await loaded();
    await badSetting(name, value);
    await userEvent.click(await findControl(/^Discard changes/));
    await confirmIfAsked(/^(Discard|Yes)/);
    await waitFor(() => expect(api.callsTo('POST', /\/discard$/)).toHaveLength(1));
    await openTab(/^Settings$/);
    await waitFor(() => expect(field(name)).not.toHaveAttribute('aria-invalid', 'true'), { timeout: 4000 });
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    // Nothing typed is left waiting to block a later publish: the page asks to publish nothing stale.
    const publish = queryControl(/^(Publish changes|Go live)/);
    if (publish) {
      await userEvent.click(publish);
      await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1), { timeout: 4000 });
    }
  });
});
