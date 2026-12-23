/**
 * The Questions tab: four blocks in a fixed order (design 1.1): Introduction, Must-have checks, Main
 * interview (named sections that can be added, moved and deleted), Closing.
 */
import { Button, Field, Switch, TextArea } from '../design';
import { LIMITS, MAX_CHECKS, MAX_CLOSING_TOPICS, MAX_SECTIONS, MAX_TOPICS } from '../../lib/lexy-bots';
import { estimateMinutes, estimateScript } from '../../lib/lexy-bots-estimate';
import { BlockShell } from './BlockShell';
import { IntroBlock } from './IntroBlock';
import { SectionCard } from './SectionCard';
import { TOUCH } from './TopicCard';
import { TopicList } from './TopicList';
import { stepItem, useEditor } from './editor-context';
import { blankSection, blankTopic, countTopics, fieldIds } from './script-model';

function blockMinutes(seconds: number): string {
  return `About ${estimateMinutes(seconds)} min`;
}

export function ScriptEditor() {
  const { draft, canEdit, updateScript, announce, focusLater, fieldError, confirm } = useEditor();
  const script = draft.script;
  const estimate = estimateScript(script);
  const secondsIn = (block: string) => estimate.topics.filter((t) => t.block === block).reduce((sum, t) => sum + t.seconds, 0);
  const sections = script.core.sections;

  // A new section comes with one topic, so it also needs room under the 30-topic limit.
  const sectionLimit = sections.length >= MAX_SECTIONS
    ? `At most ${MAX_SECTIONS} sections.`
    : countTopics(script) >= MAX_TOPICS
      ? `A bot can have at most ${MAX_TOPICS} topics, and a new section needs one.`
      : null;

  function addSection() {
    if (!canEdit || sectionLimit) return;
    const section = { ...blankSection(sections.length + 1), topics: [blankTopic('core', 'competency')] };
    updateScript((s) => ({ ...s, core: { sections: [...s.core.sections, section] } }));
    focusLater(fieldIds.section(section.id, 'title'));
    announce(`New section added with one Competency topic. It is section ${sections.length + 1} of ${sections.length + 1}.`);
  }

  function moveSection(index: number, direction: 'up' | 'down') {
    const result = stepItem(sections, index, direction);
    if (!result) return;
    const moved = sections[index];
    if (!moved) return;
    updateScript((s) => ({ ...s, core: { sections: result.items } }));
    focusLater(fieldIds.section(moved.id, direction));
    announce(`Section ${moved.title.trim() || index + 1} moved ${direction}. It is now section ${result.index + 1} of ${sections.length}.`);
  }

  async function deleteSection(index: number) {
    const gone = sections[index];
    if (!gone) return;
    const name = gone.title.trim() || `Section ${index + 1}`;
    const topics = gone.topics.length;
    const yes = await confirm({
      title: `Delete the section "${name}"?`,
      description: topics ? `Its ${topics} ${topics === 1 ? 'topic goes' : 'topics go'} with it.` : undefined,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!yes) return;
    const rest = sections.filter((s) => s.id !== gone.id);
    updateScript((s) => ({ ...s, core: { sections: s.core.sections.filter((x) => x.id !== gone.id) } }));
    const neighbour = rest[index] ?? rest[index - 1];
    focusLater(neighbour ? fieldIds.section(neighbour.id, 'toggle') : fieldIds.addSection);
    announce(`Section ${name} deleted. ${rest.length} ${rest.length === 1 ? 'section' : 'sections'} left.`);
  }

  const coreError = fieldError(fieldIds.addSection);

  return (
    <div className="flex flex-col gap-6">
      <IntroBlock />

      <BlockShell
        blockKey="qualify"
        title="Must-have checks"
        meta={script.qualifications.topics.length ? blockMinutes(secondsIn('qualify')) : undefined}
        description="Questions every candidate has to pass. If an answer clearly fails a check and the candidate confirms it, Lexy skips the main interview and goes straight to the closing. Leave this empty to skip it."
      >
        <TopicList
          block="qualify"
          topics={script.qualifications.topics}
          noun="check"
          addLabel="Add check"
          addId="lexy-qualify-add"
          kinds={['criteria', 'open_ended']}
          kindHelp={{
            criteria: "A yes or no the candidate must meet, such as joining in time. If the answer clearly fails and the candidate confirms it, Lexy goes straight to the closing.",
            open_ended: "A free answer Lexy makes sure she gets. It can fail only when you fill in 'Counts as a pass when'.",
          }}
          max={MAX_CHECKS}
          emptyText="No must-have checks. Lexy goes from the introduction to the main interview."
        />
      </BlockShell>

      <BlockShell
        blockKey="core"
        title="Main interview"
        meta={blockMinutes(secondsIn('core') + 10 * sections.length)}
        description="Group your topics into sections. Lexy goes through them in this order."
      >
        <div className="flex flex-col gap-4">
          {sections.length === 0 ? (
            <p className="text-label text-ink-tertiary">No sections yet. Add one to start the main interview.</p>
          ) : (
            <ol className="flex flex-col gap-4" aria-label="Sections">
              {sections.map((section, index) => (
                <SectionCard
                  key={section.id}
                  section={section}
                  index={index}
                  count={sections.length}
                  onMove={(direction) => moveSection(index, direction)}
                  onDelete={() => void deleteSection(index)}
                />
              ))}
            </ol>
          )}
          {canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                id={fieldIds.addSection}
                type="button"
                variant="secondary"
                size="sm"
                className={TOUCH}
                aria-disabled={sectionLimit !== null}
                aria-describedby={sectionLimit ? `${fieldIds.addSection}-limit` : undefined}
                onClick={addSection}
              >
                Add section
              </Button>
              {sectionLimit && (
                <span id={`${fieldIds.addSection}-limit`} className="text-meta text-ink-tertiary">
                  {sectionLimit}
                </span>
              )}
            </div>
          )}
          {coreError && <p role="alert" className="text-xs leading-5 text-error-text">{coreError}</p>}
        </div>
      </BlockShell>

      <BlockShell
        blockKey="wrapup"
        title="Closing"
        meta={blockMinutes(secondsIn('wrapup') + 30)}
        description="How Lexy ends the interview. The candidate can ask their own questions here."
      >
        <div className="flex flex-col gap-5">
          <TopicList
            block="wrapup"
            topics={script.wrapup.topics}
            noun="closing question"
            addLabel="Add closing question"
            addId="lexy-wrapup-add"
            kinds={['open_ended']}
            max={MAX_CLOSING_TOPICS}
            emptyText="No closing questions."
          />
          <Switch
            label="Answer the candidate's questions"
            description="Lexy answers only with sentences from 'Facts Lexy may share' and the job description in Settings, read as written. Pay, joining dates and other figures come only from 'Facts Lexy may share'. Anything else she passes to the hiring team. She takes at most 3 questions, then closes politely."
            checked={script.wrapup.answer_candidate_questions}
            disabled={!canEdit}
            onCheckedChange={(on) => updateScript((s) => ({ ...s, wrapup: { ...s.wrapup, answer_candidate_questions: on } }))}
          />
          <Field
            label="What Lexy says at the end (optional)"
            id={fieldIds.closingNote}
            hint="Said before her usual goodbye. Up to 400 characters."
            error={fieldError(fieldIds.closingNote)}
          >
            {({ id, labelId, describedBy, invalid }) => (
              <TextArea
                id={id}
                aria-labelledby={labelId}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                rows={2}
                maxLength={LIMITS.closing_note}
                readOnly={!canEdit}
                value={script.wrapup.closing_note}
                onChange={(e) => updateScript((s) => ({ ...s, wrapup: { ...s.wrapup, closing_note: e.target.value } }))}
              />
            )}
          </Field>
        </div>
      </BlockShell>
    </div>
  );
}
