/**
 * "How answers are rated": the five levels a main-interview topic is rated on after the call.
 *
 * The five chips are a radio group (one selected, arrow keys move between them, one tab stop). Each chip
 * always shows its word; choosing one shows how an answer at that level reads. "Write rating levels" asks
 * Hiku to write them from the topic's "What you are looking for" and the section's goal; "Write again"
 * replaces them. "Out of date" shows when the topic changed after the levels were written.
 */
import { useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Button, cx } from '../design';
import { generateLexyLevels, lexyBotErrorCopy } from '../../lib/lexy-bots';

const REQUIREMENTS_MIN = 10;
import type { LexyTopic } from '../../lib/lexy-bots';
import { useEditorStable } from './editor-context';
import { SIGNALS, fieldIds } from './script-model';
import type { SignalKey } from './script-model';

export function LevelsPreview({ topic, sectionGoal, stale }: { topic: LexyTopic; sectionGoal: string; stale: boolean }) {
  const { botId, canEdit, updateTopic, announce } = useEditorStable();
  const [selected, setSelected] = useState<SignalKey>('mixed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chips = useRef<Array<HTMLButtonElement | null>>([]);
  const baseId = useId().replace(/:/g, '-');
  const headingId = `${baseId}-heading`;
  const descId = `${baseId}-desc`;
  const levels = topic.levels;
  // The API writes levels only from requirements of at least 10 characters (the publish minimum).
  const hasRequirements = topic.requirements.trim().length >= REQUIREMENTS_MIN;
  const inert = !canEdit || busy || !hasRequirements;

  async function write() {
    if (inert) return;
    setBusy(true);
    setError(null);
    announce(`Writing rating levels for ${topic.title.trim() || 'this topic'}…`);
    try {
      const next = await generateLexyLevels(botId, { topic, section_goal: sectionGoal });
      updateTopic(topic.id, (current) => ({ ...current, levels: next }));
      announce(`Rating levels written for ${topic.title.trim() || 'this topic'}.`);
    } catch (e) {
      const message = lexyBotErrorCopy(e);
      setError(message);
      announce(message);
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = SIGNALS.length - 1;
    let next = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = index === last ? 0 : index + 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = index === 0 ? last : index - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = last;
    if (next < 0) return;
    event.preventDefault();
    setSelected(SIGNALS[next].key);
    chips.current[next]?.focus();
  }

  const selectedLabel = SIGNALS.find((s) => s.key === selected)?.label ?? '';

  return (
    <div className="flex flex-col gap-2" id={fieldIds.topic(topic.id, 'levels')} tabIndex={-1}>
      <div className="flex flex-wrap items-center gap-2">
        <p id={headingId} className="form-label">How answers are rated</p>
        {levels && stale && (
          <span className="rounded-chip bg-warning-soft px-1.5 py-0.5 text-meta font-medium text-warning-text">Out of date</span>
        )}
      </div>
      {levels ? (
        <>
          <div role="radiogroup" aria-labelledby={headingId} aria-describedby={descId} className="flex flex-wrap gap-1.5">
            {SIGNALS.map((signal, index) => {
              const on = signal.key === selected;
              return (
                <button
                  key={signal.key}
                  ref={(el) => { chips.current[index] = el; }}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  onClick={() => setSelected(signal.key)}
                  onKeyDown={(e) => onKeyDown(e, index)}
                  className={cx(
                    'min-h-9 rounded-control border px-3 text-label font-medium transition-colors duration-hover max-sm:min-h-11',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2',
                    on ? 'border-ink bg-surface-secondary text-ink' : 'border-[var(--control)] bg-surface text-ink-secondary hover:bg-surface-secondary',
                  )}
                >
                  {signal.label}
                </button>
              );
            })}
          </div>
          <p id={descId} className="glass-sunken p-3 text-label text-ink" aria-live="polite">
            <span className="font-medium">{selectedLabel}: </span>
            {levels[selected]}
          </p>
        </>
      ) : (
        <p className="text-label text-ink-tertiary">
          Not written yet. Until you write them, answers are rated against what you are looking for with general levels.
        </p>
      )}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="max-sm:h-11"
            aria-disabled={inert}
            aria-busy={busy}
            onClick={() => void write()}
          >
            {busy ? 'Writing…' : levels ? 'Write again' : 'Write rating levels'}
          </Button>
          {!hasRequirements && (
            <span className="text-meta text-ink-tertiary">Say what you are looking for first: at least {REQUIREMENTS_MIN} characters.</span>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-xs leading-5 text-error-text">{error}</p>}
    </div>
  );
}
