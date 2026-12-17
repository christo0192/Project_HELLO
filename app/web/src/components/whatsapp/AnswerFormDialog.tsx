/**
 * Add or edit one approved answer (M052 design 6.2). Lexy and Christy answer candidates from these,
 * word for word (they may translate them). Live character counts; no link, email address or phone number
 * (checked here and again by the API).
 */
import { useEffect, useState, type RefObject } from 'react';
import { api } from '../../api';
import {
  ANSWER_QUESTION_MAX,
  ANSWER_TEXT_MAX,
  answerBotLabel,
  answerTextProblem,
  type WhatsappAnswer,
  type WhatsappAnswerBot,
} from '../../lib/whatsapp';
import type { CandidateAshbyJob } from '../../types';
import { Button, Combobox, Dialog, Field, InlineNotice, TextArea } from '../design';
import { whatsappErrorLine } from './whatsappErrors';

export interface AnswerDraft {
  bot: WhatsappAnswerBot;
  job_mapping_id: string | null;
  question: string;
  answer: string;
  /** The open question this answer resolves, when it came from "Questions to answer". */
  question_id?: string | null;
}

export function AnswerFormDialog({
  open,
  onClose,
  editing,
  draft,
  jobs,
  returnFocusRef,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  /** The answer being edited, or null to add one. */
  editing: WhatsappAnswer | null;
  /** Starting values for a new answer. */
  draft: AnswerDraft;
  jobs: readonly CandidateAshbyJob[];
  returnFocusRef?: RefObject<HTMLElement | null>;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<AnswerDraft>(draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(
      editing
        ? { bot: editing.bot, job_mapping_id: editing.job_mapping_id, question: editing.question, answer: editing.answer }
        : draft,
    );
    setError(null);
    setTouched(false);
    // Only when the dialog opens: typing must not be reset by a parent render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const q = form.question.trim();
  const a = form.answer.trim();
  const qProblem = q === '' ? 'Write the question as a candidate would ask it.' : q.length > ANSWER_QUESTION_MAX ? `At most ${ANSWER_QUESTION_MAX} characters.` : null;
  const aProblem =
    a === '' ? 'Write the approved answer.' : a.length > ANSWER_TEXT_MAX ? `At most ${ANSWER_TEXT_MAX} characters.` : answerTextProblem(a);
  const qLinkProblem = q !== '' ? answerTextProblem(q) : null;

  async function save() {
    setTouched(true);
    if (qProblem || aProblem || qLinkProblem) return;
    setBusy(true);
    setError(null);
    try {
      const body = { bot: form.bot, job_mapping_id: form.job_mapping_id, question: q, answer: a };
      if (editing) await api.updateWhatsappAnswer(editing.id, body, editing.version);
      else await api.createWhatsappAnswer({ ...body, question_id: form.question_id ?? null });
      onSaved();
      onClose();
    } catch (e) {
      setError(whatsappErrorLine(e, 'answer'));
    } finally {
      setBusy(false);
    }
  }

  const jobName = (id: string) => jobs.find((j) => j.id === id)?.name || 'Job not named';
  const knownJob = form.job_mapping_id === null || jobs.some((j) => j.id === form.job_mapping_id);

  return (
    <Dialog
      open={open}
      onClose={() => (busy ? undefined : onClose())}
      idPrefix="wa-answer"
      title={editing ? 'Edit approved answer' : 'Add an approved answer'}
      description="The bot uses this answer as written when a candidate asks this, and never adds to it."
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      <form
        className="space-y-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Bot">
            {({ id, labelId, describedBy }) => (
              <Combobox
                id={id}
                labelId={labelId}
                aria-describedby={describedBy}
                value={form.bot}
                onChange={(next) => setForm({ ...form, bot: next as WhatsappAnswerBot })}
                options={(['lexy', 'both', 'christy'] as const).map((b) => ({ value: b, label: answerBotLabel(b) }))}
                placeholder="Choose a bot"
                searchLabel="Search bots"
                listLabel="Bots"
                noun={['bot', 'bots']}
                size="md"
                searchable={false}
              />
            )}
          </Field>
          <Field label="Job">
            {({ id, labelId }) => (
              <Combobox
                id={id}
                labelId={labelId}
                value={form.job_mapping_id ?? ''}
                onChange={(next) => setForm({ ...form, job_mapping_id: next === '' ? null : next })}
                options={[
                  { value: '', label: 'All jobs' },
                  ...(!knownJob && form.job_mapping_id ? [{ value: form.job_mapping_id, label: editing?.job_title || 'This job' }] : []),
                  ...jobs.map((j) => ({ value: j.id, label: jobName(j.id) })),
                ]}
                placeholder="All jobs"
                searchLabel="Search jobs"
                listLabel="Jobs"
                noun={['job', 'jobs']}
                size="md"
              />
            )}
          </Field>
        </div>
        <Field
          label="Question"
          hint={`${q.length} of ${ANSWER_QUESTION_MAX} characters`}
          error={touched ? (qProblem ?? qLinkProblem ?? undefined) : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <TextArea
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              rows={2}
              value={form.question}
              onChange={(e) => setForm({ ...form, question: e.target.value.slice(0, ANSWER_QUESTION_MAX + 50) })}
            />
          )}
        </Field>
        <Field
          label="Approved answer"
          hint={`${a.length} of ${ANSWER_TEXT_MAX} characters. No link, email address or phone number.`}
          error={touched ? (aProblem ?? undefined) : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <TextArea
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              rows={4}
              value={form.answer}
              onChange={(e) => setForm({ ...form, answer: e.target.value.slice(0, ANSWER_TEXT_MAX + 100) })}
            />
          )}
        </Field>
        {error && (
          <InlineNotice tone="danger" role="alert">
            {error}
          </InlineNotice>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            {editing ? 'Save changes' : 'Add answer'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
