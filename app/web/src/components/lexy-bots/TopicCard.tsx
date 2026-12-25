/**
 * One topic of a structured bot: its kind, its time, and its fields, by block (design 1.1).
 *
 *   warm-up / closing   Topic name, Question
 *   must-have check     Topic name, Question, Counts as a pass when, Fit it to each candidate's resume,
 *                       Follow-up depth (Light or Probing)
 *   main interview      Topic name, What you are looking for, Question (typed, or written from what you
 *                       are looking for), Fit it to each candidate's resume, Follow-up depth, How answers
 *                       are rated (Competency and Open-ended)
 *
 * Move up / Move down and Delete sit in the card's header; the card can be folded. Errors show under
 * their field after it lost focus once, or after a publish attempt.
 */
import { memo, useState } from 'react';
import { Button, Field, SegmentedControl, Switch, TextArea, TextField, cx } from '../design';
import { generateLexyQuestion, lexyBotErrorCopy, LIMITS } from '../../lib/lexy-bots';
import type { LexyTopic, ScriptBlock, TopicDepth, TopicKind } from '../../lib/lexy-bots';
import { topicEstimateSeconds, topicTimeLabel } from '../../lib/lexy-bots-estimate';
import { LevelsPreview } from './LevelsPreview';
import { mapTopic, useEditorStable } from './editor-context';
import { DEPTH_LABEL, KIND_LABEL, depthHelp, fieldIds, kindChangeScoringLine, scorecardForKindChange } from './script-model';

/** 44 px under a finger or at phone width, 36 at a desk. */
export const TOUCH = 'max-sm:h-11 [@media(pointer:coarse)]:h-11';
/** Move up / Move down at the ends: inert to the eye as to the handler, never `disabled` (focus stays). */
export const MOVE_INERT = 'aria-disabled:cursor-not-allowed aria-disabled:text-ink-tertiary aria-disabled:hover:bg-transparent';

export interface TopicCardProps {
  topic: LexyTopic;
  block: ScriptBlock;
  /** The main-interview section's goal ('' elsewhere): it feeds question writing and rating levels. */
  sectionGoal: string;
  index: number;
  count: number;
  /** What the list calls one item ("warm-up question", "check", "topic", "closing question"). */
  noun: string;
  onMove: (direction: 'up' | 'down') => void;
  onDelete: () => void;
}

/**
 * Memoised: a card re-renders only when its own topic, place or the editor's stable state changes, not on
 * every keystroke elsewhere. `onMove` and `onDelete` are not compared: the list's handlers read the list
 * as it is now (never a list captured at render), so an older handler still acts on the current list.
 */
export const TopicCard = memo(TopicCardView, (prev, next) =>
  prev.topic === next.topic && prev.block === next.block && prev.sectionGoal === next.sectionGoal
  && prev.index === next.index && prev.count === next.count && prev.noun === next.noun);

function TopicCardView({ topic, block, sectionGoal, index, count, noun, onMove, onDelete }: TopicCardProps) {
  const { botId, canEdit, getDraft, update, updateTopic, fieldError, topicWarnings, isOpen, setOpen, announce, confirm, roleDetailsChanged } = useEditorStable();
  const open = isOpen(`topic:${topic.id}`);
  const n = index + 1;
  const name = topic.title.trim() || `New ${noun}`;
  const warnings = topicWarnings(topic.id);
  const seconds = topicEstimateSeconds(topic.kind, topic.depth);
  const core = block === 'core';
  const check = block === 'qualify';
  const fixedKind = block === 'intro' || block === 'wrapup';
  const bodyId = `lexy-topic-${topic.id}-body`;
  const headingId = `lexy-topic-${topic.id}-heading`;
  const [writing, setWriting] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [undoQuestion, setUndoQuestion] = useState<LexyTopic['question'] | null>(null);
  const set = (change: (t: LexyTopic) => LexyTopic) => updateTopic(topic.id, change);

  const requirementsRequired = core && (topic.kind === 'competency' || topic.kind === 'criteria');
  const generated = topic.question.mode === 'generated';
  // Switching "Write it from what I'm looking for" on only asks for a question: the topic becomes
  // `generated` when the API has written one (with its source sha), never before, so no save claims a
  // generated question the API did not write.
  const [wantsGenerated, setWantsGenerated] = useState(false);
  const generatedOn = generated || wantsGenerated;
  const writeInert = !canEdit || writing || (topic.title.trim() === '' && topic.requirements.trim() === '');

  async function writeQuestion() {
    if (writeInert) return;
    const previous = topic.question;
    if (previous.text.trim() !== '') {
      const yes = await confirm({
        title: 'Replace this question?',
        description: 'Hiku writes a new question in its place. You can undo it right after.',
        confirmLabel: 'Write a new question',
      });
      if (!yes) return;
    }
    setWriting(true);
    setWriteError(null);
    announce(`Writing the question for ${name}…`);
    try {
      const { settings } = getDraft();
      const answer = await generateLexyQuestion(botId, {
        topic,
        section_goal: sectionGoal,
        role_name: settings.role_name,
        job_description: settings.job_description,
      });
      set((t) => ({ ...t, question: { mode: 'generated', text: answer.text, from_sha: answer.from_sha } }));
      setWantsGenerated(false);
      // The text it replaced stays one press away until the TA edits the question.
      if (previous.text.trim() !== '') setUndoQuestion(previous);
      announce(`Question written for ${name}.`);
    } catch (e) {
      const message = lexyBotErrorCopy(e);
      setWriteError(message);
      announce(message);
    } finally {
      setWriting(false);
    }
  }

  // Folded, the card is one row: the question's first line, muted, under the summary.
  const questionLine = (topic.question.text.split(/\r?\n/)[0] ?? '').trim();
  // Kind, follow-up level and time, with a separator only between parts that are shown.
  const summary = [
    ...(fixedKind ? [] : [KIND_LABEL[topic.kind]]),
    ...(core || check ? [`${DEPTH_LABEL[topic.depth]} follow-ups`] : []),
    topicTimeLabel(seconds),
  ];
  // The kind can be changed in the card (main interview: all three; must-have check: Yes/no criteria or
  // Open-ended). Name, question, what you are looking for and the follow-up level stay; written rating
  // levels go when the topic becomes Yes/no criteria. Its scorecard entry becomes what a newly added
  // topic of the new kind gets. The card asks first when levels go or the scoring changes.
  const kindOptions: TopicKind[] = core
    ? ['competency', 'criteria', 'open_ended']
    : check
      ? (topic.kind === 'competency' ? ['competency', 'criteria', 'open_ended'] : ['criteria', 'open_ended'])
      : [];
  async function changeKind(next: TopicKind) {
    if (!canEdit || next === topic.kind) return;
    const withKind = (t: LexyTopic): LexyTopic => ({ ...t, kind: next, levels: next === 'criteria' ? null : t.levels });
    const now = getDraft();
    const nextScript = mapTopic(now.script, topic.id, withKind);
    const scoring = kindChangeScoringLine(now.scorecard, scorecardForKindChange(nextScript, now.scorecard, topic.id), topic.id);
    const dropsLevels = next === 'criteria' && topic.levels !== null;
    if (dropsLevels || scoring !== null) {
      const yes = await confirm({
        title: `Change ${name} to ${KIND_LABEL[next]}?`,
        description: [
          dropsLevels ? 'Its written rating levels are removed: a Yes/no criteria topic is rated as met or not met.' : null,
          scoring,
        ].filter(Boolean).join(' '),
        confirmLabel: 'Change kind',
      });
      if (!yes) return;
    }
    // Read again: the draft may have changed while the question was open.
    update((d) => {
      const script = mapTopic(d.script, topic.id, withKind);
      return { ...d, script, scorecard: scorecardForKindChange(script, d.scorecard, topic.id) };
    });
    announce(`${name} is now ${KIND_LABEL[next]}.`);
  }
  const depthOptions: TopicDepth[] = check ? ['minimal', 'probing'] : ['minimal', 'probing', 'deep_dive'];

  return (
    <li className="glass-sunken p-3 sm:p-4" aria-labelledby={headingId} data-lexy-topic={topic.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p id={headingId} className="break-words text-label font-medium text-ink">
            <span className="sr-only">{`${noun.charAt(0).toUpperCase()}${noun.slice(1)} ${n} of ${count}: `}</span>
            {name}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-ink-secondary">
            {/* Each "·" ends the part before it (no break between them), so a wrapped line never starts with one. */}
            {summary.map((part, i) => (
              <span key={part} className={cx('whitespace-nowrap', i === summary.length - 1 && 'tabular-nums')}>
                {part}
                {i < summary.length - 1 && <span aria-hidden="true" className="ml-2">·</span>}
              </span>
            ))}
            {warnings.has('question_stale') && (
              <span className="rounded-chip bg-warning-soft px-1.5 text-warning-text">Question out of date</span>
            )}
          </p>
          {!open && questionLine !== '' && (
            <p className="mt-0.5 truncate text-meta text-ink-tertiary" title={questionLine}>{questionLine}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {canEdit && (
            // At phone width a folded row keeps only Open: Move and Delete are there once the card is open.
            <span className={cx('flex flex-wrap items-center gap-1', !open && 'max-sm:hidden')}>
              <Button
                id={fieldIds.topic(topic.id, 'up')}
                type="button"
                variant="ghost"
                size="sm"
                className={cx(TOUCH, MOVE_INERT)}
                aria-label={`Move up: ${noun} ${n}, ${name}`}
                aria-disabled={index === 0}
                onClick={() => onMove('up')}
              >
                <span aria-hidden="true">↑</span>
              </Button>
              <Button
                id={fieldIds.topic(topic.id, 'down')}
                type="button"
                variant="ghost"
                size="sm"
                className={cx(TOUCH, MOVE_INERT)}
                aria-label={`Move down: ${noun} ${n}, ${name}`}
                aria-disabled={index === count - 1}
                onClick={() => onMove('down')}
              >
                <span aria-hidden="true">↓</span>
              </Button>
              <Button
                type="button"
                variant="danger-quiet"
                size="sm"
                className={TOUCH}
                aria-label={`Delete ${noun} ${n}, ${name}`}
                onClick={onDelete}
              >
                Delete
              </Button>
            </span>
          )}
          <Button
            id={fieldIds.topic(topic.id, 'toggle')}
            type="button"
            variant="ghost"
            size="sm"
            className={TOUCH}
            aria-expanded={open}
            aria-controls={bodyId}
            aria-label={`${open ? 'Fold' : 'Open'}: ${noun} ${n}, ${name}`}
            onClick={() => setOpen(`topic:${topic.id}`, !open)}
          >
            {open ? 'Fold' : 'Open'}
          </Button>
        </div>
      </div>

      {/* Folded: `hidden`, and no display utility of its own (a `flex` class would outrank the attribute). */}
      <div id={bodyId} hidden={!open} className={cx('mt-3', open ? 'disclosure-body flex flex-col gap-4' : 'hidden')}>
        <Field label="Topic name" id={fieldIds.topic(topic.id, 'title')} error={fieldError(fieldIds.topic(topic.id, 'title'))}>
          {({ id, describedBy, invalid }) => (
            <TextField
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              aria-required
              value={topic.title}
              maxLength={LIMITS.title}
              readOnly={!canEdit}
              placeholder={core ? 'For example: Working with stakeholders' : 'For example: Notice period'}
              onChange={(e) => set((t) => ({ ...t, title: e.target.value }))}
            />
          )}
        </Field>

        {kindOptions.length > 0 && (
          <div className="flex flex-col gap-1.5" id={fieldIds.topic(topic.id, 'kind')} tabIndex={-1}>
            <p className="form-label">Kind</p>
            <SegmentedControl<TopicKind>
              ariaLabel={`Kind for ${name}`}
              value={topic.kind}
              onChange={(next) => void changeKind(next)}
              options={kindOptions.map((kind) => ({ value: kind, label: KIND_LABEL[kind], disabled: !canEdit }))}
            />
            {topic.levels !== null && topic.kind !== 'criteria' && (
              <p className="text-xs leading-5 text-ink-secondary">Changing it to Yes/no criteria removes the written rating levels.</p>
            )}
          </div>
        )}

        {core && (
          <Field
            label={requirementsRequired ? 'What you are looking for' : 'What you are looking for (optional)'}
            id={fieldIds.topic(topic.id, 'requirements')}
            hint={
              topic.kind === 'open_ended'
                ? 'Leave it empty and the answer is not rated. Lexy uses this to choose follow-ups and the review uses it to rate.'
                : 'The skills, experience or facts a good answer shows. Lexy uses this to choose follow-ups, and the review uses it to rate.'
            }
            error={fieldError(fieldIds.topic(topic.id, 'requirements'))}
          >
            {({ id, labelId, describedBy, invalid }) => (
              <TextArea
                id={id}
                aria-labelledby={labelId}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                aria-required={requirementsRequired || undefined}
                rows={4}
                value={topic.requirements}
                maxLength={LIMITS.requirements}
                readOnly={!canEdit}
                onChange={(e) => set((t) => ({ ...t, requirements: e.target.value }))}
              />
            )}
        </Field>
        )}

        <div className="flex flex-col gap-2">
          <Field
            label="Question"
            id={fieldIds.topic(topic.id, 'question')}
            hint={
              core && generatedOn
                ? 'Written by Hiku from the topic, the section goal, the role and the job description. You can edit it.'
                : 'Lexy asks it as written, then follows up in her own words.'
            }
            error={writeError ?? fieldError(fieldIds.topic(topic.id, 'question'))}
          >
            {({ id, labelId, describedBy, invalid }) => (
              <TextArea
                id={id}
                aria-labelledby={labelId}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                aria-required
                rows={2}
                value={topic.question.text}
                maxLength={LIMITS.question}
                // Read only while Hiku writes, so nothing typed meanwhile is overwritten.
                readOnly={!canEdit || writing}
                aria-busy={writing || undefined}
                onChange={(e) => {
                  setWriteError(null);
                  setUndoQuestion(null);
                  set((t) => ({ ...t, question: { ...t.question, text: e.target.value } }));
                }}
              />
            )}
        </Field>
          {undoQuestion && canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-meta text-ink-secondary">Hiku replaced the question.</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={TOUCH}
                onClick={() => {
                  const back = undoQuestion;
                  setUndoQuestion(null);
                  set((t) => ({ ...t, question: back }));
                  announce(`The earlier question for ${name} is back.`);
                }}
              >
                Undo
              </Button>
            </div>
          )}
          {generated && roleDetailsChanged && warnings.has('question_stale') && (
            <p className="text-xs leading-5 text-warning-text">Written before the role details changed. Write again?</p>
          )}
          {core && (
            <div className="flex flex-col gap-2">
              <Switch
                size="sm"
                label="Write it from what I'm looking for"
                description="Hiku writes the question from this topic. Press Write question after changing the topic."
                checked={generatedOn}
                disabled={!canEdit}
                onCheckedChange={(on) => {
                  setWantsGenerated(on && !generated);
                  if (!on && generated) set((t) => ({ ...t, question: { mode: 'typed', text: t.question.text, from_sha: null } }));
                }}
              />
              {generatedOn && canEdit && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className={TOUCH}
                    aria-disabled={writeInert}
                    aria-busy={writing}
                    onClick={() => void writeQuestion()}
                  >
                    {writing ? 'Writing…' : generated ? 'Write again' : 'Write question'}
                  </Button>
                  {topic.title.trim() === '' && topic.requirements.trim() === '' && (
                    <span className="text-meta text-ink-tertiary">Name the topic or say what you are looking for first.</span>
                  )}
                </div>
              )}
            </div>
          )}
          {(core || check) && (
            <Switch
              size="sm"
              label="Fit it to each candidate's resume"
              description="Before the call, the question is reworded for each candidate from their resume. Lexy asks this version if a reworded one cannot be made."
              checked={topic.personalise}
              disabled={!canEdit}
              onCheckedChange={(on) => set((t) => ({ ...t, personalise: on }))}
            />
          )}
        </div>

        {check && (
          <div className="flex flex-col gap-1.5">
            <Field
              label="Counts as a pass when (optional)"
              id={fieldIds.topic(topic.id, 'pass_rule')}
              hint="For example: can join within 30 days."
              error={fieldError(fieldIds.topic(topic.id, 'pass_rule'))}
            >
              {({ id, describedBy, invalid }) => (
                <TextField
                  id={id}
                  aria-describedby={[describedBy, `${id}-note`].filter(Boolean).join(' ')}
                  aria-invalid={invalid || undefined}
                  value={topic.pass_rule}
                  maxLength={LIMITS.pass_rule}
                  readOnly={!canEdit}
                  onChange={(e) => set((t) => ({ ...t, pass_rule: e.target.value }))}
                />
              )}
            </Field>
            <p id={`${fieldIds.topic(topic.id, 'pass_rule')}-note`} className="text-xs leading-5 text-ink-secondary">
              If you leave this empty, this check can never fail. Lexy only makes sure she gets an answer.
            </p>
          </div>
        )}

        {(core || check) && (
          <div className="flex flex-col gap-1.5" id={fieldIds.topic(topic.id, 'depth')} tabIndex={-1}>
            <p className="form-label">Follow-up depth</p>
            <SegmentedControl<TopicDepth>
              ariaLabel={`Follow-up depth for ${name}`}
              value={topic.depth}
              onChange={(next) => { if (canEdit) set((t) => ({ ...t, depth: next })); }}
              options={depthOptions.map((depth) => ({ value: depth, label: DEPTH_LABEL[depth], disabled: !canEdit }))}
            />
            {/* Only the selected level's sentence; it changes with the choice. */}
            <p className="text-xs leading-5 text-ink-secondary">{depthHelp(topic.kind, topic.depth)}</p>
          </div>
        )}

        {core && topic.kind !== 'criteria' && (
          <LevelsPreview topic={topic} sectionGoal={sectionGoal} stale={warnings.has('levels_stale')} />
        )}
        {core && topic.kind === 'criteria' && (
          <p className="text-xs leading-5 text-ink-secondary">
            Rated as met or not met. What a not-met answer does is set on the Scorecard tab.
          </p>
        )}
      </div>
    </li>
  );
}
