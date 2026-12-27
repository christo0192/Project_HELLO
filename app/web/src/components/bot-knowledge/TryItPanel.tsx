/**
 * Bot knowledge (M057), Try it: a test chat that runs the bots' real prompt and filters with the chosen
 * bot, job, situation and drafts-or-live knowledge. Under each reply: the knowledge it had, a pay or
 * website line the system added, any sentence the filters removed (with the reason in plain words), and
 * the time taken. An admin also sees the source and section an answer came from (Sources). Nothing is sent on WhatsApp and nothing is stored: "Start again" makes no request.
 *
 * Each reply shows the WhatsApp messages as the candidate gets them (the API sends real wording: the
 * standard lines, a confirmation with its buttons, the booking link with a sample address and a note),
 * plus one plain line per outcome (the bot asks to confirm with buttons, sends the booking link, could
 * not answer and why). Lines the system added (pay, website) are named under the message. An older API's
 * bracketed stand-ins such as "(the booking link goes here)" are never shown and never sent back to the
 * bot as its own words; every real message is sent back, because the candidate would have read it.
 *
 * Changing the bot, the job or the situation starts the chat again, with a one-line note: the earlier
 * replies were written for another scenario.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../../api';
import type { KnowledgeJob, KnowledgeTryMessage, KnowledgeTryRequest, KnowledgeTryResponse } from '../../lib/bot-knowledge-types';
import { Button, ButtonSpinner, Combobox, Field, InlineNotice, SegmentedControl, StatusBadge, Switch, TextArea, cx } from '../design';
import { CHRISTY_SITUATIONS, COPY, HEADING_LABELS, LEXY_SITUATIONS, TRY_CHIPS, droppedReasonLine } from './botKnowledgeCopy';
import { errorStatus } from './botKnowledgeErrors';

type Line = { kind: 'candidate'; text: string } | { kind: 'reply'; response: KnowledgeTryResponse; asked: string };

const MAX_LINES = 10;
const MAX_TEXT = 1000;

/**
 * A pay question, as the bots read one (the API's PAY_ASK in whatsapp/chat.ts, kept in step): used only
 * to say "pay is switched off" when such a question gets no pay text.
 */
const PAY_QUESTION =
  /\b(?:salary|salaries|pay|package|ctc|lpa|in[- ]?hand|incentives?|stipend|fixed|variable|kitna milega|kitni milegi|kitna aayega)\b|सैलरी|वेतन|पैकेज|तनख्वाह/i;

/** A stand-in an older API wrote in brackets, such as "(buttons to confirm: yes)": never real message text. */
export function isPlaceholder(m: { by: 'bot' | 'code'; text: string }): boolean {
  const t = m.text.trim();
  return m.by === 'code' && t.startsWith('(') && t.endsWith(')');
}

export interface TryItPanelProps {
  jobs: readonly KnowledgeJob[];
  /** Settings: may the bots send pay? When not, a pay question without pay text says why. Unknown: on. */
  payAllowed?: boolean;
  isAdmin?: boolean;
  /** Admins: the Settings tab. */
  onOpenSettings?: () => void;
}

/** The chat as the API takes it: at most 10 lines, the last from the candidate, each 1..1,000 characters. */
export function chatForRequest(lines: readonly Line[]): KnowledgeTryRequest['chat'] {
  const flat: KnowledgeTryRequest['chat'] = [];
  for (const line of lines) {
    if (line.kind === 'candidate') flat.push({ from: 'candidate', text: line.text.slice(0, MAX_TEXT) });
    else {
      for (const m of line.response.messages) {
        if (m.text.trim() && !isPlaceholder(m)) flat.push({ from: 'bot', text: m.text.slice(0, MAX_TEXT) });
      }
    }
  }
  return flat.slice(-MAX_LINES);
}

/** What a screen reader hears when a reply arrives (the chat list itself is not live). */
function replyAnnouncement(response: KnowledgeTryResponse): string {
  const words = (Array.isArray(response.messages) ? response.messages : [])
    .filter((m) => !isPlaceholder(m))
    .map((m) => m.text)
    .join(' ');
  return [words ? `Reply: ${words}` : '', outcomeLine(response)].filter(Boolean).join(' ');
}

/** The one plain line for an outcome other than a plain reply (with the API's reason for a fallback). */
function outcomeLine(response: KnowledgeTryResponse): string {
  const line: string = COPY.tryOutcome[response.outcome] ?? '';
  const why = response.outcome === 'fallback' && typeof response.fallback_reason === 'string' ? response.fallback_reason.trim() : '';
  return why ? `${line} ${COPY.tryWhy} ${why}` : line;
}

export function TryItPanel({ jobs, payAllowed = true, isAdmin = false, onOpenSettings }: TryItPanelProps) {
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
  const [cleared, setCleared] = useState(false);
  const [spoken, setSpoken] = useState('');
  const ctrlRef = useRef<AbortController | null>(null);

  useEffect(() => () => ctrlRef.current?.abort(), []);

  /** A new bot, job or situation: the earlier replies belong to another scenario, so the chat starts again. */
  function changeScenario(apply: () => void) {
    apply();
    if (lines.length > 0 || busy) {
      ctrlRef.current?.abort();
      setLines([]);
      setBusy(false);
      setError(null);
      setCleared(true);
      setSpoken(COPY.tryCleared);
    }
  }

  async function send(raw: string) {
    const said = raw.trim().slice(0, MAX_TEXT);
    if (!said || busy) return;
    const next: Line[] = [...lines, { kind: 'candidate', text: said }];
    setLines(next);
    setText('');
    setError(null);
    setCleared(false);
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
      setLines((l) => [...l, { kind: 'reply', response, asked: said }]);
      setSpoken(replyAnnouncement(response));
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
    setCleared(false);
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
            onChange={(next) => changeScenario(() => setBot(next))}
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
              onChange={(next) => changeScenario(() => setJob(next === '' ? null : next))}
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
                onChange={(next) => changeScenario(() => setChristySituation(next as typeof christySituation))}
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
                onChange={(next) => changeScenario(() => setLexyStatus(next as typeof lexyStatus))}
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
            onCheckedChange={(next) => changeScenario(() => setTap(next))}
            label="Call me now on"
            description="Try it as if the Call me now button were switched on."
          />
        )}
      </fieldset>

      {/* What a screen reader hears: the bot's reply or the note, not the candidate's own words again. */}
      <p className="sr-only" aria-live="polite">
        {spoken}
      </p>

      <section aria-label="Test chat" className="glass-sunken min-w-0 space-y-4 rounded-control p-4">
        <p className="text-center text-meta text-ink-tertiary">{COPY.tryFirst}</p>
        {cleared && lines.length === 0 && <p className="text-center text-label text-ink-secondary">{COPY.tryCleared}</p>}
        {lines.length === 0 && !busy && <p className="text-center text-label text-ink-secondary">{COPY.tryEmpty}</p>}
        <ol className="space-y-4">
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
                <TryReply
                  response={line.response}
                  asked={line.asked}
                  payAllowed={payAllowed}
                  isAdmin={isAdmin}
                  onOpenSettings={onOpenSettings}
                />
              </li>
            ),
          )}
        </ol>
        {busy && (
          <p role="status" className="flex items-center gap-2 text-label text-ink-secondary">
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

function TryMessage({ message }: { message: KnowledgeTryMessage }) {
  const buttons = Array.isArray(message.buttons) ? message.buttons.filter((b) => typeof b === 'string' && b.trim() !== '') : [];
  const added = Array.isArray(message.added) ? message.added : [];
  const fixed = message.by === 'code';
  return (
    <div className="min-w-0 max-w-[85%] space-y-1">
      {fixed && !message.kind ? (
        // An older API's separate line (the pay text, the website line).
        <p className="whitespace-pre-wrap break-words text-label italic text-ink-tertiary [overflow-wrap:anywhere]">
          {COPY.tryAddedBySystem} {message.text}
        </p>
      ) : (
        <p
          className={cx(
            'whitespace-pre-wrap break-words rounded-control bg-surface-secondary px-3 py-2 text-body text-ink [overflow-wrap:anywhere]',
            fixed && 'italic',
          )}
        >
          <span className="sr-only">{fixed ? 'System: ' : 'Bot: '}</span>
          {message.text}
        </p>
      )}
      {buttons.length > 0 && (
        <ul aria-label={COPY.tryButtons} className="flex flex-wrap gap-1.5">
          {buttons.map((b, i) => (
            <li key={i} className="rounded-control border border-[var(--control)] bg-surface px-2.5 py-1 text-label text-ink">
              {b}
            </li>
          ))}
        </ul>
      )}
      {fixed && message.kind && <p className="text-meta text-ink-tertiary">{COPY.tryFixedText}</p>}
      {added.includes('pay') && <p className="text-meta text-ink-tertiary">{COPY.tryAddedPay}</p>}
      {added.includes('website') && <p className="text-meta text-ink-tertiary">{COPY.tryAddedWebsite}</p>}
      {message.sample === true && <p className="text-meta font-medium text-ink-secondary">{COPY.trySample}</p>}
      {typeof message.note === 'string' && message.note.trim() !== '' && (
        <p className="break-words text-meta italic text-ink-secondary [overflow-wrap:anywhere]">{message.note}</p>
      )}
    </div>
  );
}

function TryReply({
  response,
  asked,
  payAllowed,
  isAdmin,
  onOpenSettings,
}: {
  response: KnowledgeTryResponse;
  asked: string;
  payAllowed: boolean;
  isAdmin: boolean;
  onOpenSettings?: () => void;
}) {
  const dropped = Array.isArray(response.dropped) ? response.dropped : [];
  const given = Array.isArray(response.items_given) ? response.items_given : [];
  // Only the API's admin answer has these (S20); the bot's own statement, one line per section it used.
  const from = Array.isArray(response.answer_from) ? response.answer_from.filter((f) => f && typeof f.section === 'string' && f.section.trim() !== '') : [];
  const messages = (Array.isArray(response.messages) ? response.messages : []).filter((m) => !isPlaceholder(m));
  const seconds = (Math.max(0, response.ms ?? 0) / 1000).toFixed(1);
  const note = outcomeLine(response);
  // The API says whether the message was a pay question; an older API without the field falls back to the page check.
  const payAsked = typeof response.pay_asked === "boolean" ? response.pay_asked : PAY_QUESTION.test(asked);
  const payReason = typeof response.pay_reason === 'string' ? response.pay_reason.trim() : '';
  // Pay switched off: the API says so for every reply (it stops before asking whether pay was asked), so the
  // page shows it only under a pay question, with the way to Settings for an admin.
  const payOff = !payAllowed && !response.pay_item_id && payAsked;
  // Pay on, no pay text: the API's own reason, unless the message was not about pay at all.
  const payNotSent = payAllowed && !response.pay_item_id && payReason !== '' && (payAsked || !/not a question about pay/i.test(payReason));
  const websiteReason = typeof response.website_reason === 'string' ? response.website_reason.trim() : '';
  const websiteAsked = /\b(?:website|site|web ?page|official page)\b/i.test(asked);
  return (
    <div className="min-w-0 space-y-2">
      {messages.map((m, i) => (
        <TryMessage key={i} message={m} />
      ))}
      {note && <p className="max-w-[85%] text-label text-ink-secondary">{note}</p>}
      {payOff && (
        <InlineNotice
          tone="warning"
          role="none"
          action={
            isAdmin && onOpenSettings ? (
              <Button size="sm" variant="secondary" onClick={onOpenSettings}>
                {COPY.changeInSettings}
              </Button>
            ) : undefined
          }
        >
          {payReason || COPY.payOff}
          {isAdmin ? '' : ` ${COPY.payOffTeamHint}`}
        </InlineNotice>
      )}
      <div className="flex flex-wrap items-center gap-1.5 text-meta text-ink-secondary">
        <span>Used:</span>
        {given.length === 0 ? (
          <span>{from.length > 0 ? COPY.trySourcesOnly : COPY.tryNoKnowledge}</span>
        ) : (
          given.map((g) => (
            <StatusBadge key={g.id} tone="ink-2" dot={false} wrap className="max-w-full break-words [overflow-wrap:anywhere]">
              {g.label || HEADING_LABELS[g.heading] || 'Knowledge'}
            </StatusBadge>
          ))
        )}
      </div>
      <ul className="space-y-1 text-meta text-ink-secondary">
        {from.map((f, i) => (
          <li key={i} className="break-words [overflow-wrap:anywhere]">
            {COPY.tryAnswerFrom} {[f.source, f.section].filter((x) => typeof x === 'string' && x.trim() !== '').join(', ')}
          </li>
        ))}
        {response.sources_unread === true && <li>{COPY.trySourcesUnread}</li>}
        {response.pay_item_id && <li>{COPY.tryPayLine}</li>}
        {response.website_sent && <li>{COPY.tryWebsite}</li>}
        {payNotSent && (
          <li>
            {COPY.tryPayReason} {payReason}
          </li>
        )}
        {websiteReason !== '' && websiteAsked && !response.website_sent && (
          <li>
            {COPY.tryWebsiteReason} {websiteReason}
          </li>
        )}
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
