/**
 * Sources (M067), the tab: every state of a source, the switch, adding, reviewing, making live, and the
 * rules of the challenge (what is on the screen is what is acted on, one switch at a time, no polling when
 * nothing is read, one voice, focus never lost). The API is a small stand-in that compares versions as the
 * real one does.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiError, JOB_A, JOB_B } from '../../test/botKnowledgeFixtures';
import { SourcesBackend, type Answer } from '../../test/botSourcesBackend';
import { IDLE, makeLive, makeSection, makeSource, makeVersion } from '../../test/botSourcesFixtures';
import type { Source } from '../../lib/bot-sources-types';

const api = vi.hoisted(() => ({
  listBotSources: vi.fn(),
  getBotSource: vi.fn(),
  addBotSourceLink: vi.fn(),
  addBotSourceFile: vi.fn(),
  addBotSourceCopy: vi.fn(),
  readBotSourceAgain: vi.fn(),
  setBotSourceSection: vi.fn(),
  makeBotSourceLive: vi.fn(),
  editLiveBotSource: vi.fn(),
  keepOldBotSource: vi.fn(),
  setBotSourceJob: vi.fn(),
  archiveBotSource: vi.fn(),
  restoreBotSource: vi.fn(),
  deleteBotSource: vi.fn(),
  saveBotSourcesSwitch: vi.fn(),
}));
vi.mock('../../api', () => ({ api }));

import { SourcesTab } from './SourcesTab';
import { SOURCES_COPY as COPY } from './botSourcesCopy';

const JOBS = [
  { id: JOB_A, name: 'Inside Sales Associate', status: 'active' },
  { id: JOB_B, name: 'Business Development Associate', status: 'active' },
];
const jobName = (id: string | null, fallback?: string | null) => (id === null ? 'All jobs' : (JOBS.find((j) => j.id === id)?.name ?? fallback ?? 'A job no longer in HIKU'));

let db: SourcesBackend;
const said: string[] = [];
const onChanged = vi.fn((m: string | null) => void (m && said.push(m)));
const onAnnounce = vi.fn((m: string | null) => void (m && said.push(m)));
const onOpenSettings = vi.fn();

function answer(a: Answer) {
  if (a.status >= 400) throw apiError(a.status, a.body);
  return a.body;
}

function connect() {
  api.listBotSources.mockImplementation(async (q: { archived?: boolean }) => db.list(q.archived === true));
  api.getBotSource.mockImplementation(async (id: string) => answer(db.get(id)));
  api.addBotSourceLink.mockImplementation(async (b) => answer(db.add(b)));
  api.addBotSourceFile.mockImplementation(async (b) => answer(db.add({ ...b, file: b.file.name })));
  api.addBotSourceCopy.mockImplementation(async (id: string) => answer(db.readAgain(id)));
  api.readBotSourceAgain.mockImplementation(async (id: string) => answer(db.readAgain(id)));
  api.setBotSourceSection.mockImplementation(async (id: string, sid: string, b) => answer(db.section(id, sid, b)));
  api.makeBotSourceLive.mockImplementation(async (id: string, b) => answer(db.live(id, b)));
  api.editLiveBotSource.mockImplementation(async (id: string, v: number) => answer(db.edit(id, v)));
  api.keepOldBotSource.mockImplementation(async (id: string, b) => answer(db.dismiss(id, b)));
  api.setBotSourceJob.mockImplementation(async (id: string, job: string, v: number) => answer(db.job(id, { job_mapping_id: job, expected_version: v }, jobName(job))));
  api.archiveBotSource.mockImplementation(async (id: string, v: number) => answer(db.archive(id, v)));
  api.restoreBotSource.mockImplementation(async (id: string, v: number) => answer(db.restore(id, v)));
  api.deleteBotSource.mockImplementation(async (id: string, v: number) => answer(db.remove(id, v)));
  api.saveBotSourcesSwitch.mockImplementation(async (enabled: boolean, v: number) => answer(db.setSwitch({ enabled, expected_version: v })));
}

function Host({ start, deployed }: { start: string | null; deployed: boolean }) {
  const [openId, setOpenId] = useState<string | null>(start);
  return (
    <SourcesTab deployed={deployed} jobs={JOBS} jobName={jobName} openId={openId} onOpen={setOpenId} onChanged={onChanged} onAnnounce={onAnnounce} onOpenSettings={onOpenSettings} />
  );
}

function show(sources: Source[], options: { open?: Source; switches?: Partial<SourcesBackend['switches']>; deployed?: boolean; max?: number } = {}) {
  db = new SourcesBackend(sources, options.switches);
  if (options.max) db.maxLiveChars = options.max;
  return render(<Host start={options.open?.id ?? null} deployed={options.deployed ?? true} />);
}

const card = (name: string) => screen.findByRole('article', { name });
const bar = () => document.querySelector<HTMLElement>('[data-source-bar]') as HTMLElement;
const review = () => makeSource({ label: 'Careers page', waiting: makeVersion([makeSection({ title: 'Leave' }), makeSection({ title: 'Laptop', body: 'You get a laptop.' })]) });

beforeEach(() => {
  said.length = 0;
  for (const fn of [...Object.values(api), onOpenSettings]) fn.mockReset();
  onChanged.mockClear();
  onAnnounce.mockClear();
  connect();
  // jsdom draws nothing, so there is nothing to move.
  window.scrollBy = vi.fn() as typeof window.scrollBy;
});
afterEach(() => void vi.useRealTimers());

describe('the list', () => {
  it('S13: says that sources are not available yet, and asks nothing', () => {
    show([], { deployed: false });
    expect(screen.getByRole('status')).toHaveTextContent(COPY.notDeployed);
    expect(api.listBotSources).not.toHaveBeenCalled();
  });

  it('empty: says what to do, with the two buttons', async () => {
    const { container } = show([]);
    expect(await screen.findByText(COPY.empty)).toBeInTheDocument();
    expect(screen.getByText(COPY.emptyHint)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: COPY.addLink })).toBeEnabled();
    expect(screen.getByRole('button', { name: COPY.uploadFile })).toBeEnabled();
    await expect(container).toHaveNoViolations();
  });

  it('S13: every state of a source has its word and its line', async () => {
    const one = [makeSection({ held: [{ text: 'Fee 5,000', reason: 'money' }], use: false }), makeSection()];
    const { container } = show([
      makeSource({ label: 'Waiting one', read: { ...IDLE, state: 'waiting' }, last_read_at: null }),
      makeSource({ label: 'Reading one', read: { ...IDLE, state: 'reading' }, last_read_at: null }),
      makeSource({ label: 'Failed one', read: { ...IDLE, state: 'failed', code: 'other_site', host: 'jobs.example.org' } }),
      makeSource({ label: 'Review one', waiting: makeVersion(one) }),
      makeSource({ label: 'Live one', live: makeLive([makeSection()]) }),
      makeSource({ label: 'Changed one', live: makeLive([makeSection()]), waiting: makeVersion([makeSection()]) }),
      makeSource({ label: 'Changed file', kind: 'pdf', url: null, live: makeLive([makeSection()]), waiting: makeVersion([makeSection()]) }),
      makeSource({ label: 'Unchecked one', live: makeLive([makeSection()]), check_failed_since: '2026-09-12T06:00:00.000Z' }),
      makeSource({ label: 'Refused one', live: makeLive([makeSection()]), check_failed_since: '2026-09-12T06:00:00.000Z', check_failed_code: 'site_refused' }),
      makeSource({ label: 'Failed again', live: makeLive([makeSection()]), read: { ...IDLE, state: 'failed', code: 'login_needed' } }),
      makeSource({ label: 'Read again', live: makeLive([makeSection()]), read: { ...IDLE, state: 'reading' } }),
      makeSource({ label: 'Job gone', live: makeLive([makeSection()]), all_jobs: false, job_mapping_id: JOB_A, job_title: 'Old job', job_removed: true }),
      makeSource({ label: 'Edited one', live: makeLive([makeSection()]), waiting: makeVersion([makeSection()], { same_text_as_live: true }) }),
    ]);
    const lines: Array<[string, string, string | RegExp]> = [
      ['Waiting one', 'Waiting to be read', COPY.waitingLine],
      ['Reading one', 'Reading', COPY.readingLine],
      ['Failed one', 'Could not be read', 'This address leads to another site (jobs.example.org). Add that address instead.'],
      ['Review one', 'Needs review', '1 of 2 sections on, 72 characters. 1 line held back.'],
      ['Live one', 'Live', /^Live since .*, by Sample Admin\. Read /],
      ['Changed one', 'Page changed', 'The page changed. Christy and Lexy still use the old text from 14 Sep 2026.'],
      ['Changed file', 'New copy to review', 'A new copy was added. Christy and Lexy still use the old text from 14 Sep 2026.'],
      ['Unchecked one', 'Live', 'The page could not be checked since 12 Sep 2026. The text you have is still used as before.'],
      // S33: why, in the words the tab has for that code, and since when.
      ['Refused one', 'Live', 'The page could not be checked since 12 Sep 2026. This site does not let us read the page. Save it as a PDF and upload it. The text you have is still used as before.'],
      ['Failed again', 'Live', `${COPY.lastReadFailed} This page needs a login. Save it as a PDF and upload it. ${COPY.textStays}`],
      ['Read again', 'Live', `Reading it again. ${COPY.readingLine} ${COPY.oldTextStays}`],
      ['Job gone', 'Not used: job no longer set up', COPY.jobRemovedLive],
      ['Edited one', 'Live', COPY.editsWaiting],
    ];
    for (const [name, word, line] of lines) {
      const c = within(await card(name));
      expect(c.getByText(word), name).toBeInTheDocument();
      expect(c.getByText(line), name).toBeInTheDocument();
    }
    await expect(container).toHaveNoViolations();
  });

  it('S15: "Try again" only where it can help; a file offers a new copy instead', async () => {
    show([
      makeSource({ label: 'Slow', read: { ...IDLE, state: 'failed', code: 'too_slow' } }),
      makeSource({ label: 'Login', read: { ...IDLE, state: 'failed', code: 'login_needed' } }),
      makeSource({ label: 'Pictures', kind: 'pdf', url: null, read: { ...IDLE, state: 'failed', code: 'no_text_pdf' } }),
    ]);
    expect(within(await card('Slow')).getByRole('button', { name: 'Try again: Slow' })).toBeInTheDocument();
    expect(within(await card('Login')).queryByRole('button', { name: /Try again|Read again/ })).toBeNull();
    expect(within(await card('Pictures')).getByRole('button', { name: 'Upload a new copy: Pictures' })).toBeInTheDocument();
  });

  it('S22: while the switch or Bot knowledge is off, a live source is Ready and nobody "uses" the old text', async () => {
    const live = () => makeSource({ label: 'Live one', live: makeLive([makeSection()]) });
    const first = show([live(), makeSource({ label: 'Changed one', live: makeLive([makeSection()]), waiting: makeVersion([makeSection()]) })], { switches: { enabled: false } });
    expect(within(await card('Live one')).getByText('Ready (sources are off)')).toBeInTheDocument();
    expect(within(await card('Changed one')).getByText(/^The page changed\. The old text from 14 Sep 2026 stays/)).toBeInTheDocument();
    expect(screen.getByRole('switch')).toHaveAccessibleDescription(COPY.switchOffLine);
    first.unmount();
    show([live()], { switches: { enabled: true, knowledge_enabled: false } });
    expect(within(await card('Live one')).getByText('Ready (sources are off)')).toBeInTheDocument();
    expect(screen.getByRole('switch')).toHaveAccessibleDescription(COPY.switchHeldLine);
    fireEvent.click(screen.getByRole('button', { name: COPY.openSettings }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('the most sources allowed: adding is off and the count says why', async () => {
    show(Array.from({ length: 30 }, (_, i) => makeSource({ label: `Page ${i}`, live: makeLive([makeSection()]) })));
    await card('Page 0');
    expect(screen.getByRole('button', { name: COPY.addLink })).toBeDisabled();
    expect(screen.getByRole('button', { name: COPY.addLink })).toHaveAccessibleDescription('30 of 30 sources, the most allowed. Archive one to add another.');
  });

  it('archived: hidden until asked for, then restored or deleted for good', async () => {
    const old = makeSource({ label: 'Old brochure', archived_at: '2026-09-10T06:00:00.000Z', waiting: makeVersion([makeSection()]) });
    show([old]);
    expect(await screen.findByText(COPY.allArchived)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: COPY.showArchived }));
    const c = within(await card('Old brochure'));
    expect(c.getByText('Archived')).toBeInTheDocument();
    expect(c.queryByRole('button', { name: /^Archive/ })).toBeNull();
    fireEvent.click(c.getByRole('button', { name: 'Delete: Old brochure' }));
    const dialog = await screen.findByRole('dialog', { name: COPY.deleteTitle });
    expect(dialog).toHaveAccessibleDescription(COPY.deleteBody);
    expect(api.deleteBotSource).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.deleteConfirm }));
    await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
    expect(api.deleteBotSource).toHaveBeenCalledWith(old.id, 1);
    expect(said).toEqual([COPY.deleted]);
  });

  it('archive asks first, names what stops, and focus goes on to "Add link"', async () => {
    const live = makeSource({ label: 'About us page', live: makeLive([makeSection()]) });
    show([live]);
    const button = within(await card('About us page')).getByRole('button', { name: 'Archive: About us page' });
    button.focus();
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: COPY.archiveTitle });
    expect(dialog).toHaveAccessibleDescription(COPY.archiveInUse);
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.archive }));
    await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.addLink })).toHaveFocus());
    expect(said).toEqual([COPY.archived]);
  });

  it('S21: a job that is gone: choose it again, then it needs a review', async () => {
    const s = makeSource({ label: 'Sales handbook', kind: 'pdf', url: null, all_jobs: false, job_mapping_id: '00000000-0000-4000-8000-0000000000ff', job_title: 'Old job', job_removed: true, live: makeLive([makeSection()]) });
    show([s]);
    fireEvent.click(within(await card('Sales handbook')).getByRole('button', { name: 'Choose the job again: Sales handbook' }));
    const dialog = await screen.findByRole('dialog', { name: COPY.jobTitle });
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.jobConfirm }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(COPY.jobMissingOne);
    expect(within(dialog).queryByText(COPY.allJobs)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /Which job\?/ }));
    fireEvent.click(await within(dialog).findByRole('option', { name: 'Inside Sales Associate' }));
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.jobConfirm }));
    await waitFor(() => expect(api.setBotSourceJob).toHaveBeenCalledWith(s.id, JOB_A, 1));
    expect(await within(await card('Sales handbook')).findByText('Needs review')).toBeInTheDocument();
    expect(said).toEqual([COPY.jobSaved]);
  });

  it('a list that cannot be read says so and can be asked again', async () => {
    api.listBotSources.mockRejectedValueOnce(apiError(503, { error: 'sources_unavailable' }));
    show([review()]);
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.unavailable);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await card('Careers page')).toBeInTheDocument();
  });

  it('the server setting went off while the page was open: the overview is read again', async () => {
    api.listBotSources.mockRejectedValue(apiError(503, { error: 'not_armed' }));
    show([]);
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.switchedOff);
    expect(onChanged).toHaveBeenCalledWith(null);
  });
});

describe('the switch', () => {
  it('S25: asks first, says how many sources go live, and sends the version on the screen', async () => {
    show([makeSource({ live: makeLive([makeSection()]) }), review()], { switches: { enabled: false } });
    const toggle = await screen.findByRole('switch', { name: COPY.switchLabel });
    fireEvent.click(toggle);
    const dialog = await screen.findByRole('dialog', { name: COPY.switchOnTitle });
    expect(dialog).toHaveAccessibleDescription('Christy and Lexy can answer from 1 live source from their next reply.');
    expect(api.saveBotSourcesSwitch).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.switchOnConfirm }));
    await waitFor(() => expect(toggle).toBeChecked());
    expect(api.saveBotSourcesSwitch).toHaveBeenCalledWith(true, 4);
    expect(said).toEqual([COPY.switchedOnDone]);
    await waitFor(() => expect(toggle).toHaveFocus());
  });

  it('S22: switched on while Bot knowledge is off, it says that no bot uses a source yet', async () => {
    show([], { switches: { enabled: false, knowledge_enabled: false } });
    fireEvent.click(await screen.findByRole('switch'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleDescription(COPY.switchHeldBody);
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.switchOnConfirm }));
    await waitFor(() => expect(said).toEqual([COPY.switchedOnHeld]));
  });

  it('changed by another admin: loads the switch again and says so', async () => {
    show([]);
    await screen.findByRole('switch');
    db.switches = { ...db.switches, version: 9, enabled: false, in_use: false };
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: COPY.switchOffConfirm }));
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.switchConflict);
    await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked());
  });
});

describe('adding', () => {
  it('a link: needs an address and a job, sends "all jobs" as null, adds https:// by itself', async () => {
    const { container } = show([]);
    await screen.findByText(COPY.empty);
    fireEvent.click(screen.getByRole('button', { name: COPY.addLink }));
    const dialog = await screen.findByRole('dialog', { name: COPY.addLinkTitle });
    expect(within(dialog).getByText(COPY.urlHint)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.addLinkConfirm }));
    expect(within(dialog).getAllByRole('alert').map((e) => e.textContent)).toEqual([COPY.urlMissing, COPY.jobMissing]);
    const address = within(dialog).getByRole('textbox', { name: COPY.urlField });
    expect(address).toHaveFocus();
    expect(address).toHaveAttribute('aria-invalid', 'true');
    expect(api.addBotSourceLink).not.toHaveBeenCalled();
    await expect(container).toHaveNoViolations();
    fireEvent.change(address, { target: { value: ' www.example.com/careers ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Which job\?/ }));
    fireEvent.click(await within(dialog).findByRole('option', { name: COPY.allJobs }));
    expect(within(dialog).getByText(COPY.allJobsNote)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.addLinkConfirm }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.addBotSourceLink).toHaveBeenCalledWith({ url: 'https://www.example.com/careers', bot: 'both', job_mapping_id: null });
    expect(await card('www.example.com')).toBeInTheDocument();
    expect(said).toEqual([COPY.added]);
  });

  it('a link that is there already: says so and opens it', async () => {
    const twin = makeSource({ label: 'About us page', live: makeLive([makeSection()]) });
    show([twin]);
    await card('About us page');
    fireEvent.click(screen.getByRole('button', { name: COPY.addLink }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox', { name: COPY.urlField }), { target: { value: twin.url } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Which job\?/ }));
    fireEvent.click(await within(dialog).findByRole('option', { name: COPY.allJobs }));
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.addLinkConfirm }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(COPY.duplicate);
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.openIt }));
    expect(await screen.findByRole('heading', { level: 2, name: 'About us page' })).toHaveFocus();
  });

  it('an address the server refuses is said in the field, and what was typed stays', async () => {
    api.addBotSourceLink.mockRejectedValue(apiError(422, { error: 'refused_address' }));
    show([]);
    fireEvent.click(await screen.findByRole('button', { name: COPY.addLink }));
    const dialog = await screen.findByRole('dialog');
    const address = within(dialog).getByRole('textbox', { name: COPY.urlField });
    fireEvent.change(address, { target: { value: 'http://10.0.0.1/' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Which job\?/ }));
    fireEvent.click(await within(dialog).findByRole('option', { name: 'Inside Sales Associate' }));
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.addLinkConfirm }));
    await waitFor(() => expect(address).toHaveAccessibleDescription(/We cannot open this address/));
    expect(address).toHaveValue('http://10.0.0.1/');
    expect(address).toHaveFocus();
  });

  it('a file: wrong kind, empty and too big are caught before anything is sent', async () => {
    show([]);
    fireEvent.click(await screen.findByRole('button', { name: COPY.uploadFile }));
    const dialog = await screen.findByRole('dialog', { name: COPY.addFileTitle });
    const input = dialog.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
    const pick = (file: File) => fireEvent.change(input, { target: { files: [file] } });
    pick(new File(['x'], 'old.doc'));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(COPY.fileWrongType);
    pick(new File([], 'empty.pdf'));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(COPY.fileEmpty);
    const big = new File(['x'], 'big.pdf');
    Object.defineProperty(big, 'size', { value: 10 * 1024 * 1024 + 1 });
    pick(big);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(COPY.fileTooBig);
    const good = new File(['%PDF'], '\u0928\u093F\u092F\u092E.pdf');
    pick(good);
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).getByText(good.name)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /Which job\?/ }));
    fireEvent.click(await within(dialog).findByRole('option', { name: 'Inside Sales Associate' }));
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.addFileConfirm }));
    await waitFor(() => expect(api.addBotSourceFile).toHaveBeenCalledWith({ file: good, bot: 'both', job_mapping_id: JOB_A }));
    expect(await card(good.name)).toBeInTheDocument();
  });

  it('too many readings in an hour, or others being read: one clear line, the form stays', async () => {
    show([]);
    fireEvent.click(await screen.findByRole('button', { name: COPY.addLink }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox', { name: COPY.urlField }), { target: { value: 'example.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Which job\?/ }));
    fireEvent.click(await within(dialog).findByRole('option', { name: COPY.allJobs }));
    for (const [error, line] of [[apiError(429), COPY.tooManyReads], [apiError(409, { error: 'queue_full', max_waiting: 3 }), COPY.queueFull]] as const) {
      api.addBotSourceLink.mockRejectedValueOnce(error);
      fireEvent.click(within(dialog).getByRole('button', { name: COPY.addLinkConfirm }));
      expect(await within(dialog).findByText(line)).toBeInTheDocument();
    }
  });
});

describe('reading', () => {
  it('nothing asks again while nothing is read; while something is, every 5 seconds, and one voice says what came', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = review();
    show([s, makeSource({ label: 'Quiet one', live: makeLive([makeSection()]) })]);
    await card('Careers page');
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(api.listBotSources).toHaveBeenCalledTimes(1);
    const again = within(await card('Careers page')).getByRole('button', { name: 'Read again: Careers page' });
    again.focus();
    fireEvent.click(again);
    // The button leaves while the page is read: focus stays with this source.
    await waitFor(() => expect(within(screen.getByRole('article', { name: 'Careers page' })).getByRole('button', { name: 'Review: Careers page' })).toHaveFocus());
    expect(said).toEqual([COPY.readingStarted]);
    const before = api.listBotSources.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(10_100));
    expect(api.listBotSources.mock.calls.length).toBe(before + 2);
    expect(said).toEqual([COPY.readingStarted]);
    db.finish(s.id, { sections: [makeSection({ title: 'New leave rule' })] });
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(said).toEqual([COPY.readingStarted, 'Careers page: read. Review it, then make it live.']);
    const after = api.listBotSources.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(api.listBotSources.mock.calls.length).toBe(after);
    expect(said).toHaveLength(2);
    // No second region that speaks: the page owns the only one.
    expect(document.querySelectorAll('[aria-live], [role="status"]')).toHaveLength(0);
  });

  it('a reading that failed is told with its reason', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = makeSource({ label: 'Careers page', read: { ...IDLE, state: 'reading' } });
    show([s]);
    await card('Careers page');
    db.finish(s.id, { code: 'not_found' });
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(said).toEqual([expect.stringMatching(/^Careers page: could not be read\. The site says this page does not exist/)]);
  });
});

describe('the review', () => {
  const long = () => 'a'.repeat(120);

  it('S9, S10, S11: the reminder, held lines struck through with words, hidden and locked sections', async () => {
    const s = makeSource({
      label: 'About us page',
      waiting: makeVersion([
        makeSection({ title: 'Insurance', use: false, held: [{ text: 'Sum insured 5,00,000', reason: 'money' }, { text: 'Kuch naya', reason: 'later_reason' }] }),
        makeSection({ title: 'Closed answer', use: false, hidden: true }),
        makeSection({ title: 'Call us on 12345', use: false, locked: true, lock_reason: 'contact' }),
        makeSection({ title: 'Prices', use: false, body: null, locked: true, held: [{ text: 'Fee 10,000', reason: 'money' }] }),
        makeSection({ title: long() }),
      ]),
    });
    const { container } = show([s], { open: s });
    expect(await screen.findByText(COPY.reminder)).toBeInTheDocument();
    const item = (name: string) => within(screen.getByRole('heading', { level: 3, name }).closest('li') as HTMLElement);
    const insurance = item('Insurance');
    expect(insurance.getByRole('switch', { name: 'Insurance' })).not.toBeChecked();
    expect(insurance.getByRole('switch')).toHaveAccessibleDescription(COPY.heldRest);
    expect(insurance.getByText('Held back (mentions money, a fee or a bond):')).toBeInTheDocument();
    expect(insurance.getByText('Held back (candidates should not be told this):')).toBeInTheDocument();
    expect(insurance.getByText('Sum insured 5,00,000').tagName).toBe('DEL');
    expect(item('Closed answer').getByText(COPY.hiddenBadge)).toBeInTheDocument();
    expect(item('Closed answer').getByRole('switch')).not.toBeChecked();
    expect(item('Call us on 12345').queryByRole('switch')).toBeNull();
    expect(item('Call us on 12345').getByText(/^Cannot be used: phone number, email/)).toHaveTextContent(COPY.writeNote);
    expect(item('Prices').getByText(new RegExp(`^${COPY.allHeld}`))).toBeInTheDocument();
    expect(screen.queryByText(/later_reason|use it anyway/i)).toBeNull();
    // Only sections with held lines.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Only sections with held lines (2)' }));
    expect(screen.getAllByRole('heading', { level: 3 }).filter((h) => h.id.startsWith('bk-section-')).map((h) => h.textContent)).toEqual(['Insurance', 'Prices']);
    await expect(container).toHaveNoViolations();
  });

  it('S32: a table about pay cannot be used, and nothing leads staff to switch it on', async () => {
    const s = makeSource({ label: 'Handbook', waiting: makeVersion([
      makeSection({ title: 'Grades (table)', use: false, body: null, locked: true, lock_reason: 'money', judged: null, held: [{ text: 'Grade | Monthly pay', reason: 'money' }, { text: 'A1 | 30,000', reason: 'money' }] }),
    ]) });
    show([s], { open: s });
    const item = within((await screen.findByRole('heading', { level: 3, name: 'Grades (table)' })).closest('li') as HTMLElement);
    expect(item.getByText(COPY.lockedBadge)).toBeInTheDocument();
    expect(item.queryByRole('switch')).toBeNull();
    expect(item.queryByText(COPY.heldRest)).toBeNull();
    expect(item.queryByText(COPY.notCheckedBadge)).toBeNull();
    expect(item.getByText('A1 | 30,000').tagName).toBe('DEL');
  });

  it('S39: what the second check says, in words, and what staff can do about it', async () => {
    const s = makeSource({ label: 'About us page', waiting: makeVersion([
      makeSection({ title: 'Desk', body: 'Nobody here has a fixed desk.', use: false, locked: true, lock_reason: 'jobs_differ', judged: ['place'] }),
      makeSection({ title: 'Shift', body: 'Phones open at 6:30 PM.', judged: ['hours'] }),
      makeSection({ title: 'Rounds', body: 'You talk to two people.', use: false, judged: ['interview'] }),
      makeSection({ title: 'Books', body: 'We like books.', use: false, judged: null }),
      makeSection({ title: 'Clubs', body: 'We have clubs.', use: false, locked: true, lock_reason: 'not_judged', judged: null }),
      makeSection({ title: 'Clean' }),
    ]) });
    const { container } = show([s], { open: s });
    await screen.findByText(COPY.reminder);
    const item = (name: string) => within(screen.getByRole('heading', { level: 3, name }).closest('li') as HTMLElement);
    // For all jobs: the text can be read, there is no switch, and the way out is said once.
    expect(item('Desk').getByText('Says something that differs from job to job')).toBeInTheDocument();
    expect(item('Desk').getByText('Nobody here has a fixed desk.')).toBeInTheDocument();
    expect(item('Desk').queryByRole('switch')).toBeNull();
    expect(item('Desk').getByText('Cannot be used: jobs differ. Write a note for this job, or add this source for one job.')).toBeInTheDocument();
    // For one job: only a mark.
    expect(item('Shift').getByText(COPY.jobToJobBadge)).toBeInTheDocument();
    expect(item('Shift').getByRole('switch')).toBeChecked();
    // Interview: off, with a warning at the switch.
    expect(item('Rounds').getByText(COPY.interviewBadge)).toBeInTheDocument();
    expect(item('Rounds').getByRole('switch')).toHaveAccessibleDescription(COPY.interviewNote);
    // Not judged: visible, and never blocked.
    expect(item('Books').getByText('Not checked yet, read it yourself')).toBeInTheDocument();
    expect(item('Books').getByRole('switch')).toHaveAccessibleDescription(COPY.notCheckedNote);
    fireEvent.click(item('Books').getByRole('switch'));
    await waitFor(() => expect(item('Books').getByRole('switch')).toBeChecked());
    // S46, for all jobs: it stays off, and staff see how to have it checked.
    expect(item('Clubs').getByText('Not checked yet')).toBeInTheDocument();
    expect(item('Clubs').queryByRole('switch')).toBeNull();
    expect(item('Clubs').queryByText(COPY.lockedBadge)).toBeNull();
    expect(item('Clubs').getByText(COPY.mustCheckNote)).toBeInTheDocument();
    expect(item('Clean').queryByText(COPY.notCheckedBadge)).toBeNull();
    await expect(container).toHaveNoViolations();
  });

  it('S7: a source for all jobs says what it is not used for, in the review and when it is live; one for one job does not', async () => {
    const one = { all_jobs: false, job_mapping_id: JOB_A, job_title: 'Inside Sales Associate' };
    const shapes: Array<[Partial<Source>, boolean]> = [
      [{ waiting: makeVersion([makeSection()]) }, true],
      [{ live: makeLive([makeSection()]) }, true],
      [{ ...one, waiting: makeVersion([makeSection()]) }, false],
      [{ ...one, live: makeLive([makeSection()]) }, false],
    ];
    for (const [over, told] of shapes) {
      const s = makeSource(over);
      const view = show([s], { open: s });
      await screen.findByRole('heading', { level: 3, name: 'Health insurance' });
      expect(screen.queryAllByText(COPY.allJobsRule)).toHaveLength(told ? 1 : 0);
      view.unmount();
    }
  });

  it('200 held lines: five are shown, the rest on request', async () => {
    const s = makeSource({ waiting: makeVersion([makeSection({ title: 'Prices', use: false, held: Array.from({ length: 200 }, (_, i) => ({ text: `Row ${i}`, reason: 'money' })) })]) });
    show([s], { open: s });
    const more = await screen.findByRole('button', { name: 'Show all 200 held lines' });
    expect(document.querySelectorAll('del')).toHaveLength(5);
    fireEvent.click(more);
    expect(document.querySelectorAll('del')).toHaveLength(200);
    expect(more).toHaveAttribute('aria-expanded', 'true');
  });

  it('S17: Make live sends the version id and version on the screen, never freshly loaded ones', async () => {
    const s = review();
    show([s], { open: s });
    const seen = s.waiting?.version_id;
    fireEvent.click(await screen.findByRole('button', { name: COPY.makeLive }));
    const dialog = await screen.findByRole('dialog', { name: COPY.makeLiveTitle });
    expect(dialog).toHaveAccessibleDescription('Christy and Lexy can answer from 2 sections (84 characters) for all jobs, from the next reply.');
    // The page is read again while the question is open.
    db.finish(s.id, { sections: [makeSection({ title: 'Changed under the reader' })] });
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.makeLive }));
    expect(await screen.findByRole('heading', { level: 3, name: 'Changed under the reader' })).toBeInTheDocument();
    expect(api.makeBotSourceLive).toHaveBeenCalledTimes(1);
    expect(api.makeBotSourceLive).toHaveBeenCalledWith(s.id, { waiting_version_id: seen, expected_version: 1 });
    expect(within(bar()).getByRole('alert')).toHaveTextContent(COPY.readDuring);
    expect(db.find(s.id)?.live).toBeNull();
    expect(said).toContain(COPY.readDuring);
  });

  it('makes it live, says so, and focus goes to the name of the source', async () => {
    const s = review();
    show([s], { open: s });
    const make = await screen.findByRole('button', { name: COPY.makeLive });
    make.focus();
    fireEvent.click(make);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: COPY.makeLive }));
    await waitFor(() => expect(bar()).toBeNull());
    expect(said).toEqual([COPY.madeLive]);
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Careers page' })).toHaveFocus());
    // Read-only now, with the words and the last changes.
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getByText(/Sample Admin made it live \(2 sections, 84 characters\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: COPY.changeSections })).toBeInTheDocument();
  });

  it('S22: made live while sources are off, it is ready, not live', async () => {
    const s = review();
    show([s], { open: s, switches: { enabled: false } });
    fireEvent.click(await screen.findByRole('button', { name: COPY.makeLive }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleDescription(/once sources are switched on\.$/);
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.makeLive }));
    await waitFor(() => expect(said).toEqual([COPY.madeReady]));
    expect(await screen.findByText('Ready (sources are off)')).toBeInTheDocument();
  });

  it('switches of one source are sent one after the other, each with the version before it, and show at once', async () => {
    const s = review();
    show([s], { open: s });
    const [leave, laptop] = await screen.findAllByRole('switch');
    const waiting: Array<() => void> = [];
    api.setBotSourceSection.mockImplementation((id: string, sid: string, b) => new Promise((resolve) => waiting.push(() => resolve(answer(db.section(id, sid, b))))));
    leave.focus();
    fireEvent.click(leave);
    fireEvent.click(laptop);
    fireEvent.click(laptop);
    fireEvent.click(laptop);
    expect(leave).not.toBeChecked();
    expect(laptop).not.toBeChecked();
    expect(leave).toHaveFocus();
    expect(api.setBotSourceSection).toHaveBeenCalledTimes(1);
    expect(within(bar()).getByText(COPY.saving)).toBeInTheDocument();
    expect(within(bar()).getByRole('button', { name: COPY.makeLive })).toBeDisabled();
    await act(async () => waiting.shift()?.());
    // Three presses on one switch are one save: the last.
    await waitFor(() => expect(api.setBotSourceSection).toHaveBeenCalledTimes(2));
    await act(async () => waiting.shift()?.());
    await waitFor(() => expect(within(bar()).getByText(COPY.nothingOn)).toBeInTheDocument());
    const version = s.waiting?.version_id;
    expect(api.setBotSourceSection.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [db.find(s.id)?.waiting?.sections[0].id, { use: false, waiting_version_id: version, expected_version: 1 }],
      [db.find(s.id)?.waiting?.sections[1].id, { use: false, waiting_version_id: version, expected_version: 2 }],
    ]);
    // All sections off: Make live is off, with the reason.
    expect(within(bar()).getByRole('button', { name: COPY.makeLive })).toBeDisabled();
    expect(within(bar()).getByRole('button', { name: COPY.makeLive })).toHaveAccessibleDescription(COPY.nothingOn);
  });

  it('a switch pressed just before leaving is still saved', async () => {
    const s = review();
    show([s], { open: s });
    const [leave, laptop] = await screen.findAllByRole('switch');
    fireEvent.click(leave);
    fireEvent.click(laptop);
    fireEvent.click(screen.getByRole('button', { name: COPY.back }));
    await waitFor(() => expect(db.find(s.id)?.waiting?.sections.map((x) => x.use)).toEqual([false, false]));
    expect(within(await card('Careers page')).getByRole('button', { name: 'Review: Careers page' })).toHaveFocus();
  });

  it('changed by another admin: the switch goes back, the source is loaded again, and it is said', async () => {
    const s = review();
    show([s], { open: s });
    const [leave, laptop] = await screen.findAllByRole('switch');
    const other = db.find(s.id) as Source;
    other.version = 7;
    (other.waiting as NonNullable<Source['waiting']>).sections[1].use = false;
    fireEvent.click(leave);
    expect(await within(bar()).findByRole('alert')).toHaveTextContent(COPY.conflict);
    await waitFor(() => expect(laptop).not.toBeChecked());
    expect(leave).toBeChecked();
    // The next press carries the new version.
    fireEvent.click(leave);
    await waitFor(() => expect(api.setBotSourceSection).toHaveBeenLastCalledWith(s.id, expect.any(String), expect.objectContaining({ expected_version: 7 })));
  });

  it('S1: over the limit: the numbers, and Make live is off until sections are switched off', async () => {
    const big = makeSource({ label: 'Handbook', live: makeLive([makeSection({ title: 'T', body: 'x'.repeat(899) })]) });
    const s = makeSource({ label: 'Careers page', bot: 'lexy', waiting: makeVersion([makeSection({ title: 'A', body: 'y'.repeat(99) }), makeSection({ title: 'B', body: 'z'.repeat(49) })]) });
    show([big, s], { open: s, max: 1000 });
    const text = 'Too much text for Lexy, all jobs: 1,050 characters, and 1,000 is the most. This source has 150. Switch sections off, or archive another source.';
    expect(await within(await waitFor(() => bar() ?? Promise.reject(new Error('no bar')))).findByText(text)).toBeInTheDocument();
    expect(within(bar()).getByRole('button', { name: COPY.makeLive })).toBeDisabled();
    expect(within(bar()).getByRole('meter')).toHaveAttribute('aria-valuetext', COPY.overWords);
    fireEvent.click(screen.getByRole('switch', { name: 'B' }));
    await waitFor(() => expect(within(bar()).getByRole('button', { name: COPY.makeLive })).toBeEnabled());
    expect(within(bar()).getByText(/Lexy, all jobs: 1,000 of 1,000 characters/)).toBeInTheDocument();
  });

  it('S1: the server refuses over the limit (another admin was faster): its numbers are shown', async () => {
    const s = review();
    show([s], { open: s });
    api.makeBotSourceLive.mockRejectedValue(apiError(409, { error: 'over_limit', reason: 'live_chars', bot: 'christy', job_mapping_id: null, job_title: null, chars: 25100, this_source_chars: 83, max_chars: 24000 }));
    fireEvent.click(await screen.findByRole('button', { name: COPY.makeLive }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: COPY.makeLive }));
    expect(await within(bar()).findByRole('alert')).toHaveTextContent('25,100 characters, and 24,000 is the most. This source has 83.');
  });

  it('S16: a changed page: new and changed first, what is gone, and the text in use now', async () => {
    const s = makeSource({
      label: 'Careers page',
      live: makeLive([makeSection({ title: 'Leave', body: 'Old leave text.' }), makeSection({ title: 'Cab' })]),
      waiting: makeVersion([makeSection({ title: 'Same one' }), makeSection({ title: 'Leave', body: 'New leave text.', mark: 'changed' }), makeSection({ title: 'Hybrid', mark: 'new', use: false })]),
    });
    const seen = s.waiting?.version_id;
    show([s], { open: s });
    expect(await screen.findByRole('heading', { level: 3, name: /^New or changed 2$/ })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['Leave', 'Hybrid', 'Same one']);
    expect(screen.getByText('No longer on the page: Cab')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: COPY.textNow }));
    expect(screen.getByText('Old leave text.')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(bar()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: COPY.newText }));
    // Keep the old text, until the next change.
    fireEvent.click(within(bar()).getByRole('button', { name: COPY.keepOld }));
    const dialog = await screen.findByRole('dialog', { name: COPY.keepOldTitle });
    expect(dialog).toHaveAccessibleDescription(/^Christy and Lexy go on with the text from 14 Sep 2026\. The new text is thrown away\./);
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.keepOld }));
    await waitFor(() => expect(bar()).toBeNull());
    expect(api.keepOldBotSource).toHaveBeenCalledWith(s.id, { waiting_version_id: seen, expected_version: 1 });
    expect(said).toEqual([COPY.keptOld]);
  });

  it('a live source: Change sections makes a copy, the bots keep the live text, and the copy can be discarded', async () => {
    const s = makeSource({ label: 'About us page', live: makeLive([makeSection({ title: 'Leave' })]) });
    show([s], { open: s });
    fireEvent.click(await screen.findByRole('button', { name: COPY.changeSections }));
    expect(await screen.findByRole('switch', { name: 'Leave' })).toBeChecked();
    expect(api.editLiveBotSource).toHaveBeenCalledWith(s.id, 1);
    expect(said).toEqual([COPY.editing]);
    expect(screen.getByText(COPY.editsWaiting)).toBeInTheDocument();
    fireEvent.click(within(bar()).getByRole('button', { name: COPY.discard }));
    const dialog = await screen.findByRole('dialog', { name: COPY.discardTitle });
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.discard }));
    await waitFor(() => expect(bar()).toBeNull());
    expect(said).toEqual([COPY.editing, COPY.discarded]);
  });

  it('S17: the page is read again during the review: the new text, a notice, one announcement', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = review();
    show([s], { open: s });
    await screen.findByRole('switch', { name: 'Leave' });
    fireEvent.click(screen.getByRole('button', { name: 'Read again: Careers page' }));
    await waitFor(() => expect(screen.getByText(/^Reading it again\./)).toBeInTheDocument());
    db.finish(s.id, { sections: [makeSection({ title: 'Fresh section' })] });
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(await screen.findByRole('switch', { name: 'Fresh section' })).toBeInTheDocument();
    expect(screen.getByText(COPY.readDuring)).toBeInTheDocument();
    expect(said.filter((x) => x === COPY.readDuring)).toHaveLength(1);
  });

  it('S36: the notice about new text goes when no text waits any more', async () => {
    const s = makeSource({ label: 'Careers page', live: makeLive([makeSection({ title: 'Leave' })]), waiting: makeVersion([makeSection({ title: 'Leave', body: 'New words.' })]) });
    show([s], { open: s });
    fireEvent.click(await screen.findByRole('button', { name: COPY.makeLive }));
    const ask = await screen.findByRole('dialog', { name: COPY.makeLiveTitle });
    db.finish(s.id, { sections: [makeSection({ title: 'Fresh section' })] });
    fireEvent.click(within(ask).getByRole('button', { name: COPY.makeLive }));
    // The refusal says the same words before the new text is on the screen: wait for the text itself.
    expect(await screen.findByRole('switch', { name: 'Fresh section' })).toBeInTheDocument();
    expect(screen.getAllByText(COPY.readDuring).length).toBeGreaterThan(0);
    fireEvent.click(within(bar()).getByRole('button', { name: COPY.keepOld }));
    const dialog = await screen.findByRole('dialog', { name: COPY.keepOldTitle });
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.keepOld }));
    await waitFor(() => expect(bar()).toBeNull());
    // A later look at the same source starts without the old notice.
    fireEvent.click(await screen.findByRole('button', { name: COPY.changeSections }));
    await waitFor(() => expect(bar()).not.toBeNull());
    expect(screen.queryByText(COPY.readDuring)).toBeNull();
  });

  it('S21: the job is gone: Make live is off until the job is chosen', async () => {
    const s = makeSource({ all_jobs: false, job_mapping_id: JOB_B, job_removed: true, waiting: makeVersion([makeSection()]) });
    show([s], { open: s });
    const make = await screen.findByRole('button', { name: COPY.makeLive });
    expect(make).toBeDisabled();
    expect(make).toHaveAccessibleDescription(COPY.jobFirst);
    expect(screen.getByText(COPY.jobRemoved)).toBeInTheDocument();
  });

  it('a long page says that only its first sections are kept', async () => {
    const s = makeSource({ waiting: makeVersion(Array.from({ length: 60 }, (_, i) => makeSection({ title: `Section ${i}` })), { cut: true }) });
    show([s], { open: s });
    expect(await screen.findByText('This page is long. Only the first 60 sections are kept.')).toBeInTheDocument();
    expect(screen.getAllByRole('switch')).toHaveLength(60);
  });

  it('a source somebody deleted: back to the list, with a line', async () => {
    const s = review();
    show([makeSource({ label: 'Other', live: makeLive([makeSection()]) })], { open: s });
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.sourceGone);
    expect(await card('Other')).toBeInTheDocument();
  });

  it('a source that cannot be loaded says so and can be asked again', async () => {
    const s = review();
    api.getBotSource.mockRejectedValueOnce(apiError(500));
    show([s], { open: s });
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.openFailed);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('switch', { name: 'Leave' })).toBeInTheDocument();
  });

  it('archived from its own page: back to the list, focus on "Add link"', async () => {
    const s = review();
    show([s], { open: s });
    fireEvent.click(await screen.findByRole('button', { name: 'Archive: Careers page' }));
    const dialog = await screen.findByRole('dialog', { name: COPY.archiveTitle });
    expect(dialog).toHaveAccessibleDescription(COPY.archiveNotInUse);
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.archive }));
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.addLink })).toHaveFocus());
    expect(said).toEqual([COPY.archivedNotInUse]);
  });
});
