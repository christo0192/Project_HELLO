/**
 * "New interview bot" (design 1.1 item 2): the kind of interview first, then the bot's name.
 *
 * The mock call role-play is shown and cannot be chosen: there is one, built in. A structured interview
 * opens the editor with a starter script and a default scorecard, so it can go live without setup.
 */
import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import { Button, Dialog, Field, InlineNotice, TextField, cx } from '../design';
import { createLexyBot, lexyBotErrorCopy, LIMITS } from '../../lib/lexy-bots';
import type { LexyBot } from '../../lib/lexy-bots';
import { TOUCH } from './TopicCard';

export interface NewBotDialogProps {
  open: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onCreated: (bot: LexyBot) => void;
}

export function NewBotDialog({ open, returnFocusRef, onClose, onCreated }: NewBotDialogProps) {
  const [kind, setKind] = useState<'structured' | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setKind(null);
      setName('');
      setError(null);
      setNameError(null);
    }
  }, [open]);

  async function create() {
    if (busy || kind !== 'structured') return;
    if (name.trim() === '') {
      setNameError('Give the bot a name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onCreated(await createLexyBot(name.trim()));
    } catch (e) {
      setError(lexyBotErrorCopy(e, 'The bot was not created.'));
    } finally {
      setBusy(false);
    }
  }

  const option = 'flex w-full flex-col items-start gap-1 rounded-control border p-3 text-left max-sm:min-h-11';
  return (
    <Dialog
      open={open}
      onClose={onClose}
      idPrefix="lexy-new-bot"
      title="New interview bot"
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <div className="flex flex-col gap-2">
          <p id="lexy-new-kind-label" className="form-label">What kind of interview?</p>
          {/* A radio group whose choices carry their own words: the mock call is listed and locked. */}
          <div role="radiogroup" aria-labelledby="lexy-new-kind-label" className="flex flex-col gap-2">
            <button
              type="button"
              role="radio"
              aria-checked={false}
              disabled
              aria-describedby="lexy-new-kind-roleplay-why"
              className={cx(option, 'cursor-not-allowed border-[var(--rule-2)] bg-surface-secondary')}
            >
              <span className="text-label font-medium text-ink-secondary">Mock call role-play</span>
              <span className="text-meta text-ink-secondary">
                Lexy plays a learner and the candidate sells the course. It is built in and already set up.
              </span>
              <span id="lexy-new-kind-roleplay-why" className="text-meta font-medium text-ink-secondary">
                Already set up. There is one, and it cannot be edited.
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={kind === 'structured'}
              tabIndex={0}
              onClick={() => setKind('structured')}
              className={cx(
                option,
                'cursor-pointer bg-surface hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink',
                kind === 'structured' ? 'border-ink' : 'border-[var(--control)]',
              )}
            >
              <span className="text-label font-medium text-ink">Structured interview</span>
              <span className="text-meta text-ink-secondary">
                Lexy asks the questions you set, follows up on each answer, and rates every topic.
              </span>
              {kind === 'structured' && <span className="text-meta font-medium text-ink">Chosen</span>}
            </button>
          </div>
        </div>
        {kind === 'structured' && (
          <Field label="Bot name" id="lexy-new-bot-name" hint="Your name for this bot, used in HIKU only." error={nameError ?? undefined}>
            {({ id, describedBy, invalid }) => (
              <TextField
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                aria-required
                autoFocus
                value={name}
                maxLength={LIMITS.name}
                onChange={(e) => { setName(e.target.value); setNameError(null); }}
              />
            )}
          </Field>
        )}
        {kind === null && <p className="text-label text-ink-secondary">Choose the kind of interview to start.</p>}
        {error && <InlineNotice tone="danger" role="alert">{error}</InlineNotice>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" className={TOUCH} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          {kind === 'structured' && (
            <Button type="submit" variant="primary" className={TOUCH} loading={busy}>
              Create
            </Button>
          )}
        </div>
      </form>
    </Dialog>
  );
}
