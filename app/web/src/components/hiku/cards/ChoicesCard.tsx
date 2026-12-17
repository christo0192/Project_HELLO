/**
 * The choices card (calibration slice 1, item 5): 1 to 3 questions Hiku asks at the end of a reply, each
 * with 2 to 4 options (a label and a one-line description), single or multi select, and always a free-text
 * "Something else". Drawn only from the server's checked card (lib/hiku/choices.ts).
 *
 *   - Each question is a fieldset named by its header and question; options are real radio buttons or
 *     checkboxes, each described by its description line, so the keyboard and a screen reader work as for
 *     any form (arrows move within a radio group, Space ticks a checkbox). "Something else" reveals a text
 *     field that takes focus.
 *   - "Send answer" is enabled once every question has an answer. One answer locks the card (the server
 *     refuses a second with 409 `choices_settled`); typing a normal message instead settles it too. The
 *     state comes from the messages after the card (`choicesStateOf`), so a reload shows the same thing.
 *   - Options are never a confirmation: picking one only sends the answer as your message.
 *   - Theme tokens only (Option B): terracotta as the tick's fill, ink focus rings; touch targets 44 px on a
 *     coarse pointer; text wraps anywhere at phone width.
 */
import { useEffect, useId, useState } from 'react';
import { Button, InlineNotice, TextField } from '../../design';
import { cx } from '../../design/cx';
import {
  answerComplete,
  answerPayload,
  answerPreview,
  CHOICES_COPY,
  HIKU_CHOICES_OTHER_LABEL,
  HIKU_CHOICES_OTHER_MAX,
  type HikuChoiceDraft,
  type HikuChoicesAnswerPayload,
  type HikuChoicesCardData,
  type HikuChoicesState,
} from '../../../lib/hiku/choices';

export interface ChoicesCardProps {
  messageId: string;
  card: HikuChoicesCardData;
  state: HikuChoicesState;
  /** The answer the user sent (from their answer message), when answered. */
  answer?: Array<{ header: string; picked: string[]; other: string | null }> | null;
  /** Send the answer (resolves when the server took it; rejects with a sentence to show). */
  onAnswer: (payload: HikuChoicesAnswerPayload, preview: string) => Promise<void>;
  /** False while a turn runs or the chat cannot take a message. */
  canSend?: boolean;
}

const OTHER = -1;

export function ChoicesCard({ messageId, card, state, answer, onAnswer, canSend = true }: ChoicesCardProps) {
  const baseId = useId();
  const [drafts, setDrafts] = useState<HikuChoiceDraft[]>(() => card.questions.map(() => ({ picked: [], other: null })));
  const [otherOn, setOtherOn] = useState<boolean[]>(() => card.questions.map(() => false));
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The "Something else" field just revealed takes focus once it is in the page.
  const [focusOther, setFocusOther] = useState<number | null>(null);
  useEffect(() => {
    if (focusOther === null) return;
    document.getElementById(`${baseId}-q${focusOther}-other-text`)?.focus();
    setFocusOther(null);
  }, [focusOther, baseId]);
  const open = state === 'open' && !sent;
  const effective = drafts.map((d, i) => ({ picked: d.picked, other: otherOn[i] ? d.other : null }));
  const complete = answerComplete(card, effective);

  const pick = (qi: number, oi: number, multi: boolean, on: boolean) => {
    setError(null);
    if (oi === OTHER) {
      setOtherOn((was) => was.map((v, i) => (i === qi ? on : v)));
      if (!multi && on) setDrafts((was) => was.map((d, i) => (i === qi ? { ...d, picked: [] } : d)));
      if (on) setFocusOther(qi);
      return;
    }
    setDrafts((was) => was.map((d, i) => {
      if (i !== qi) return d;
      if (!multi) return { ...d, picked: on ? [oi] : [] };
      return { ...d, picked: on ? [...new Set([...d.picked, oi])] : d.picked.filter((p) => p !== oi) };
    }));
    if (!multi && on) setOtherOn((was) => was.map((v, i) => (i === qi ? false : v)));
  };

  const submit = async () => {
    if (!complete || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onAnswer(answerPayload(messageId, effective), answerPreview(card, effective));
      setSent(true);
    } catch (e) {
      setError(e instanceof Error && e.message.trim() !== '' ? e.message : CHOICES_COPY.failed);
    } finally {
      setBusy(false);
    }
  };

  const headingId = `${baseId}-heading`;
  return (
    <section
      role="region"
      aria-labelledby={headingId}
      data-hiku-card="choices"
      data-hiku-choices-state={open ? 'open' : sent ? 'answered' : state}
      className="mt-3 overflow-hidden rounded-card border border-line-strong"
    >
      <header className="border-b border-line bg-surface-secondary px-4 py-2.5">
        <h3 id={headingId} className="text-sm font-semibold text-ink">
          {CHOICES_COPY.heading}
        </h3>
        {open && <p className="text-label text-ink-secondary">{CHOICES_COPY.hint}</p>}
      </header>
      <div className="space-y-4 px-4 py-3">
        {card.questions.map((q, qi) => {
          const name = `${baseId}-q${qi}`;
          const given = answer?.find((a) => a.header === q.header) ?? null;
          return (
            <fieldset key={name} disabled={!open || busy} className="min-w-0 space-y-1.5">
              <legend className="text-sm text-ink [overflow-wrap:anywhere]">
                <span className="font-semibold">{q.header}</span>
                <span className="text-ink-secondary"> · </span>
                <span>{q.question}</span>
              </legend>
              {open ? (
                <ul className="space-y-1">
                  {q.options.map((o, oi) => {
                    const id = `${name}-o${oi}`;
                    const checked = drafts[qi].picked.includes(oi);
                    return (
                      <li key={id}>
                        <label
                          htmlFor={id}
                          className={cx(
                            'flex min-h-11 cursor-pointer items-start gap-2.5 rounded-control px-2 py-1.5 sm:min-h-0',
                            checked ? 'bg-surface-secondary' : 'hover:bg-surface-secondary',
                          )}
                        >
                          <input
                            id={id}
                            type={q.multi_select ? 'checkbox' : 'radio'}
                            name={name}
                            checked={checked}
                            aria-describedby={`${id}-d`}
                            onChange={(event) => pick(qi, oi, q.multi_select, event.currentTarget.checked)}
                            className="mt-1 h-4 w-4 shrink-0 accent-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-1"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-medium text-ink [overflow-wrap:anywhere]">{o.label}</span>
                            <span id={`${id}-d`} className="block text-label text-ink-secondary [overflow-wrap:anywhere]">
                              {o.description}
                            </span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                  <li>
                    <label
                      htmlFor={`${name}-other`}
                      className={cx('flex min-h-11 cursor-pointer items-center gap-2.5 rounded-control px-2 py-1.5 sm:min-h-0', otherOn[qi] ? 'bg-surface-secondary' : 'hover:bg-surface-secondary')}
                    >
                      <input
                        id={`${name}-other`}
                        type={q.multi_select ? 'checkbox' : 'radio'}
                        name={name}
                        checked={otherOn[qi]}
                        onChange={(event) => pick(qi, OTHER, q.multi_select, event.currentTarget.checked)}
                        className="h-4 w-4 shrink-0 accent-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-1"
                      />
                      <span className="text-sm font-medium text-ink">{HIKU_CHOICES_OTHER_LABEL}</span>
                    </label>
                    {otherOn[qi] && (
                      <div className="pl-8 pr-1 pt-1">
                        <TextField
                          id={`${name}-other-text`}
                          aria-label={`${q.header}: ${HIKU_CHOICES_OTHER_LABEL}`}
                          placeholder={CHOICES_COPY.otherPlaceholder}
                          maxLength={HIKU_CHOICES_OTHER_MAX}
                          value={drafts[qi].other ?? ''}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            setDrafts((was) => was.map((d, i) => (i === qi ? { ...d, other: value } : d)));
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && complete) {
                              event.preventDefault();
                              void submit();
                            }
                          }}
                        />
                      </div>
                    )}
                  </li>
                </ul>
              ) : (
                <p className="text-sm text-ink-secondary [overflow-wrap:anywhere]">
                  {given ? [...given.picked, ...(given.other ? [`${HIKU_CHOICES_OTHER_LABEL.toLowerCase()}: ${given.other}`] : [])].join(', ') : q.options.map((o) => o.label).join(' · ')}
                </p>
              )}
            </fieldset>
          );
        })}
      </div>
      <footer className="space-y-2 border-t border-line bg-surface-secondary px-4 py-2.5">
        {open ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" size="sm" loading={busy} disabled={!complete || busy || !canSend} onClick={() => void submit()} aria-describedby={complete ? undefined : `${baseId}-incomplete`}>
              {CHOICES_COPY.send}
            </Button>
            {!complete && (
              <span id={`${baseId}-incomplete`} className="text-label text-ink-secondary">
                {CHOICES_COPY.pickAll}
              </span>
            )}
          </div>
        ) : null}
        <p role="status" className={open ? 'sr-only' : 'text-label text-ink-secondary'} data-hiku-choices-line="">
          {open ? '' : state === 'answered' || sent ? CHOICES_COPY.answered : CHOICES_COPY.settled}
        </p>
        {error && open && (
          <InlineNotice tone="danger" role="alert">
            {error}
          </InlineNotice>
        )}
      </footer>
    </section>
  );
}
