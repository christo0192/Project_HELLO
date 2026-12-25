/**
 * Where the bot stands with candidates, and the one action that changes it (design 1.1 item 7):
 *
 *   draft                    "Candidates never get a draft." + Go live
 *   live, with changes       "You have changes that candidates do not get yet. Candidates get the version
 *                            published at 10:42." + Publish changes, Discard changes
 *   live, no changes         "Live. Candidates get version N, published at ..."
 *   archived                 read only
 */
import type { Ref } from 'react';
import { Button, InlineNotice } from '../design';
import { formatDateTime } from '../../lib/datetime';
import type { LexyBotStatus, LexyVersionSummary } from '../../lib/lexy-bots';
import { TOUCH } from './TopicCard';

export interface PublishBannerProps {
  status: LexyBotStatus;
  latest: LexyVersionSummary | null;
  hasChanges: boolean;
  canEdit: boolean;
  busy: 'publish' | 'discard' | null;
  /** On the Go live / Publish changes button (focus goes back to it after the go-live dialog). */
  publishRef?: Ref<HTMLButtonElement>;
  onPublish: () => void;
  onDiscard: () => void;
}

function when(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const time = formatDateTime(value, { hour: '2-digit', minute: '2-digit' });
  return sameDay ? `at ${time}` : `at ${time} on ${formatDateTime(value, { day: 'numeric', month: 'short' })}`;
}

export function PublishBanner({ status, latest, hasChanges, canEdit, busy, publishRef, onPublish, onDiscard }: PublishBannerProps) {
  if (status === 'archived') {
    return (
      <InlineNotice tone="neutral" role="none">
        This bot is archived. You can read it and duplicate it, but not change it.
      </InlineNotice>
    );
  }
  if (status === 'draft') {
    return (
      <InlineNotice
        tone="neutral"
        role="none"
        action={
          canEdit ? (
            <Button ref={publishRef} type="button" variant="primary" size="sm" className={TOUCH} loading={busy === 'publish'} aria-disabled={busy !== null} onClick={onPublish}>
              Go live
            </Button>
          ) : undefined
        }
      >
        {latest
          ? `Offline. Candidates do not get this bot now. Version ${latest.version} was published ${when(latest.published_at)}.`
          : 'Draft. Candidates never get a draft. Go live when the questions are ready.'}
      </InlineNotice>
    );
  }
  if (hasChanges) {
    return (
      <InlineNotice
        tone="warning"
        role="none"
        action={
          canEdit ? (
            <span className="flex flex-wrap gap-2">
              <Button ref={publishRef} type="button" variant="primary" size="sm" className={TOUCH} loading={busy === 'publish'} aria-disabled={busy !== null} onClick={onPublish}>
                Publish changes
              </Button>
              <Button type="button" variant="secondary" size="sm" className={TOUCH} loading={busy === 'discard'} aria-disabled={busy !== null} onClick={onDiscard}>
                Discard changes
              </Button>
            </span>
          ) : undefined
        }
      >
        You have changes that candidates do not get yet.
        {latest ? ` Candidates get the version published ${when(latest.published_at)}.` : ''}
      </InlineNotice>
    );
  }
  return (
    <InlineNotice tone="success" role="none">
      Live.{latest ? ` Candidates get version ${latest.version}, published ${when(latest.published_at)}.` : ''}
    </InlineNotice>
  );
}
