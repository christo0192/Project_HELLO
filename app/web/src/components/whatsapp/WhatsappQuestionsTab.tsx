/**
 * WhatsApp page, Questions to answer (M052 design 4.7, 6.2): what candidates asked that the bots
 * could not answer from the job, the interview facts or the approved answers. The candidate got the
 * owner's approved line ("I don't have that detail right now ..."). An admin adds an answer (the
 * form opens with the question filled in) or dismisses the question. Newest first.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { formatDateTime } from '../../lib/datetime';
import { botLabel, topicLabel, type WhatsappOpenQuestion } from '../../lib/whatsapp';
import type { CandidateAshbyJob } from '../../types';
import { Button, EmptyPanel, ErrorPanel, InlineNotice, LoadingPanel, StatusBadge } from '../design';
import { AnswerFormDialog, type AnswerDraft } from './AnswerFormDialog';
import { whatsappErrorLine } from './whatsappErrors';

type State =
  | { status: 'loading' }
  | { status: 'ready'; items: WhatsappOpenQuestion[]; next: string | null; more: boolean }
  | { status: 'failed'; message: string };

const EMPTY_DRAFT: AnswerDraft = { bot: 'lexy', job_mapping_id: null, question: '', answer: '' };

export function WhatsappQuestionsTab({ canAdmin, jobs, onChanged }: { canAdmin: boolean; jobs: readonly CandidateAshbyJob[]; onChanged: () => void }) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState<AnswerDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setState({ status: 'loading' });
    api
      .listWhatsappQuestions(null, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) setState({ status: 'ready', items: Array.isArray(res?.items) ? res.items : [], next: res?.next_cursor ?? null, more: false });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setState({ status: 'failed', message: whatsappErrorLine(e, 'load') });
      });
    return () => ctrl.abort();
  }, [reload]);

  const loadMore = useCallback(async () => {
    if (state.status !== 'ready' || !state.next) return;
    setState({ ...state, more: true });
    try {
      const res = await api.listWhatsappQuestions(state.next);
      setState({ status: 'ready', items: [...state.items, ...(res.items ?? [])], next: res.next_cursor ?? null, more: false });
    } catch {
      setState({ ...state, more: false });
    }
  }, [state]);

  async function dismiss(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await api.dismissWhatsappQuestion(id);
      setReload((n) => n + 1);
      onChanged();
    } catch (e) {
      setError(whatsappErrorLine(e, 'dismiss'));
    } finally {
      setBusyId(null);
    }
  }

  if (state.status === 'loading') return <LoadingPanel label="Loading questions…" compact />;
  if (state.status === 'failed') return <ErrorPanel message={state.message} onRetry={() => setReload((n) => n + 1)} compact />;

  return (
    <div className="space-y-4">
      <p className="text-body text-ink-secondary">
        Candidates asked these and got the line "I don't have that detail right now, but I can help with questions about the role or the next step".
        {canAdmin ? ' Add an answer and the bot uses it from the next question on.' : ' An admin can add an answer.'}
      </p>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      {state.items.length === 0 ? (
        <EmptyPanel compact title="No questions waiting" hint="When a candidate asks something the bots cannot answer, it shows up here." />
      ) : (
        <ul className="space-y-3" aria-label="Questions to answer, newest first">
          {state.items.map((q) => (
            <li key={q.id} className="min-w-0 rounded-control border border-rule bg-paper px-3 py-3">
              <div className="flex flex-wrap items-center gap-2 text-meta text-ink-secondary">
                <StatusBadge tone="neutral" dot={false}>{topicLabel(q.topic)}</StatusBadge>
                <span>{botLabel(q.bot)}</span>
                <span aria-hidden="true">·</span>
                <span className="break-words [overflow-wrap:anywhere]">{q.job_title || 'Job not named'}</span>
                <span aria-hidden="true">·</span>
                <time dateTime={q.created_at}>{formatDateTime(q.created_at)}</time>
              </div>
              <blockquote className="mt-2 whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{q.text || 'No text.'}</blockquote>
              {canAdmin && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={(e) => {
                      openerRef.current = e.currentTarget;
                      setDraft({
                        bot: q.bot === 'christy' ? 'christy' : 'lexy',
                        job_mapping_id: q.job_mapping_id,
                        question: q.text.trim().slice(0, 300),
                        answer: '',
                        question_id: q.id,
                      });
                    }}
                  >
                    Add an answer
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void dismiss(q.id)} loading={busyId === q.id}>
                    Dismiss
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {state.next && (
        <div className="flex justify-center">
          <Button variant="secondary" size="sm" onClick={() => void loadMore()} loading={state.more}>
            Show more questions
          </Button>
        </div>
      )}
      <AnswerFormDialog
        open={draft !== null}
        onClose={() => setDraft(null)}
        editing={null}
        draft={draft ?? EMPTY_DRAFT}
        jobs={jobs}
        returnFocusRef={openerRef}
        onSaved={() => {
          setReload((n) => n + 1);
          onChanged();
        }}
      />
    </div>
  );
}
