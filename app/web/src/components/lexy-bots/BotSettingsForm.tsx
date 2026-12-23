/**
 * The Settings tab (design 1.1 item 6): the bot's internal name, the role name Lexy says, its maximum
 * length (10 to 30 minutes), the job description, and the facts Lexy may share.
 */
import { useEffect, useState } from 'react';
import { Field, InlineNotice, TextArea, TextField } from '../design';
import { LEXY_MAX_MINUTES, LEXY_MIN_MINUTES, LIMITS } from '../../lib/lexy-bots';
import type { LexyBotSettings } from '../../lib/lexy-bots';
import { estimateScript } from '../../lib/lexy-bots-estimate';
import { LengthBar } from './LengthBar';
import { useEditor } from './editor-context';
import { fieldIds } from './script-model';

function Count({ id, value, max }: { id: string; value: string; max: number }) {
  return (
    <p id={id} className="-mt-3 text-meta tabular-nums text-ink-tertiary">
      {value.length.toLocaleString('en-GB')} of {max.toLocaleString('en-GB')} characters
    </p>
  );
}

export function BotSettingsForm() {
  const { draft, canEdit, update, fieldError, issues, reportTypedIssue } = useEditor();
  const s = draft.settings;
  const set = (patch: Partial<LexyBotSettings>) => update((d) => ({ ...d, settings: { ...d.settings, ...patch } }));
  const jdDropped = issues.warnings.some((w) => w.code === 'jd_lines_dropped');
  const minutesId = fieldIds.setting('max_minutes');
  // The two fields the save refuses when blank or out of range are held here as typed, and reach the
  // draft only when valid, so a half-typed value never turns into a failed save.
  // A value left invalid is listed with the problems and holds Publish while its field is on the page;
  // leaving the tab drops it, and the field then shows the value the draft really has.
  const nameId = fieldIds.setting('name');
  const [nameText, setNameText] = useState(s.name);
  const [minutesText, setMinutesText] = useState(String(s.max_minutes));
  useEffect(() => () => {
    reportTypedIssue(nameId, null);
    reportTypedIssue(minutesId, null);
  }, [nameId, minutesId, reportTypedIssue]);
  const minutesNumber = Number(minutesText);
  const minutesValid = /^\d+$/.test(minutesText.trim()) && minutesNumber >= LEXY_MIN_MINUTES && minutesNumber <= LEXY_MAX_MINUTES;

  return (
    <div className="flex max-w-[72ch] flex-col gap-5">
      <Field
        label="Bot name"
        id={fieldIds.setting('name')}
        hint="Your name for this bot, used in HIKU only. Candidates never hear it."
        error={nameText.trim() === '' ? 'Give the bot a name.' : fieldError(fieldIds.setting('name'))}
      >
        {({ id, describedBy, invalid }) => (
          <TextField
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-required
            value={nameText}
            maxLength={LIMITS.name}
            readOnly={!canEdit}
            onChange={(e) => {
              setNameText(e.target.value);
              reportTypedIssue(nameId, e.target.value.trim() === ''
                ? { tab: 'settings', where: 'Settings, Bot name', message: 'Give the bot a name.' }
                : null);
              if (e.target.value.trim() !== '') set({ name: e.target.value });
            }}
          />
        )}
      </Field>

      <Field
        label="Role name Lexy says"
        id={fieldIds.setting('role_name')}
        hint='Lexy says it out loud, for example "Applied AI Engineer". Write it as a person would say it.'
        error={fieldError(fieldIds.setting('role_name'))}
      >
        {({ id, describedBy, invalid }) => (
          <TextField
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-required
            value={s.role_name}
            maxLength={LIMITS.role_name}
            readOnly={!canEdit}
            onChange={(e) => set({ role_name: e.target.value })}
          />
        )}
      </Field>

      <div className="flex flex-col gap-3">
        <Field
          label="Maximum length, in minutes"
          id={minutesId}
          hint={`From ${LEXY_MIN_MINUTES} to ${LEXY_MAX_MINUTES} minutes. Lexy paces the interview to reach the closing in time.`}
          error={minutesValid ? fieldError(minutesId) : `Choose a whole number from ${LEXY_MIN_MINUTES} to ${LEXY_MAX_MINUTES}.`}
        >
          {({ id, describedBy, invalid }) => (
            <TextField
              id={id}
              className="w-28"
              type="number"
              inputMode="numeric"
              min={LEXY_MIN_MINUTES}
              max={LEXY_MAX_MINUTES}
              step={1}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              value={minutesText}
              readOnly={!canEdit}
              onChange={(e) => {
                const text = e.target.value;
                setMinutesText(text);
                const inRange = /^\d+$/.test(text.trim()) && Number(text) >= LEXY_MIN_MINUTES && Number(text) <= LEXY_MAX_MINUTES;
                reportTypedIssue(minutesId, inRange
                  ? null
                  : { tab: 'settings', where: 'Settings, Maximum length', message: `Choose a whole number from ${LEXY_MIN_MINUTES} to ${LEXY_MAX_MINUTES}.` });
                const value = Number(text);
                if (/^\d+$/.test(text.trim()) && value >= LEXY_MIN_MINUTES && value <= LEXY_MAX_MINUTES) set({ max_minutes: value });
              }}
            />
          )}
        </Field>
        {minutesValid && <LengthBar seconds={estimateScript(draft.script).total_seconds} maxMinutes={s.max_minutes} />}
      </div>

      <Field
        label="Job description (optional)"
        id={fieldIds.setting('job_description')}
        hint="Used to write questions and, in the closing, to answer candidates' questions about the role with its own sentences. Sentences with figures, pay or dates are never read out."
        error={fieldError(fieldIds.setting('job_description'))}
      >
        {({ id, labelId, describedBy, invalid }) => (
          <TextArea
            id={id}
            aria-labelledby={labelId}
            aria-describedby={[describedBy, `${id}-count`].filter(Boolean).join(' ')}
            aria-invalid={invalid || undefined}
            rows={8}
            value={s.job_description}
            maxLength={LIMITS.job_description}
            readOnly={!canEdit}
            onChange={(e) => set({ job_description: e.target.value })}
          />
        )}
      </Field>
      <Count id={`${fieldIds.setting('job_description')}-count`} value={s.job_description} max={LIMITS.job_description} />
      {jdDropped && (
        <InlineNotice tone="warning" role="none">
          Some sentences of this job description will never be read out to candidates: they have figures, dates, pay words or
          text Lexy cannot say. Put anything candidates may ask about pay or dates in "Facts Lexy may share".
        </InlineNotice>
      )}

      <Field
        label="Facts Lexy may share (optional)"
        id={fieldIds.setting('candidate_facts')}
        hint="One fact per line: salary range, location, team, hiring steps. Lexy reads these lines as written. Pay, joining dates and other figures are said only if they are written here."
        error={fieldError(fieldIds.setting('candidate_facts'))}
      >
        {({ id, labelId, describedBy, invalid }) => (
          <TextArea
            id={id}
            aria-labelledby={labelId}
            aria-describedby={[describedBy, `${id}-count`].filter(Boolean).join(' ')}
            aria-invalid={invalid || undefined}
            rows={6}
            value={s.candidate_facts}
            maxLength={LIMITS.candidate_facts}
            readOnly={!canEdit}
            onChange={(e) => set({ candidate_facts: e.target.value })}
          />
        )}
      </Field>
      <Count id={`${fieldIds.setting('candidate_facts')}-count`} value={s.candidate_facts} max={LIMITS.candidate_facts} />
    </div>
  );
}
