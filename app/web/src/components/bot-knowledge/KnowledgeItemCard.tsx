/**
 * Bot knowledge (M057): one item as a card. Chips say the heading, the bot and the job; the status is a
 * word (Draft, Live, "Live, with changes not live yet", Archived), never a colour alone. Staff text renders
 * as text nodes only. An interviewer on an item that needs an admin sees Make live (and Archive, for a
 * live item) disabled, with the reason written under the buttons.
 */
import { useId } from 'react';
import { formatRelative } from '../../lib/datetime';
import type { KnowledgeItem } from '../../lib/bot-knowledge-types';
import { Button, StatusBadge, type StatusTone } from '../design';
import { BOT_LABELS, COPY, HEADING_LABELS } from './botKnowledgeCopy';

export function itemStatus(item: KnowledgeItem): { label: string; tone: StatusTone } {
  if (item.status === 'archived') return { label: 'Archived', tone: 'neutral' };
  if (item.status === 'draft') return { label: 'Draft', tone: 'neutral' };
  if (item.has_changes) return { label: 'Live, with changes not live yet', tone: 'warning' };
  return { label: 'Live', tone: 'success' };
}

export interface KnowledgeItemCardProps {
  item: KnowledgeItem;
  isAdmin: boolean;
  jobName: (id: string | null, fallback?: string | null) => string;
  busy?: boolean;
  onEdit: (item: KnowledgeItem, opener: HTMLElement) => void;
  onMakeLive: (item: KnowledgeItem, opener: HTMLElement) => void;
  onArchive: (item: KnowledgeItem, opener: HTMLElement) => void;
  onHistory: (item: KnowledgeItem, opener: HTMLElement) => void;
  now?: Date;
}

export function KnowledgeItemCard({ item, isAdmin, jobName, busy, onEdit, onMakeLive, onArchive, onHistory, now }: KnowledgeItemCardProps) {
  const noteId = `bk-card-note-${useId().replace(/:/g, '')}`;
  const status = itemStatus(item);
  const blocked = !isAdmin && item.needs_admin;
  const canMakeLive = item.status === 'draft' || (item.status === 'live' && item.has_changes);
  const makeLiveDisabled = blocked;
  const archiveDisabled = blocked && item.status === 'live';
  const label = item.question ? item.question.slice(0, 60) : HEADING_LABELS[item.heading];
  const by = item.updated_by_name ? `Edited by ${item.updated_by_name}, ` : 'Edited ';

  return (
    <article
      className="glass-sunken min-w-0 space-y-3 rounded-control p-4"
      aria-label={`${HEADING_LABELS[item.heading]}: ${label}`}
      data-item-id={item.id}
    >
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        <StatusBadge tone="ink-2" dot={false}>
          {HEADING_LABELS[item.heading]}
        </StatusBadge>
        <StatusBadge tone="ink-2" dot={false}>
          {BOT_LABELS[item.bot]}
        </StatusBadge>
        <StatusBadge tone="ink-2" dot={false} wrap className="max-w-full break-words [overflow-wrap:anywhere]">
          {item.job_mapping_id === null ? 'All jobs' : jobName(item.job_mapping_id, item.job_title)}
        </StatusBadge>
      </div>
      {item.question && (
        <p className="whitespace-pre-wrap break-words text-label text-ink-secondary [overflow-wrap:anywhere]">
          Candidates ask: {item.question}
        </p>
      )}
      <p className="whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{item.body}</p>
      {item.status === 'live' && item.has_changes && item.live && (
        <p className="whitespace-pre-wrap break-words text-label text-ink-tertiary [overflow-wrap:anywhere]">
          The bots still use: {item.live.body}
        </p>
      )}
      <p className="text-meta text-ink-tertiary">
        {by}
        {formatRelative(item.updated_at, now)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {item.status !== 'archived' && (
          <Button size="sm" variant="secondary" disabled={busy} aria-label={`Edit: ${label}`} onClick={(e) => onEdit(item, e.currentTarget)}>
            Edit
          </Button>
        )}
        {canMakeLive && (
          <Button
            size="sm"
            variant="primary"
            disabled={busy || makeLiveDisabled}
            aria-label={`Make live: ${label}`}
            aria-describedby={makeLiveDisabled ? noteId : undefined}
            onClick={(e) => onMakeLive(item, e.currentTarget)}
          >
            Make live
          </Button>
        )}
        {item.status !== 'archived' && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || archiveDisabled}
            aria-label={`Archive: ${label}`}
            aria-describedby={archiveDisabled ? noteId : undefined}
            onClick={(e) => onArchive(item, e.currentTarget)}
          >
            Archive
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={busy} aria-label={`${item.status === 'archived' ? 'Restore' : 'History'}: ${label}`} onClick={(e) => onHistory(item, e.currentTarget)}>
          {item.status === 'archived' ? 'Restore' : 'History'}
        </Button>
      </div>
      {blocked && (canMakeLive || item.status === 'live') && (
        <p id={noteId} className="text-label text-ink-secondary">
          {COPY.needsAdminNote}
        </p>
      )}
    </article>
  );
}
