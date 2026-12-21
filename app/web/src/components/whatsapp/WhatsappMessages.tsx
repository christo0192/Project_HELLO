/**
 * One WhatsApp conversation as staff read it (candidate page panel and the WhatsApp page): our
 * messages on the right, the candidate's on the left, oldest first, text only (never markup). Long
 * words wrap; the list scrolls inside a bounded region; only the newest WHATSAPP_MESSAGES_SHOWN are
 * drawn and the rest are counted.
 *
 * M054: a TA's message (from 'staff') reads "Sent by Priya (team)" (or "Sent by the team"), so a
 * human's words are told apart from Christy's or Lexy's by words, not by colour; one that was not
 * delivered says why.
 */
import { useMemo } from 'react';
import { formatDateTime } from '../../lib/datetime';
import { WHATSAPP_MESSAGES_SHOWN, deliveryLabel, fromLabel, type WhatsappFrom, type WhatsappKind } from '../../lib/whatsapp';
import { staffFailureLabel, staffSenderLabel } from '../../lib/whatsapp-staff-reply';
import { ScrollArea, cx } from '../design';

export interface ShownMessage {
  id: string;
  at: string;
  from: WhatsappFrom;
  kind: WhatsappKind;
  text: string;
  status: string | null;
  /** M054, a TA's message: the sender's first name, or null. */
  by?: string | null;
  /** M054, a TA's message: why it was not delivered. */
  failure_code?: string | null;
}

function byTime(a: ShownMessage, b: ShownMessage): number {
  return Date.parse(a.at) - Date.parse(b.at);
}

function kindNote(m: ShownMessage): string | null {
  if (m.kind === 'template') return 'first message';
  if (m.kind === 'button') return 'tapped a button';
  if (m.kind === 'media') return 'voice note, picture or file';
  return null;
}

export function WhatsappMessageList({
  messages,
  label,
  maxHeight = '24rem',
  className,
}: {
  messages: readonly ShownMessage[];
  /** Accessible name of the scroll region, e.g. "WhatsApp messages about Inside Sales Associate". */
  label: string;
  maxHeight?: string;
  className?: string;
}) {
  const ordered = useMemo(() => [...messages].sort(byTime), [messages]);
  const hidden = Math.max(0, ordered.length - WHATSAPP_MESSAGES_SHOWN);
  const shown = hidden > 0 ? ordered.slice(hidden) : ordered;

  if (shown.length === 0) return <p className={cx('text-label text-ink-secondary', className)}>No messages yet.</p>;

  return (
    <ScrollArea maxHeight={maxHeight} label={label} className={cx('rounded-control border border-rule px-2 sm:px-3', className)}>
      {hidden > 0 && (
        <p className="mb-2 text-center text-meta text-ink-tertiary">
          {hidden === 1 ? '1 older message not shown.' : `${hidden} older messages not shown.`}
        </p>
      )}
      <ol className="space-y-2" aria-label={`${shown.length} ${shown.length === 1 ? 'message' : 'messages'}`}>
        {shown.map((m) => (
          <MessageItem key={m.id} message={m} />
        ))}
      </ol>
    </ScrollArea>
  );
}

function MessageItem({ message: m }: { message: ShownMessage }) {
  const ours = m.from !== 'candidate';
  const note = kindNote(m);
  const staff = m.from === 'staff';
  const baseDelivery = ours ? deliveryLabel(m.status) : null;
  const delivery = staff && m.status === 'failed' ? `Not delivered: ${staffFailureLabel(m.failure_code)}` : baseDelivery;
  const text = m.text.trim() !== '' ? m.text : m.kind === 'media' ? 'Not shown here.' : 'No text.';
  return (
    <li className={cx('flex min-w-0', ours ? 'justify-end' : 'justify-start')}>
      <div className={cx('min-w-0 max-w-[85%] rounded-control px-3 py-2', ours ? 'bg-field' : 'border border-rule bg-paper')}>
        <p className="text-meta text-ink-secondary">
          <span className="font-medium text-ink">{staff ? staffSenderLabel(m.by) : fromLabel(m.from)}</span>
          {' · '}
          <time dateTime={m.at}>{formatDateTime(m.at)}</time>
          {note && <span>{` · ${note}`}</span>}
        </p>
        <p className="mt-1 whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{text}</p>
        {delivery && (
          <p className={cx('mt-1 text-meta', staff && m.status === 'failed' ? 'text-error-text' : 'text-ink-tertiary')}>{delivery}</p>
        )}
      </div>
    </li>
  );
}
