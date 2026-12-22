/**
 * The WhatsApp page (M052 design 6.2). Pins: roles (admin flips switches, viewer reads,
 * interviewer is refused with nothing requested), every switch asks first and says in one line what it does, version
 * conflicts reload, loading / empty / error / not-there-yet / no-permission states, chats open in a
 * side panel, questions become answers, answers refuse links and contact details before the API
 * does, the Invite tab offers screening jobs only (ruling R4) and sends after a confirmation, long
 * names wrap, keyboard tabs, axe. Every person, job and message here is invented.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api-client';
import type {
  WhatsappConversation,
  WhatsappConversationListItem,
  WhatsappOverview,
} from '../lib/whatsapp';
import { optionsOf, pickOption } from '../components/design/__tests__/helpers';
import { ADMIN, INTERVIEWER, VIEWER, signedIn } from '../test/signed-in';

const fns = vi.hoisted(() => ({
  getWhatsappOverview: vi.fn(),
  setWhatsappSwitch: vi.fn(),
  listWhatsappConversations: vi.fn(),
  getWhatsappConversation: vi.fn(),
  markWhatsappConversationDone: vi.fn(),
  listWhatsappQuestions: vi.fn(),
  dismissWhatsappQuestion: vi.fn(),
  listWhatsappAnswers: vi.fn(),
  createWhatsappAnswer: vi.fn(),
  updateWhatsappAnswer: vi.fn(),
  archiveWhatsappAnswer: vi.fn(),
  inviteToLexy: vi.fn(),
  listLexyEligible: vi.fn(),
  inviteLexyAgain: vi.fn(),
  addLexyTestNumber: vi.fn(),
  clearLexyTestNumbers: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  // M054 (and M053's tap switch)
  getWhatsappReplyState: vi.fn(),
  sendWhatsappReply: vi.fn(),
  handBackWhatsappChat: vi.fn(),
  getWhatsappStaffReplySettings: vi.fn(),
  setWhatsappStaffReplySwitch: vi.fn(),
  setWhatsappTapSwitch: vi.fn(),
}));

vi.mock('../api', async () => ({ api: fns, ApiError: (await import('../lib/api-client')).ApiError }));
vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);

import { WhatsAppPage } from './WhatsAppPage';

const SALES_JOB = '00000000-0000-4000-8000-00000000a001';
const AI_JOB = '00000000-0000-4000-8000-00000000a002';
const LINK_1 = '00000000-0000-4000-8000-00000000b001';
const LINK_2 = '00000000-0000-4000-8000-00000000b002';
const LINK_3 = '00000000-0000-4000-8000-00000000b003';
const LONG_NAME = 'Venkatanarasimharajuvaripeta Subrahmanyam Lakshminarayanaswamy Chakravarthy';

function overview(over: Partial<WhatsappOverview> = {}): WhatsappOverview {
  return {
    switches: {
      christy: { warm: false, cold: false, tests: false, paused: false, pause_reason: null, cold_rule_in_force: false },
      lexy: { manual: false, auto: false, auto_held: false, auto_held_reason: null, auto_held_at: null, test_numbers_count: 0 },
      version: 7,
    },
    sender: { healthy: true, last_beat_at: '2026-12-18T05:00:00Z' },
    config: { can_send: true, webhook: true, chat_enabled: true, public_booking_on: true, lexy_reminder_on: true },
    today: { total_cap: 200, used: 12, christy: { warm: 5, cold: 3 }, lexy: { invites: 4, reminders: 0 }, lexy_cap: 100, reserve: 100 },
    needs_team: 2,
    open_questions: 3,
    jobs_without_r1: [],
    caller: { role: 'admin', can_switch: true, can_invite: true, can_edit_answers: true },
    ...over,
  };
}

const VIEWER_CALLER = { role: 'viewer' as const, can_switch: false, can_invite: false, can_edit_answers: false };

function chatItem(over: Partial<WhatsappConversationListItem> = {}): WhatsappConversationListItem {
  return {
    thread_id: '00000000-0000-4000-8000-00000000c001',
    candidate_id: '00000000-0000-4000-8000-00000000d001',
    name: 'Ritika Made-Up',
    job_title: 'Inside Sales Associate',
    bot: 'lexy',
    lane: 'lexy',
    state: 'talking',
    needs_team: true,
    last_activity_at: '2026-12-18T04:30:00Z',
    last_from: 'candidate',
    ...over,
  };
}

function conversation(): WhatsappConversation {
  return {
    thread: {
      id: '00000000-0000-4000-8000-00000000c001',
      bot: 'lexy',
      lane: 'lexy',
      candidate_id: '00000000-0000-4000-8000-00000000d001',
      name: 'Ritika Made-Up',
      job_title: 'Inside Sales Associate',
      state: 'talking',
      needs_team: true,
      opted_out: false,
    },
    invite: {
      id: '00000000-0000-4000-8000-00000000e001',
      state: 'talking',
      source: 'auto_r1',
      refused_code: null,
      requested_at: '2026-12-18T03:00:00Z',
      invite_sent_at: '2026-12-18T03:01:00Z',
      reminder_sent_at: null,
      link_sent_at: null,
      booked_at: null,
      closed_reason: null,
      closed_at: null,
      can_invite_again: false,
    },
    messages: [
      { id: 'm1', at: '2026-12-18T03:01:00Z', from: 'lexy', kind: 'template', text: 'Hi Ritika, this is Lexy, from Interview Kickstart.', status: 'read' },
      { id: 'm2', at: '2026-12-18T04:30:00Z', from: 'candidate', kind: 'text', text: 'what is the salary? <b>now</b>', status: null },
    ],
    window_open_until: '2026-12-19T04:30:00Z',
  };
}

function renderPage(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/whatsapp${search}`]}>
      <WhatsAppPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  signedIn.me = ADMIN;
  fns.getWhatsappOverview.mockResolvedValue(overview());
  fns.listCandidateAshbyJobs.mockResolvedValue({
    jobs: [
      { id: SALES_JOB, name: 'Inside Sales Associate', status: 'enabled', role_id: 'r-1' },
      { id: AI_JOB, name: 'Program Advisor (AI Interview)', status: 'enabled', role_id: null },
    ],
  });
  fns.setWhatsappSwitch.mockResolvedValue({ status: 'ok', version: 8 });
  fns.listWhatsappConversations.mockResolvedValue({ items: [chatItem()], next_cursor: null });
  fns.getWhatsappConversation.mockResolvedValue(conversation());
  fns.markWhatsappConversationDone.mockResolvedValue({ status: 'ok' });
  fns.listWhatsappQuestions.mockResolvedValue({
    items: [
      {
        id: 'q-1',
        thread_id: 't-1',
        candidate_id: null,
        bot: 'lexy',
        job_mapping_id: SALES_JOB,
        job_title: 'Inside Sales Associate',
        topic: 'salary',
        text: 'Is there a joining bonus?',
        created_at: '2026-12-18T04:00:00Z',
      },
    ],
    next_cursor: null,
  });
  fns.dismissWhatsappQuestion.mockResolvedValue({ status: 'ok' });
  fns.listWhatsappAnswers.mockResolvedValue({
    items: [
      {
        id: 'a-1',
        bot: 'lexy',
        job_mapping_id: null,
        job_title: null,
        question: 'Is there a bond?',
        answer: 'No, there is no bond and no deposit.',
        status: 'active',
        version: 3,
        updated_at: '2026-12-17T10:00:00Z',
      },
    ],
    max_active: 200,
  });
  fns.createWhatsappAnswer.mockResolvedValue({ status: 'ok', id: 'a-2', version: 1 });
  fns.updateWhatsappAnswer.mockResolvedValue({ status: 'ok', id: 'a-1', version: 4 });
  fns.archiveWhatsappAnswer.mockResolvedValue({ status: 'ok', id: 'a-1', version: 4 });
  fns.listLexyEligible.mockResolvedValue({
    items: [
      { application_link_id: LINK_1, candidate_id: 'c-1', name: 'Arjun Made-Up', can_invite: true, code: null },
      { application_link_id: LINK_2, candidate_id: 'c-2', name: LONG_NAME, can_invite: true, code: null },
      { application_link_id: LINK_3, candidate_id: 'c-3', name: 'Meera Made-Up', can_invite: false, code: 'christy_in_progress' },
    ],
    next_cursor: null,
  });
  fns.getWhatsappReplyState.mockResolvedValue({
    can_reply: true,
    code: null,
    may_send: true,
    switch_on: true,
    bot: 'lexy',
    last_inbound_at: '2026-12-18T04:30:00Z',
    window_open_until: '2026-12-19T04:28:00Z',
    quiet_until: null,
    bot_quiet: false,
  });
  fns.sendWhatsappReply.mockResolvedValue({ status: 'ok', message_id: 'm-9', duplicate: false, quiet_until: '2026-12-19T05:00:00Z' });
  fns.handBackWhatsappChat.mockResolvedValue({ status: 'ok', changed: true });
  fns.getWhatsappStaffReplySettings.mockResolvedValue({ on: true, version: 7, can_send: true });
  fns.setWhatsappStaffReplySwitch.mockResolvedValue({ status: 'ok', version: 8 });
  fns.setWhatsappTapSwitch.mockResolvedValue({ status: 'ok', version: 8 });
  fns.inviteToLexy.mockResolvedValue({
    results: [
      { application_link_id: LINK_1, outcome: 'queued', code: null, invite_id: 'i-1' },
      { application_link_id: LINK_2, outcome: 'refused', code: 'no_mobile', invite_id: null },
    ],
  });
});

describe('WhatsAppPage: access and loading', () => {
  it('loading first, then the overview', async () => {
    let answer: (o: WhatsappOverview) => void = () => undefined;
    fns.getWhatsappOverview.mockReturnValue(new Promise<WhatsappOverview>((r) => { answer = r; }));
    renderPage();
    expect(screen.getByRole('heading', { name: 'WhatsApp', level: 1 })).toBeInTheDocument();
    expect(screen.getByText('Loading WhatsApp…')).toBeInTheDocument();
    answer(overview());
    expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: 'Christy' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Lexy' })).toBeInTheDocument();
  });

  it('no permission: says so and shows nothing else', async () => {
    fns.getWhatsappOverview.mockRejectedValue(new ApiError('forbidden', 403));
    renderPage();
    expect(await screen.findByText('Not available to your role')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  // Owner, 2026-12-22: the WhatsApp page is hidden from interviewers. Typing any of its addresses says so, and
  // the page asks the API nothing at all, whatever the API would answer.
  it.each(['', '?tab=chats', '?tab=questions', '?tab=answers', '?tab=invite'])('an interviewer at /whatsapp%s: not available to their role, and nothing is requested', async (search) => {
    signedIn.me = INTERVIEWER;
    renderPage(search);
    expect(screen.getByText('Not available to your role')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'WhatsApp' })).toBeInTheDocument();
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    for (const [name, fn] of Object.entries(fns)) expect(fn, name).not.toHaveBeenCalled();
  });

  it('an API without WhatsApp yet (404) says so plainly', async () => {
    fns.getWhatsappOverview.mockRejectedValue(new ApiError('not found', 404));
    renderPage();
    expect(await screen.findByText('WhatsApp is not set up here yet')).toBeInTheDocument();
  });

  it('a failure says so in words and can try again', async () => {
    fns.getWhatsappOverview.mockRejectedValueOnce(new ApiError('boom', 500));
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText("WhatsApp information couldn't load. Try again in a moment.")).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument();
  });

  it('never shows internal codes: refusal and state codes come out in words', async () => {
    renderPage('?tab=invite');
    const user = userEvent.setup();
    await screen.findByLabelText(/^Job/);
    await pickOption(user, /^Job/, 'Inside Sales Associate');
    expect(await screen.findByText('Waiting for Christy to finish')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/christy_in_progress|lexy_manual|auto_r1|_/);
  });
});

describe('WhatsAppPage: switches', () => {
  it('admin: each switch asks first, says in one line what it does, then sends the version read', async () => {
    const user = userEvent.setup();
    renderPage();
    const manual = await screen.findByRole('switch', { name: 'Lexy invites by hand' });
    expect(manual).toHaveAttribute('aria-checked', 'false');
    await user.click(manual);
    const dialog = screen.getByRole('dialog', { name: 'Switch on: Lexy invites by hand?' });
    expect(within(dialog).getByText('Staff can invite candidates to the AI interview on WhatsApp from HIKU.')).toBeInTheDocument();
    expect(fns.setWhatsappSwitch).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    expect(fns.setWhatsappSwitch).toHaveBeenCalledWith('lexy_manual', true, 7);
    expect(await screen.findByText('Lexy invites by hand is now on.')).toBeInTheDocument();
    await waitFor(() => expect(fns.getWhatsappOverview).toHaveBeenCalledTimes(2));
  });

  it('cancel changes nothing', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('switch', { name: 'Lexy invites on R1' }));
    expect(screen.getByText(/People already in R1 are not invited\./)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fns.setWhatsappSwitch).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('someone else changed it first (409): says so and reads the overview again', async () => {
    fns.setWhatsappSwitch.mockRejectedValue(new ApiError('version_conflict', 409, 'version_conflict'));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('switch', { name: 'Hello Christy message' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText(/Someone else changed this a moment ago/)).toBeInTheDocument();
    await waitFor(() => expect(fns.getWhatsappOverview).toHaveBeenCalledTimes(2));
  });

  it('a refused switch explains why in words', async () => {
    fns.setWhatsappSwitch.mockRejectedValue(new ApiError('refused', 422, 'refused'));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('switch', { name: 'New Lead question' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText(/This switch cannot change right now/)).toBeInTheDocument();
  });

  it('the refusal code comes out as its own sentence, never as the code', async () => {
    const refused = new ApiError('refused', 422, 'refused');
    refused.refusal = 'sender_not_running';
    fns.setWhatsappSwitch.mockRejectedValue(refused);
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('switch', { name: 'Hello Christy message' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText('WhatsApp is not sending yet, so this switch cannot go on. It can once WhatsApp is connected and sending.')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('sender_not_running');
  });

  it('viewer: states as words, no switch to flip', async () => {
    signedIn.me = VIEWER;
    fns.getWhatsappOverview.mockResolvedValue(overview({ caller: VIEWER_CALLER }));
    renderPage();
    await screen.findByRole('heading', { name: 'Lexy' });
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    expect(screen.getAllByText('Off').length).toBeGreaterThan(3);
  });

  it('the burst hold, missing setup and jobs without R1 are said plainly', async () => {
    fns.getWhatsappOverview.mockResolvedValue(
      overview({
        switches: {
          ...overview().switches,
          lexy: { manual: true, auto: true, auto_held: true, auto_held_reason: 'burst', auto_held_at: '2026-12-18T05:00:00Z', test_numbers_count: 2 },
        },
        config: { can_send: false, webhook: false, chat_enabled: false, public_booking_on: false, lexy_reminder_on: false },
        jobs_without_r1: [{ job_mapping_id: SALES_JOB, job_title: LONG_NAME }],
      }),
    );
    renderPage();
    expect(await screen.findByText(/paused by themselves: many candidates entered R1 at once/)).toBeInTheDocument();
    expect(screen.getByText(/WhatsApp is not connected yet/)).toBeInTheDocument();
    expect(screen.getByText(/booking page is not open/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Jobs where Lexy cannot see R1' })).toBeInTheDocument();
    // Fix round F11: where to fix it, exactly (the AI Interview plans are now in that stage list).
    expect(screen.getByText(
      'Lexy\'s invites on R1 skip these jobs until an admin labels their R1 stage as R1 in Ashby Live Jobs, under Stages. A stage named exactly R1 in Ashby is found by itself.',
    )).toBeInTheDocument();
    expect(screen.getByText(LONG_NAME).className).toMatch(/overflow-wrap:anywhere/);
    expect(screen.getByRole('switch', { name: 'Lexy invites on R1' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/2 of 10/)).toBeInTheDocument();
  });

  it('fix round minor 6: an admin\'s pause is not shown as a sending fault; the system\'s pause is', async () => {
    const paused = (reason: string) => overview({ switches: { ...overview().switches, christy: { ...overview().switches.christy, paused: true, pause_reason: reason } } });
    fns.getWhatsappOverview.mockResolvedValue(paused('operator'));
    const first = renderPage();
    expect(await screen.findByText('Paused by an admin.')).toBeInTheDocument();
    expect(screen.queryByText(/Paused by the system after a sending problem/)).toBeNull();
    first.unmount();
    fns.getWhatsappOverview.mockResolvedValue(paused('account_error'));
    renderPage();
    expect(await screen.findByText(/Paused by the system after a sending problem/)).toBeInTheDocument();
  });

  it('test numbers: a wrong number is refused before the API; a right one is sent with the version', async () => {
    const user = userEvent.setup();
    fns.addLexyTestNumber.mockResolvedValue({ status: 'ok', count: 1, version: 8 });
    renderPage();
    const field = await screen.findByLabelText('Add a test number');
    await user.type(field, '12345');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('Type an Indian mobile number as +91 and ten digits.')).toBeInTheDocument();
    expect(fns.addLexyTestNumber).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, '+91 98765 43210');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(fns.addLexyTestNumber).toHaveBeenCalledWith('+919876543210', 7);
  });

  it('has no axe violations', async () => {
    const { container } = renderPage();
    await screen.findByRole('heading', { name: 'Lexy' });
    await expect(container).toHaveNoViolations();
  });
});

describe('WhatsAppPage: chats', () => {
  it('lists chats without message text and opens one in a side panel', async () => {
    const user = userEvent.setup();
    renderPage('?tab=chats');
    const row = await screen.findByRole('button', { name: 'Ritika Made-Up' });
    expect(screen.getByText('Chatting now')).toBeInTheDocument();
    expect(screen.queryByText(/joining bonus|salary/)).toBeNull();
    await user.click(row);
    const panel = await screen.findByRole('dialog', { name: 'Ritika Made-Up' });
    expect(await within(panel).findByText('what is the salary? <b>now</b>')).toBeInTheDocument();
    expect(panel.querySelector('b')).toBeNull();
    expect(within(panel).getByText('Entered R1 in Ashby')).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'Open the candidate page' })).toHaveAttribute('href', '/candidates/00000000-0000-4000-8000-00000000d001');
    await user.click(within(panel).getByRole('button', { name: 'Mark done' }));
    expect(fns.markWhatsappConversationDone).toHaveBeenCalledWith('00000000-0000-4000-8000-00000000c001');
  });

  it('final round: a refused invite says why in the side panel; Christy busy never reads "Did not book in time"', async () => {
    const c = conversation();
    fns.getWhatsappConversation.mockResolvedValue({
      ...c,
      invite: { ...c.invite!, state: 'refused', refused_code: 'not_sent_christy_busy', invite_sent_at: null, closed_reason: 'refused', closed_at: '2026-12-21T03:00:00Z' },
    });
    const user = userEvent.setup();
    renderPage('?tab=chats');
    await user.click(await screen.findByRole('button', { name: 'Ritika Made-Up' }));
    const panel = await screen.findByRole('dialog', { name: 'Ritika Made-Up' });
    expect(await within(panel).findByText('Not sent: Christy was still working with this person')).toBeInTheDocument();
    expect(within(panel).queryByText('Did not book in time')).toBeNull();
  });

  it('filters by bot and status and name', async () => {
    const user = userEvent.setup();
    renderPage('?tab=chats');
    await screen.findByRole('button', { name: 'Ritika Made-Up' });
    await user.click(screen.getByRole('button', { name: 'Lexy' }));
    await screen.findByLabelText(/^Status/);
    await pickOption(user, /^Status/, /booked/i);
    await user.type(screen.getByLabelText('Candidate name'), 'Rit');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(fns.listWhatsappConversations).toHaveBeenLastCalledWith(
        { bot: 'lexy', state: 'booked', needsTeam: false, q: 'Rit' },
        expect.any(AbortSignal),
      ),
    );
  });

  it('empty and failed lists read plainly', async () => {
    fns.listWhatsappConversations.mockResolvedValueOnce({ items: [], next_cursor: null });
    const { unmount } = renderPage('?tab=chats');
    expect(await screen.findByText('No WhatsApp chats yet')).toBeInTheDocument();
    unmount();
    fns.listWhatsappConversations.mockRejectedValueOnce(new ApiError('boom', 500));
    renderPage('?tab=chats');
    expect(await screen.findByText("WhatsApp information couldn't load. Try again in a moment.")).toBeInTheDocument();
  });

  it('a viewer reads chats but cannot mark them done', async () => {
    signedIn.me = VIEWER;
    fns.getWhatsappOverview.mockResolvedValue(overview({ caller: VIEWER_CALLER }));
    const user = userEvent.setup();
    renderPage('?tab=chats');
    await user.click(await screen.findByRole('button', { name: 'Ritika Made-Up' }));
    const panel = await screen.findByRole('dialog', { name: 'Ritika Made-Up' });
    await within(panel).findByText('what is the salary? <b>now</b>');
    expect(within(panel).queryByRole('button', { name: 'Mark done' })).toBeNull();
  });

  it('M054: a TA replies from the side panel; the chat reloads and shows the message as sent by the team', async () => {
    const user = userEvent.setup();
    renderPage('?tab=chats');
    await user.click(await screen.findByRole('button', { name: 'Ritika Made-Up' }));
    const panel = await screen.findByRole('dialog', { name: 'Ritika Made-Up' });
    const box = await within(panel).findByRole('textbox', { name: 'Reply to Ritika Made-Up' });
    const c = conversation();
    fns.getWhatsappConversation.mockResolvedValue({
      ...c,
      messages: [
        ...c.messages,
        { id: 'm3', at: '2026-12-18T04:40:00Z', from: 'staff', kind: 'text', text: 'The salary is in the job post.\n\n- Priya, Interview Kickstart hiring team', status: 'queued', by: 'Priya', failure_code: null },
      ],
    });
    fns.getWhatsappReplyState.mockResolvedValue({
      can_reply: true, code: null, may_send: true, switch_on: true, bot: 'lexy',
      last_inbound_at: '2026-12-18T04:30:00Z', window_open_until: '2026-12-19T04:28:00Z', quiet_until: '2026-12-19T04:40:00Z', bot_quiet: true,
    });
    await user.type(box, 'The salary is in the job post.');
    await user.click(within(panel).getByRole('button', { name: 'Send' }));
    expect(fns.sendWhatsappReply).toHaveBeenCalledWith('00000000-0000-4000-8000-00000000c001', {
      text: 'The salary is in the job post.',
      client_key: expect.any(String),
      seen_until: '2026-12-18T04:30:00Z',
    });
    expect(await within(panel).findByText('Sent by Priya (team)')).toBeInTheDocument();
    expect(within(panel).getByText('Sending')).toBeInTheDocument();
    expect(await within(panel).findByText(/Lexy is paused on this chat until/)).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Hand back to the bot' })).toBeInTheDocument();
    expect(box).toHaveValue('');
    // The panel never blanked: the same box is still there.
    expect(within(panel).getByRole('textbox', { name: 'Reply to Ritika Made-Up' })).toBe(box);
  });

  it('M054: a viewer reads the chat but gets no reply box', async () => {
    signedIn.me = VIEWER;
    fns.getWhatsappOverview.mockResolvedValue(overview({ caller: VIEWER_CALLER }));
    fns.getWhatsappReplyState.mockResolvedValue({
      can_reply: false, code: null, may_send: false, switch_on: true, bot: 'lexy',
      last_inbound_at: '2026-12-18T04:30:00Z', window_open_until: '2026-12-19T04:28:00Z', quiet_until: null, bot_quiet: false,
    });
    const user = userEvent.setup();
    renderPage('?tab=chats');
    await user.click(await screen.findByRole('button', { name: 'Ritika Made-Up' }));
    const panel = await screen.findByRole('dialog', { name: 'Ritika Made-Up' });
    expect(await within(panel).findByText('Only TAs and admins can reply.')).toBeInTheDocument();
    expect(within(panel).queryByRole('textbox')).toBeNull();
  });

  it('M054: no reply API yet (404): the chat shows as before, with no box', async () => {
    fns.getWhatsappReplyState.mockRejectedValue(new ApiError('not_found', 404, 'not_found'));
    const user = userEvent.setup();
    renderPage('?tab=chats');
    await user.click(await screen.findByRole('button', { name: 'Ritika Made-Up' }));
    const panel = await screen.findByRole('dialog', { name: 'Ritika Made-Up' });
    await within(panel).findByText('what is the salary? <b>now</b>');
    await waitFor(() => expect(fns.getWhatsappReplyState).toHaveBeenCalled());
    expect(within(panel).queryByRole('textbox')).toBeNull();
    expect(within(panel).queryByText(/reply box couldn't load/)).toBeNull();
  });

  it('has no axe violations with the side panel open', async () => {
    const user = userEvent.setup();
    const { container } = renderPage('?tab=chats');
    await user.click(await screen.findByRole('button', { name: 'Ritika Made-Up' }));
    await screen.findByText('what is the salary? <b>now</b>');
    await expect(container).toHaveNoViolations();
  });
});

describe('WhatsAppPage: questions and approved answers', () => {
  it('a question becomes an answer, linked to the question', async () => {
    const user = userEvent.setup();
    renderPage('?tab=questions');
    expect(await screen.findByText('Is there a joining bonus?')).toBeInTheDocument();
    expect(screen.getByText('Pay')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add an answer' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an approved answer' });
    expect(within(dialog).getByLabelText(/^Question/)).toHaveValue('Is there a joining bonus?');
    await user.type(within(dialog).getByLabelText(/^Approved answer/), 'There is no joining bonus for this role.');
    await user.click(within(dialog).getByRole('button', { name: 'Add answer' }));
    expect(fns.createWhatsappAnswer).toHaveBeenCalledWith({
      bot: 'lexy',
      job_mapping_id: SALES_JOB,
      question: 'Is there a joining bonus?',
      answer: 'There is no joining bonus for this role.',
      question_id: 'q-1',
    });
  });

  it('dismiss', async () => {
    const user = userEvent.setup();
    renderPage('?tab=questions');
    await user.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(fns.dismissWhatsappQuestion).toHaveBeenCalledWith('q-1');
  });

  it('answers: a link, an email or a phone number is refused before the API', async () => {
    const user = userEvent.setup();
    renderPage('?tab=answers');
    expect(await screen.findByText('No, there is no bond and no deposit.')).toBeInTheDocument();
    expect(screen.getByText('1 of 200 answers in use.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add an answer' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an approved answer' });
    await user.type(within(dialog).getByLabelText(/^Question/), 'Where do I apply?');
    const answer = within(dialog).getByLabelText(/^Approved answer/);
    await user.type(answer, 'No');
    expect(within(dialog).getByText(/2 of 600 characters/)).toBeInTheDocument();
    for (const [text, line] of [
      ['Go to https://example.test/jobs', 'Remove the link. Lexy sends the booking link herself.'],
      ['Write to hr@example.test', 'Remove the email address.'],
      ['Call 98765 43210', 'Remove the phone number.'],
    ] as const) {
      await user.clear(answer);
      await user.type(answer, text);
      await user.click(within(dialog).getByRole('button', { name: 'Add answer' }));
      expect(within(dialog).getByText(line)).toBeInTheDocument();
    }
    expect(fns.createWhatsappAnswer).not.toHaveBeenCalled();
  });

  it('a refused answer says why: 200 in use', async () => {
    const tooMany = new ApiError('refused', 422, 'refused');
    tooMany.refusal = 'too_many';
    fns.createWhatsappAnswer.mockRejectedValueOnce(tooMany);
    const user = userEvent.setup();
    renderPage('?tab=answers');
    await user.click(await screen.findByRole('button', { name: 'Add an answer' }));
    const dialog = screen.getByRole('dialog', { name: 'Add an approved answer' });
    await user.type(within(dialog).getByLabelText(/^Question/), 'Is there a night shift?');
    await user.type(within(dialog).getByLabelText(/^Approved answer/), 'No, the role has day shifts only.');
    await user.click(within(dialog).getByRole('button', { name: 'Add answer' }));
    expect(await within(dialog).findByText('At most 200 answers can be in use. Archive one first, then add this one.')).toBeInTheDocument();
  });

  it('edit sends the version read; archive asks first', async () => {
    const user = userEvent.setup();
    renderPage('?tab=answers');
    await user.click(await screen.findByRole('button', { name: /^Edit the answer to: Is there a bond\?/ }));
    const dialog = screen.getByRole('dialog', { name: 'Edit approved answer' });
    const answer = within(dialog).getByLabelText(/^Approved answer/);
    await user.clear(answer);
    await user.type(answer, 'No bond.');
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(fns.updateWhatsappAnswer).toHaveBeenCalledWith('a-1', { bot: 'lexy', job_mapping_id: null, question: 'Is there a bond?', answer: 'No bond.' }, 3);
    await user.click(await screen.findByRole('button', { name: /^Archive the answer to/ }));
    expect(fns.archiveWhatsappAnswer).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('dialog', { name: 'Archive this answer?' })).getByRole('button', { name: 'Archive' }));
    expect(fns.archiveWhatsappAnswer).toHaveBeenCalledWith('a-1');
  });

  it('viewer: reads answers, cannot add or edit', async () => {
    signedIn.me = VIEWER;
    fns.getWhatsappOverview.mockResolvedValue(overview({ caller: VIEWER_CALLER }));
    renderPage('?tab=answers');
    await screen.findByText('No, there is no bond and no deposit.');
    expect(screen.queryByRole('button', { name: 'Add an answer' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
  });
});

describe('WhatsAppPage: invite', () => {
  it('screening jobs only (R4); who can be invited; confirmation with the message; results per person', async () => {
    fns.getWhatsappOverview.mockResolvedValue(overview({ switches: { ...overview().switches, lexy: { ...overview().switches.lexy, manual: true } } }));
    const user = userEvent.setup();
    renderPage('?tab=invite');
    await screen.findByLabelText(/^Job/);
    expect((await optionsOf(user, /^Job/)).some((o) => o.includes('Program Advisor (AI Interview)'))).toBe(false);
    await pickOption(user, /^Job/, 'Inside Sales Associate');
    expect(await screen.findByText('Arjun Made-Up')).toBeInTheDocument();
    expect(screen.getByText(LONG_NAME).className).toMatch(/overflow-wrap:anywhere/);
    expect(screen.getByRole('checkbox', { name: 'Select Meera Made-Up' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Select everyone who can be invited, up to 50' }));
    await user.click(screen.getByRole('button', { name: 'Send invites (2)' }));
    const dialog = screen.getByRole('dialog', { name: 'Invite 2 candidates to the AI interview' });
    expect(within(dialog).getByText(/for the Inside Sales Associate role: an online interview on Google Meet/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Send 2 invites' }));
    expect(fns.inviteToLexy).toHaveBeenCalledWith([LINK_1, LINK_2]);
    expect(await within(dialog).findByText('1 of 2 invites are on their way.')).toBeInTheDocument();
    const results = within(dialog).getByRole('list', { name: 'Result for each candidate' });
    expect(within(results).getByText('Arjun Made-Up')).toBeInTheDocument();
    expect(within(results).getByText('No Indian mobile number on the application')).toBeInTheDocument();
  });

  it('while invites by hand are off, sending is not offered', async () => {
    const user = userEvent.setup();
    renderPage('?tab=invite');
    expect(await screen.findByText(/Lexy invites by hand are switched off/)).toBeInTheDocument();
    await pickOption(user, /^Job/, 'Inside Sales Associate');
    await user.click(await screen.findByRole('checkbox', { name: 'Select Arjun Made-Up' }));
    expect(screen.getByRole('button', { name: 'Send invites (1)' })).toBeDisabled();
  });

  it('a viewer cannot invite', async () => {
    signedIn.me = VIEWER;
    fns.getWhatsappOverview.mockResolvedValue(overview({ caller: VIEWER_CALLER }));
    renderPage('?tab=invite');
    expect(await screen.findByText('Not available to your role')).toBeInTheDocument();
    expect(fns.listLexyEligible).not.toHaveBeenCalled();
  });

  it('has no axe violations with candidates listed', async () => {
    const user = userEvent.setup();
    const { container } = renderPage('?tab=invite');
    await screen.findByLabelText(/^Job/);
    await pickOption(user, /^Job/, 'Inside Sales Associate');
    await screen.findByText('Arjun Made-Up');
    await expect(container).toHaveNoViolations();
  });
});

describe('WhatsAppPage: keyboard', () => {
  it('arrow keys move between tabs and the URL keeps the tab', async () => {
    const user = userEvent.setup();
    renderPage();
    const overviewTab = await screen.findByRole('tab', { name: 'Overview' });
    overviewTab.focus();
    await user.keyboard('{ArrowRight}');
    const chats = screen.getByRole('tab', { name: 'Chats (2 need the team)' });
    expect(chats).toHaveAttribute('aria-selected', 'true');
    expect(chats).toHaveFocus();
    expect(await screen.findByRole('button', { name: 'Ritika Made-Up' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Questions to answer (3)' })).toBeInTheDocument();
  });
});
