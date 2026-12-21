/**
 * One of the Candidates page's two date filters (owner, 2026-12-16): "Date added" and
 * "Scorecard date". A short fixed list (the app's Combobox, without a search box): Any
 * time, Today, Yesterday, Last 7 days, Last 30 days, Custom range. A muted word inside the
 * control ("Added:" / "Scored:") tells the two apart; the accessible name stays the label.
 *
 * CUSTOM RANGE opens two day fields under the toolbar (`DateRangeFields`), the browser's
 * own date inputs: keyboard and phone friendly, no new library. The range applies once
 * both days are set and the first is not after the second; until then the list is not
 * narrowed, and a start after the end says so in words beside the fields.
 */
import { useEffect, useId, useState } from 'react';
import { Combobox } from '../design';
import { cx } from '../design/cx';
import { DATE_PRESETS, DATE_PRESET_LABEL, isFilterDay, type DateChoice } from './candidateDates';


const OPTIONS: { value: DateChoice; label: string }[] = [
  { value: 'any', label: 'Any time' },
  ...DATE_PRESETS.map((preset) => ({ value: preset as DateChoice, label: DATE_PRESET_LABEL[preset] })),
  { value: 'custom', label: 'Custom range' },
];

export function DateFilterSelect({
  id,
  label,
  prefix,
  value,
  onChange,
  className,
}: {
  id: string;
  /** "Date added" / "Scorecard date": printed, and the control's name. */
  label: string;
  /** Printed inside the control before the value ("Added:"). */
  prefix?: string;
  value: DateChoice;
  onChange: (choice: DateChoice) => void;
  className?: string;
}) {
  const labelId = `${id}-label`;
  return (
    <div data-date-filter={id} className={cx('min-w-0', className)}>
      {/* The name is for a screen reader: the words "Added:" / "Scored:" sit inside the control. */}
      <span id={labelId} className="sr-only">
        {label}
      </span>
      <Combobox
        id={id}
        labelId={labelId}
        size="md"
        floating
        oneLine
        prefix={prefix}
        searchable={false}
        value={value}
        onChange={(next) => onChange(next as DateChoice)}
        options={OPTIONS}
        placeholder="Any time"
        searchLabel={`${label} choices`}
        listLabel={label}
        noun={['choice', 'choices']}
        className="w-full"
      />
    </div>
  );
}

/**
 * The custom range's two days. `value` is the range in the address (or null); `onApply`
 * receives a whole range once both days are set and in order.
 */
export function DateRangeFields({
  label,
  value,
  onApply,
}: {
  /** "Date added" / "Scorecard date". */
  label: string;
  value: { from: string; to: string } | null;
  onApply: (range: { from: string; to: string }) => void;
}) {
  const baseId = useId();
  const [from, setFrom] = useState(value?.from ?? '');
  const [to, setTo] = useState(value?.to ?? '');
  // The address changed from elsewhere (Back, a chip): the fields follow it.
  const valueKey = value ? `${value.from}..${value.to}` : '';
  useEffect(() => {
    if (!value) return;
    setFrom(value.from);
    setTo(value.to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [valueKey]);
  const reversed = isFilterDay(from) && isFilterDay(to) && from > to;
  const commit = (nextFrom: string, nextTo: string) => {
    if (!isFilterDay(nextFrom) || !isFilterDay(nextTo) || nextFrom > nextTo) return;
    if (value && value.from === nextFrom && value.to === nextTo) return;
    onApply({ from: nextFrom, to: nextTo });
  };
  const errorId = `${baseId}-error`;
  const field =
    'min-h-9 w-full min-w-0 rounded-control border bg-[var(--c-surface)] px-2 sm:w-auto text-label text-[var(--c-ink)] tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] [@media(pointer:coarse)]:min-h-11';
  return (
    <fieldset data-date-range={label} className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1.5 sm:flex sm:flex-wrap sm:items-center">
      <legend className="sr-only">{`${label}, custom range`}</legend>
      <span aria-hidden="true" className="col-span-2 text-label font-medium text-[var(--c-ink-secondary)]">
        {label}:
      </span>
      <label className="flex min-w-0 flex-col gap-1 text-label text-[var(--c-ink-secondary)] sm:flex-row sm:items-center sm:gap-1.5">
        From
        <input
          type="date"
          value={from}
          max={isFilterDay(to) ? to : undefined}
          aria-invalid={reversed || undefined}
          aria-describedby={reversed ? errorId : undefined}
          onChange={(event) => {
            const next = event.currentTarget.value;
            setFrom(next);
            commit(next, to);
          }}
          className={cx(field, reversed ? 'border-[var(--c-negative)]' : 'border-[var(--c-control-border)]')}
        />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-label text-[var(--c-ink-secondary)] sm:flex-row sm:items-center sm:gap-1.5">
        To
        <input
          type="date"
          value={to}
          min={isFilterDay(from) ? from : undefined}
          aria-invalid={reversed || undefined}
          aria-describedby={reversed ? errorId : undefined}
          onChange={(event) => {
            const next = event.currentTarget.value;
            setTo(next);
            commit(from, next);
          }}
          className={cx(field, reversed ? 'border-[var(--c-negative)]' : 'border-[var(--c-control-border)]')}
        />
      </label>
      <span id={errorId} role="status" className="col-span-2 text-xs text-[var(--c-ink-secondary)]">
        {reversed ? 'The start day is after the end day.' : !value ? 'Pick both days. India time, both days included.' : 'India time, both days included.'}
      </span>
    </fieldset>
  );
}
