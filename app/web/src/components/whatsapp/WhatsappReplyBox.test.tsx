/**
 * M054: the reply box at the bottom of the chat side panel. Pins: every closed-box code shows its
 * reason and disables the box; a viewer gets no box; the counter and the 1,000-character limit; a
 * double click sends ONE request with ONE client key and the newest message time seen; a refusal keeps
 * the TA's text and says why; stale_view reads the chat again; Ctrl+Enter sends and Enter is a new
 * line; the quiet notice and its hand back (asked first). Every person and message is invented.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api-client';
import { replyBlockLine } from '../../lib/whatsapp-staff-reply';
import type { WhatsappStaffReplyBlock, WhatsappStaffReplyState } from '../../lib/whatsapp-staff-reply-types';

const fns = vi.hoisted(() => ({
  sendWhatsappReply: vi.fn(),
  handBackWhatsappChat: vi.fn(),
}));
vi.mock('../../api', async () => ({ api: fns, ApiError: (await import('../../lib/api-client')).ApiError }));

import { WhatsappReplyBox } from './WhatsappReplyBox';

const THREAD = '00000000-0000-4000-8000-00000000c001';
const SEEN = '2026-12-21T04:30:00.123456+00:00';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function state(over: Partial<WhatsappStaffReplyState> = {}): WhatsappStaffReplyState {
  return {
    can_reply: true,
    code: null,
    may_send: true,
    switch_on: true,
    bot: 'christy',
    last_inbound_at: '2026-12-21T04:30:00Z',
    window_open_until: '2026-12-22T04:28:00Z',
    quiet_until: null,
    bot_quiet: false,
    ...over,
  };
}

function refused(status: number, code: string): ApiError {
  const e = new ApiError('refused', status, 'refused');
  e.refusal = code;
  return e;
}

function renderBox(s: WhatsappStaffReplyState = state(), onRefresh = vi.fn().mockResolvedValue(undefined)) {
  const utils = render(<WhatsappReplyBox threadId={THREAD} state={s} candidateName="Ritika Made-Up" seenUntil={SEEN} onRefresh={onRefresh} />);
  return { ...utils, onRefresh };
}

const box = () => screen.getByRole('textbox', { name: 'Reply to Ritika Made-Up' });
const sendButton = () => screen.getByRole('button', { name: 'Send' });

beforeEach(() => {
  vi.clearAllMocks();
  fns.sendWhatsappReply.mockResolvedValue({ status: 'ok', message_id: 'm-1', duplicate: false, quiet_until: '2026-12-22T05:00:00Z' });
  fns.handBackWhatsappChat.mockResolvedValue({ status: 'ok', changed: true });
});

describe('WhatsappReplyBox: open box', () => {
  it('a labelled box, the window end in IST, the signature note, and a counter', () => {
    renderBox();
    expect(box()).toBeEnabled();
    expect(screen.getByText('You can reply until 22 Dec 2026, 09:58 IST.')).toBeInTheDocument();
    // The real signature: an em dash, and the generic line when the Google account has no name (review minor 10).
    expect(screen.getByText(/signed "— your first name, Interview Kickstart hiring team" \(or "— Interview Kickstart hiring team" when your Google account shows no name\)/)).toBeInTheDocument();
    expect(screen.getByText(/Christy stays quiet on this chat for 24 hours after your reply/)).toBeInTheDocument();
    expect(screen.getByText('0 / 1,000')).toBeInTheDocument();
    expect(box()).toHaveAttribute('aria-describedby', expect.stringContaining('wa-reply-count-'));
  });

  it('the counter follows the text; over 1,000 the Send button is off and the counter says so', async () => {
    const user = userEvent.setup();
    renderBox();
    await user.click(box());
    await user.paste('a'.repeat(1000));
    expect(screen.getByText('1,000 / 1,000')).toBeInTheDocument();
    expect(sendButton()).toBeEnabled();
    await user.type(box(), 'b');
    expect(screen.getByText(/1,001 \/ 1,000/)).toHaveTextContent('over the 1,000-character limit');
    expect(sendButton()).toBeDisabled();
    expect(box()).toHaveAttribute('aria-invalid', 'true');
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(fns.sendWhatsappReply).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Keep it under 1,000 characters (now 1,001).');
  });

  it('a double click sends once, with one client key and the newest message time seen', async () => {
    let answer: (v: unknown) => void = () => undefined;
    fns.sendWhatsappReply.mockReturnValue(new Promise((r) => { answer = r; }));
    const user = userEvent.setup();
    const { onRefresh } = renderBox();
    await user.type(box(), 'Hi Ritika, the role is in Bengaluru.');
    await user.dblClick(sendButton());
    expect(fns.sendWhatsappReply).toHaveBeenCalledTimes(1);
    const [thread, body] = fns.sendWhatsappReply.mock.calls[0];
    expect(thread).toBe(THREAD);
    expect(body).toEqual({ text: 'Hi Ritika, the role is in Bengaluru.', client_key: expect.stringMatching(UUID), seen_until: SEEN });
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByText('Sending…')).toBeInTheDocument();
    answer({ status: 'ok', message_id: 'm-1', duplicate: false, quiet_until: null });
    expect(await screen.findByText('Sent. It is in the chat above.')).toBeInTheDocument();
    expect(box()).toHaveValue('');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(box()).toHaveFocus());
  });

  it('Ctrl+Enter sends; Enter alone is a new line', async () => {
    const user = userEvent.setup();
    renderBox();
    await user.type(box(), 'line one{Enter}line two');
    expect(fns.sendWhatsappReply).not.toHaveBeenCalled();
    expect(box()).toHaveValue('line one\nline two');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(fns.sendWhatsappReply).toHaveBeenCalledTimes(1));
    expect(fns.sendWhatsappReply.mock.calls[0][1].text).toBe('line one\nline two');
  });

  it('a refusal keeps the text and says why; a retry of the same text reuses the key, a new text gets a new one', async () => {
    fns.sendWhatsappReply.mockRejectedValueOnce(refused(422, 'link_not_allowed'));
    const user = userEvent.setup();
    const { onRefresh } = renderBox();
    await user.type(box(), 'See www.example.com');
    await user.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Remove the link. Only the interview booking link can be sent here.');
    expect(box()).toHaveValue('See www.example.com');
    expect(document.body.textContent).not.toContain('link_not_allowed');
    expect(onRefresh).not.toHaveBeenCalled();
    const firstKey = fns.sendWhatsappReply.mock.calls[0][1].client_key;

    fns.sendWhatsappReply.mockRejectedValueOnce(new ApiError('boom', 503, 'whatsapp_write_error'));
    await user.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent("The reply didn't go through. Try again in a moment.");
    expect(fns.sendWhatsappReply.mock.calls[1][1].client_key).toBe(firstKey);
    expect(box()).toHaveValue('See www.example.com');

    await user.clear(box());
    await user.type(box(), 'See you soon');
    await user.click(sendButton());
    await waitFor(() => expect(fns.sendWhatsappReply).toHaveBeenCalledTimes(3));
    expect(fns.sendWhatsappReply.mock.calls[2][1].client_key).not.toBe(firstKey);
  });

  it.each([
    [422, 'contact_in_text', "Remove the phone number or email address. Replies can't share contact details. Ten digits close together, like 1200000-1500000, count as a phone number too: write 12-15 lakh."],
    [422, 'too_long', 'Keep it under 1,000 characters (now 5).'],
    [429, 'rate_limited_thread', 'This chat has had many replies. Wait a few minutes.'],
    [429, 'rate_limited_you', "You're sending a lot. Wait a few minutes."],
    [409, 'window_closed', "You can reply only within 24 hours of the candidate's last message. Their last message was on 21 Dec 2026, 10:00 IST, so WhatsApp won't deliver a typed reply now."],
    [409, 'opted_out', 'This candidate asked us not to message them (STOP). Replies are blocked.'],
    [409, 'paused', 'WhatsApp messages are paused. Nothing can be sent until an admin resumes them.'],
    [409, 'bot_replying', 'Christy is answering this chat right now. Try again in a minute.'],
    [403, 'off', 'Replying from HIKU is switched off. An admin can switch it on in Overview.'],
  ])('%i %s: the reason, the text kept', async (status, code, line) => {
    fns.sendWhatsappReply.mockRejectedValueOnce(refused(status, code));
    const user = userEvent.setup();
    renderBox();
    await user.type(box(), 'Hello');
    await user.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(line);
    expect(box()).toHaveValue('Hello');
  });

  it('stale view (F6): the chat is read again, the text stays, and the TA is told to read first', async () => {
    fns.sendWhatsappReply.mockRejectedValueOnce(refused(409, 'stale_view'));
    const user = userEvent.setup();
    const { onRefresh } = renderBox();
    await user.type(box(), 'Yes, Monday works');
    await user.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('New messages arrived. The chat was reloaded: read them, then send again.');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(box()).toHaveValue('Yes, Monday works');
  });
});

describe('WhatsappReplyBox: closed box and viewers', () => {
  it.each(['off', 'not_connected', 'paused', 'dsar_hold', 'opted_out', 'number_changed', 'window_closed', 'bot_replying'] as WhatsappStaffReplyBlock[])(
    '%s: box and Send disabled, with the reason',
    (code) => {
      renderBox(state({ can_reply: false, code, bot: 'lexy' }));
      expect(box()).toBeDisabled();
      expect(sendButton()).toBeDisabled();
      expect(screen.getByText(replyBlockLine(code, 'lexy', '21 Dec 2026, 10:00 IST'))).toBeInTheDocument();
      expect(screen.queryByText(/You can reply until/)).toBeNull();
      // A code with an underscore never reaches the screen ('off' and 'paused' are plain words too).
      if (code.includes('_')) expect(document.body.textContent).not.toContain(code);
    },
  );

  it('window closed with no message from the candidate: only templates', () => {
    renderBox(state({ can_reply: false, code: 'window_closed', last_inbound_at: null, window_open_until: null }));
    expect(screen.getByText("The candidate hasn't written to us, so WhatsApp only allows approved templates.")).toBeInTheDocument();
  });

  it('a viewer sees no box, only one line', () => {
    renderBox(state({ may_send: false, can_reply: false }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(screen.getByText('Only TAs and admins can reply.')).toBeInTheDocument();
  });

  it('has no axe violations, open and closed', async () => {
    const { container, unmount } = renderBox(state({ bot_quiet: true, quiet_until: '2026-12-22T05:00:00Z' }));
    await expect(container).toHaveNoViolations();
    unmount();
    const closed = renderBox(state({ can_reply: false, code: 'window_closed' }));
    await expect(closed.container).toHaveNoViolations();
  });
});

describe('WhatsappReplyBox: the bot is quiet after a TA reply', () => {
  const quiet = state({ bot: 'lexy', bot_quiet: true, quiet_until: '2026-12-22T05:00:00Z' });

  it('says until when and why; hand back asks first, then hands back and reads the chat again', async () => {
    const user = userEvent.setup();
    const { onRefresh } = renderBox(quiet);
    expect(screen.getByText('Lexy is paused on this chat until 22 Dec 2026, 10:30 IST because a teammate replied.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Hand back to the bot' }));
    const ask = screen.getByRole('group', { name: 'Hand this chat back to Lexy?' });
    expect(within(ask).getByText("Nothing is sent now. Lexy answers the candidate's next message.")).toBeInTheDocument();
    expect(fns.handBackWhatsappChat).not.toHaveBeenCalled();
    await user.click(within(ask).getByRole('button', { name: 'Hand back' }));
    expect(fns.handBackWhatsappChat).toHaveBeenCalledWith(THREAD);
    expect(await screen.findByText("Handed back. Lexy answers the candidate's next message.")).toBeInTheDocument();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('cancel hands nothing back and returns focus to the button', async () => {
    const user = userEvent.setup();
    renderBox(quiet);
    await user.click(screen.getByRole('button', { name: 'Hand back to the bot' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fns.handBackWhatsappChat).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hand back to the bot' })).toHaveFocus());
  });

  it('a failed hand back says so plainly', async () => {
    fns.handBackWhatsappChat.mockRejectedValueOnce(new ApiError('boom', 503, 'whatsapp_write_error'));
    const user = userEvent.setup();
    renderBox(quiet);
    await user.click(screen.getByRole('button', { name: 'Hand back to the bot' }));
    await user.click(screen.getByRole('button', { name: 'Hand back' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("That didn't go through. Try again in a moment.");
  });

  it('a viewer sees the quiet line but no hand back', () => {
    renderBox({ ...quiet, may_send: false, can_reply: false });
    expect(screen.getByText(/Lexy is paused on this chat until/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hand back to the bot' })).toBeNull();
  });
});
