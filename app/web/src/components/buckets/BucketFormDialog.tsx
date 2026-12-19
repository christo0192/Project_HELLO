/**
 * Name a bucket and pick its colour: the one dialog for "New bucket" and for renaming. The colour is a
 * named choice with a swatch beside the name, so it is never carried by hue alone.
 */

import { useState } from 'react';
import type { RefObject } from 'react';
import { Button } from '../design/Button';
import { Dialog } from '../design/Dialog';
import { Field, SelectField, TextField } from '../design/Field';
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
      setError(bucketErrorWords(e, 'The bucket was not saved. Try again.'));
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
        <Field label="Colour">
          {({ id }) => (
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-3 w-3 shrink-0 rounded-full"
                style={{ background: bucketColourCss(colour) }}
              />
              <SelectField id={id} value={colour} onChange={(event) => setColour(event.target.value as BucketColour)}>
                {BUCKET_COLOURS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </SelectField>
            </div>
          )}
        </Field>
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
