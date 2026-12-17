/**
 * The candidate page's read-only WhatsApp panel (M050 W15).
 *
 * Pins: nothing drawn while the read runs or when there is no thread; never read or drawn for a shared
 * view-only visitor; 404 and access refusals draw nothing, other failures say so; one block per
 * application with lane, state and "Needs the hiring team"; messages are text (typed markup stays
 * characters); long words wrap; a hundred messages sit in a bounded, labelled, keyboard-scrollable
 * region; only the newest 200 drawn; axe. M052: Lexy chats, the invite button for interviewers and
 * admins only when the server says so, one quiet refusal line only while invites by hand are on, the
 * confirmation shows the exact message and the result stays on screen. All people and texts are invented.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../lib/api-client';
import type { WhatsappMessage, WhatsappThread } from '../../lib/whatsapp';

const read = vi.hoisted(() => vi.fn());
const readPanel = vi.hoisted(() => vi.fn());
const invite = vi.hoisted(() => vi.fn());
const shared = vi.hoisted(() => ({ value: false }));
const role = vi.hoisted(() => ({ value: 'interviewer' as 'admin' | 'interviewer' | 'viewer' | null }));
// M052: by default the api double is the older one (Christy's read only); the Lexy tests add the
// full panel read and the invite.
const full = vi.hoisted(() => ({ on: false }));

vi.mock('../../api', () => ({
  api: new Proxy({}, {
    get: (_t, key) => {
      if (key === 'getCandidateWhatsapp') return (...args: unknown[]) => read(...args);
      if (key === 'getCandidateWhatsappPanel') return full.on ? (...args: unknown[]) => readPanel(...args) : undefined;
      if (key === 'inviteToLexy') return (...args: unknown[]) => invite(...args);
      return undefined;
    },
  }),
}));
vi.mock('../../lib/auth', () => ({ useIsSharedViewer: () => shared.value, useAuthRole: () => role.value }));

import { WhatsAppPanel } from './WhatsAppPanel';

const CAND = '00000000-0000-4000-8000-0000000000aa';

function msg(i: number, over: Partial<WhatsappMessage> = {}): WhatsappMessage {
  return {
    id: `m-${i}`,
    at: new Date(Date.UTC(2026, 11, 16, 10, 0, i)).toISOString(),
    from: i % 2 === 0 ? 'christy' : 'candidate',
    kind: 'text',
    text: `Made up message ${i}`,
    status: i % 2 === 0 ? 'read' : null,
    ...over,
  };
}

function thread(over: Partial<WhatsappThread> = {}): WhatsappThread {
  return {
    id: 't-1',
    job_title: 'Made Up Sales Role',
    lane: 'cold',
    state: 'asked',
    needs_team: false,
    messages: [
      msg(0, { kind: 'template', text: 'Hi Made Up, this is Christy from Interview Kickstart.', status: 'delivered' }),
      msg(1, { text: 'where is the office?' }),
    ],
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  shared.value = false;
  role.value = 'interviewer';
  full.on = false;
  read.mockResolvedValue([thread()]);
});

describe('WhatsAppPanel', () => {
  it('no thread: one read, nothing drawn', async () => {
    read.mockResolvedValue([]);
    const { container } = render(<WhatsAppPanel candidateId={CAND} />);
    await waitFor(() => expect(read).toHaveBeenCalledWith(CAND, expect.any(AbortSignal)));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('draws nothing while the read runs (no placeholder that flashes and vanishes)', async () => {
    let answer: (t: WhatsappThread[]) => void = () => undefined;
    read.mockReturnValue(new Promise<WhatsappThread[]>((resolve) => { answer = resolve; }));
    const { container } = render(<WhatsAppPanel candidateId={CAND} />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    answer([thread()]);
    expect(await screen.findByRole('heading', { name: 'WhatsApp', level: 3 })).toBeInTheDocument();
  });

  it('a shared view-only visitor: no read and nothing drawn', () => {
    shared.value = true;
    const { container } = render(<WhatsAppPanel candidateId={CAND} />);
    expect(container).toBeEmptyDOMElement();
    expect(read).not.toHaveBeenCalled();
  });

  it('not enabled: no read and nothing drawn', () => {
    const { container } = render(<WhatsAppPanel candidateId={CAND} enabled={false} />);
    expect(container).toBeEmptyDOMElement();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([404, 403, 401])('%i draws nothing', async (status) => {
    read.mockRejectedValue(new ApiError('nope', status));
    const { container } = render(<WhatsAppPanel candidateId={CAND} />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('any other failure says so in words', async () => {
    read.mockRejectedValue(new ApiError('server_error', 500));
    render(<WhatsAppPanel candidateId={CAND} />);
    expect(await screen.findByText("WhatsApp messages couldn't load. Reload the page to try again.")).toBeInTheDocument();
  });

  it('one block per application: job, lane, state, delivery, who wrote what', async () => {
    render(<WhatsAppPanel candidateId={CAND} />);
    const block = await screen.findByRole('region', { name: 'WhatsApp messages about Made Up Sales Role' });
    expect(screen.getByRole('heading', { name: 'Made Up Sales Role', level: 4 })).toBeInTheDocument();
    expect(screen.getByText('New Lead')).toBeInTheDocument();
    expect(screen.getByText('Asked, waiting for Yes')).toBeInTheDocument();
    expect(screen.queryByText('Needs the hiring team')).toBeNull();
    const items = within(block).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]).getByText('Christy')).toBeInTheDocument();
    expect(within(items[0]).getByText(/first message/)).toBeInTheDocument();
    expect(within(items[0]).getByText('Delivered')).toBeInTheDocument();
    expect(within(items[1]).getByText('Candidate')).toBeInTheDocument();
    expect(within(items[1]).getByText('where is the office?')).toBeInTheDocument();
    expect(items[0].querySelector('time')?.getAttribute('dateTime')).toBe(thread().messages[0].at);
  });

  it('two applications, a warm one needing the team, oldest message first', async () => {
    read.mockResolvedValue([
      thread(),
      thread({
        id: 't-2', job_title: 'Made Up Support Role', lane: 'warm', state: 'notice_sent', needs_team: true,
        messages: [msg(3, { text: 'second' }), msg(2, { text: 'first', from: 'christy' })],
      }),
    ]);
    render(<WhatsAppPanel candidateId={CAND} />);
    const block = await screen.findByRole('region', { name: 'WhatsApp messages about Made Up Support Role' });
    expect(screen.getByText('Hello Christy')).toBeInTheDocument();
    expect(screen.getByText('Needs the hiring team')).toBeInTheDocument();
    const texts = within(block).getAllByRole('listitem').map((li) => li.textContent ?? '');
    expect(texts[0]).toContain('first');
    expect(texts[1]).toContain('second');
  });

  it('typed markup stays characters', async () => {
    read.mockResolvedValue([thread({ messages: [msg(1, { text: 'hi <img src=x onerror=alert(1)> <b>bold</b>' })] })]);
    const { container } = render(<WhatsAppPanel candidateId={CAND} />);
    expect(await screen.findByText('hi <img src=x onerror=alert(1)> <b>bold</b>')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('a long unbroken message wraps inside its bubble', async () => {
    const long = 'x'.repeat(3000);
    read.mockResolvedValue([thread({ messages: [msg(1, { text: long })] })]);
    render(<WhatsAppPanel candidateId={CAND} />);
    const p = await screen.findByText(long);
    expect(p.className).toMatch(/overflow-wrap:anywhere/);
    expect(p.className).toMatch(/whitespace-pre-wrap/);
    expect(p.parentElement?.className).toMatch(/max-w-\[85%\]/);
  });

  it('a hundred messages sit in one bounded, focusable region', async () => {
    read.mockResolvedValue([thread({ messages: Array.from({ length: 100 }, (_, i) => msg(i)) })]);
    render(<WhatsAppPanel candidateId={CAND} />);
    const region = await screen.findByRole('region', { name: 'WhatsApp messages about Made Up Sales Role' });
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region.style.maxHeight).toBe('24rem');
    expect(within(region).getAllByRole('listitem')).toHaveLength(100);
    expect(within(region).getByRole('list', { name: '100 messages' })).toBeInTheDocument();
  });

  it('only the newest 200 are drawn, and the rest are counted', async () => {
    read.mockResolvedValue([thread({ messages: Array.from({ length: 230 }, (_, i) => msg(i)) })]);
    render(<WhatsAppPanel candidateId={CAND} />);
    const region = await screen.findByRole('region', { name: 'WhatsApp messages about Made Up Sales Role' });
    expect(within(region).getAllByRole('listitem')).toHaveLength(200);
    expect(within(region).getByText('30 older messages not shown.')).toBeInTheDocument();
    expect(within(region).queryByText('Made up message 0')).toBeNull();
    expect(within(region).getByText('Made up message 229')).toBeInTheDocument();
  });

  it('a voice note, a button tap and an empty thread read plainly', async () => {
    read.mockResolvedValue([
      thread({ messages: [msg(1, { kind: 'media', text: '' }), msg(3, { kind: 'button', text: 'Yes, call me' })] }),
      thread({ id: 't-3', job_title: '', state: 'not_asked', messages: [] }),
    ]);
    render(<WhatsAppPanel candidateId={CAND} />);
    expect(await screen.findByText('Not shown here.')).toBeInTheDocument();
    expect(screen.getByText(/voice note, picture or file/)).toBeInTheDocument();
    expect(screen.getByText(/tapped a button/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Job not named', level: 4 })).toBeInTheDocument();
    expect(screen.getByText('No messages yet.')).toBeInTheDocument();
    expect(screen.getByText('Not asked yet')).toBeInTheDocument();
  });

  it('reads again for another candidate', async () => {
    const { rerender } = render(<WhatsAppPanel candidateId={CAND} />);
    await screen.findByRole('heading', { name: 'WhatsApp' });
    rerender(<WhatsAppPanel candidateId="00000000-0000-4000-8000-0000000000bb" />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(read.mock.calls[1][0]).toBe('00000000-0000-4000-8000-0000000000bb');
  });

  it('has no axe violations', async () => {
    read.mockResolvedValue([thread({ needs_team: true }), thread({ id: 't-2', lane: 'warm', state: 'opted_out' })]);
    const { container } = render(<WhatsAppPanel candidateId={CAND} />);
    // Two applications with the same job title keep distinct region names.
    expect(await screen.findByRole('region', { name: 'WhatsApp messages about Made Up Sales Role (1)' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'WhatsApp messages about Made Up Sales Role (2)' })).toBeInTheDocument();
    await expect(container).toHaveNoViolations();
  });
});


const LINK = '00000000-0000-4000-8000-0000000000cc';

function lexyThread(over: Partial<WhatsappThread> = {}): WhatsappThread {
  return thread({
    id: 't-lexy',
    lane: 'lexy',
    state: 'link_sent',
    job_title: 'Made Up Advisor Role',
    messages: [
      msg(0, { from: 'lexy', kind: 'template', text: 'Hi Made Up, this is Lexy, from Interview Kickstart.' }),
      msg(1, { text: 'how do I book?' }),
      msg(2, { from: 'lexy', text: 'You can pick a time for your interview here: https://hiku.example.test/book' }),
    ],
    ...over,
  });
}

describe('WhatsAppPanel: Lexy (M052)', () => {
  beforeEach(() => {
    full.on = true;
    readPanel.mockResolvedValue({ threads: [lexyThread()], lexy: { can_invite: false, code: 'invite_exists', application_link_id: null } });
  });

  it('a Lexy chat: lane, state, and Lexy named as the writer', async () => {
    render(<WhatsAppPanel candidateId={CAND} />);
    const block = await screen.findByRole('region', { name: 'WhatsApp messages about Made Up Advisor Role' });
    expect(screen.getByText('Lexy, AI interview')).toBeInTheDocument();
    expect(screen.getByText('Booking link sent')).toBeInTheDocument();
    const items = within(block).getAllByRole('listitem');
    expect(within(items[0]).getByText('Lexy')).toBeInTheDocument();
    expect(within(items[1]).getByText('Candidate')).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
    expect(readPanel).toHaveBeenCalledWith(CAND, expect.any(AbortSignal));
  });

  it('can invite: the button, a confirmation with the exact message, then the result', async () => {
    readPanel.mockResolvedValue({ threads: [], lexy: { can_invite: true, code: null, application_link_id: LINK, job_title: 'Made Up Advisor Role' } });
    invite.mockResolvedValue({ results: [{ application_link_id: LINK, outcome: 'queued', code: null, invite_id: 'i-1' }] });
    const user = userEvent.setup();
    render(<WhatsAppPanel candidateId={CAND} />);
    await user.click(await screen.findByRole('button', { name: 'Invite to the AI interview' }));
    const dialog = screen.getByRole('dialog', { name: 'Invite to the AI interview' });
    expect(within(dialog).getByText(/You're invited to the next step for the Made Up Advisor Role role: an online interview on Google Meet\./)).toBeInTheDocument();
    expect(within(dialog).getByText(/Pick a time/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect(invite).toHaveBeenCalledWith([LINK]);
    expect(await within(dialog).findByText('The invite is on its way.')).toBeInTheDocument();
    readPanel.mockResolvedValue({ threads: [lexyThread({ state: 'requested', messages: [] })], lexy: { can_invite: false, code: 'invite_exists', application_link_id: null } });
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(readPanel).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Invite waiting to send')).toBeInTheDocument();
  });

  it('cancel sends nothing; without a job title the preview keeps a placeholder', async () => {
    readPanel.mockResolvedValue({ threads: [], lexy: { can_invite: true, code: null, application_link_id: LINK, job_title: null } });
    const user = userEvent.setup();
    render(<WhatsAppPanel candidateId={CAND} />);
    await user.click(await screen.findByRole('button', { name: 'Invite to the AI interview' }));
    expect(screen.getByText(/for the \[job title\] role/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(invite).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a refused send says why in words, and the button still works', async () => {
    readPanel.mockResolvedValue({ threads: [], lexy: { can_invite: true, code: null, application_link_id: LINK } });
    invite.mockResolvedValue({ results: [{ application_link_id: LINK, outcome: 'refused', code: 'no_mobile', invite_id: null }] });
    const user = userEvent.setup();
    render(<WhatsAppPanel candidateId={CAND} />);
    await user.click(await screen.findByRole('button', { name: 'Invite to the AI interview' }));
    await user.click(screen.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByText('The invite was not sent.')).toBeInTheDocument();
    expect(screen.getByText('No Indian mobile number on the application')).toBeInTheDocument();
  });

  it('fix round F6: a send Christy holds says it waits for her, not that it failed', async () => {
    readPanel.mockResolvedValue({ threads: [], lexy: { can_invite: true, code: null, application_link_id: LINK } });
    invite.mockResolvedValue({ results: [{ application_link_id: LINK, outcome: 'waiting', code: 'christy_in_progress', invite_id: 'i-1' }] });
    const user = userEvent.setup();
    render(<WhatsAppPanel candidateId={CAND} />);
    await user.click(await screen.findByRole('button', { name: 'Invite to the AI interview' }));
    await user.click(screen.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByText('Waiting for Christy to finish. The invite goes when her phone screening is done.')).toBeInTheDocument();
    expect(screen.queryByText('The invite was not sent.')).toBeNull();
  });

  it('a viewer never sees the button', async () => {
    role.value = 'viewer';
    readPanel.mockResolvedValue({ threads: [thread()], lexy: { can_invite: true, code: null, application_link_id: LINK } });
    render(<WhatsAppPanel candidateId={CAND} />);
    await screen.findByRole('heading', { name: 'WhatsApp', level: 3 });
    expect(screen.queryByRole('button', { name: 'Invite to the AI interview' })).toBeNull();
  });

  it('refusal line only while invites by hand are on; nothing at all when off and no chat', async () => {
    readPanel.mockResolvedValue({ threads: [], lexy: { can_invite: false, code: 'christy_in_progress', application_link_id: null } });
    const { unmount } = render(<WhatsAppPanel candidateId={CAND} />);
    expect(await screen.findByText('Lexy invite not available: Waiting for Christy to finish.')).toBeInTheDocument();
    unmount();
    readPanel.mockResolvedValue({ threads: [], lexy: { can_invite: false, code: 'lexy_off', application_link_id: null } });
    const { container } = render(<WhatsAppPanel candidateId={CAND} />);
    await waitFor(() => expect(readPanel).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('has no axe violations with a Lexy chat and the button', async () => {
    readPanel.mockResolvedValue({ threads: [lexyThread(), thread()], lexy: { can_invite: true, code: null, application_link_id: LINK } });
    const { container } = render(<WhatsAppPanel candidateId={CAND} />);
    await screen.findByRole('button', { name: 'Invite to the AI interview' });
    await expect(container).toHaveNoViolations();
  });
});
