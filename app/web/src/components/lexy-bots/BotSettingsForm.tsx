/**
 * The Settings tab (design 1.1 item 6): the bot's internal name, the role name Lexy says, the job
 * description, and the facts Lexy may share. A bot has no maximum length: its estimated length is shown
 * once, on the Questions tab.
 */
import { useEffect, useState } from 'react';
import { Field, InlineNotice, TextArea, TextField } from '../design';
import { LIMITS } from '../../lib/lexy-bots';
import type { LexyBotSettings } from '../../lib/lexy-bots';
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
  // The bot name, which the save refuses when blank, is held here as typed and reaches the draft only
  // when it is not blank, so a half-typed value never turns into a failed save. Left blank, it is listed
  // with the problems and holds Publish while its field is on the page; leaving the tab drops it, and the
  // field then shows the name the draft really has.
  const nameId = fieldIds.setting('name');
  const [nameText, setNameText] = useState(s.name);
  useEffect(() => () => {
    reportTypedIssue(nameId, null);
  }, [nameId, reportTypedIssue]);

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
