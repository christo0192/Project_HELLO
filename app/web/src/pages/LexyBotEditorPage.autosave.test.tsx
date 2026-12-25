/**
 * S8: the editor's autosave, publish and length bar (design v3 sections 1.1 items 4 and 7, 2.5,
 * 3.2, 7.4).
 *
 *   AUTOSAVE  1200 ms after the last change and on blur; single flight, the newest pending change
 *             sent after; every save carries the revision the last save returned; "Saving…",
 *             "All changes saved", "Not saved. Retry"; a 409 `revision_conflict` shows "This bot
 *             was changed somewhere else. Reload to see the latest version." with Reload and never
 *             overwrites (no further save, the typed text stays on screen); a leave-page confirm
 *             while a change is unsaved.
 *   PUBLISH   "Go live" for a draft (`{revision, go_live: true}`), never with a stale revision;
 *             `draft_invalid` errors in a summary at the top with focus and links to the fields;
 *             `structured_off` said, not swallowed; warnings never block; a live bot with draft
 *             changes says so, with "Publish changes" and "Discard changes".
 *   LENGTH    "Estimated length: about N minutes", one line, no maximum; over the 60-minute safety
 *             stop a second line says so, never a block; it follows the script as it is edited.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// ── Assumed module (design 7.1): the editor page, a named export ──
import { LexyBotEditorPage } from './LexyBotEditorPage';
// ── The app's own clock, to print the expected time as the page does ──
import { formatDateTime } from '../lib/datetime';
// ── Test harness ──
import {
  BOT_ID,
  PUBLISHED_AT,
  INTERVIEWER_ME,
  baseScript,
  confirmPublish,
  control,
  deferred,
  fail,
  field,
  findControl,
  installLexyApi,
  lexyAuth,
  ok,
  pick,
  queryControl,
  section,
  serveBot,
  topic,
  openAllTopics,
  topicCard,
  withFlag,
  YOUR_QUESTIONS,
  type LexyApi,
  type Reply,
  type ScriptFx,
} from '../test/lexy-bots-harness';

// The editor tests type and wait for real debounced saves; on a loaded machine one case can pass
// 5 s, so each case here may take up to 20 s (a timeout is never what a case proves).
vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

const INTRO_FIELD = /^What Lexy says to introduce the role and the interview/;
const CONFLICT = 'This bot was changed somewhere else. Reload to see the latest version.';
const OVER_SAFETY_STOP =
  'The estimated length is over 60 minutes. Lexy closes the interview at 60 minutes, and topics she did not reach are not rated.';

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

async function loaded(): Promise<HTMLInputElement | HTMLTextAreaElement> {
  await screen.findByDisplayValue(/talking with you today about the Applied AI Engineer role/, {}, { timeout: 4000 });
  return field(INTRO_FIELD);
}

/** Switch to fake timers AFTER the page has loaded with real ones (only the clock the debounce reads). */
function fakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
/** Let fetch replies, their JSON and React updates run, without moving the clock. */
async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      for (let j = 0; j < 20; j += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}
function edit(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  fireEvent.change(el, { target: { value } });
}

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  api = installLexyApi();
  serveBot(api);
});

afterEach(() => {
  vi.useRealTimers();
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('autosave', () => {
  it('saves 1200 ms after the LAST change, once, with the loaded revision', async () => {
    renderEditor();
    const intro = await loaded();
    fakeClock();
    edit(intro, 'Thanks for joining us today, we will talk about your work.');
    await advance(1100);
    await flush();
    expect(api.saves()).toHaveLength(0);
    edit(intro, 'Thanks for joining us today, we will talk about your recent work.');
    await advance(1100);
    await flush();
    expect(api.saves()).toHaveLength(0);
    await advance(200);
    await flush();
    expect(api.saves()).toHaveLength(1);
    const body = api.saves()[0].body;
    expect(body.revision).toBe(3);
    expect(body.script.intro.intro_text).toBe('Thanks for joining us today, we will talk about your recent work.');
    expect(body).toHaveProperty('scorecard');
    expect(body).toHaveProperty('settings');
    expect(api.saves()[0].path).toBe(`/api/r1-bots/${BOT_ID}/draft`);
  });

  it('saves at once on blur, without waiting for the pause', async () => {
    renderEditor();
    const intro = await loaded();
    fakeClock();
    edit(intro, 'Thanks for joining us today, we will talk about your work.');
    fireEvent.blur(intro);
    await flush();
    expect(api.saves()).toHaveLength(1);
    // And not a second time when the pause would have ended.
    await advance(1500);
    await flush();
    expect(api.saves()).toHaveLength(1);
  });

  it('each save carries the revision the previous save returned', async () => {
    renderEditor();
    const intro = await loaded();
    await userEvent.type(intro, ' One.');
    await waitFor(() => expect(api.saves()).toHaveLength(1), { timeout: 4000 });
    await screen.findByText(/All changes saved/, {}, { timeout: 4000 });
    await userEvent.type(intro, ' Two.');
    await waitFor(() => expect(api.saves()).toHaveLength(2), { timeout: 4000 });
    expect(api.saves().map((c) => c.body.revision)).toEqual([3, 4]);
  });

  it('single flight: while a save is out, no second save starts; the newest change goes after it', async () => {
    const first = deferred<Reply>();
    let n = 0;
    api.on('PUT', '/api/r1-bots/:id/draft', (call) => {
      n += 1;
      if (n === 1) return first.promise;
      return ok({ revision: Number(call.body.revision) + 1, valid: true, errors: [], warnings: [], estimate_seconds: 620 });
    });
    renderEditor();
    const intro = await loaded();
    fakeClock();
    edit(intro, 'Version A of the introduction text for this bot.');
    await advance(1300);
    await flush();
    expect(api.saves()).toHaveLength(1);
    edit(intro, 'Version B of the introduction text for this bot.');
    await advance(1300);
    await flush();
    edit(intro, 'Version C of the introduction text for this bot.');
    await advance(1300);
    await flush();
    expect(api.saves()).toHaveLength(1);
    first.resolve(ok({ revision: 4, valid: true, errors: [], warnings: [], estimate_seconds: 620 }));
    await flush();
    await advance(1300);
    await flush();
    expect(api.saves()).toHaveLength(2);
    expect(api.saves()[1].body.revision).toBe(4);
    expect(api.saves()[1].body.script.intro.intro_text).toBe('Version C of the introduction text for this bot.');
  });

  it('says "Saving…" while a save is out and "All changes saved" after', async () => {
    const reply = deferred<Reply>();
    api.on('PUT', '/api/r1-bots/:id/draft', () => reply.promise);
    renderEditor();
    const intro = await loaded();
    await userEvent.type(intro, ' More.');
    fireEvent.blur(intro);
    expect(await screen.findByText(/Saving…|Saving\.\.\./, {}, { timeout: 4000 })).toBeInTheDocument();
    reply.resolve(ok({ revision: 4, valid: true, errors: [], warnings: [], estimate_seconds: 620 }));
    expect(await screen.findByText(/All changes saved/, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText(/Saving…|Saving\.\.\./)).toBeNull();
  });

  it('a failed save says "Not saved" with Retry, and Retry sends the same change again', async () => {
    let n = 0;
    api.on('PUT', '/api/r1-bots/:id/draft', (call) => {
      n += 1;
      return n === 1
        ? fail(500, { error: 'internal' })
        : ok({ revision: Number(call.body.revision) + 1, valid: true, errors: [], warnings: [], estimate_seconds: 620 });
    });
    renderEditor();
    const intro = await loaded();
    await userEvent.type(intro, ' Retry me.');
    fireEvent.blur(intro);
    expect(await screen.findByText(/Not saved/, {}, { timeout: 4000 })).toBeInTheDocument();
    await userEvent.click(await findControl(/^Retry/));
    await waitFor(() => expect(api.saves()).toHaveLength(2));
    expect(api.saves()[1].body.script.intro.intro_text).toMatch(/Retry me\.$/);
    expect(api.saves()[1].body.revision).toBe(3);
    expect(await screen.findByText(/All changes saved/, {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('a revision conflict shows the reload choice and never overwrites', async () => {
    api.on('PUT', '/api/r1-bots/:id/draft', fail(409, { error: 'revision_conflict', revision: 7 }));
    renderEditor();
    const intro = await loaded();
    await userEvent.type(intro, ' Mine.');
    fireEvent.blur(intro);
    expect(await screen.findByText(CONFLICT, {}, { timeout: 4000 })).toBeInTheDocument();
    const reload = await findControl(/^Reload/);
    const savesAtConflict = api.saves().length;
    // Keep typing: nothing more is sent, nothing is forced through, and the text stays on screen.
    await userEvent.type(intro, ' Still mine.');
    fireEvent.blur(intro);
    await new Promise((r) => setTimeout(r, 1500));
    expect(api.saves()).toHaveLength(savesAtConflict);
    expect(intro.value).toMatch(/Mine\. Still mine\.$/);
    expect(api.saves().every((c) => c.body.revision === 3)).toBe(true);
    // Reload reads the bot again.
    const reads = api.callsTo('GET', `/api/r1-bots/${BOT_ID}`).length;
    await userEvent.click(reload);
    await waitFor(() => expect(api.callsTo('GET', `/api/r1-bots/${BOT_ID}`).length).toBe(reads + 1));
  }, 15000);

  it('asks before leaving the page while a change is not saved, and not once it is', async () => {
    renderEditor();
    const intro = await loaded();
    fakeClock();
    edit(intro, 'An unsaved introduction text for this bot, still typing.');
    const unsaved = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unsaved);
    expect(unsaved.defaultPrevented).toBe(true);
    await advance(1300);
    await flush();
    expect(api.saves()).toHaveLength(1);
    await flush();
    const saved = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(saved);
    expect(saved.defaultPrevented).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('go live and publish changes', () => {
  it('"Go live" publishes the draft with its revision and go_live, and the bot shows Live', async () => {
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live/));
    await confirmPublish();
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1));
    const call = api.callsTo('POST', /\/publish$/)[0];
    expect(call.path).toBe(`/api/r1-bots/${BOT_ID}/publish`);
    expect(call.body).toEqual({ revision: 3, go_live: true });
    expect(await screen.findAllByText('Live')).not.toHaveLength(0);
    // Said once: the success notice, not also the editor's live region.
    expect(await screen.findAllByText('Applied AI screen is live, as version 1.')).toHaveLength(1);
  });

  it('Go live asks first: the bot, its topics and length, its jobs and warnings; "Not yet" publishes nothing', async () => {
    serveBot(api, {
      warnings: [
        { path: 'script', code: 'estimate_over_safety_stop' },
        { path: 'script.qualifications.topics[0].pass_rule', code: 'check_cannot_fail' },
      ],
    });
    renderEditor();
    await loaded();
    const goLive = control(/^Go live/);
    await userEvent.click(goLive);
    const dialog = await screen.findByRole('dialog', { name: 'Go live with Applied AI screen?' });
    expect(dialog).toHaveAccessibleDescription('3 topics, estimated length about 11 minutes');
    expect(within(dialog).getByText('Not on any job yet')).toBeInTheDocument();
    expect(within(dialog).getByText(
      'The estimated length is over 60 minutes. Lexy closes the interview at 60 minutes, and topics she did not reach are not rated.',
    )).toBeInTheDocument();
    expect(within(dialog).getByText(/This check has no pass rule, so it can never fail/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Not yet' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.callsTo('POST', /\/publish$/)).toHaveLength(0);
    await waitFor(() => expect(goLive).toHaveFocus());
  });

  it('the confirmation names the jobs the bot runs on, and confirming publishes exactly once', async () => {
    serveBot(api, { status: 'live', changes: true, latestVersion: 2, jobCount: 2 });
    api.on('GET', '/api/r1-bots/:id/jobs', ok({ jobs: [
      { external_job_id: 'job_3', job_label: 'Inside Sales', mapping_kind: 'r1_interview', mapping_status: 'enabled', attached_at: null },
      { external_job_id: 'job_1', job_label: 'Sales Advisor', mapping_kind: 'screening', mapping_status: 'paused', attached_at: null },
    ] }));
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Publish changes/));
    const dialog = await screen.findByRole('dialog', { name: 'Publish changes to Applied AI screen?' });
    expect(within(dialog).getByText('Runs on Inside Sales, Sales Advisor')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Publish changes' }));
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.callsTo('POST', /\/publish$/)[0].body).toEqual({ revision: 3, go_live: false });
  });

  it('never publishes an older revision than the newest save', async () => {
    renderEditor();
    const intro = await loaded();
    await userEvent.type(intro, ' Fresh.');
    fireEvent.blur(intro);
    await waitFor(() => expect(api.saves()).toHaveLength(1));
    await screen.findByText(/All changes saved/, {}, { timeout: 4000 });
    await userEvent.click(control(/^Go live/));
    await confirmPublish();
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1));
    expect(api.callsTo('POST', /\/publish$/)[0].body.revision).toBe(4);
  });

  it('a refused publish lists the errors at the top, takes focus there, and marks each field', async () => {
    api.on(
      'POST',
      '/api/r1-bots/:id/publish',
      fail(409, {
        error: 'draft_invalid',
        errors: [
          { path: 'script.intro.intro_text', code: 'intro_text_required' },
          { path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' },
        ],
        warnings: [],
      }),
    );
    renderEditor();
    const intro = await loaded();
    await userEvent.click(control(/^Go live/));
    await confirmPublish();
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1));
    // Focus moves to the summary, which holds a link per error.
    await waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active && active !== document.body).toBe(true);
      const summary = active!.closest('[role="alert"], [role="region"], section, div') as HTMLElement;
      expect(within(summary).getAllByRole('link').length).toBeGreaterThanOrEqual(2);
    });
    await waitFor(() => expect(intro).toHaveAttribute('aria-invalid', 'true'));
    expect(intro).toHaveAccessibleDescription(/\S/);
    const lookingFor = field(/^What you are looking for/, topicCard('Shipping work'));
    expect(lookingFor).toHaveAttribute('aria-invalid', 'true');
    // A link takes the person to its field.
    const summary = (document.activeElement as HTMLElement).closest('[role="alert"], [role="region"], section, div') as HTMLElement;
    await userEvent.click(within(summary).getAllByRole('link')[1]);
    await waitFor(() => expect(lookingFor).toHaveFocus());
    // Still a draft: nothing went live.
    expect(screen.queryByText(/^Live$/)).toBeNull();
  });

  it('the list of things to fix is in page order, not the validator\'s', async () => {
    serveBot(api, {
      errors: [
        { path: 'spoken.role_name', code: 'role_name_required' },
        { path: 'scorecard.items', code: 'scorecard_weights_total' },
        { path: 'script.wrapup.topics[0].question.text', code: 'question_required' },
        { path: 'script.core.sections[1].topics[0].requirements', code: 'requirements_required' },
        { path: 'script.core.sections[0].topics[0].title', code: 'title_required' },
        { path: 'script.intro.intro_text', code: 'intro_text_required' },
      ],
    });
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live/));
    const heading = await screen.findByRole('heading', { name: '6 things to fix before publishing' });
    const links = within(heading.parentElement as HTMLElement).getAllByRole('link').map((a) => (a.textContent ?? '').split(':')[0]);
    expect(links).toEqual([
      'Introduction',
      'Main interview, Python, Python depth',
      'Main interview, Delivery, Shipping work',
      'Closing, Your questions',
      'Scorecard',
      'Settings, Role name Lexy says',
    ]);
    expect(api.callsTo('POST', /\/publish$/)).toHaveLength(0);
    // Problems to fix show their list, not the confirmation.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a link to an error on another tab opens that tab and focuses the field', async () => {
    api.on(
      'POST',
      '/api/r1-bots/:id/publish',
      fail(409, { error: 'draft_invalid', errors: [{ path: 'spoken.role_name', code: 'role_name_required' }], warnings: [] }),
    );
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live/));
    await confirmPublish();
    const link = await waitFor(() => {
      const links = screen.getAllByRole('link').filter((l) => /role name/i.test(l.textContent ?? ''));
      if (!links.length) throw new Error('no link to the role name');
      return links[0];
    });
    await userEvent.click(link);
    const roleName = await waitFor(() => field(/^Role name Lexy says/));
    await waitFor(() => expect(roleName).toHaveFocus());
    expect(roleName).toHaveAttribute('aria-invalid', 'true');
  });

  it('go-live refused while structured interviews are switched off is said, and the bot stays a draft', async () => {
    api.on('POST', '/api/r1-bots/:id/publish', fail(409, { error: 'structured_off' }));
    renderEditor();
    await loaded();
    await userEvent.click(control(/^Go live/));
    await confirmPublish();
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /\S/.test(a.textContent ?? ''))).toBe(true);
    expect(screen.queryByText(/^Live$/)).toBeNull();
    expect(control(/^Go live/)).toBeInTheDocument();
  });

  it('warnings never block: with a check that cannot fail and an estimate over the safety stop, Go live still publishes', async () => {
    serveBot(api, {
      warnings: [
        { path: 'script.qualifications.topics[0].pass_rule', code: 'check_cannot_fail' },
        { path: 'script', code: 'estimate_over_safety_stop' },
      ],
    });
    renderEditor();
    await loaded();
    const goLive = control(/^Go live/);
    expect(goLive).toBeEnabled();
    expect(goLive).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(goLive);
    await confirmPublish();
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1));
  });

  it('a live bot with draft changes says so, and "Publish changes" publishes the draft', async () => {
    serveBot(api, { status: 'live', changes: true, latestVersion: 2 });
    renderEditor();
    await loaded();
    expect(await screen.findByText(/You have changes that candidates do not get yet\./)).toBeInTheDocument();
    // The time the live version was published, in the viewer's own zone and the app's one clock
    // (lib/datetime `formatDateTime`, as the banner prints it): 10:42 in India, 05:12 in UTC.
    const publishedAt = formatDateTime(PUBLISHED_AT, { hour: '2-digit', minute: '2-digit' });
    expect(publishedAt).toMatch(/^\d{2}:\d{2}$/);
    const said = new RegExp(`Candidates get the version published at[^.]*${publishedAt.replace(':', '\\:')}`);
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(queryControl(/^Go live/)).toBeNull();
    await userEvent.click(control(/^Publish changes/));
    await confirmPublish();
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1));
    expect(api.callsTo('POST', /\/publish$/)[0].body.revision).toBe(3);
  });

  it('"Discard changes" resets the draft through the API with the revision', async () => {
    serveBot(api, { status: 'live', changes: true, latestVersion: 2 });
    renderEditor();
    await loaded();
    await userEvent.click(await findControl(/^Discard changes/));
    const dialog = screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog');
    if (dialog) {
      await userEvent.click(within(dialog).getAllByRole('button').find((b) => /^(Discard|Yes)/.test(b.textContent ?? ''))!);
    }
    await waitFor(() => expect(api.callsTo('POST', /\/discard$/)).toHaveLength(1));
    expect(api.callsTo('POST', /\/discard$/)[0].body).toEqual({ revision: 3 });
  });

  it('a live bot with no draft changes shows neither the banner nor the publish buttons', async () => {
    serveBot(api, { status: 'live', changes: false, latestVersion: 2 });
    renderEditor();
    await loaded();
    expect(screen.queryByText(/You have changes that candidates do not get yet/)).toBeNull();
    expect(queryControl(/^Publish changes/)).toBeNull();
    expect(queryControl(/^Go live/)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the estimated length', () => {
  it('is one line, an estimate with no maximum and no bar', async () => {
    renderEditor();
    await loaded();
    // 620 seconds (harness baseScript) is 11 minutes rounded up.
    expect(screen.getByText('Estimated length: about 11 minutes')).toBeInTheDocument();
    expect(screen.queryByText(/ of \d+ min/)).toBeNull();
    expect(screen.queryByText(OVER_SAFETY_STOP)).toBeNull();
  });

  it('follows the script as it is edited (the web estimate mirror)', async () => {
    renderEditor();
    await loaded();
    await openAllTopics();
    await pick(/^Follow-up depth/, 'Deep', topicCard('Shipping work'));
    // 620 - 90 + 420 = 950 seconds: 16 minutes.
    expect(await screen.findByText('Estimated length: about 16 minutes')).toBeInTheDocument();
  });

  it('ignores the retired maximum the server holds', async () => {
    serveBot(api, { maxMinutes: 20 });
    renderEditor();
    await loaded();
    expect(screen.getByText('Estimated length: about 11 minutes')).toBeInTheDocument();
  });

  it('a script of exactly 30 minutes reads 30 (the shared fixture case)', async () => {
    const fixture = JSON.parse(
      readFileSync(resolve(__dirname, '../../../api/src/lib/r1/structured/__fixtures__/estimate-cases.json'), 'utf8'),
    ).cases.find((c: { name: string }) => c.name === 'exactly_thirty_minutes');
    const script = {
      ...fixture.script,
      intro: { ...fixture.script.intro, intro_text: "I'll be talking with you today about the Applied AI Engineer role." },
    } as ScriptFx;
    serveBot(api, { script });
    renderEditor();
    await loaded();
    expect(screen.getByText('Estimated length: about 30 minutes')).toBeInTheDocument();
  });

  it('a long script is not refused: 36 minutes is just an estimate, with no warning', async () => {
    // Small talk on, one section: 60 + 60 + 10 + 30 + 4 x 420 + 180 + 90 = 2110 s, 36 min.
    const long = baseScript({
      core: {
        sections: [
          section('s_long000001', 'Depth', [
            topic('t_long000001', { title: 'One', depth: 'deep_dive' }),
            topic('t_long000002', { title: 'Two', depth: 'deep_dive' }),
            topic('t_long000003', { title: 'Three', depth: 'deep_dive' }),
            topic('t_long000004', { title: 'Four', depth: 'deep_dive' }),
            topic('t_long000005', { kind: 'open_ended', title: 'Five', depth: 'probing' }),
          ]),
        ],
      },
      wrapup: { topics: [YOUR_QUESTIONS], answer_candidate_questions: true, closing_note: '' },
    });
    serveBot(api, { script: long });
    renderEditor();
    await loaded();
    expect(screen.getByText('Estimated length: about 36 minutes')).toBeInTheDocument();
    expect(screen.queryByText(OVER_SAFETY_STOP)).toBeNull();
  });

  it('over 60 minutes it says what the safety stop does, and Go live is not blocked', async () => {
    // Small talk on, two sections: 60 + 60 + 20 + 30 + 9 x 420 + 90 = 4040 s, 68 min.
    const deep = (n: number) => topic(`t_deep0000${String(n).padStart(2, '0')}`, { title: `Deep ${n}`, depth: 'deep_dive' });
    const long = baseScript({
      core: {
        sections: [
          section('s_deep000001', 'First', [1, 2, 3, 4, 5, 6, 7, 8].map(deep)),
          section('s_deep000002', 'Second', [deep(9)]),
        ],
      },
      wrapup: { topics: [YOUR_QUESTIONS], answer_candidate_questions: true, closing_note: '' },
    });
    serveBot(api, { script: long, warnings: [{ path: 'script', code: 'estimate_over_safety_stop' }] });
    renderEditor();
    await loaded();
    expect(screen.getByText('Estimated length: about 68 minutes')).toBeInTheDocument();
    expect(screen.getByText(OVER_SAFETY_STOP)).toBeInTheDocument();
    const goLive = control(/^Go live/);
    expect(goLive).toBeEnabled();
    await userEvent.click(goLive);
    await confirmPublish();
    await waitFor(() => expect(api.callsTo('POST', /\/publish$/)).toHaveLength(1));
  });
});
