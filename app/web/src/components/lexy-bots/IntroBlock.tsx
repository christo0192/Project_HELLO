/**
 * Introduction: what Lexy says after her own hello, small talk on or off, and up to three warm-up
 * questions that are never rated (design 1.1, 2.3).
 */
import { Field, InlineNotice, Switch, TextArea } from '../design';
import { LIMITS, MAX_WARM_UPS } from '../../lib/lexy-bots';
import { BlockShell } from './BlockShell';
import { TopicList } from './TopicList';
import { useEditor } from './editor-context';
import { fieldIds } from './script-model';

export function IntroBlock() {
  const { draft, canEdit, updateScript, fieldError, smallTalkOn } = useEditor();
  const intro = draft.script.intro;
  const length = intro.intro_text.trim().length;
  return (
    <BlockShell blockKey="intro" title="Introduction" description="How Lexy opens the interview. Nothing here is rated.">
      <div className="flex flex-col gap-5">
        <Field
          label="What Lexy says to introduce the role and the interview"
          id={fieldIds.introText}
          hint="Lexy always starts with her own hello, which says she is an AI interviewer and, on Google Meet, that the call is recorded. This text comes right after it. Write it as you would say it."
          error={fieldError(fieldIds.introText)}
        >
          {({ id, labelId, describedBy, invalid }) => (
            <TextArea
              id={id}
              aria-labelledby={labelId}
              aria-describedby={[describedBy, `${id}-count`].filter(Boolean).join(' ')}
              aria-invalid={invalid || undefined}
              aria-required
              rows={3}
              maxLength={LIMITS.intro_text}
              readOnly={!canEdit}
              value={intro.intro_text}
              onChange={(e) => updateScript((s) => ({ ...s, intro: { ...s.intro, intro_text: e.target.value } }))}
            />
          )}
        </Field>
        <p id={`${fieldIds.introText}-count`} className="-mt-4 text-meta tabular-nums text-ink-tertiary">
          {length} of {LIMITS.intro_text} characters, at least {LIMITS.intro_text_min}
        </p>

        <div className="flex flex-col gap-2">
          <Switch
            label="Small talk before the questions"
            description="A short 'How are you today?' before the interview starts."
            checked={intro.small_talk}
            disabled={!canEdit}
            onCheckedChange={(on) => updateScript((s) => ({ ...s, intro: { ...s.intro, small_talk: on } }))}
          />
          {intro.small_talk && !smallTalkOn && (
            <InlineNotice tone="warning" role="none">
              Small talk is switched off for all Lexy interviews right now, so it will not run.
            </InlineNotice>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <h3 className="text-label font-medium text-ink">Warm-up questions</h3>
          <p className="text-label text-ink-secondary">Up to {MAX_WARM_UPS} easy open questions to settle in. They are not rated.</p>
          <TopicList
            block="intro"
            topics={intro.topics}
            noun="warm-up question"
            addLabel="Add warm-up question"
            addId="lexy-intro-add"
            kinds={['open_ended']}
            max={MAX_WARM_UPS}
            emptyText="No warm-up questions."
          />
        </div>
      </div>
    </BlockShell>
  );
}
