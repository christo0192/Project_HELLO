/**
 * Bot knowledge (M057): "What the candidate wrote", read on demand (each read is audited by the server)
 * and masked there (names, numbers, emails, links). Shown beside the editor or under a question in
 * Teach the bot. The words are text nodes only and are never copied into a field.
 */
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { formatRelative } from '../../lib/datetime';
import type { KnowledgeQuestionWords } from '../../lib/bot-knowledge-types';
import { ErrorPanel, LoadingPanel } from '../design';
import { BOT_LABELS, COPY } from './botKnowledgeCopy';
import { knowledgeErrorLine } from './botKnowledgeErrors';

type State = { status: 'loading' } | { status: 'ready'; words: KnowledgeQuestionWords } | { status: 'failed'; message: string };

export function QuestionWordsPanel({ questionId }: { questionId: string }) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    setState({ status: 'loading' });
    Promise.resolve()
      .then(() => api.getBotKnowledgeQuestionWords(questionId, ctrl.signal))
      .then((words) => {
        if (ctrl.signal.aborted) return;
        if (words && typeof words === 'object') setState({ status: 'ready', words });
        else setState({ status: 'failed', message: COPY.wordsFailed });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setState({ status: 'failed', message: knowledgeErrorLine(e, 'words') });
      });
    return () => ctrl.abort();
  }, [questionId, reload]);

  // A named group, not a landmark or a heading: it sits inside a dialog or a list row, where a
  // complementary landmark or a skipped heading level would each be an axe finding.
  return (
    <div role="group" className="glass-sunken min-w-0 space-y-2 rounded-control p-4" aria-label={COPY.wordsTitle} data-testid="bk-words">
      <p className="text-sm font-medium text-ink" aria-hidden="true">
        {COPY.wordsTitle}
      </p>
      {state.status === 'loading' && <LoadingPanel label={COPY.wordsLoading} compact />}
      {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={() => setReload((n) => n + 1)} compact />}
      {state.status === 'ready' && (
        <>
          <p className="text-meta text-ink-tertiary">
            {BOT_LABELS[state.words.bot]}
            {state.words.job_title ? `, ${state.words.job_title}` : ''}, {formatRelative(state.words.created_at)}
          </p>
          {state.words.text ? (
            <blockquote className="whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-body text-ink [overflow-wrap:anywhere]">
              {state.words.text}
            </blockquote>
          ) : (
            <p className="text-label text-ink-secondary">{COPY.wordsNone}</p>
          )}
          <p className="text-meta text-ink-tertiary">{COPY.wordsNote}</p>
        </>
      )}
    </div>
  );
}
