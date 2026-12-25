/**
 * One section of the main interview: its name, "What you want to learn in this section", its topics,
 * and Move up / Move down / Delete section (design 1.1). Foldable.
 */
import { Button, Field, TextArea, TextField, cx } from '../design';
import { LIMITS, MAX_TOPICS_PER_SECTION } from '../../lib/lexy-bots';
import type { LexySection } from '../../lib/lexy-bots';
import { estimateMinutes, topicEstimateSeconds } from '../../lib/lexy-bots-estimate';
import { MOVE_INERT, TOUCH } from './TopicCard';
import { AddTopicMenu } from './AddTopicMenu';
import { TopicList, topicLimitReason, useTopicListActions } from './TopicList';
import { useEditor } from './editor-context';
import { countTopics, fieldIds } from './script-model';

export interface SectionCardProps {
  section: LexySection;
  index: number;
  count: number;
  onMove: (direction: 'up' | 'down') => void;
  onDelete: () => void;
}

export function SectionCard({ section, index, count, onMove, onDelete }: SectionCardProps) {
  const { canEdit, draft, updateScript, fieldError, isOpen, setOpen } = useEditor();
  const actions = useTopicListActions('core', section.id, 'topic');
  const addId = fieldIds.section(section.id, 'add-topic');
  const limitReason = topicLimitReason(section.topics.length, MAX_TOPICS_PER_SECTION, countTopics(draft.script));
  const open = isOpen(`section:${section.id}`);
  const n = index + 1;
  const name = section.title.trim() || `Section ${n}`;
  const headingId = fieldIds.section(section.id, 'heading');
  const bodyId = fieldIds.section(section.id, 'body');
  const seconds = section.topics.reduce((sum, t) => sum + topicEstimateSeconds(t.kind, t.depth), 0);
  const set = (change: (s: LexySection) => LexySection) =>
    updateScript((script) => ({
      ...script,
      core: { sections: script.core.sections.map((s) => (s.id === section.id ? change(s) : s)) },
    }));

  return (
    <li className="rounded-card border border-[var(--rule)] p-3 sm:p-4" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="break-words text-label font-semibold text-ink">
            <span className="sr-only">{`Section ${n} of ${count}: `}</span>
            {name}
          </h3>
          <p className="text-meta tabular-nums text-ink-secondary">
            {section.topics.length} {section.topics.length === 1 ? 'topic' : 'topics'}, about {estimateMinutes(seconds)} min
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {canEdit && (
            <>
              <Button
                id={fieldIds.section(section.id, 'up')}
                type="button"
                variant="ghost"
                size="sm"
                className={cx(TOUCH, MOVE_INERT)}
                aria-label={`Move up: section ${n}, ${name}`}
                aria-disabled={index === 0}
                onClick={() => onMove('up')}
              >
                Move up
              </Button>
              <Button
                id={fieldIds.section(section.id, 'down')}
                type="button"
                variant="ghost"
                size="sm"
                className={cx(TOUCH, MOVE_INERT)}
                aria-label={`Move down: section ${n}, ${name}`}
                aria-disabled={index === count - 1}
                onClick={() => onMove('down')}
              >
                Move down
              </Button>
              <Button
                type="button"
                variant="danger-quiet"
                size="sm"
                className={TOUCH}
                aria-label={`Delete section ${n}, ${name}`}
                onClick={onDelete}
              >
                Delete section
              </Button>
            </>
          )}
          <Button
            id={fieldIds.section(section.id, 'toggle')}
            type="button"
            variant="ghost"
            size="sm"
            className={TOUCH}
            aria-expanded={open}
            aria-controls={bodyId}
            aria-label={`${open ? 'Fold' : 'Open'}: section ${n}, ${name}`}
            onClick={() => setOpen(`section:${section.id}`, !open)}
          >
            {open ? 'Fold' : 'Open'}
          </Button>
        </div>
      </div>

      {open && (
        <div className="disclosure-body mt-3 flex flex-col gap-4">
          <Field label="Section name" id={fieldIds.section(section.id, 'title')} error={fieldError(fieldIds.section(section.id, 'title'))}>
            {({ id, describedBy, invalid }) => (
              <TextField
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                aria-required
                value={section.title}
                maxLength={LIMITS.title}
                readOnly={!canEdit}
                onChange={(e) => set((s) => ({ ...s, title: e.target.value }))}
              />
            )}
          </Field>
          <Field
            label="What you want to learn in this section (optional)"
            id={fieldIds.section(section.id, 'goal')}
            hint="Lexy uses this to write questions, to choose follow-ups, and when rating the topics in this section."
            error={fieldError(fieldIds.section(section.id, 'goal'))}
          >
            {({ id, labelId, describedBy, invalid }) => (
              <TextArea
                id={id}
                aria-labelledby={labelId}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                rows={2}
                value={section.goal}
                maxLength={LIMITS.section_goal}
                readOnly={!canEdit}
                onChange={(e) => set((s) => ({ ...s, goal: e.target.value }))}
              />
            )}
          </Field>
        </div>
      )}

      <div id={bodyId} hidden={!open} className={cx('mt-4', open && 'disclosure-body')}>
        <TopicList
          block="core"
          section={section}
          topics={section.topics}
          noun="topic"
          addLabel="Add topic"
          addId={addId}
          kinds={['competency', 'criteria', 'open_ended']}
          max={MAX_TOPICS_PER_SECTION}
          emptyText="No topics yet. A section needs at least one before the bot can go live."
          showAdd={false}
        />
        {/* Below the topics, where a new one is added, as in the other blocks. */}
        {canEdit && (
          <div className="mt-3">
            <AddTopicMenu
              id={addId}
              label="Add topic"
              kinds={['competency', 'criteria', 'open_ended']}
              limitReason={limitReason}
              onAdd={(kind) => actions.add(kind, MAX_TOPICS_PER_SECTION)}
            />
          </div>
        )}
        {fieldError(addId) && (
          <p role="alert" className="mt-2 text-xs leading-5 text-error-text">
            {fieldError(addId)}
          </p>
        )}
      </div>
    </li>
  );
}
