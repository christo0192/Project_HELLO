/**
 * The owner's Share panel: add a colleague by company email, see who has it and whether they opened it
 * ("Not opened yet" or "Opened"), and remove a person. No links and no switch: a person sees the bucket
 * in their own HIKU once the address is added. The panel never says whether an address has an account.
 */

import { useId, useState } from 'react';
import { api } from '../../api';
import { Button } from '../design/Button';
import { TextField } from '../design/Field';
import { InlineNotice } from '../design/Notice';
import { bucketErrorWords } from '../../lib/buckets';
import type { BucketShare } from '../../lib/buckets-types';

export interface SharePanelProps {
  bucketId: string;
  shares: BucketShare[];
  /** Read the bucket again after a change. */
  onChanged: () => Promise<void> | void;
}

export function SharePanel({ bucketId, shares, onChanged }: SharePanelProps) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const emailId = useId();
  const hintId = useId();

  async function add() {
    const value = email.trim();
    if (busy || value === '') return;
    setBusy(true);
    setError(null);
    try {
      await api.shareBucket(bucketId, value);
      setEmail('');
      await onChanged();
    } catch (e) {
      setError(bucketErrorWords(e, 'The bucket was not shared. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  async function remove(share: BucketShare) {
    if (removing) return;
    setRemoving(share.id);
    setRemoveError(null);
    try {
      await api.unshareBucket(bucketId, share.id);
      await onChanged();
    } catch (e) {
      setRemoveError(bucketErrorWords(e, 'That person could not be removed. Try again.'));
    } finally {
      setRemoving(null);
    }
  }

  return (
    <section aria-label="Share this bucket" className="rounded-card border border-line-strong bg-surface p-4">
      <h2 className="text-section text-ink">Share with colleagues</h2>
      <p className="mt-0.5 text-label text-ink-secondary">
        Add a colleague’s company email. They see this bucket in HIKU and get a notification. They can read it and add marks and comments.
      </p>

      <form
        className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-start"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <div className="min-w-0 flex-1">
          <label htmlFor={emailId} className="sr-only">
            Colleague’s company email
          </label>
          <TextField
            id={emailId}
            type="email"
            autoComplete="off"
            inputMode="email"
            placeholder="name@interviewkickstart.com"
            value={email}
            disabled={busy}
            aria-describedby={hintId}
            aria-invalid={error ? true : undefined}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        <Button type="submit" variant="primary" loading={busy} disabled={email.trim() === ''} className="sm:shrink-0">
          Share
        </Button>
      </form>
      <p id={hintId} className="mt-1.5 text-meta text-ink-tertiary">
        If this person has not signed in yet, they will see it the first time they do.
      </p>
      {error && (
        <InlineNotice tone="danger" role="alert" className="mt-2">
          {error}
        </InlineNotice>
      )}

      <div className="mt-3">
        {shares.length === 0 ? (
          <p className="text-label text-ink-secondary">Not shared with anyone yet.</p>
        ) : (
          <ul className="divide-y divide-[var(--line-strong)]">
            {shares.map((share) => (
              <li key={share.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <span className="min-w-[14rem] flex-1 break-all text-sm text-ink">
                  {share.email}
                </span>
                <span className="text-label text-ink-secondary">{share.opened ? 'Opened' : 'Not opened yet'}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={removing !== null}
                  loading={removing === share.id}
                  aria-label={`Remove ${share.email}`}
                  onClick={() => void remove(share)}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
        {removeError && (
          <InlineNotice tone="danger" role="alert" className="mt-2">
            {removeError}
          </InlineNotice>
        )}
      </div>
    </section>
  );
}
