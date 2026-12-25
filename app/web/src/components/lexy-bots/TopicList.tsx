/**
 * A list of topics in one place of the script (the warm-ups, the must-have checks, one main-interview
 * section, the closing), with add, move and delete.
 *
 * Keyboard reordering: each card's Move up / Move down moves it one place; focus stays on the pressed
 * button and the move is announced in the editor's live region ("Topic X moved up. It is now topic 2 of
 * 3."). Adding focuses the new topic's name; deleting focuses the next topic (or the one before, or the
 * add button).
 */
import type { LexyScript, LexySection, LexyTopic, ScriptBlock, TopicKind } from '../../lib/lexy-bots';
import { MAX_TOPICS } from '../../lib/lexy-bots';
import { AddTopicMenu } from './AddTopicMenu';
import { TopicCard } from './TopicCard';
import { stepItem, useEditor, useEditorStable } from './editor-context';
import { blankTopic, countTopics, fieldIds, topicName } from './script-model';

export interface TopicListProps {
  block: ScriptBlock;
  /** The main-interview section, for `block: 'core'`. */
  section?: LexySection;
  topics: LexyTopic[];
  /** One item, in words ("warm-up question", "check", "topic", "closing question"). */
  noun: string;
  addLabel: string;
  addId: string;
  kinds: TopicKind[];
  max: number;
  /** Shown when the list is empty. */
  emptyText: string;
  /** False when the add control sits elsewhere (a section shows "Add topic" in its heading area). */
  showAdd?: boolean;
  /** What each kind means in this list, where it differs from the main interview. */
  kindHelp?: Partial<Record<TopicKind, string>>;
}

function withList(script: LexyScript, block: ScriptBlock, sectionId: string | undefined, topics: LexyTopic[]): LexyScript {
  switch (block) {
    case 'intro':
      return { ...script, intro: { ...script.intro, topics } };
    case 'qualify':
      return { ...script, qualifications: { topics } };
    case 'wrapup':
      return { ...script, wrapup: { ...script.wrapup, topics } };
    case 'core':
      return {
        ...script,
        core: { sections: script.core.sections.map((s) => (s.id === sectionId ? { ...s, topics } : s)) },
      };
  }
}

function listOf(script: LexyScript, block: ScriptBlock, sectionId: string | undefined): LexyTopic[] {
  if (block === 'intro') return script.intro.topics;
  if (block === 'qualify') return script.qualifications.topics;
  if (block === 'wrapup') return script.wrapup.topics;
  return script.core.sections.find((s) => s.id === sectionId)?.topics ?? [];
}

/**
 * Add, move and delete for one list. Every action reads the list as it is NOW (`getDraft`), never a
 * list captured at render: the topic cards are memoised and may hold an older handler.
 */
export function useTopicListActions(block: ScriptBlock, sectionId: string | undefined, noun: string) {
  const { canEdit, getDraft, updateScript, announce, focusLater, confirm, isOpen } = useEditorStable();
  const current = () => listOf(getDraft().script, block, sectionId);

  function add(kind: TopicKind, max: number) {
    const topics = current();
    if (!canEdit || topics.length >= max || countTopics(getDraft().script) >= MAX_TOPICS) return;
    const topic = blankTopic(block, kind);
    updateScript((script) => withList(script, block, sectionId, [...listOf(script, block, sectionId), topic]));
    focusLater(fieldIds.topic(topic.id, 'title'));
    announce(`New ${noun} added. It is ${noun} ${topics.length + 1} of ${topics.length + 1}.`);
  }

  function move(index: number, direction: 'up' | 'down') {
    const topics = current();
    const result = stepItem(topics, index, direction);
    if (!result) return;
    const moved = topics[index] as LexyTopic;
    updateScript((script) => withList(script, block, sectionId, result.items));
    focusLater(fieldIds.topic(moved.id, direction));
    announce(`${capital(noun)} ${topicName(moved, index)} moved ${direction}. It is now ${noun} ${result.index + 1} of ${topics.length}.`);
  }

  async function remove(index: number, addId: string) {
    const gone = current()[index];
    if (!gone) return;
    const name = topicName(gone, index);
    const yes = await confirm({ title: `Delete the ${noun} "${name}"?`, description: 'Its question and settings go with it.', confirmLabel: 'Delete', danger: true });
    if (!yes) return;
    const rest = current().filter((t) => t.id !== gone.id);
    updateScript((script) => withList(script, block, sectionId, listOf(script, block, sectionId).filter((t) => t.id !== gone.id)));
    const neighbour = rest[index] ?? rest[index - 1];
    // A folded neighbour shows no name field: its Open button takes focus instead.
    focusLater(neighbour ? fieldIds.topic(neighbour.id, isOpen(`topic:${neighbour.id}`) ? 'title' : 'toggle') : addId);
    announce(`${capital(noun)} ${name} deleted. ${rest.length} left.`);
  }

  return { add, move, remove };
}

/** Why nothing more can be added to a list, or null. */
export function topicLimitReason(listLength: number, max: number, totalTopics: number): string | null {
  if (listLength >= max) return `At most ${max} here.`;
  if (totalTopics >= MAX_TOPICS) return `A bot can have at most ${MAX_TOPICS} topics.`;
  return null;
}

export function TopicList({ block, section, topics, noun, addLabel, addId, kinds, max, emptyText, showAdd = true, kindHelp }: TopicListProps) {
  const { canEdit, draft } = useEditor();
  const limitReason = topicLimitReason(topics.length, max, countTopics(draft.script));
  const actions = useTopicListActions(block, section?.id, noun);

  return (
    <div className="flex flex-col gap-3">
      {topics.length === 0 ? (
        <p className="text-label text-ink-tertiary">{emptyText}</p>
      ) : (
        <ol className="flex flex-col gap-3" aria-label={`${capital(noun)}s`}>
          {topics.map((topic, index) => (
            <TopicCard
              key={topic.id}
              topic={topic}
              block={block}
              sectionGoal={section?.goal ?? ''}
              index={index}
              count={topics.length}
              noun={noun}
              onMove={(direction) => actions.move(index, direction)}
              onDelete={() => void actions.remove(index, addId)}
            />
          ))}
        </ol>
      )}
      {canEdit && showAdd && (
        <AddTopicMenu id={addId} label={addLabel} kinds={kinds} limitReason={limitReason} help={kindHelp} onAdd={(kind) => actions.add(kind, max)} />
      )}
    </div>
  );
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
