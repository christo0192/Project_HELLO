/**
 * The autosave state in words: "Saving…", "All changes saved", "Not saved. Retry" (design 7.4). A
 * failure is announced (`role="alert"`); the quiet states are not, so typing does not chatter.
 */
import { Button } from '../design';
import type { SaveState } from './useBotDraft';
import { TOUCH } from './TopicCard';

export function SaveIndicator({ state, error, onRetry, readOnly }: { state: SaveState; error: string | null; onRetry: () => void; readOnly: boolean }) {
  if (readOnly) return <p className="text-label text-ink-secondary">Read only</p>;
  if (state === 'error') {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-label text-error-text">
        <span>{error && error !== 'Not saved.' ? error : 'Not saved.'}</span>
        <Button type="button" variant="secondary" size="sm" className={TOUCH} onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }
  if (state === 'conflict') return <p className="text-label font-medium text-error-text">Not saved</p>;
  return (
    <p className="text-label text-ink-secondary" data-lexy-save={state}>
      {state === 'saved' ? 'All changes saved' : 'Saving…'}
    </p>
  );
}
