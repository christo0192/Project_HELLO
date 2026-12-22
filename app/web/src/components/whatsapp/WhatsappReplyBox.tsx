/**
 * M054: a TA replies to the candidate's WhatsApp chat, at the bottom of the chat side panel
 * (WhatsappConversationsTab). Every rule is the API's and the database's (routes/whatsapp-staff-reply.ts,
 * migration 0231); this box shows the state the API gave and says each refusal in plain words.
 *
 * - Closed box: the textarea and Send are disabled, with the reason for the code (design section 1).
 *   A viewer gets no box, only one line.
 * - Send: one request with a client key (a UUID per message typed, kept for a retry of the same text,
 *   new after a send) and `seen_until`, the newest message time the panel shows. A double click sends
 *   once. On a refusal the text stays in the box and the reason is shown; `stale_view` reads the chat
 *   again first.
 * - Keyboard: Ctrl+Enter (Cmd+Enter) sends, Enter is a new line. Focus goes back to the box after a send.
 * - Quiet notice: after a TA's reply the bot stays quiet on this chat until `quiet_until`; "Hand back to
 *   the bot" (asked inline: a dialog on top of the side panel would fight it for focus) ends that.
 */
import { useRef, useState } from 'react';
import { api } from '../../api';
import { formatIstDateTime } from '../../lib/ist-datetime';
import {
  STAFF_REPLY_MAX,
  botName,
  isStaleView,
  newClientKey,
  replyBlockLine,
  replyCounter,
} from '../../lib/whatsapp-staff-reply';
import type { WhatsappStaffReplyState } from '../../lib/whatsapp-staff-reply-types';
import { Button, Field, InlineNotice, TextArea, cx } from '../design';
import { replyRefusalCode, replySendErrorLine, whatsappErrorLine } from './whatsappErrors';

export interface WhatsappReplyBoxProps {
  threadId: string;
  state: WhatsappStaffReplyState;
  /** The candidate's name for the label, or null. */
  candidateName: string | null;
  /** The `at` of the newest message the panel shows, exactly as the API sent it. */
  seenUntil: string;
  /** Read the chat and the reply state again (after a send, a hand back, or a stale view). */
  onRefresh: () => Promise<void> | void;
}

export function WhatsappReplyBox({ threadId, state, candidateName, seenUntil, onRefresh }: WhatsappReplyBoxProps) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [handBackOpen, setHandBackOpen] = useState(false);
  const [handingBack, setHandingBack] = useState(false);
  const [handBackError, setHandBackError] = useState<string | null>(null);
  const sendingRef = useRef(false);
  // The key belongs to the text it was first sent with: a retry of the same text reuses it.
  const keyRef = useRef<{ key: string; text: string } | null>(null);
  const boxRef = useRef<HTMLTextAreaElement | null>(null);
  const handBackRef = useRef<HTMLButtonElement | null>(null);
  const statusRef = useRef<HTMLParagraphElement | null>(null);

  const bot = state.bot;
  const name = botName(bot);
  const lastInbound = state.last_inbound_at ? formatIstDateTime(state.last_inbound_at) : null;
  const counter = replyCounter(text);
  const quiet = state.bot_quiet && state.quiet_until !== null;

  if (!state.may_send) {
    return (
      <section aria-label="Reply" className="space-y-2">
        {quiet && (
          <InlineNotice tone="info">
            {`${name} is paused on this chat until ${formatIstDateTime(state.quiet_until!)} because a teammate replied.`}
          </InlineNotice>
        )}
        <p className="text-meta text-ink-secondary">Only TAs and admins can reply.</p>
      </section>
    );
  }

  const open = state.can_reply;
  const hintId = `wa-reply-hint-${threadId}`;
  const counterId = `wa-reply-count-${threadId}`;

  async function send() {
    if (sendingRef.current || !open) return;
    if (counter.count === 0) {
      setError('Type a message first.');
      return;
    }
    if (counter.over) {
      setError(`Keep it under 1,000 characters (now ${counter.count.toLocaleString('en-IN')}).`);
      return;
    }
    sendingRef.current = true;
    setSending(true);
    setError(null);
    setStatus('Sending…');
    if (!keyRef.current || keyRef.current.text !== text) keyRef.current = { key: newClientKey(), text };
    try {
      await api.sendWhatsappReply(threadId, { text, client_key: keyRef.current.key, seen_until: seenUntil });
      keyRef.current = null;
      setText('');
      setStatus('Sent. It is in the chat above.');
      await onRefresh();
    } catch (e) {
      // The TA's words are never cleared on a failure.
      setStatus('');
      setError(replySendErrorLine(e, bot, counter.count, lastInbound));
      const code = replyRefusalCode(e);
      if (isStaleView(code) || code === 'bot_replying' || code === 'window_closed' || code === 'off' || code === 'paused' || code === 'opted_out' || code === 'number_changed' || code === 'dsar_hold' || code === 'not_connected') {
        await onRefresh();
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
      boxRef.current?.focus();
    }
  }

  async function handBack() {
    setHandingBack(true);
    setHandBackError(null);
    try {
      await api.handBackWhatsappChat(threadId);
      setHandBackOpen(false);
      setStatus(`Handed back. ${name} answers the candidate's next message.`);
      await onRefresh();
      if (boxRef.current && !boxRef.current.disabled) boxRef.current.focus();
      else statusRef.current?.focus();
    } catch (e) {
      setHandBackError(whatsappErrorLine(e, 'handback'));
    } finally {
      setHandingBack(false);
    }
  }

  return (
    <section aria-label="Reply" className="space-y-3 border-t border-rule pt-3">
      {quiet && (
        <InlineNotice tone="info" role="none">
          <span className="block">
            {`${name} is paused on this chat until ${formatIstDateTime(state.quiet_until!)} because a teammate replied.`}
          </span>
          {!handBackOpen && (
            <Button
              ref={handBackRef}
              size="sm"
              variant="secondary"
              className="mt-2"
              onClick={() => {
                setHandBackError(null);
                setHandBackOpen(true);
              }}
            >
              Hand back to the bot
            </Button>
          )}
        </InlineNotice>
      )}
      {quiet && handBackOpen && (
        <div role="group" aria-labelledby={`wa-handback-title-${threadId}`} className="rounded-control border border-rule bg-field px-3 py-3">
          <p id={`wa-handback-title-${threadId}`} className="text-label font-medium text-ink">{`Hand this chat back to ${name}?`}</p>
          <p className="mt-1 text-meta text-ink-secondary">
            {`Nothing is sent now. ${name} answers the candidate's next message.`}
          </p>
          {handBackError && (
            <InlineNotice tone="danger" role="alert" className="mt-2">
              {handBackError}
            </InlineNotice>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="primary" onClick={() => void handBack()} loading={handingBack}>
              Hand back
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={handingBack}
              onClick={() => {
                setHandBackOpen(false);
                window.setTimeout(() => handBackRef.current?.focus(), 0);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {!open && (
        <InlineNotice tone="neutral" role="none">
          {replyBlockLine(state.code, bot, lastInbound)}
        </InlineNotice>
      )}

      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <Field label={`Reply to ${candidateName || 'the candidate'}`}>
          {({ id }) => (
            <TextArea
              id={id}
              ref={boxRef}
              value={text}
              disabled={!open}
              readOnly={sending}
              rows={3}
              aria-describedby={`${counterId} ${hintId}`}
              aria-invalid={counter.over || undefined}
              className="[overflow-wrap:anywhere]"
              onChange={(e) => {
                setText(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
          )}
        </Field>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <p id={counterId} className={cx('text-meta tabular-nums', counter.over ? 'text-error-text' : 'text-ink-secondary')}>
              {counter.line}
              {counter.over ? ` · over the ${STAFF_REPLY_MAX.toLocaleString('en-IN')}-character limit` : ''}
            </p>
            <div id={hintId} className="space-y-1 text-meta text-ink-secondary">
              {open && state.window_open_until && <p>{`You can reply until ${formatIstDateTime(state.window_open_until)}.`}</p>}
              <p>
                {`It goes from the Interview Kickstart WhatsApp number, signed "— your first name, Interview Kickstart hiring team" (or "— Interview Kickstart hiring team" when your Google account shows no name). ${name} stays quiet on this chat for 24 hours after your reply. Ctrl+Enter sends.`}
              </p>
            </div>
          </div>
          <Button type="submit" variant="primary" size="sm" disabled={!open || counter.over} loading={sending}>
            Send
          </Button>
        </div>
      </form>

      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      <p ref={statusRef} tabIndex={-1} aria-live="polite" className="text-meta text-ink-secondary focus:outline-none">
        {status}
      </p>
    </section>
  );
}
