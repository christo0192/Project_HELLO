/**
 * What every part of the structured bot editor shares: the draft and its update, who may edit, the
 * issues of the last save mapped to fields, which parts are open, the live announcement, and where focus
 * goes next. One context instead of threading a dozen props through every block, section and topic.
 */
import { createContext, useContext } from 'react';
import type { LexyIssue, LexyScript, LexyTopic } from '../../lib/lexy-bots';
import type { BotDraft } from './useBotDraft';
import type { Confirm } from './ConfirmDialog';
import type { EditorTab } from './script-model';

/** Typed text in a field that is not a valid value yet (the draft keeps the last valid one). */
export interface TypedIssue {
  tab: EditorTab;
  where: string;
  message: string;
}

export interface EditorContextValue {
  botId: string;
  canEdit: boolean;
  draft: BotDraft;
  update: (change: (draft: BotDraft) => BotDraft) => void;
  updateScript: (change: (script: LexyScript) => LexyScript) => void;
  updateTopic: (topicId: string, change: (topic: LexyTopic) => LexyTopic) => void;
  /** The error shown under a field: only after it lost focus once, or after a publish attempt. */
  fieldError: (fieldId: string) => string | undefined;
  /** Warning codes per topic id (e.g. `question_stale`, `levels_stale`, `check_cannot_fail`). */
  topicWarnings: (topicId: string) => ReadonlySet<string>;
  /** Say something in the editor's polite live region. */
  announce: (text: string) => void;
  /** Collapsible parts: `block:<b>`, `section:<id>`, `topic:<id>`. Open unless closed. */
  isOpen: (key: string) => boolean;
  setOpen: (key: string, open: boolean) => void;
  /** Focus the element with this id after the next render. */
  focusLater: (id: string) => void;
  /** False while small talk is switched off for every Lexy interview. */
  smallTalkOn: boolean;
  /** Ask in the dashboard's own dialog; resolves true for yes. */
  confirm: Confirm;
  /**
   * A field holds typed text that is not a valid value (a threshold out of range): the draft keeps its
   * last valid value, and publishing is refused while this is set. `null` clears it.
   */
  reportTypedIssue: (fieldId: string, issue: TypedIssue | null) => void;
  /** All issues of the last save (for badges that need a code and a path). */
  issues: { errors: LexyIssue[]; warnings: LexyIssue[] };
}

export const EditorContext = createContext<EditorContextValue | null>(null);

export function useEditor(): EditorContextValue {
  const value = useContext(EditorContext);
  if (!value) throw new Error('useEditor must be used inside the structured bot editor');
  return value;
}

/**
 * The part of the editor that does NOT change on every keystroke: the topic cards read only this (and
 * their own topic, as props), so typing in one field does not re-render every card. `getDraft` reads the
 * draft as it is now, for an action (writing a question needs the role name and job description).
 */
export interface EditorStableValue {
  botId: string;
  canEdit: boolean;
  getDraft: () => BotDraft;
  /** Change the whole draft at once (a topic's kind and its scorecard entry together). */
  update: EditorContextValue['update'];
  updateScript: EditorContextValue['updateScript'];
  updateTopic: EditorContextValue['updateTopic'];
  fieldError: EditorContextValue['fieldError'];
  topicWarnings: EditorContextValue['topicWarnings'];
  announce: EditorContextValue['announce'];
  isOpen: EditorContextValue['isOpen'];
  setOpen: EditorContextValue['setOpen'];
  focusLater: EditorContextValue['focusLater'];
  confirm: Confirm;
  /** True once the role name or the job description changed on this visit (questions Hiku wrote may be out of date). */
  roleDetailsChanged: boolean;
}

export const EditorStableContext = createContext<EditorStableValue | null>(null);

export function useEditorStable(): EditorStableValue {
  const value = useContext(EditorStableContext);
  if (!value) throw new Error('useEditorStable must be used inside the structured bot editor');
  return value;
}

/** Replace the topic with `topicId` wherever it is in the script. */
export function mapTopic(script: LexyScript, topicId: string, change: (topic: LexyTopic) => LexyTopic): LexyScript {
  const map = (topics: LexyTopic[]) => topics.map((topic) => (topic.id === topicId ? change(topic) : topic));
  return {
    ...script,
    intro: { ...script.intro, topics: map(script.intro.topics) },
    qualifications: { topics: map(script.qualifications.topics) },
    core: { sections: script.core.sections.map((section) => ({ ...section, topics: map(section.topics) })) },
    wrapup: { ...script.wrapup, topics: map(script.wrapup.topics) },
  };
}

/** Move `items[index]` one place up or down; null at the ends. */
export function stepItem<T>(items: readonly T[], index: number, direction: 'up' | 'down'): { items: T[]; index: number } | null {
  const target = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= items.length) return null;
  const next = [...items];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved as T);
  return { items: next, index: target };
}
