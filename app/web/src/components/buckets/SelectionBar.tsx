/**
 * The Candidates list's selection pieces for buckets: the row checkbox (a 36 px column) and the bar
 * "N selected / Add to bucket / Clear". Both are drawn only when this API has buckets.
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../design/Button';
import { BUCKET_SELECTION_CAP } from '../../lib/bucket-selection';
import type { BucketSelection } from '../../lib/bucket-selection';
import { AddToBucketBulk } from './AddToBucketMenu';
import type { BulkMessage } from './AddToBucketMenu';

/** A native checkbox in the table's 36 px column. */
export function BucketCheckbox({
  checked,
  indeterminate = false,
  label,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex h-9 w-9 cursor-pointer items-center justify-center">
      <input
        type="checkbox"
        checked={checked}
        aria-label={label}
        ref={(node) => {
          if (node) node.indeterminate = indeterminate;
        }}
        onChange={(event) => onChange(event.currentTarget.checked)}
        className="h-4 w-4 cursor-pointer accent-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-2"
      />
    </label>
  );
}

/** `excludeBucketId`: the bucket the list is filtered by, left out of "Add to bucket". */
export function SelectionBar({ selection, excludeBucketId = null }: { selection: BucketSelection; excludeBucketId?: string | null }) {
  const [message, setMessage] = useState<BulkMessage | null>(null);
  if (selection.size === 0 && !message) return null;
  return (
    <div
      data-bucket-bar=""
      role="region"
      aria-label="Selected candidates"
      className="sticky top-14 z-20 mb-3 flex flex-wrap lg:top-2 items-center gap-x-3 gap-y-2 rounded-control border border-line-strong bg-surface-secondary px-3 py-2"
    >
      {selection.size > 0 && (
        <>
          <p className="text-sm font-medium text-ink" aria-live="polite">
            {selection.size.toLocaleString()} selected
          </p>
          <AddToBucketBulk candidateIds={selection.ids} onAdded={selection.clear} onMessage={setMessage} excludeId={excludeBucketId} />
          <Button size="sm" variant="ghost" onClick={selection.clear}>
            Clear
          </Button>
        </>
      )}
      {message && (
        <p role="status" className={message.tone === 'error' ? 'text-label text-error-text' : 'text-label text-ink'}>
          {message.text}
          {message.openId && (
            <>
              {' '}
              <Link to={`/buckets/${message.openId}`} className="font-medium underline underline-offset-2">
                Open {message.openName}
              </Link>
            </>
          )}
          {selection.size === 0 && (
            <Button size="sm" variant="ghost" className="ml-2" onClick={() => setMessage(null)}>
              Dismiss
            </Button>
          )}
        </p>
      )}
      {selection.capped && (
        <p role="status" className="basis-full text-label text-ink-secondary">
          A bucket holds {BUCKET_SELECTION_CAP} candidates at most, so no more can be selected.
        </p>
      )}
    </div>
  );
}
