/**
 * Integrity checks: the admin section of R1 settings for the twelve integrity rules (M044, contracts
 * §7 and §9.4). Admin only, like the page around it; the API re-checks.
 *
 * Its own form and its own Save, as the dashboard reading has: it sends `integrity_rules` alone, with
 * only the rules that changed, each whole (`integrityRulesPatch`). The page's main form is untouched by
 * it, and the page rebases that form onto the answer as it does after a reading.
 *
 * Behaviour that matters:
 *  - Nothing is applied optimistically: after a save the section shows what the server answered.
 *  - Letting Lexy speak about a rule asks for a second click that says plainly that she will speak to
 *    real candidates while the integrity system switch is on.
 *  - Bounds are checked here first; a refusal the API names a field for is shown next to that field and
 *    the rule is opened on it.
 *  - An API without these settings yet shows "not available yet", and a rule it sends in a shape this
 *    page cannot read is listed but cannot be changed.
 *  - Every change is audited server-side, as every other R1 setting is.
 *  - One line under the description says how the integrity system switch is set, when the settings read
 *    reports it (R26); an older API's page says nothing about it.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError } from '../../api';
import { Button, Field, GlassPanel, InlineNotice, SectionHeader, Switch, TextField } from '../design';
import { INTEGRITY_RULE_NAMES, R1_INTEGRITY_RULE_IDS } from '../../lib/r1-integrity';
import type { R1IntegrityRuleId } from '../../lib/r1-integrity';
import {
  INTEGRITY_MODE_TEXT,
  INTEGRITY_RULE_DESCRIPTIONS,
  draftFromRule,
  integrityEngineText,
  integrityFieldFromApi,
  integrityFieldsOf,
  integrityHintText,
  integrityRuleSummary,
  integrityRulesPatch,
  readIntegrityRules,
  ruleCanSpeak,
  ruleDraftChanged,
  rulesTurningToSpeak,
  validateRuleDraft,
} from '../../lib/r1-integrity-rules';
import type { IntegrityAction, IntegrityDrafts, IntegrityMode, IntegrityRuleDraft } from '../../lib/r1-integrity-rules';
import type { R1SettingsResponse } from '../../lib/r1-types';

const DESCRIPTION =
  'What the integrity watcher notes in Google Meet R1 interviews, and when Lexy may speak about it. ' +
  'Observations are for a reviewer to check: they never change a candidate’s status or score. Whether ' +
  'any of this runs is set by the integrity system switch on the API (R1_MEET_INTEGRITY), not here. ' +
  'Every change is audited.';

const ACTION_OPTIONS: ReadonlyArray<{ value: IntegrityAction; label: string; hint: string }> = [
  { value: 'record', label: 'Record only', hint: 'Noted for reviewers. Lexy says nothing.' },
  {
    value: 'record_and_speak',
    label: 'Record and let Lexy speak',
    hint: 'Noted for reviewers, and Lexy says this check’s line to the candidate, within her limits.',
  },
];

const fieldId = (ruleId: string, key: string) => `integrity-${ruleId}-${key.replace(/\./g, '-')}`;

type RuleErrors = Readonly<Partial<Record<R1IntegrityRuleId, Readonly<Record<string, string>>>>>;

export interface IntegrityRulesSectionProps {
  saved: R1SettingsResponse;
  /** The integrity system switch the settings read reported (R26); null when it did not say. */
  mode?: IntegrityMode | null;
  /** A save starts: the page answers with its place in the order of saves, handed back with the answer. */
  onSaveStart?: () => number;
  /** The PUT's answer: the page keeps it and rebases its own form onto it. */
  onSaved: (next: R1SettingsResponse, started: number) => void;
  /** Says a result in the page's status line. */
  onNotice: (text: string | null) => void;
}

/** One plain line on how the switch is set, under the section's description; nothing when it is not known. */
function ModeLine({ mode }: { mode: IntegrityMode | null }) {
  if (mode === null) return null;
  return (
    <p className="mt-3 text-sm text-ink-secondary" data-integrity-mode={mode}>
      {INTEGRITY_MODE_TEXT[mode]}
    </p>
  );
}

export function IntegrityRulesSection({ saved, mode = null, onSaveStart, onSaved, onNotice }: IntegrityRulesSectionProps) {
  const uid = useId().replace(/:/g, '');
  const read = useMemo(() => readIntegrityRules(saved.integrity_rules), [saved.integrity_rules]);
  // Only what the admin changed; every other rule reads straight from what is saved.
  const [edits, setEdits] = useState<IntegrityDrafts>({});
  const [open, setOpen] = useState<ReadonlySet<R1IntegrityRuleId>>(new Set());
  const [errors, setErrors] = useState<RuleErrors>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<R1IntegrityRuleId[] | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const saveRef = useRef<HTMLButtonElement | null>(null);
  // Where focus goes once a press has redrawn the section (S6): its Save, or the section after a save.
  const [focusTo, setFocusTo] = useState<'save' | 'section' | null>(null);
  useEffect(() => {
    if (focusTo === null || saving) return;
    (focusTo === 'save' ? saveRef.current : sectionRef.current)?.focus({ preventScroll: focusTo === 'section' });
    setFocusTo(null);
  }, [focusTo, saving]);

  const headingId = `r1-integrity-${uid}`;

  if (read.state !== 'ready') {
    return (
      <GlassPanel as="section" aria-labelledby={headingId} data-integrity-section="">
        <SectionHeader id={headingId} level={2} title="Integrity checks" description={DESCRIPTION} />
        <ModeLine mode={mode} />
        <p className="mt-3 text-sm text-ink-secondary" data-integrity-rules={read.state}>
          {read.state === 'absent'
            ? 'Not available yet: the API does not send the integrity check settings.'
            : 'The integrity check settings could not be read, so they cannot be changed here.'}
        </p>
      </GlassPanel>
    );
  }

  const drafts: IntegrityDrafts = (() => {
    const all: Partial<Record<R1IntegrityRuleId, IntegrityRuleDraft>> = {};
    for (const id of R1_INTEGRITY_RULE_IDS) {
      const rule = read.rules[id];
      if (rule.state === 'ok') all[id] = edits[id] ?? draftFromRule(id, rule.setting);
    }
    return all;
  })();
  const patch = integrityRulesPatch(drafts, read);
  const dirty = Object.keys(patch).length > 0;

  function edit(ruleId: R1IntegrityRuleId, change: (draft: IntegrityRuleDraft) => IntegrityRuleDraft, key?: string) {
    const rule = read.state === 'ready' ? read.rules[ruleId] : null;
    if (!rule || rule.state !== 'ok') return;
    setEdits((current) => {
      const next = change(current[ruleId] ?? draftFromRule(ruleId, rule.setting));
      const copy: Partial<Record<R1IntegrityRuleId, IntegrityRuleDraft>> = { ...current };
      if (ruleDraftChanged(ruleId, next, rule.setting)) copy[ruleId] = next;
      else delete copy[ruleId];
      return copy;
    });
    setConfirming(null);
    setSaveError(null);
    onNotice(null);
    setErrors((current) => {
      const own = current[ruleId];
      if (!own) return current;
      const rest = { ...own };
      if (key) delete rest[key];
      delete rest.action;
      return { ...current, [ruleId]: rest };
    });
  }

  function toggle(ruleId: R1IntegrityRuleId) {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(ruleId)) next.delete(ruleId);
      else next.add(ruleId);
      return next;
    });
  }

  function showError(ruleId: R1IntegrityRuleId, key: string) {
    setOpen((current) => new Set([...current, ruleId]));
    // The field is drawn once its rule is open: focus it on the next frame.
    requestAnimationFrame(() => document.getElementById(fieldId(ruleId, key))?.focus());
  }

  async function persist() {
    const started = onSaveStart?.() ?? 0;
    setSaving(true);
    setSaveError(null);
    onNotice(null);
    try {
      const next = await api.updateR1Settings({ integrity_rules: patch });
      onSaved(next, started);
      setEdits({});
      setErrors({});
      setConfirming(null);
      setFocusTo('section');
      onNotice('Integrity checks saved.');
    } catch (failure) {
      setConfirming(null);
      const where = failure instanceof ApiError ? integrityFieldFromApi(failure.field) : null;
      if (failure instanceof ApiError && failure.status === 400 && where) {
        const key = where.key ?? 'rule';
        setErrors((current) => ({
          ...current,
          [where.ruleId]: { ...(current[where.ruleId] ?? {}), [key]: 'The server did not accept this value. Nothing was changed.' },
        }));
        setSaveError(`The server did not accept a value in ${INTEGRITY_RULE_NAMES[where.ruleId]}. Nothing was changed.`);
        if (where.key) showError(where.ruleId, where.key);
        else {
          setOpen((current) => new Set([...current, where.ruleId]));
          setFocusTo('save');
        }
      } else {
        setFocusTo('save');
        setSaveError(
          failure instanceof ApiError && failure.status === 400
            ? 'The server rejected those values. Check the numbers against their limits. Nothing was changed.'
            : failure instanceof ApiError && failure.status === 403
              ? 'Only an admin can change R1 settings.'
              : failure instanceof ApiError && failure.status >= 400 && failure.status < 500
                ? 'The integrity checks could not be saved. Nothing was changed; try again.'
                : // A server error or no answer may follow a save that was recorded: never "Nothing was changed".
                  'The save could not be confirmed, so the integrity checks may or may not have been saved. Reload the page to see what is saved before trying again.',
        );
      }
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const found: Partial<Record<R1IntegrityRuleId, Readonly<Record<string, string>>>> = {};
    let first: [R1IntegrityRuleId, string] | null = null;
    for (const id of R1_INTEGRITY_RULE_IDS) {
      const draft = edits[id];
      const rule = read.state === 'ready' ? read.rules[id] : undefined;
      if (!draft || rule?.state !== 'ok') continue;
      // Only what was changed is checked: a stored value never blocks an unrelated change.
      const own = validateRuleDraft(id, draft, rule.setting);
      if (Object.keys(own).length > 0) {
        found[id] = own;
        if (!first) {
          const key = integrityFieldsOf(id).find((spec) => own[spec.key])?.key ?? Object.keys(own)[0];
          first = [id, key];
        }
      }
    }
    setErrors(found);
    if (first) {
      showError(first[0], first[1]);
      return;
    }
    if (!dirty) {
      onNotice('There are no integrity changes to save.');
      return;
    }
    const speaking = rulesTurningToSpeak(drafts, read);
    if (speaking.length > 0 && confirming === null) {
      onNotice(null);
      setConfirming(speaking);
      requestAnimationFrame(() => confirmRef.current?.focus());
      return;
    }
    void persist();
  }

  const names = (ids: readonly R1IntegrityRuleId[]) => ids.map((id) => INTEGRITY_RULE_NAMES[id]).join(', ');

  return (
    <GlassPanel ref={sectionRef} tabIndex={-1} as="section" aria-labelledby={headingId} data-integrity-section="">
      <SectionHeader id={headingId} level={2} title="Integrity checks" description={DESCRIPTION} />
      <ModeLine mode={mode} />
      <form onSubmit={submit} noValidate aria-label="Integrity checks" className="mt-4 space-y-4">
        <ul className="divide-y divide-line border-y border-line">
          {R1_INTEGRITY_RULE_IDS.map((id) => {
            const rule = read.rules[id];
            const draft = drafts[id];
            const panelId = `integrity-rule-${id}-${uid}`;
            const titleId = `${panelId}-title`;
            const expanded = open.has(id);
            const own = errors[id] ?? {};
            return (
              <li key={id} className="py-3" data-integrity-rule={id}>
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <h3 id={titleId} className="text-sm font-semibold text-ink">
                    {rule.state === 'ok' ? (
                      <button
                        type="button"
                        aria-expanded={expanded}
                        aria-controls={panelId}
                        onClick={() => toggle(id)}
                        className="rounded-evidence text-left underline-offset-2 hover:underline focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]"
                      >
                        <span aria-hidden="true" className="mr-1.5 inline-block w-3 text-center text-ink-secondary">
                          {expanded ? '−' : '+'}
                        </span>
                        {INTEGRITY_RULE_NAMES[id]}
                      </button>
                    ) : (
                      INTEGRITY_RULE_NAMES[id]
                    )}
                  </h3>
                  <span className="text-meta text-ink-secondary">
                    {rule.state === 'ok' && draft
                      ? integrityRuleSummary(id, draft)
                      : rule.state === 'missing'
                        ? 'Not available yet'
                        : 'Could not be read'}
                  </span>
                </div>
                <p className="mt-0.5 text-label text-ink-tertiary">{INTEGRITY_RULE_DESCRIPTIONS[id]}</p>
                {rule.state === 'unreadable' && (
                  <p className="mt-1 text-meta text-ink-secondary">
                    The API sent this check’s settings in a form this page cannot read, so it cannot be changed here.
                  </p>
                )}
                {own.rule && (
                  <p role="alert" className="mt-1 text-xs leading-5 text-error-text">
                    {own.rule}
                  </p>
                )}
                {rule.state === 'ok' && draft && (
                  // A closed check draws only its row: its controls are built when it opens (its edits live
                  // in this section's state, so closing loses nothing), so twelve sets of fields never weigh
                  // on the page.
                  <div id={panelId} role="group" aria-labelledby={titleId} hidden={!expanded} className="mt-3 space-y-4">
                    {expanded && (
                      <>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                          <Switch
                            id={fieldId(id, 'enabled')}
                            size="sm"
                            checked={draft.enabled}
                            onCheckedChange={(next) => edit(id, (current) => ({ ...current, enabled: next }))}
                            label="On"
                            description="Off: this check notes nothing."
                          />
                          <Switch
                            id={fieldId(id, 'visible')}
                            size="sm"
                            checked={draft.visible_to_reviewers}
                            onCheckedChange={(next) => edit(id, (current) => ({ ...current, visible_to_reviewers: next }))}
                            label="Shown to reviewers"
                            description="Off: kept for calibration, left off the Integrity tab."
                          />
                          <Switch
                            id={fieldId(id, 'calibrating')}
                            size="sm"
                            checked={draft.calibrating}
                            onCheckedChange={(next) => edit(id, (current) => ({ ...current, calibrating: next }))}
                            label="Calibrating"
                            description="Reviewers see a Calibrating tag: its limits are still being tuned."
                          />
                        </div>

                        {ruleCanSpeak(id) ? (
                          <fieldset className="space-y-1.5" aria-describedby={own.action ? `${fieldId(id, 'action')}-error` : undefined}>
                            <legend className="form-label">What happens</legend>
                            <div className="flex flex-col gap-1.5">
                              {ACTION_OPTIONS.map((option) => (
                                <label key={option.value} className="flex items-start gap-2 text-sm text-ink">
                                  <input
                                    type="radio"
                                    id={option.value === 'record' ? fieldId(id, 'action') : undefined}
                                    name={`integrity-action-${id}-${uid}`}
                                    value={option.value}
                                    checked={draft.action === option.value}
                                    onChange={() => edit(id, (current) => ({ ...current, action: option.value }), 'action')}
                                    className="mt-0.5 h-4 w-4 accent-[var(--ink)]"
                                  />
                                  <span>
                                    {option.label}
                                    <span className="block text-label text-ink-tertiary">{option.hint}</span>
                                  </span>
                                </label>
                              ))}
                            </div>
                            {own.action && (
                              <p id={`${fieldId(id, 'action')}-error`} role="alert" className="text-xs leading-5 text-error-text">
                                {own.action}
                              </p>
                            )}
                          </fieldset>
                        ) : (
                          <p className="text-meta text-ink-secondary">Record only: this check has no line for Lexy, so she never speaks about it.</p>
                        )}

                        {integrityFieldsOf(id).some((spec) => draft.values[spec.key] !== undefined) && (
                          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                            {integrityFieldsOf(id)
                              .filter((spec) => draft.values[spec.key] !== undefined)
                              .map((spec) => (
                                <Field key={spec.key} id={fieldId(id, spec.key)} label={spec.label} hint={integrityHintText(spec)} error={own[spec.key]}>
                                  {({ id: control, describedBy, invalid }) => (
                                    <div className="flex items-center gap-2">
                                      <TextField
                                        id={control}
                                        inputMode={spec.integer ? 'numeric' : 'decimal'}
                                        autoComplete="off"
                                        value={draft.values[spec.key]}
                                        onChange={(event) =>
                                          edit(id, (current) => ({ ...current, values: { ...current.values, [spec.key]: event.target.value } }), spec.key)
                                        }
                                        aria-describedby={describedBy}
                                        aria-invalid={invalid || undefined}
                                        className="w-28"
                                      />
                                      <span aria-hidden="true" className="text-sm text-ink-secondary">
                                        {spec.unit}
                                      </span>
                                    </div>
                                  )}
                                </Field>
                              ))}
                          </div>
                        )}
                        <p className="text-meta text-ink-tertiary">Measured by: {integrityEngineText(rule.setting.engine)}.</p>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        {confirming && (
          <div
            ref={confirmRef}
            role="group"
            tabIndex={-1}
            aria-labelledby={`r1-integrity-confirm-${uid}`}
            className="glass-sunken rounded-control p-4 outline-none focus-visible:ring-2 focus-visible:ring-info"
          >
            <h3 id={`r1-integrity-confirm-${uid}`} className="text-label font-medium text-ink">
              Let Lexy speak?
            </h3>
            <p className="mt-1 text-sm text-ink">
              Saving will let Lexy speak about: {names(confirming)}. While the integrity system switch is on, she will say{' '}
              {confirming.length === 1 ? 'its line' : 'their lines'} to real candidates during their interviews.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="button" variant="primary" size="lg" loading={saving} onClick={() => void persist()}>
                Confirm and save
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="lg"
                disabled={saving}
                onClick={() => {
                  setConfirming(null);
                  setFocusTo('save');
                }}
              >
                Keep editing
              </Button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Button ref={saveRef} type="submit" variant="primary" size="lg" disabled={!dirty || saving || confirming !== null}>
            Save integrity checks
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            disabled={!dirty || saving}
            onClick={() => {
              setEdits({});
              setErrors({});
              setConfirming(null);
              setSaveError(null);
              onNotice(null);
            }}
          >
            Discard integrity changes
          </Button>
        </div>
        {saveError && (
          <InlineNotice tone="danger" role="alert">
            {saveError}
          </InlineNotice>
        )}
      </form>
    </GlassPanel>
  );
}
