/**
 * Name a bucket and pick its colour: the one dialog for "New bucket", for renaming, and (0228) for a bucket
 * saved from the Candidates filters, which also shows two read-only lines (what it fills itself with and how
 * many match now). The colour is a named choice with a swatch beside the name, so it is never carried by hue
 * alone.
 */

import { useState } from 'react';
import type { RefObject } from 'react';
import { Button } from '../design/Button';
import { Dialog } from '../design/Dialog';
import { Field, TextField } from '../design/Field';
import { InlineNotice } from '../design/Notice';
import { BUCKET_COLOURS, bucketErrorWords, bucketColourCss } from '../../lib/buckets';
import type { BucketColour } from '../../lib/buckets-types';

export interface BucketFormDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  idPrefix: string;
  submitLabel: string;
  initialName?: string;
  initialColour?: BucketColour;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Saves it. A refusal is thrown and said in words; the dialog stays open with what was typed. */
  onSubmit: (name: string, colour: BucketColour) => Promise<void>;
  /** Read-only lines above the name ("Fills itself: …", "Matches now: …"). */
  facts?: ReadonlyArray<{ label: string; value: string }>;
  /** Words for a refusal, when this dialog's refusals need their own. */
  errorWords?: (error: unknown) => string;
}

export function BucketFormDialog(props: BucketFormDialogProps) {
  // Mounted only while open, so every opening starts from the initial values.
  if (!props.open) return null;
  return <Form {...props} />;
}

function Form({
  onClose,
  title,
  description,
  idPrefix,
  submitLabel,
  initialName = '',
  initialColour = 'terracotta',
  returnFocusRef,
  onSubmit,
  facts,
  errorWords,
}: BucketFormDialogProps) {
  const [name, setName] = useState(initialName);
  const [colour, setColour] = useState<BucketColour>(initialColour);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    const value = name.trim();
    if (busy || value === '') return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(value, colour);
    } catch (e) {
      setError(errorWords ? errorWords(e) : bucketErrorWords(e, 'The bucket was not saved. Try again.'));
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={onClose} title={title} description={description} idPrefix={idPrefix} returnFocusRef={returnFocusRef} busy={busy}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {facts && facts.length > 0 && (
          <dl data-bucket-facts="" className="space-y-1 rounded-control border border-line-strong bg-surface-secondary px-3 py-2 text-sm">
            {facts.map((fact) => (
              <div key={fact.label} className="[overflow-wrap:anywhere]">
                <dt className="inline font-medium text-ink">{fact.label}:</dt> <dd className="inline text-ink-secondary">{fact.value}</dd>
              </div>
            ))}
          </dl>
        )}
        <Field label="Bucket name" hint="Up to 60 characters.">
          {({ id, describedBy, invalid }) => (
            <TextField
              id={id}
              value={name}
              maxLength={60}
              autoFocus
              autoComplete="off"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </Field>
        <fieldset>
          <legend className="form-label">Colour</legend>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {BUCKET_COLOURS.map((c) => (
              <label
                key={c.value}
                className="flex min-h-8 cursor-pointer items-center gap-1.5 rounded-control border border-[var(--control)] px-2.5 text-label text-ink hover:bg-surface-secondary has-[:checked]:border-ink has-[:checked]:font-medium has-[:checked]:shadow-[0_0_0_1px_var(--ink)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ink has-[:focus-visible]:ring-offset-2 [@media(pointer:coarse)]:min-h-11"
              >
                <input type="radio" name={`${idPrefix}-colour`} value={c.value} checked={colour === c.value} onChange={() => setColour(c.value)} className="sr-only" />
                <span aria-hidden="true" className="h-3 w-3 shrink-0 rounded-full" style={{ background: bucketColourCss(c.value) }} />
                {c.label}
              </label>
            ))}
          </div>
        </fieldset>
        {error && (
          <InlineNotice tone="danger" role="alert">
            {error}
          </InlineNotice>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={name.trim() === ''}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
