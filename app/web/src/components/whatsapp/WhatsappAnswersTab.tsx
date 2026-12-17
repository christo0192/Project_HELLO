/**
 * WhatsApp page, Approved answers (M052 design 6.2): what Lexy may answer beyond the job and the
 * interview facts. Admins add, edit and archive; everyone else reads. Per bot, per job or all jobs.
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { formatDateTime } from '../../lib/datetime';
import { answerBotLabel, type WhatsappAnswer } from '../../lib/whatsapp';
import type { CandidateAshbyJob } from '../../types';
import {
  Button,
  Dialog,
  EmptyPanel,
  ErrorPanel,
  InlineNotice,
  LoadingPanel,
  SegmentedControl,
  TBody,
  THead,
  Table,
  Td,
  Th,
  Tr,
} from '../design';
import { AnswerFormDialog, type AnswerDraft } from './AnswerFormDialog';
import { whatsappErrorLine } from './whatsappErrors';

type State = { status: 'loading' } | { status: 'ready'; items: WhatsappAnswer[]; max: number } | { status: 'failed'; message: string };

const NEW_DRAFT: AnswerDraft = { bot: 'lexy', job_mapping_id: null, question: '', answer: '' };

export function WhatsappAnswersTab({ canAdmin, jobs }: { canAdmin: boolean; jobs: readonly CandidateAshbyJob[] }) {
  const [archived, setArchived] = useState(false);
  const [state, setState] = useState<State>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<WhatsappAnswer | null>(null);
  const [archiving, setArchiving] = useState<WhatsappAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setState({ status: 'loading' });
    api
      .listWhatsappAnswers(archived, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) setState({ status: 'ready', items: Array.isArray(res?.items) ? res.items : [], max: res?.max_active ?? 200 });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setState({ status: 'failed', message: whatsappErrorLine(e, 'load') });
      });
    return () => ctrl.abort();
  }, [archived, reload]);

  async function archive() {
    if (!archiving) return;
    setBusy(true);
    setError(null);
    try {
      await api.archiveWhatsappAnswer(archiving.id);
      setArchiving(null);
      setReload((n) => n + 1);
    } catch (e) {
      setArchiving(null);
      setError(whatsappErrorLine(e, 'answer'));
    } finally {
      setBusy(false);
    }
  }

  const jobTitle = (a: WhatsappAnswer) =>
    a.job_mapping_id === null ? 'All jobs' : a.job_title || jobs.find((j) => j.id === a.job_mapping_id)?.name || 'Job not named';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<'active' | 'archived'>
          ariaLabel="Which answers"
          value={archived ? 'archived' : 'active'}
          onChange={(v) => setArchived(v === 'archived')}
          options={[
            { value: 'active', label: 'In use' },
            { value: 'archived', label: 'Archived' },
          ]}
        />
        {canAdmin && !archived && (
          <Button
            variant="primary"
            size="sm"
            onClick={(e) => {
              openerRef.current = e.currentTarget;
              setEditing(null);
              setFormOpen(true);
            }}
          >
            Add an answer
          </Button>
        )}
      </div>
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      {state.status === 'loading' && <LoadingPanel label="Loading answers…" compact />}
      {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={() => setReload((n) => n + 1)} compact />}
      {state.status === 'ready' && state.items.length === 0 && (
        <EmptyPanel
          compact
          title={archived ? 'No archived answers' : 'No approved answers yet'}
          hint={archived ? undefined : 'Christy and Lexy answer from the job description and what they know about the call or the interview. Add an answer for anything else candidates ask.'}
        />
      )}
      {state.status === 'ready' && state.items.length > 0 && (
        <>
          {!archived && (
            <p className="text-meta text-ink-secondary">
              {state.items.length} of {state.max} answers in use.
            </p>
          )}
          <Table caption={archived ? 'Archived answers' : 'Approved answers in use'} focusWhenScrolling>
            <THead>
              <Tr>
                <Th>Question</Th>
                <Th>Answer</Th>
                <Th>Bot</Th>
                <Th>Job</Th>
                <Th>Changed</Th>
                {canAdmin && !archived && <Th><span className="sr-only">Actions</span></Th>}
              </Tr>
            </THead>
            <TBody>
              {state.items.map((a) => (
                <Tr key={a.id}>
                  <Td className="min-w-[12rem] max-w-[20rem] whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{a.question}</Td>
                  <Td className="min-w-[14rem] max-w-[28rem] whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{a.answer}</Td>
                  <Td>{answerBotLabel(a.bot)}</Td>
                  <Td className="max-w-[12rem] break-words [overflow-wrap:anywhere]">{jobTitle(a)}</Td>
                  <Td className="whitespace-nowrap">{formatDateTime(a.updated_at)}</Td>
                  {canAdmin && !archived && (
                    <Td>
                      <div className="flex gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Edit the answer to: ${a.question.slice(0, 80)}`}
                          onClick={(e) => {
                            openerRef.current = e.currentTarget;
                            setEditing(a);
                            setFormOpen(true);
                          }}
                        >
                          Edit
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Archive the answer to: ${a.question.slice(0, 80)}`}
                          onClick={(e) => {
                            openerRef.current = e.currentTarget;
                            setArchiving(a);
                          }}
                        >
                          Archive
                        </Button>
                      </div>
                    </Td>
                  )}
                </Tr>
              ))}
            </TBody>
          </Table>
        </>
      )}
      <AnswerFormDialog
        open={formOpen}
        onClose={() => setFormOpen(false)}
        editing={editing}
        draft={NEW_DRAFT}
        jobs={jobs}
        returnFocusRef={openerRef}
        onSaved={() => setReload((n) => n + 1)}
      />
      <Dialog
        open={archiving !== null}
        onClose={() => (busy ? undefined : setArchiving(null))}
        idPrefix="wa-archive"
        title="Archive this answer?"
        description="The bots stop using it. Candidates who ask this get the line that the bot does not have that detail."
        returnFocusRef={openerRef}
        busy={busy}
      >
        {archiving && (
          <p className="mb-3 whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{archiving.question}</p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setArchiving(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => void archive()} loading={busy}>
            Archive
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
