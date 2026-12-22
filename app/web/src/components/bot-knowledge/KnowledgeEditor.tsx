/**
 * Bot knowledge (M057): add or edit one item, in a slide-over. Fields: heading, which bot, which jobs,
 * how candidates ask it (optional), the text. The text is checked as it is typed (`POST /check`, 400 ms
 * after the last key): each refusal shows in plain words and saving waits until none is left. A line
 * says how full this bot and job would be once it is live.
 *
 * Opened from "Teach the bot", the candidate's own words show beside the editor (read on open, masked by
 * the server) and are never copied into a field.
 *
 * "Save and make live" saves, then makes the saved item live. If the save works and making it live does
 * not, the item stays a draft and the editor carries on as an edit of it, so a second try never adds it
 * twice.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { api } from '../../api';
import { DEFAULT_LIMITS, meterLevel, projectPool } from '../../lib/bot-knowledge';
import type {
  KnowledgeBlock,
  KnowledgeBot,
  KnowledgeHeading,
  KnowledgeItem,
  KnowledgeJob,
  KnowledgeLimits,
  KnowledgePool,
} from '../../lib/bot-knowledge-types';
import { Button, Combobox, Field, InlineNotice, SegmentedControl, SlideOver, TextArea, TextField, cx } from '../design';
import { BOT_LABELS, COPY, HEADINGS, HEADING_HINTS, HEADING_LABELS, figure } from './botKnowledgeCopy';
import {
  blockLines,
  blockedReasons,
  errorCode,
  errorStatus,
  knowledgeErrorLine,
  overLimitLine,
} from './botKnowledgeErrors';
import { QuestionWordsPanel } from './QuestionWordsPanel';

export type EditorTarget =
  | {
      mode: 'new';
      preset?: { heading?: KnowledgeHeading; bot?: KnowledgeBot; job_mapping_id?: string | null; question?: string };
      /** The open question this answers (Teach the bot): resolved when the item is made live. */
      sourceQuestionId?: string | null;
    }
  | { mode: 'edit'; item: KnowledgeItem };

interface Form {
  heading: KnowledgeHeading;
  bot: KnowledgeBot;
  job: string | null;
  question: string;
  body: string;
}

export interface KnowledgeEditorProps {
  open: boolean;
  target: EditorTarget;
  isAdmin: boolean;
  jobs: readonly KnowledgeJob[];
  pools: readonly KnowledgePool[];
  limits?: KnowledgeLimits;
  jobName: (id: string | null, fallback?: string | null) => string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** After a successful save (the editor closes itself first). */
  onDone: (message: string) => void;
  /** A write landed but the editor stays open (made live failed after the save): lists should reload. */
  onChanged?: () => void;
  /** Debounce for the live check; tests pass 0. */
  checkDelayMs?: number;
}

const LOCKED_BOT: Partial<Record<KnowledgeHeading, KnowledgeBot>> = { the_call: 'christy', the_interview: 'lexy' };

function formFor(target: EditorTarget): Form {
  if (target.mode === 'edit') {
    const { item } = target;
    return { heading: item.heading, bot: item.bot, job: item.job_mapping_id, question: item.question ?? '', body: item.body };
  }
  const heading = target.preset?.heading ?? 'other';
  return {
    heading,
    bot: LOCKED_BOT[heading] ?? target.preset?.bot ?? 'both',
    job: target.preset?.job_mapping_id ?? null,
    question: target.preset?.question ?? '',
    body: '',
  };
}

function whoSees(form: Form, jobName: (id: string | null) => string): string {
  if (form.heading === 'pay') {
    return `When live, ${BOT_LABELS[form.bot]} send${form.bot === 'both' ? '' : 's'} this word for word when a candidate asks about pay, only while an admin allows pay.`;
  }
  const where = form.job === null ? 'every job' : jobName(form.job);
  return `When live, ${BOT_LABELS[form.bot]} use${form.bot === 'both' ? '' : 's'} this with candidates for ${where}, from the next reply.`;
}

export function KnowledgeEditor({
  open,
  target,
  isAdmin,
  jobs,
  pools,
  limits = DEFAULT_LIMITS,
  jobName,
  returnFocusRef,
  onClose,
  onDone,
  onChanged,
  checkDelayMs = 400,
}: KnowledgeEditorProps) {
  const [form, setForm] = useState<Form>(() => formFor(target));
  // The item being edited: the target's, or the one a first save created (see the header).
  const [item, setItem] = useState<KnowledgeItem | null>(target.mode === 'edit' ? target.item : null);
  const [blocks, setBlocks] = useState<KnowledgeBlock[]>([]);
  const [checkState, setCheckState] = useState<'idle' | 'checking' | 'failed'>('idle');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [touched, setTouched] = useState(false);
  const checkSeq = useRef(0);

  useEffect(() => {
    if (!open) return;
    setForm(formFor(target));
    setItem(target.mode === 'edit' ? target.item : null);
    setBlocks([]);
    setCheckState('idle');
    setError(null);
    setConflict(false);
    setTouched(false);
    // Only on opening: a parent render must never reset what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const question = form.question.trim();
  const body = form.body.trim();
  const bodyMax = form.heading === 'pay' ? limits.pay_body_max : limits.body_max;
  const questionMax = limits.question_max;

  // The live check: 400 ms after the last change, newest answer wins, nothing while empty.
  useEffect(() => {
    if (!open) return undefined;
    if (body === '' && question === '') {
      setBlocks([]);
      setCheckState('idle');
      return undefined;
    }
    const seq = ++checkSeq.current;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      setCheckState('checking');
      Promise.resolve()
        .then(() =>
          api.checkBotKnowledgeText(
            { heading: form.heading, bot: form.bot, question: question === '' ? null : question, body },
            ctrl.signal,
          ),
        )
        .then((res) => {
          if (seq !== checkSeq.current) return;
          setBlocks(Array.isArray(res?.blocked) ? res.blocked : []);
          setCheckState('idle');
        })
        .catch(() => {
          if (seq !== checkSeq.current || ctrl.signal.aborted) return;
          setCheckState('failed');
        });
    }, checkDelayMs);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, form.heading, form.bot, question, body, checkDelayMs]);

  const locked = LOCKED_BOT[form.heading] ?? null;
  const needsAdmin =
    form.heading === 'pay' ||
    form.job === null ||
    (item?.status === 'live' && item.live !== null && (item.live.heading === 'pay' || item.live.job_mapping_id === null));
  const showMakeLive = isAdmin || !needsAdmin;

  const questionProblem = question.length > questionMax ? `At most ${figure(questionMax)} characters.` : null;
  const bodyProblem =
    body === ''
      ? touched
        ? 'Write the text the bot may use.'
        : null
      : body.length > bodyMax
        ? `At most ${figure(bodyMax)} characters${form.heading === 'pay' ? ' for Pay' : ''}.`
        : null;
  const blockQuestion = blockLines(blocks.filter((b) => b.field === 'question'), form.heading);
  const blockBody = blockLines(blocks.filter((b) => b.field === 'body'), form.heading);
  const hasBlocks = blockQuestion.length + blockBody.length > 0;
  const cannotSave = busy || hasBlocks || body === '' || body.length > bodyMax || question.length > questionMax || conflict;

  const projection = useMemo(
    () =>
      projectPool(
        pools,
        { bot: form.bot, job_mapping_id: form.job, heading: form.heading, question: question || null, body },
        item,
        limits.max_items,
        limits.max_chars,
      ),
    [pools, form.bot, form.job, form.heading, question, body, item, limits.max_items, limits.max_chars],
  );
  const projectionLevel = projection ? meterLevel(projection.items, projection.chars, limits.max_items, limits.max_chars) : 'ok';
  const over = projection !== null && (projection.items > limits.max_items || projection.chars > limits.max_chars);

  const jobOptions = useMemo(() => {
    const list = jobs.map((j) => ({ value: j.id, label: j.name }));
    if (form.job !== null && !jobs.some((j) => j.id === form.job)) {
      list.unshift({ value: form.job, label: jobName(form.job, item?.job_title ?? null) });
    }
    return list;
  }, [jobs, form.job, jobName, item?.job_title]);

  function setHeading(next: KnowledgeHeading) {
    setForm((f) => ({ ...f, heading: next, bot: LOCKED_BOT[next] ?? f.bot }));
  }

  async function save(makeLive: boolean) {
    setTouched(true);
    if (cannotSave || body === '') return;
    setBusy(true);
    setError(null);
    let saved: KnowledgeItem | null = null;
    try {
      const payload = {
        bot: form.bot,
        job_mapping_id: form.job,
        heading: form.heading,
        question: question === '' ? null : question,
        body,
      };
      if (item) {
        saved = (await api.editBotKnowledgeItem(item.id, { ...payload, expected_version: item.version })).item;
      } else {
        const source = target.mode === 'new' ? target.sourceQuestionId ?? null : null;
        saved = (await api.createBotKnowledgeItem({ ...payload, ...(source ? { source_question_id: source } : {}) })).item;
      }
      setItem(saved);
      if (!makeLive) {
        setBusy(false);
        onClose();
        onDone(saved.status === 'live' ? COPY.savedLiveChanges : COPY.saved);
        return;
      }
      const live = await api.makeBotKnowledgeItemLive(saved.id, saved.version);
      setItem(live.item);
      setBusy(false);
      onClose();
      onDone(live.unchanged ? COPY.alreadyLive : COPY.madeLive);
    } catch (e) {
      setBusy(false);
      if (saved) onChanged?.();
      const prefix = saved ? `${COPY.saved} ` : '';
      const status = errorStatus(e);
      const code = errorCode(e);
      if (code === 'version_conflict') {
        setConflict(true);
        setError(COPY.conflict);
        onChanged?.();
      } else if (code === 'over_limit') {
        setError(prefix + overLimitLine(e, (id) => jobName(id)));
      } else if (code === 'forbidden_scope') {
        setError(prefix + COPY.forbiddenScope);
      } else if (status === 422 && code === 'blocked_text') {
        const reasons = blockedReasons(e);
        if (reasons.length > 0) setBlocks(reasons);
        setError(prefix + knowledgeErrorLine(e, 'save'));
      } else {
        setError(prefix + knowledgeErrorLine(e, makeLive && saved ? 'live' : 'save'));
      }
    }
  }

  const sourceQuestionId = target.mode === 'new' ? target.sourceQuestionId ?? null : null;
  const editing = target.mode === 'edit' || item !== null;

  const fields = (
    <form
      className="min-w-0 space-y-5"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save(false);
      }}
    >
      <Field label={COPY.headingField} hint={HEADING_HINTS[form.heading]}>
        {({ id, labelId, describedBy }) => (
          <Combobox
            id={id}
            labelId={labelId}
            aria-describedby={describedBy}
            value={form.heading}
            disabled={busy}
            onChange={(next) => setHeading(next as KnowledgeHeading)}
            options={HEADINGS.map((h) => ({ value: h, label: HEADING_LABELS[h] }))}
            placeholder="Choose a heading"
            searchLabel="Search headings"
            listLabel="Headings"
            noun={['heading', 'headings']}
            size="md"
            searchable={false}
          />
        )}
      </Field>

      <div className="flex flex-col gap-1.5">
        <span className="form-label">
          {COPY.botField}
        </span>
        <SegmentedControl<KnowledgeBot>
          ariaLabel={COPY.botField}
          value={form.bot}
          onChange={(bot) => setForm((f) => ({ ...f, bot }))}
          options={(['christy', 'lexy', 'both'] as const).map((b) => ({
            value: b,
            label: BOT_LABELS[b],
            disabled: busy || (locked !== null && b !== locked),
          }))}
        />
        {locked && (
          <p className="text-xs leading-5 text-ink-tertiary">
            {locked === 'christy' ? "'The phone call' is for Christy only." : "'The interview' is for Lexy only."}
          </p>
        )}
      </div>

      <Field label={COPY.jobField} hint={form.job === null && !isAdmin ? COPY.allJobsNeedsAdmin : undefined}>
        {({ id, labelId, describedBy }) => (
          <Combobox
            id={id}
            labelId={labelId}
            aria-describedby={describedBy}
            value={form.job ?? ''}
            disabled={busy}
            onChange={(next) => setForm((f) => ({ ...f, job: next === '' ? null : next }))}
            options={[{ value: '', label: COPY.allJobs }, ...jobOptions]}
            placeholder={COPY.allJobs}
            searchLabel="Search jobs"
            listLabel="Jobs"
            noun={['job', 'jobs']}
            size="md"
          />
        )}
      </Field>
      {form.job === null && isAdmin && (
        <p className="-mt-3 text-xs leading-5 text-ink-tertiary">{COPY.allJobsNeedsAdmin}</p>
      )}

      <Field
        label={COPY.questionField}
        hint={`${figure(question.length)} / ${figure(questionMax)}`}
        error={questionProblem ?? (blockQuestion.length > 0 ? blockQuestion.join(' ') : undefined)}
      >
        {({ id, describedBy, invalid }) => (
          <TextField
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            value={form.question}
            disabled={busy}
            maxLength={questionMax + 50}
            onChange={(e) => setForm((f) => ({ ...f, question: e.target.value }))}
          />
        )}
      </Field>

      <Field
        label={COPY.bodyField}
        hint={`${figure(body.length)} / ${figure(bodyMax)}`}
        error={bodyProblem ?? undefined}
      >
        {({ id, describedBy, invalid }) => (
          <TextArea
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || blockBody.length > 0 || undefined}
            rows={6}
            value={form.body}
            disabled={busy}
            maxLength={bodyMax + 200}
            onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))}
          />
        )}
      </Field>

      {blockBody.length > 0 && (
        <div className="space-y-2" role="alert">
          {blockBody.map((line) => (
            <InlineNotice key={line} tone="danger" role="none">
              {line}
            </InlineNotice>
          ))}
        </div>
      )}
      {checkState === 'failed' && (
        <InlineNotice tone="neutral" role="status">
          {COPY.checkFailed}
        </InlineNotice>
      )}
      <p className="sr-only" aria-live="polite">
        {checkState === 'checking' ? COPY.checking : ''}
      </p>

      <div className="space-y-1" data-level={projectionLevel}>
        {projection ? (
          <p
            className={cx(
              'break-words text-label [overflow-wrap:anywhere]',
              projectionLevel === 'full' ? 'text-error-text' : projectionLevel === 'warn' ? 'text-warning-text' : 'text-ink-secondary',
            )}
          >
            This would make {BOT_LABELS[projection.bot]}, {jobName(projection.job_mapping_id)}{' '}
            {figure(projection.items)} of {figure(limits.max_items)} items, {figure(projection.chars)} of{' '}
            {figure(limits.max_chars)} characters.
            {over ? ` ${COPY.tooBig}` : projectionLevel === 'warn' ? ' Nearly full.' : ''}
          </p>
        ) : (
          <p className="text-label text-ink-secondary">{COPY.payNotCounted}</p>
        )}
        {showMakeLive && <p className="text-label text-ink-tertiary">{whoSees(form, (id) => jobName(id))}</p>}
      </div>

      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}

      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          {COPY.cancel}
        </Button>
        {showMakeLive && (
          <Button type="button" variant="secondary" onClick={() => void save(true)} disabled={cannotSave || over} loading={busy}>
            {COPY.saveAndLive}
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={cannotSave} loading={busy}>
          {COPY.saveDraft}
        </Button>
      </div>
    </form>
  );

  return (
    <SlideOver
      open={open}
      onClose={() => (busy ? undefined : onClose())}
      idPrefix="bk-editor"
      title={editing ? COPY.editorEdit : COPY.editorAdd}
      description="Write facts in plain words. Nothing reaches candidates until it is live."
      returnFocusRef={returnFocusRef}
      busy={busy}
      size={sourceQuestionId ? 'wide' : 'default'}
    >
      {sourceQuestionId ? (
        <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
          {fields}
          <QuestionWordsPanel questionId={sourceQuestionId} />
        </div>
      ) : (
        fields
      )}
    </SlideOver>
  );
}
