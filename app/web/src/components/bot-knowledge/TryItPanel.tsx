/**
 * Bot knowledge (M057), Try it: a test chat that runs the bots' real prompt and filters with the chosen
 * bot, job, situation and drafts-or-live knowledge. Under each reply: the knowledge it had, a pay or
 * website line the system added, any sentence the filters removed (with the reason in plain words), and
 * the time taken. Nothing is sent on WhatsApp and nothing is stored: "Start again" makes no request.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../../api';
import type { KnowledgeJob, KnowledgeTryRequest, KnowledgeTryResponse } from '../../lib/bot-knowledge-types';
import { Button, ButtonSpinner, Combobox, Field, InlineNotice, SegmentedControl, StatusBadge, Switch, TextArea, cx } from '../design';
import { CHRISTY_SITUATIONS, COPY, HEADING_LABELS, LEXY_SITUATIONS, TRY_CHIPS, droppedReasonLine } from './botKnowledgeCopy';
import { errorStatus } from './botKnowledgeErrors';

type Line = { kind: 'candidate'; text: string } | { kind: 'reply'; response: KnowledgeTryResponse };

const MAX_LINES = 10;
const MAX_TEXT = 1000;

export interface TryItPanelProps {
  jobs: readonly KnowledgeJob[];
}

/** The chat as the API takes it: at most 10 lines, the last from the candidate, each 1..1,000 characters. */
export function chatForRequest(lines: readonly Line[]): KnowledgeTryRequest['chat'] {
  const flat: KnowledgeTryRequest['chat'] = [];
  for (const line of lines) {
    if (line.kind === 'candidate') flat.push({ from: 'candidate', text: line.text.slice(0, MAX_TEXT) });
    else for (const m of line.response.messages) if (m.text.trim()) flat.push({ from: 'bot', text: m.text.slice(0, MAX_TEXT) });
  }
  return flat.slice(-MAX_LINES);
}

export function TryItPanel({ jobs }: TryItPanelProps) {
  const [bot, setBot] = useState<'christy' | 'lexy'>('christy');
  const [job, setJob] = useState<string | null>(jobs[0]?.id ?? null);
  const [christySituation, setChristySituation] = useState<NonNullable<KnowledgeTryRequest['christy_situation']>>('warm_before_call');
  const [tap, setTap] = useState(false);
  const [lexyStatus, setLexyStatus] = useState<NonNullable<KnowledgeTryRequest['lexy_status']>>('not_booked');
  const [use, setUse] = useState<'draft' | 'live'>('draft');
  const [lines, setLines] = useState<Line[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ctrlRef = useRef<AbortController | null>(null);

  useEffect(() => () => ctrlRef.current?.abort(), []);

  async function send(raw: string) {
    const said = raw.trim().slice(0, MAX_TEXT);
    if (!said || busy) return;
    const next: Line[] = [...lines, { kind: 'candidate', text: said }];
    setLines(next);
    setText('');
    setError(null);
    setBusy(true);
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const body: KnowledgeTryRequest = {
      bot,
      job_mapping_id: job,
      use,
      ...(bot === 'christy' ? { christy_situation: christySituation, tap } : { lexy_status: lexyStatus }),
      chat: chatForRequest(next),
    };
    try {
      const response = await api.tryBotKnowledge(body, ctrl.signal);
      if (ctrl.signal.aborted) return;
      setLines((l) => [...l, { kind: 'reply', response }]);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      // The candidate's line goes back into the box, so a retry is one press.
      setLines((l) => l.slice(0, -1));
      setText(said);
      setError(errorStatus(e) === 429 ? COPY.tryTooMany : COPY.tryFailed);
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }

  function startAgain() {
    ctrlRef.current?.abort();
    setLines([]);
    setText('');
    setError(null);
    setBusy(false);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(text);
    }
  }

  return (
    <div className="min-w-0 space-y-5">
      <InlineNotice tone="neutral" role="none">
        {COPY.tryBanner}
      </InlineNotice>

      <fieldset className="grid min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <legend className="sr-only">Test scenario</legend>
        <div className="flex flex-col gap-1.5">
          <span className="form-label" aria-hidden="true">
            Bot
          </span>
          <SegmentedControl<'christy' | 'lexy'>
            ariaLabel="Bot"
            value={bot}
            onChange={setBot}
            options={[
              { value: 'christy', label: 'Christy' },
              { value: 'lexy', label: 'Lexy' },
            ]}
          />
        </div>
        <Field label="Job">
          {({ id, labelId }) => (
            <Combobox
              id={id}
              labelId={labelId}
              value={job ?? ''}
              onChange={(next) => setJob(next === '' ? null : next)}
              options={[{ value: '', label: 'No job (all-jobs knowledge only)' }, ...jobs.map((j) => ({ value: j.id, label: j.name }))]}
              placeholder="Choose a job"
              searchLabel="Search jobs"
              listLabel="Jobs"
              noun={['job', 'jobs']}
              size="md"
              floating
            />
          )}
        </Field>
        <Field label="Situation">
          {({ id, labelId }) =>
            bot === 'christy' ? (
              <Combobox
                id={id}
                labelId={labelId}
                value={christySituation}
                onChange={(next) => setChristySituation(next as typeof christySituation)}
                options={CHRISTY_SITUATIONS.map((s) => ({ value: s.value, label: s.label }))}
                placeholder="Choose a situation"
                searchLabel="Search situations"
                listLabel="Situations"
                noun={['situation', 'situations']}
                size="md"
                searchable={false}
                floating
              />
            ) : (
              <Combobox
                id={id}
                labelId={labelId}
                value={lexyStatus}
                onChange={(next) => setLexyStatus(next as typeof lexyStatus)}
                options={LEXY_SITUATIONS.map((s) => ({ value: s.value, label: s.label }))}
                placeholder="Choose a situation"
                searchLabel="Search situations"
                listLabel="Situations"
                noun={['situation', 'situations']}
                size="md"
                searchable={false}
                floating
              />
            )
          }
        </Field>
        <div className="flex flex-col gap-1.5">
          <span className="form-label" aria-hidden="true">
            Use
          </span>
          <SegmentedControl<'draft' | 'live'>
            ariaLabel="Use"
            value={use}
            onChange={setUse}
            options={[
              { value: 'draft', label: 'My drafts and live' },
              { value: 'live', label: 'Live only' },
            ]}
          />
        </div>
        {bot === 'christy' && (
          <Switch
            className="sm:col-span-2 lg:col-span-4"
            checked={tap}
            onCheckedChange={setTap}
            label="Call me now on"
            description="Try it as if the Call me now button were switched on."
          />
        )}
      </fieldset>

      <section aria-label="Test chat" className="glass-sunken min-w-0 space-y-4 rounded-control p-4">
        <p className="text-center text-meta text-ink-tertiary">{COPY.tryFirst}</p>
        {lines.length === 0 && !busy && <p className="text-center text-label text-ink-secondary">{COPY.tryEmpty}</p>}
        <ol className="space-y-4" aria-live="polite">
          {lines.map((line, i) =>
            line.kind === 'candidate' ? (
              <li key={i} className="flex justify-end">
                <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-control bg-surface px-3 py-2 text-body text-ink shadow-none ring-1 ring-[var(--control)] [overflow-wrap:anywhere]">
                  <span className="sr-only">Candidate: </span>
                  {line.text}
                </p>
              </li>
            ) : (
              <li key={i} className="space-y-2">
                <TryReply response={line.response} />
              </li>
            ),
          )}
        </ol>
        {busy && (
          <p role="status" aria-live="polite" className="flex items-center gap-2 text-label text-ink-secondary">
            <ButtonSpinner className="h-4 w-4" />
            {COPY.tryThinking}
          </p>
        )}
      </section>

      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}

      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap gap-2" aria-label="Quick questions" role="group">
          {TRY_CHIPS.map((chip) => (
            <Button key={chip} size="sm" variant="secondary" disabled={busy} onClick={() => void send(chip)}>
              {chip}
            </Button>
          ))}
        </div>
        <Field label={COPY.tryPlaceholder} hint="Enter sends. Shift and Enter start a new line.">
          {({ id, describedBy }) => (
            <TextArea
              id={id}
              aria-describedby={describedBy}
              rows={2}
              value={text}
              maxLength={MAX_TEXT}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
            />
          )}
        </Field>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={startAgain} disabled={lines.length === 0 && text === '' && !busy}>
            {COPY.tryStartAgain}
          </Button>
          <Button variant="primary" onClick={() => void send(text)} disabled={busy || text.trim() === ''}>
            {COPY.trySend}
          </Button>
        </div>
      </div>
    </div>
  );
}

function TryReply({ response }: { response: KnowledgeTryResponse }) {
  const dropped = Array.isArray(response.dropped) ? response.dropped : [];
  const given = Array.isArray(response.items_given) ? response.items_given : [];
  const messages = Array.isArray(response.messages) ? response.messages : [];
  const seconds = (Math.max(0, response.ms ?? 0) / 1000).toFixed(1);
  return (
    <div className="min-w-0 space-y-2">
      {messages.map((m, i) =>
        m.by === 'code' ? (
          <p key={i} className="max-w-[85%] whitespace-pre-wrap break-words text-label italic text-ink-tertiary [overflow-wrap:anywhere]">
            {COPY.tryAddedBySystem} {m.text}
          </p>
        ) : (
          <p
            key={i}
            className="max-w-[85%] whitespace-pre-wrap break-words rounded-control bg-surface-secondary px-3 py-2 text-body text-ink [overflow-wrap:anywhere]"
          >
            <span className="sr-only">Bot: </span>
            {m.text}
          </p>
        ),
      )}
      <div className="flex flex-wrap items-center gap-1.5 text-meta text-ink-secondary">
        <span>Used:</span>
        {given.length === 0 ? (
          <span>{COPY.tryNoKnowledge}</span>
        ) : (
          given.map((g) => (
            <StatusBadge key={g.id} tone="ink-2" dot={false} wrap className="max-w-full break-words [overflow-wrap:anywhere]">
              {g.label || HEADING_LABELS[g.heading] || 'Knowledge'}
            </StatusBadge>
          ))
        )}
      </div>
      <ul className="space-y-1 text-meta text-ink-secondary">
        {response.pay_item_id && <li>{COPY.tryPayLine}</li>}
        {response.website_sent && <li>{COPY.tryWebsite}</li>}
        {response.would_list_question && <li>{COPY.tryWouldList}</li>}
        <li className="tabular-nums">{seconds} s</li>
      </ul>
      {dropped.length > 0 && (
        <details className="text-meta text-ink-secondary">
          <summary className={cx('cursor-pointer rounded-control focus:outline-none focus-visible:ring-2 focus-visible:ring-ink')}>
            {dropped.length} {dropped.length === 1 ? 'sentence' : 'sentences'} removed
          </summary>
          <ul className="mt-2 space-y-2">
            {dropped.map((d, i) => (
              <li key={i} className="min-w-0 rounded-control bg-surface-secondary p-2">
                <p className="whitespace-pre-wrap break-words text-ink line-through [overflow-wrap:anywhere]">{d.text}</p>
                <p className="mt-1">Why: {droppedReasonLine(d.reason)}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
