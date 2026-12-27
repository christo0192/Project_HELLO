/**
 * Sources (M067): the forms. Add a web page, upload a file, upload a new copy of a file, and choose the job
 * again. What was typed stays when the form is closed by Escape or beside it; Cancel and a successful add
 * clear it. The server says no in the field it is about, or in one line above the buttons.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../../api';
import type { KnowledgeJob } from '../../lib/bot-knowledge-types';
import type { SourceBot, SourceLimits, SourceRow } from '../../lib/bot-sources-types';
import { Button, Combobox, Dialog, Field, InlineNotice, SegmentedControl, TextField } from '../design';
import { errorCode } from './botKnowledgeErrors';
import { SOURCES_COPY, botWords } from './botSourcesCopy';
import { duplicateId, sourcesErrorLine } from './botSourcesErrors';
import { LONG_TEXT } from './SourceParts';

/** In the job picker: no job chosen yet is `''`, every job is this. Never sent. */
const ALL = 'all';
const FILE_TYPES = '.pdf,.docx,.html,.htm';

export type AddMode = 'link' | 'file' | 'copy';

/** Staff paste addresses without the front part: the page adds it. Anything else is the server's to judge. */
export function fullAddress(typed: string): string {
  const text = typed.trim();
  return text === '' || /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
}

export function fileProblem(file: File, maxBytes: number): string | null {
  if (!/\.(pdf|docx|html?)$/i.test(file.name)) return SOURCES_COPY.fileWrongType;
  if (file.size === 0) return SOURCES_COPY.fileEmpty;
  return file.size > maxBytes ? SOURCES_COPY.fileTooBig : null;
}

export interface SourceAddDialogProps {
  mode: AddMode | null;
  /** The source a new copy is for (mode `copy`). */
  row: SourceRow | null;
  jobs: readonly KnowledgeJob[];
  limits: SourceLimits;
  returnFocusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onDone: (row: SourceRow, mode: AddMode) => void;
  onOpenSource: (id: string) => void;
}

interface Problems {
  url?: string;
  file?: string;
  job?: string;
}

export function SourceAddDialog({ mode, row, jobs, limits, returnFocusRef, onClose, onDone, onOpenSource }: SourceAddDialogProps) {
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [label, setLabel] = useState('');
  const [bot, setBot] = useState<SourceBot>('both');
  const [job, setJob] = useState('');
  const [problems, setProblems] = useState<Problems>({});
  const [error, setError] = useState<{ message: string; openId: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);

  // A new opening starts without the old complaints; the typed words stay.
  useEffect(() => {
    if (mode === null) return;
    setProblems({});
    setError(null);
    if (mode === 'copy') setFile(null);
  }, [mode, row?.id]);

  function clear() {
    setUrl('');
    setFile(null);
    setLabel('');
    setBot('both');
    setJob('');
  }

  /** To the first field that needs something. */
  function show(next: Problems) {
    setProblems(next);
    const id = next.url ? 'bk-source-url' : next.file ? 'bk-source-file' : next.job ? 'bk-source-job' : null;
    if (id) document.getElementById(id)?.focus();
  }

  async function save() {
    if (busy || mode === null) return;
    const wrong: Problems = {};
    if (mode === 'link' && url.trim() === '') wrong.url = SOURCES_COPY.urlMissing;
    if (mode !== 'link') {
      const bad = file ? fileProblem(file, limits.file_max_bytes) : SOURCES_COPY.fileMissing;
      if (bad) wrong.file = bad;
    }
    if (mode !== 'copy' && job === '') wrong.job = SOURCES_COPY.jobMissing;
    setError(null);
    if (wrong.url || wrong.file || wrong.job) {
      show(wrong);
      return;
    }
    setProblems({});
    setBusy(true);
    try {
      const name = label.trim();
      const about = { bot, job_mapping_id: job === ALL ? null : job, ...(name ? { label: name } : {}) };
      const res =
        mode === 'link'
          ? await api.addBotSourceLink({ url: fullAddress(url), ...about })
          : mode === 'file'
            ? await api.addBotSourceFile({ file: file as File, ...about })
            : await api.addBotSourceCopy((row as SourceRow).id, file as File);
      setBusy(false);
      clear();
      onClose();
      onDone(res.source, mode);
    } catch (e) {
      setBusy(false);
      const line = sourcesErrorLine(e, 'read');
      const code = errorCode(e);
      if (code === 'refused_address' && mode === 'link') show({ url: line });
      else if ((code === 'wrong_type' || code === 'empty_file' || code === 'too_big') && mode !== 'link') show({ file: line });
      else setError({ message: line, openId: duplicateId(e) });
    }
  }

  const title = mode === 'copy' ? SOURCES_COPY.copyTitle : mode === 'file' ? SOURCES_COPY.addFileTitle : SOURCES_COPY.addLinkTitle;
  return (
    <Dialog
      open={mode !== null}
      onClose={() => (busy ? undefined : onClose())}
      idPrefix="bk-source-add"
      title={title}
      description={mode === 'copy' ? SOURCES_COPY.copyBody : undefined}
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      <form
        ref={formRef}
        className="min-w-0 space-y-5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {mode === 'copy' && row && <p className={`${LONG_TEXT} text-sm font-medium text-ink`}>{row.label}</p>}
        {mode === 'link' && (
          <Field id="bk-source-url" label={SOURCES_COPY.urlField} hint={SOURCES_COPY.urlHint} error={problems.url}>
            {({ id, describedBy, invalid }) => (
              <TextField
                id={id}
                type="text"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                value={url}
                readOnly={busy}
                maxLength={limits.url_max}
                onChange={(e) => setUrl(e.target.value)}
              />
            )}
          </Field>
        )}
        {mode !== 'link' && (
          <div className="flex min-w-0 flex-col gap-1.5">
            <span id="bk-source-file-label" className="form-label">
              {SOURCES_COPY.fileField}
            </span>
            <input
              ref={picker}
              type="file"
              hidden
              accept={FILE_TYPES}
              data-source-file=""
              onChange={(e) => {
                const next = e.target.files?.[0] ?? null;
                e.target.value = '';
                if (!next) return;
                setFile(next);
                setProblems((p) => ({ ...p, file: fileProblem(next, limits.file_max_bytes) ?? undefined }));
              }}
            />
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <Button
                id="bk-source-file"
                type="button"
                variant="secondary"
                aria-disabled={busy || undefined}
                aria-describedby={`bk-source-file-name ${problems.file ? 'bk-source-file-error' : 'bk-source-file-hint'}`}
                onClick={() => (busy ? undefined : picker.current?.click())}
              >
                {file ? SOURCES_COPY.chooseOther : SOURCES_COPY.chooseFile}
              </Button>
              <span id="bk-source-file-name" className={`${LONG_TEXT} text-label text-ink-secondary`}>
                {file ? file.name : SOURCES_COPY.noFile}
              </span>
            </div>
            {problems.file ? (
              <p id="bk-source-file-error" role="alert" className="text-xs leading-5 text-error-text">
                {problems.file}
              </p>
            ) : (
              <p id="bk-source-file-hint" className="text-xs leading-5 text-ink-tertiary">
                {SOURCES_COPY.fileHint} {SOURCES_COPY.fileNotKept}
                <span className="mt-1 block">{SOURCES_COPY.fileColumns}</span>
              </p>
            )}
          </div>
        )}
        {mode !== 'copy' && (
          <>
            <Field label={SOURCES_COPY.nameField} hint={mode === 'link' ? SOURCES_COPY.nameHintLink : SOURCES_COPY.nameHintFile}>
              {({ id, describedBy }) => (
                <TextField id={id} aria-describedby={describedBy} value={label} readOnly={busy} maxLength={limits.label_max} onChange={(e) => setLabel(e.target.value)} />
              )}
            </Field>
            <div className="flex flex-col gap-1.5">
              <span className="form-label">{SOURCES_COPY.botField}</span>
              <SegmentedControl<SourceBot>
                ariaLabel={SOURCES_COPY.botField}
                value={bot}
                onChange={(next) => (busy ? undefined : setBot(next))}
                options={(['christy', 'lexy', 'both'] as const).map((b) => ({ value: b, label: botWords(b) }))}
              />
            </div>
            <Field id="bk-source-job" label={SOURCES_COPY.jobField} error={problems.job}>
              {({ id, labelId, describedBy }) => (
                <Combobox
                  id={id}
                  labelId={labelId}
                  aria-describedby={describedBy}
                  value={job}
                  busy={busy}
                  onChange={(next) => {
                    setJob(next);
                    setProblems((p) => ({ ...p, job: undefined }));
                  }}
                  options={[{ value: ALL, label: SOURCES_COPY.allJobs }, ...jobs.map((j) => ({ value: j.id, label: j.name }))]}
                  placeholder={SOURCES_COPY.jobPlaceholder}
                  searchLabel="Search jobs"
                  listLabel="Jobs"
                  noun={['job', 'jobs']}
                  size="md"
                />
              )}
            </Field>
            {job === ALL && (
              <InlineNotice tone="neutral" role="none">
                {SOURCES_COPY.allJobsNote}
              </InlineNotice>
            )}
          </>
        )}
        {error && (
          <InlineNotice
            tone="danger"
            role="alert"
            action={
              error.openId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const id = error.openId as string;
                    clear();
                    onClose();
                    onOpenSource(id);
                  }}
                >
                  {SOURCES_COPY.openIt}
                </Button>
              ) : undefined
            }
          >
            {error.message}
          </InlineNotice>
        )}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              clear();
              onClose();
            }}
          >
            {SOURCES_COPY.cancel}
          </Button>
          <Button type="submit" variant="primary" aria-disabled={busy || undefined} aria-busy={busy || undefined}>
            {busy ? SOURCES_COPY.sending : mode === 'link' ? SOURCES_COPY.addLinkConfirm : SOURCES_COPY.addFileConfirm}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export interface SourceJobDialogProps {
  row: SourceRow | null;
  jobs: readonly KnowledgeJob[];
  returnFocusRef: RefObject<HTMLElement | null>;
  busy: boolean;
  onClose: () => void;
  onSave: (row: SourceRow, jobId: string) => void;
}

export function SourceJobDialog({ row, jobs, returnFocusRef, busy, onClose, onSave }: SourceJobDialogProps) {
  const [job, setJob] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!row) return;
    setProblem(null);
    setJob(!row.all_jobs && !row.job_removed && row.job_mapping_id ? row.job_mapping_id : '');
    // Only on opening: a fresh row must not reset the choice being made.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row?.id]);
  return (
    <Dialog
      open={row !== null}
      onClose={() => (busy ? undefined : onClose())}
      idPrefix="bk-source-job"
      title={SOURCES_COPY.jobTitle}
      description={SOURCES_COPY.jobBody}
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      <form
        className="min-w-0 space-y-5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || !row) return;
          if (job === '') {
            setProblem(SOURCES_COPY.jobMissingOne);
            document.getElementById('bk-source-new-job')?.focus();
            return;
          }
          onSave(row, job);
        }}
      >
        {row && <p className={`${LONG_TEXT} text-sm font-medium text-ink`}>{row.label}</p>}
        <Field id="bk-source-new-job" label={SOURCES_COPY.jobField} hint={SOURCES_COPY.jobAllNote} error={problem ?? undefined}>
          {({ id, labelId, describedBy }) => (
            <Combobox
              id={id}
              labelId={labelId}
              aria-describedby={describedBy}
              value={job}
              busy={busy}
              onChange={(next) => {
                setJob(next);
                setProblem(null);
              }}
              options={jobs.map((j) => ({ value: j.id, label: j.name }))}
              placeholder={SOURCES_COPY.jobPlaceholderOne}
              searchLabel="Search jobs"
              listLabel="Jobs"
              noun={['job', 'jobs']}
              size="md"
            />
          )}
        </Field>
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            {SOURCES_COPY.cancel}
          </Button>
          <Button type="submit" variant="primary" aria-disabled={busy || undefined} aria-busy={busy || undefined}>
            {SOURCES_COPY.jobConfirm}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
