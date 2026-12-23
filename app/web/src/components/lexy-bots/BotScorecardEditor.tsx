/**
 * The Scorecard tab (design 6.2.2): which main-interview topics are rated and their weights, what a
 * not-met Yes/no criteria topic does, the Select and Borderline thresholds, the coverage Select needs,
 * the Strong no cap, and the fixed must-have rules. Calibrate sits under it.
 *
 * Weights follow the agent scorecard's convention (`RoleScorecardEditor`): "Equal weights" by default, or
 * typed percent per rated topic with a running total; publishing is refused until the total is exactly
 * 100% and every rated topic is above 0. Nothing rebalances a number the TA typed.
 */
import { useEffect, useId, useState } from 'react';
import { Field, InlineNotice, SegmentedControl, Switch, TextField, cx } from '../design';
import { bpsToPercent, formatWeightPercent } from '../../lib/scorecard-weights';
import type { CriteriaEffect, LexyScorecard } from '../../lib/lexy-bots';
import { CalibratePanel } from './CalibratePanel';
import { useEditor } from './editor-context';
import { KIND_LABEL, equaliseScorecard, fieldIds, ratedIds, rateableTopics } from './script-model';

const EFFECTS: Array<{ value: CriteriaEffect; label: string }> = [
  { value: 'reject', label: 'Reject' },
  { value: 'at_most_borderline', label: 'At most Borderline' },
  { value: 'no_effect', label: 'No effect' },
];

/** A typed percent ("33.33") as basis points, or null when it is not a number from 0 to 100. */
function percentToBps(text: string): number | null {
  if (!/^\d{1,3}(?:[.,]\d{0,2})?$/.test(text.trim())) return null;
  const value = Number(text.trim().replace(',', '.'));
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return Math.round(value * 100);
}

function WeightInput({ topicId, title, bps, disabled, onChange }: { topicId: string; title: string; bps: number; disabled: boolean; onChange: (bps: number) => void }) {
  const { reportTypedIssue } = useEditor();
  const id = `lexy-weight-${topicId}`;
  const [text, setText] = useState(String(bpsToPercent(bps)));
  const [bad, setBad] = useState(false);
  // A problem lives only while its field is on the page: gone with the field (equal weights, rating
  // off, topic deleted, another tab), so Publish is never held by a field that cannot be fixed.
  useEffect(() => () => reportTypedIssue(id, null), [id, reportTypedIssue]);
  return (
    <span className="inline-flex items-center gap-1">
      <label htmlFor={id} className="sr-only">Weight of {title}, in percent</label>
      <TextField
        id={id}
        size="sm"
        className="w-20 text-right tabular-nums"
        inputMode="decimal"
        value={text}
        readOnly={disabled}
        aria-invalid={bad || undefined}
        aria-describedby={bad ? `${id}-error` : undefined}
        onChange={(e) => {
          setText(e.target.value);
          const next = percentToBps(e.target.value);
          setBad(next === null);
          if (next !== null) onChange(next);
          // Not valid yet: the draft keeps the last weight, and publishing waits (it is listed with the problems).
          reportTypedIssue(id, next === null
            ? { tab: 'scorecard', where: `Scorecard, weight of ${title}`, message: 'Type a number from 0 to 100.' }
            : null);
        }}
      />
      <span aria-hidden="true" className="text-label text-ink-secondary">%</span>
      {bad && <span id={`${id}-error`} className="sr-only">Type a number from 0 to 100.</span>}
    </span>
  );
}

function NumberSetting({
  id, label, hint, value, min, max, error, disabled, onChange,
}: {
  id: string; label: string; hint: string; value: number; min: number; max: number; error?: string; disabled: boolean; onChange: (n: number) => void;
}) {
  const { reportTypedIssue } = useEditor();
  const [text, setText] = useState(String(value));
  useEffect(() => () => reportTypedIssue(id, null), [id, reportTypedIssue]);
  const n = Number(text);
  const valid = /^\d+$/.test(text.trim()) && n >= min && n <= max;
  return (
    <Field label={label} id={id} hint={hint} error={valid ? error : `Choose a whole number from ${min} to ${max}.`}>
      {({ id: inputId, describedBy, invalid }) => (
        <TextField
          id={inputId}
          className="w-24 tabular-nums"
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          readOnly={disabled}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const next = Number(e.target.value);
            const ok = /^\d+$/.test(e.target.value.trim()) && next >= min && next <= max;
            if (ok) onChange(next);
            // Out of range: the draft keeps its last value and publishing waits until this is fixed.
            reportTypedIssue(id, ok
              ? null
              : { tab: 'scorecard', where: `Scorecard, ${label}`, message: `Choose a whole number from ${min} to ${max}.` });
          }}
        />
      )}
    </Field>
  );
}

export function BotScorecardEditor() {
  const { draft, canEdit, update, fieldError } = useEditor();
  const scorecard = draft.scorecard;
  const topics = rateableTopics(draft.script);
  const rated = ratedIds(scorecard);
  const items = topics.filter((t) => t.role === 'item');
  const criteriaTopics = topics.filter((t) => t.role === 'criteria');
  const weightOf = new Map(scorecard.items.map((item) => [item.topic_id, item.weight_bps]));
  const custom = scorecard.weights_mode === 'custom';
  const ratedList = topics.filter((t) => rated.has(t.topic_id));
  const total = ratedList.reduce((sum, t) => sum + (weightOf.get(t.topic_id) ?? 0), 0);
  const anyZero = ratedList.some((t) => (weightOf.get(t.topic_id) ?? 0) <= 0);
  const neverSelect = ratedList.length > 0 && ratedList.every((t) => t.role === 'criteria');
  const totalId = useId().replace(/:/g, '-');

  const set = (change: (s: LexyScorecard) => LexyScorecard) => update((d) => ({ ...d, scorecard: change(d.scorecard) }));
  const setItem = (topicId: string, patch: { rated?: boolean; weight_bps?: number }) =>
    set((s) => ({ ...s, items: s.items.map((item) => (item.topic_id === topicId ? { ...item, ...patch } : item)) }));
  const setCriteria = (topicId: string, patch: { when_not_met?: CriteriaEffect; rated?: boolean }) =>
    set((s) => ({
      ...s,
      criteria: s.criteria.map((entry) => (entry.topic_id === topicId ? { ...entry, ...patch } : entry)),
      items: patch.rated === undefined ? s.items : s.items.map((item) => (item.topic_id === topicId ? { ...item, rated: patch.rated as boolean } : item)),
    }));
  const delta = total - 10000;
  const totalWords = delta === 0
    ? `Total ${formatWeightPercent(total)}`
    : `Total ${formatWeightPercent(total)}: ${formatWeightPercent(Math.abs(delta))} ${delta < 0 ? 'short of' : 'over'} 100%`;

  const weightCell = (topicId: string, title: string) =>
    !rated.has(topicId) ? (
      <span className="text-label text-ink-tertiary">Not rated: shown on the review page only</span>
    ) : custom ? (
      <WeightInput
        key={`${topicId}-custom`}
        topicId={topicId}
        title={title}
        bps={weightOf.get(topicId) ?? 0}
        disabled={!canEdit}
        onChange={(bps) => setItem(topicId, { weight_bps: bps })}
      />
    ) : (
      <span className="text-label tabular-nums text-ink-secondary">{formatWeightPercent(weightOf.get(topicId) ?? 0)}</span>
    );

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="lexy-scorecard-rated-heading" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="lexy-scorecard-rated-heading" className="text-section text-ink">Rated topics</h2>
            <p className="mt-1 max-w-[70ch] text-label text-ink-secondary">
              Every Competency topic, and every Open-ended topic that says what you are looking for, is rated on five levels
              after the call. Turn one off to show it on the review page only.
            </p>
          </div>
          <fieldset className="flex flex-col gap-1">
            <legend className="form-label mb-1">Weights</legend>
            {([
              ['equal', 'Equal weights'],
              ['custom', 'Set weights myself'],
            ] as const).map(([mode, label]) => (
              <label key={mode} className="flex items-center gap-2 text-label text-ink max-sm:min-h-11">
                <input
                  type="radio"
                  name="lexy-weights-mode"
                  checked={scorecard.weights_mode === mode}
                  disabled={!canEdit}
                  onChange={() => {
                    if (!canEdit || mode === scorecard.weights_mode) return;
                    set((s) => (mode === 'equal' ? equaliseScorecard({ ...s, weights_mode: 'equal' }) : { ...s, weights_mode: 'custom' }));
                  }}
                />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
        </div>

        {items.length === 0 && criteriaTopics.length === 0 ? (
          <p id={fieldIds.scorecardRated} tabIndex={-1} className="text-label text-ink-tertiary">
            The main interview has no topic that can be rated yet.
          </p>
        ) : (
          <ul id={fieldIds.scorecardRated} tabIndex={-1} className="divide-y divide-[var(--rule)] border-y border-[var(--rule)]" aria-label="Rated topics">
            {items.map((topic) => (
              <li key={topic.topic_id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="break-words text-label font-medium text-ink">{topic.title.trim() || 'Untitled topic'}</p>
                  <p className="text-meta text-ink-secondary">{KIND_LABEL[topic.kind]} · {topic.section_title.trim() || 'Untitled section'}</p>
                </div>
                <div className="flex flex-wrap items-center gap-4">
                  {weightCell(topic.topic_id, topic.title.trim() || 'this topic')}
                  <Switch
                    size="sm"
                    checked={rated.has(topic.topic_id)}
                    disabled={!canEdit}
                    aria-label={`Rate ${topic.title.trim() || 'this topic'}`}
                    onCheckedChange={(on) => setItem(topic.topic_id, { rated: on })}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
        {custom && ratedList.length > 0 && (
          <p
            id={fieldIds.scorecardWeights}
            tabIndex={-1}
            className={cx('text-label tabular-nums', delta === 0 && !anyZero ? 'text-ink-secondary' : 'font-medium text-error-text')}
          >
            <span id={totalId}>{totalWords}</span>
            {anyZero && '. Every rated topic needs a weight above 0.'}
            {(delta !== 0 || anyZero) && ' Publishing waits until the total is exactly 100%.'}
          </p>
        )}
        {fieldError(fieldIds.scorecardWeights) && delta === 0 && !anyZero && (
          <p role="alert" className="text-xs leading-5 text-error-text">{fieldError(fieldIds.scorecardWeights)}</p>
        )}
        {fieldError(fieldIds.scorecardRated) && (
          <p role="alert" className="text-xs leading-5 text-error-text">{fieldError(fieldIds.scorecardRated)}</p>
        )}
        {neverSelect && (
          <InlineNotice tone="warning" role="none">
            This bot can give Borderline or Reject but never Select. Rate at least one Competency or Open-ended topic to allow Select.
          </InlineNotice>
        )}
      </section>

      {criteriaTopics.length > 0 && (
        <section aria-labelledby="lexy-scorecard-criteria-heading" className="flex flex-col gap-3">
          <div>
            <h2 id="lexy-scorecard-criteria-heading" className="text-section text-ink">Yes/no criteria</h2>
            <p className="mt-1 max-w-[70ch] text-label text-ink-secondary">
              What happens when the review confirms a criteria topic was not met. A not-met answer counts only when every review
              run agrees and quotes the candidate.
            </p>
          </div>
          <ul className="divide-y divide-[var(--rule)] border-y border-[var(--rule)]" aria-label="Yes/no criteria">
            {criteriaTopics.map((topic) => {
              const entry = scorecard.criteria.find((c) => c.topic_id === topic.topic_id);
              const name = topic.title.trim() || 'this topic';
              return (
                <li key={topic.topic_id} className="flex flex-col gap-3 py-3">
                  <div>
                    <p className="break-words text-label font-medium text-ink">{topic.title.trim() || 'Untitled topic'}</p>
                    <p className="text-meta text-ink-secondary">{topic.section_title.trim() || 'Untitled section'}</p>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="form-label">If not met</span>
                    <SegmentedControl<CriteriaEffect>
                      ariaLabel={`If not met: ${name}`}
                      value={entry?.when_not_met ?? 'at_most_borderline'}
                      onChange={(next) => { if (canEdit) setCriteria(topic.topic_id, { when_not_met: next }); }}
                      options={EFFECTS.map((effect) => ({ ...effect, disabled: !canEdit }))}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <Switch
                      size="sm"
                      label="Also rate it"
                      description="Met counts as Strong yes and not met as Strong no, with a weight."
                      checked={entry?.rated ?? false}
                      disabled={!canEdit}
                      onCheckedChange={(on) => setCriteria(topic.topic_id, { rated: on })}
                    />
                    {(entry?.rated ?? false) && weightCell(topic.topic_id, name)}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section aria-labelledby="lexy-scorecard-result-heading" className="flex flex-col gap-4">
        <div>
          <h2 id="lexy-scorecard-result-heading" className="text-section text-ink">Result</h2>
          <p className="mt-1 max-w-[70ch] text-label text-ink-secondary">
            The rated topics make a score from 0 to 100, on the same scale as TA screening.
          </p>
        </div>
        <div className="flex flex-wrap gap-6">
          <NumberSetting
            id="lexy-scorecard-select"
            label="Select at"
            hint="From 50 to 95."
            value={scorecard.select_min}
            min={50}
            max={95}
            disabled={!canEdit}
            onChange={(n) => set((s) => ({ ...s, select_min: n }))}
          />
          <NumberSetting
            id={fieldIds.scorecardBorderline}
            label="Borderline at"
            hint="From 20 to 90, and at least 5 below Select."
            value={scorecard.borderline_min}
            min={20}
            max={90}
            error={
              scorecard.borderline_min > scorecard.select_min - 5
                ? 'Borderline must be at least 5 below Select.'
                : fieldError(fieldIds.scorecardBorderline)
            }
            disabled={!canEdit}
            onChange={(n) => set((s) => ({ ...s, borderline_min: n }))}
          />
          <NumberSetting
            id="lexy-scorecard-coverage"
            label="Select needs at least this % of rated topics answered"
            hint="From 0 to 100. Below it, the result is at most Borderline."
            value={scorecard.select_needs_coverage_pct}
            min={0}
            max={100}
            disabled={!canEdit}
            onChange={(n) => set((s) => ({ ...s, select_needs_coverage_pct: n }))}
          />
        </div>
        <Switch
          label="A Strong no on any rated topic caps the result at Borderline"
          checked={scorecard.strong_no_caps_at_borderline}
          disabled={!canEdit}
          onCheckedChange={(on) => set((s) => ({ ...s, strong_no_caps_at_borderline: on }))}
        />
      </section>

      <section aria-labelledby="lexy-scorecard-checks-heading" className="flex flex-col gap-2">
        <h2 id="lexy-scorecard-checks-heading" className="text-section text-ink">Must-have checks</h2>
        <ul className="list-disc space-y-1 pl-5 text-label text-ink-secondary">
          <li>A check the review confirms as not met gives Reject.</li>
          <li>A check that failed during the call but that the review cannot confirm gives Borderline, so a person decides.</li>
          <li>These rules are fixed and are the same for every bot.</li>
        </ul>
      </section>

      <CalibratePanel />
    </div>
  );
}
