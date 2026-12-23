/**
 * Bot knowledge (M057), Teach the bot: the questions the bots could not answer in the last 30 days,
 * grouped by topic with counts. "Answer this" opens the editor with the group's heading, the question's
 * bot and job, and the candidate's words beside it (read on demand, never copied). "Not for the bot"
 * asks first and hides the question; the bots are not changed.
 *
 * A question answered with a saved draft (not live yet) stays listed, as the spec says, but is marked
 * "A draft answer is waiting" and offers "Edit the draft" instead of a second "Answer this". A reload
 * keeps the list on screen until the answer; after a question is hidden, focus goes to its group (or
 * to the count line when the group is gone).
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { formatRelative } from '../../lib/datetime';
import type {
  KnowledgeItem,
  KnowledgeOverview,
  KnowledgeQuestionGroup,
  KnowledgeQuestionList,
  KnowledgeQuestionRef,
} from '../../lib/bot-knowledge-types';
import { Button, Dialog, EmptyPanel, ErrorPanel, GlassPanel, InlineNotice, LoadingPanel } from '../design';
import { BOT_LABELS, COPY, TOPIC_LABELS } from './botKnowledgeCopy';
import { knowledgeErrorLine } from './botKnowledgeErrors';
import { KnowledgeFilterBar, type BotFilter } from './KnowledgeFilterBar';
import { QuestionWordsPanel } from './QuestionWordsPanel';

type ArmedOverview = Extract<KnowledgeOverview, { armed: true }>;
type State = { status: 'loading' } | { status: 'ready'; list: KnowledgeQuestionList } | { status: 'failed'; message: string };

export interface TeachTabProps {
  overview: ArmedOverview;
  jobName: (id: string | null, fallback?: string | null) => string;
  reloadKey: number;
  onAnswer: (question: KnowledgeQuestionRef, group: KnowledgeQuestionGroup, opener: HTMLElement) => void;
  /** A question that already has a saved draft answer: open that draft. */
  onEditDraft?: (item: KnowledgeItem, opener: HTMLElement) => void;
  onChanged: (message: string | null) => void;
  now?: Date;
}

function times(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

export function TeachTab({ overview, jobName, reloadKey, onAnswer, onEditDraft, onChanged, now }: TeachTabProps) {
  const [bot, setBot] = useState<BotFilter>('all');
  const [job, setJob] = useState<string | null>(null);
  const [state, setState] = useState<State>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [words, setWords] = useState<Set<string>>(new Set());
  const [dismissing, setDismissing] = useState<KnowledgeQuestionRef | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [drafts, setDrafts] = useState<Map<string, KnowledgeItem>>(new Map());
  /** After a question is hidden: its group, to focus once the list has read again. */
  const focusAfter = useRef<string | null>(null);
  const filterKey = `${bot}|${job ?? ''}`;
  const lastFilterKey = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    // A new filter shows loading; a reload keeps the list on screen (and focus where it is).
    const filterChanged = lastFilterKey.current !== filterKey;
    lastFilterKey.current = filterKey;
    setState((s) => (s.status === 'ready' && !filterChanged ? s : { status: 'loading' }));
    Promise.resolve()
      .then(() => api.listBotKnowledgeQuestions({ ...(bot !== 'all' ? { bot } : {}), ...(job ? { job } : {}) }, ctrl.signal))
      .then((list) => {
        if (ctrl.signal.aborted) return;
        setState({
          status: 'ready',
          list: { since: list?.since ?? '', total: list?.total ?? 0, groups: Array.isArray(list?.groups) ? list.groups : [] },
        });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setState({ status: 'failed', message: knowledgeErrorLine(e, 'load') === COPY.loadFailed ? COPY.teachFailed : knowledgeErrorLine(e, 'load') });
      });
    return () => ctrl.abort();
  }, [bot, job, reload, reloadKey, filterKey]);

  // Which questions already have a saved answer that is not live yet (it answers them once live).
  useEffect(() => {
    const ctrl = new AbortController();
    Promise.resolve()
      .then(() => api.listBotKnowledgeItems({}, ctrl.signal))
      .then((res) => {
        if (ctrl.signal.aborted) return;
        const map = new Map<string, KnowledgeItem>();
        for (const item of Array.isArray(res?.items) ? res.items : []) {
          if (item.source_question_id && item.status !== 'archived') map.set(item.source_question_id, item);
        }
        setDrafts(map);
      })
      .catch(() => {
        // Without the list the rows simply carry no marks.
      });
    return () => ctrl.abort();
  }, [reload, reloadKey]);

  // Focus after a question was hidden, once the list has read again.
  useEffect(() => {
    if (state.status !== 'ready' || focusAfter.current === null) return;
    const topic = focusAfter.current;
    focusAfter.current = null;
    const target =
      document.getElementById(`bk-teach-toggle-${topic}`) ?? rootRef.current?.querySelector<HTMLElement>('[data-bk-teach-total]');
    target?.focus();
  }, [state]);

  const toggle = (set: Set<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  async function dismiss() {
    if (!dismissing) return;
    const topic = groupOf(dismissing.id);
    setBusy(true);
    setError(null);
    try {
      await api.dismissBotKnowledgeQuestion(dismissing.id);
      if (!mountedRef.current) return;
      focusAfter.current = topic ?? '';
      setDismissing(null);
      onChanged(COPY.dismissed);
      setReload((n) => n + 1);
    } catch (e) {
      if (!mountedRef.current) return;
      setDismissing(null);
      setError(knowledgeErrorLine(e, 'dismiss'));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  function groupOf(questionId: string): string | null {
    if (state.status !== 'ready') return null;
    return state.list.groups.find((g) => g.questions.some((q) => q.id === questionId))?.topic ?? null;
  }

  return (
    <div ref={rootRef} className="min-w-0 space-y-5">
      <KnowledgeFilterBar bot={bot} onBot={setBot} job={job} onJob={setJob} jobs={overview.jobs} />
      <p className="text-label text-ink-secondary">{COPY.teachNote}</p>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      {state.status === 'loading' && <LoadingPanel label={COPY.teachLoading} compact />}
      {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={() => setReload((n) => n + 1)} compact />}
      {state.status === 'ready' && (
        <>
          <p className="text-sm font-medium text-ink outline-none" tabIndex={-1} data-bk-teach-total="">
            Unanswered questions in the last 30 days: <span className="tabular-nums">{state.list.total.toLocaleString('en-US')}</span>
          </p>
          {state.list.groups.length === 0 ? (
            <EmptyPanel compact title={COPY.teachEmpty} />
          ) : (
            <ul className="space-y-3">
              {state.list.groups.map((g) => {
                const expanded = open.has(g.topic);
                const panelId = `bk-teach-${g.topic}`;
                return (
                  <li key={g.topic}>
                    <GlassPanel padding="sm" className="min-w-0 space-y-3">
                      <button
                        type="button"
                        id={`bk-teach-toggle-${g.topic}`}
                        aria-expanded={expanded}
                        aria-controls={panelId}
                        onClick={() => setOpen((s) => toggle(s, g.topic))}
                        className="flex w-full min-w-0 items-start justify-between gap-3 rounded-control text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                      >
                        <span className="min-w-0">
                          <span className="block text-section text-ink">{TOPIC_LABELS[g.topic] ?? TOPIC_LABELS.other}</span>
                          <span className="mt-0.5 block break-words text-label text-ink-secondary">
                            Asked {times(g.count, 'time', 'times')} by {times(g.candidates, 'candidate', 'candidates')} · Christy{' '}
                            {g.christy.toLocaleString('en-US')} · Lexy {g.lexy.toLocaleString('en-US')} · last {formatRelative(g.last_at, now)}
                          </span>
                        </span>
                        <span aria-hidden="true" className="mt-1 shrink-0 text-ink-tertiary">
                          {expanded ? '▴' : '▾'}
                        </span>
                      </button>
                      <ul id={panelId} hidden={!expanded} className="space-y-3">
                        {g.questions.map((q) => {
                          const showing = words.has(q.id);
                          const job = q.job_mapping_id === null ? 'No job' : jobName(q.job_mapping_id, q.job_title);
                          const draft = drafts.get(q.id);
                          const where = `${TOPIC_LABELS[g.topic] ?? 'Other'}, ${BOT_LABELS[q.bot]}, ${job}, ${formatRelative(q.created_at, now)}`;
                          return (
                            <li key={q.id} className="glass-sunken min-w-0 space-y-2 rounded-control p-3">
                              <p className="break-words text-label text-ink [overflow-wrap:anywhere]">
                                {BOT_LABELS[q.bot]} · {job} · {formatRelative(q.created_at, now)}
                              </p>
                              {draft && <p className="text-label text-ink-secondary">{COPY.questionAnswering}</p>}
                              <div className="flex flex-wrap gap-2">
                                {draft && onEditDraft ? (
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    aria-label={`${COPY.editDraft}: ${where}`}
                                    onClick={(e) => onEditDraft(draft, e.currentTarget)}
                                  >
                                    {COPY.editDraft}
                                  </Button>
                                ) : (
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    aria-label={`${COPY.answerThis}: ${where}`}
                                    onClick={(e) => onAnswer(q, g, e.currentTarget)}
                                  >
                                    {COPY.answerThis}
                                  </Button>
                                )}
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  aria-expanded={showing}
                                  aria-label={`${showing ? COPY.hideWords : COPY.showWords}: ${where}`}
                                  onClick={() => setWords((s) => toggle(s, q.id))}
                                >
                                  {showing ? COPY.hideWords : COPY.showWords}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  aria-label={`${COPY.notForBot}: ${where}`}
                                  onClick={(e) => {
                                    openerRef.current = e.currentTarget;
                                    setDismissing(q);
                                  }}
                                >
                                  {COPY.notForBot}
                                </Button>
                              </div>
                              {showing && <QuestionWordsPanel questionId={q.id} />}
                            </li>
                          );
                        })}
                      </ul>
                    </GlassPanel>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      <Dialog
        open={dismissing !== null}
        onClose={() => (busy ? undefined : setDismissing(null))}
        idPrefix="bk-dismiss"
        title={COPY.dismissTitle}
        description={COPY.dismissBody}
        returnFocusRef={openerRef}
        busy={busy}
      >
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setDismissing(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void dismiss()} loading={busy}>
            {COPY.dismissConfirm}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
