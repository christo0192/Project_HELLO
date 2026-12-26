/**
 * SendR1Controls: the "Send R1" action of the candidate's R1 card.
 *
 * Flow: a trigger opens an inline confirmation (non-modal, like the phone
 * card's) that carries the India-location attestation the API requires
 * (plan D14) and states what sending does; "Create link" posts it and hands
 * the one-time URL to the card through `onIssued`.
 *
 * Disabled state. When availability says R1 cannot take a send, the trigger
 * stays focusable with `aria-disabled` and a visible reason tied to it by
 * `aria-describedby`: a natively disabled button drops out of the tab order,
 * and the reason is the whole point. The reason is a hint, not a guarantee in
 * either direction: when availability was `ready` and the send is still
 * refused for a capacity or switch reason, the card re-reads availability
 * (see `onAvailabilityRefused`) so the button then shows why.
 *
 * Interview (structured Lexy bots, design v3 3.6 and 7.3). Only when GET /api/me says `lexy_bots: true`
 * (`lexyBotsEnabledFor`), opening the confirmation reads the live interview bots and the suggestion for
 * this candidate (`GET /api/r1-bots/suggest`, the bot of their job), and an "Interview" picker (the
 * dashboard's Combobox, never a native select) offers the mock call or one of those bots, the suggestion
 * chosen first. A chosen bot adds only its id to the send.
 * Without the flag, with structured interviews switched off, with the bot routes off on this API, or when
 * no bot can be offered, nothing of it is drawn and the send is exactly today's request.
 *
 * A read that fails or takes longer than 8 seconds never leaves the recruiter guessing: a plain line says
 * the dashboard could not check which interview this job uses, with Try again; the select is drawn with
 * what did load; and when the suggestion is unknown nothing is chosen for them (Create link waits for an
 * explicit choice, never for a read past its time limit). A bot the API refuses at send time is taken off
 * the select and the choices are read again; the select stays drawn with what remains, even the mock call
 * alone, and nothing is chosen until the recruiter chooses. A send that named a bot reads the 201 answer's `bot` (sent only
 * when the round was tied to that bot): without it the mock call was made, and the card says so plainly.
 *
 * Renders inside `.candidate-scope` (`--c-*` tokens only, no motion import).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../../api';
import { CandidateButton } from '../design/candidate';
import { Combobox } from '../design/Combobox';
import type { ComboboxOption } from '../design/Combobox';
import { interviewOptions } from '../lexy-bots/ChangeJobInterviewDialog';
import { apiClient } from '../../lib/api-client';
import { useAuthMe } from '../../lib/auth';
import { lexyBotsEnabledFor, listLexyBots } from '../../lib/lexy-bots';
import type { LexyBotSummary } from '../../lib/lexy-bots';
import {
  R1_AVAILABILITY_COPY,
  R1_LINK_VALID_HOURS,
  availabilityFixableInSettings,
  isAvailabilityRefusal,
  r1ErrorMessage,
  r1BotSentMessage,
  r1MockCallInsteadMessage,
  r1SentBotName,
  r1SendBody,
  r1SendFellBackToMockCall,
  readR1BotSuggestion,
} from '../../lib/r1';
import type { R1AvailabilityState, R1BotSuggestion } from '../../lib/r1-types';

export interface IssuedLinkValue {
  url: string;
  /** Null for a reissue: the API returns only the URL, the card reads the expiry back. */
  expiresAt: string | null;
  /** The round the link belongs to, so a missing expiry can be read from the rounds list. */
  roundId: string;
  kind: 'send' | 'reissue';
}

export interface SendR1ControlsProps {
  candidateId: string;
  candidateName: string | null;
  /** `null` while unknown (the availability read failed): the server decides. */
  availability: R1AvailabilityState | null;
  holdMinutes: number;
  /** Admins are pointed at R1 settings when the fix lives there. */
  isAdmin: boolean;
  onIssued: (link: IssuedLinkValue) => void;
  /** Called when a write is sent and when one fails (it may have landed): what is held may be old. */
  onWriting?: () => void;
  /** The send changed server state (a round now exists, its minutes are held): read again. */
  onSent: () => void;
  /** The server refused for a reason availability should have shown. */
  onAvailabilityRefused: () => void;
  /** Politely announced and shown beside the controls. */
  onMessage: (message: string | null) => void;
}

/**
 * The interviews the select offers, read when the confirmation opens. `off`: nothing to offer (the bot
 * routes are off on this API, or structured interviews are switched off): today's control. `suggestion`
 * null: the suggestion could not be read, so which interview the job uses is unknown.
 */
type InterviewChoices =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'off' }
  | { status: 'ready'; bots: LexyBotSummary[]; listFailed: boolean; suggestion: R1BotSuggestion | null };

/** How long one read may take before it counts as failed. */
const READ_TIMEOUT_MS = 8_000;
/** The select's value while nothing is chosen (the suggestion is unknown, or the chosen bot was refused). */
const NO_CHOICE = 'none';
/** The send refusals that mean the chosen bot cannot be used. */
const BOT_REFUSALS: ReadonlySet<string> = new Set(['bot_not_found', 'bot_archived', 'bot_not_live']);

/** The id of the bot the API suggested, or null. */
function suggestedIdOf(choices: InterviewChoices): string | null {
  return choices.status === 'ready' ? choices.suggestion?.bot?.id ?? null : null;
}

type Read<T> = { status: 'ok'; value: T } | { status: 'off' } | { status: 'failed' };

/**
 * One read, bounded: it is aborted and counts as failed after `READ_TIMEOUT_MS`, or when `outer` aborts.
 * A 404 `not_enabled` (the builder switch is off on this API) is not a failure: there is nothing to offer.
 */
async function boundedRead<T>(read: (signal: AbortSignal) => Promise<T>, outer: AbortSignal): Promise<Read<T>> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  outer.addEventListener('abort', stop);
  let timer = 0;
  const timedOut = new Promise<Read<T>>((resolve) => {
    timer = window.setTimeout(() => {
      stop();
      resolve({ status: 'failed' });
    }, READ_TIMEOUT_MS);
  });
  const answered = read(controller.signal).then(
    (value): Read<T> => ({ status: 'ok', value }),
    (error: unknown): Read<T> =>
      error instanceof ApiError && error.status === 404 && (error.code ?? error.message) === 'not_enabled'
        ? { status: 'off' }
        : { status: 'failed' },
  );
  try {
    return await Promise.race([answered, timedOut]);
  } finally {
    window.clearTimeout(timer);
    outer.removeEventListener('abort', stop);
  }
}

export function SendR1Controls({
  candidateId,
  candidateName,
  availability,
  holdMinutes,
  isAdmin,
  onIssued,
  onWriting,
  onSent,
  onAvailabilityRefused,
  onMessage,
}: SendR1ControlsProps) {
  const uid = useId().replace(/:/g, '');
  const confirmHeadingId = `r1-send-${uid}-confirm`;
  const reasonId = `r1-send-${uid}-reason`;
  const attestId = `r1-send-${uid}-attest`;
  const interviewId = `r1-send-${uid}-interview`;
  const interviewHintId = `r1-send-${uid}-interview-hint`;
  const interviewLabelId = `r1-send-${uid}-interview-label`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const attestRef = useRef<HTMLInputElement | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [attested, setAttested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Structured Lexy bots: the flag, what the select offers, and what is chosen ('' is the mock call).
  const lexyBots = lexyBotsEnabledFor(useAuthMe());
  const [choices, setChoices] = useState<InterviewChoices>({ status: 'idle' });
  const [interview, setInterview] = useState('');
  // Bots the API refused at send time, taken off the select until the confirmation closes.
  const [refused, setRefused] = useState<readonly string[]>([]);
  // Read by the choices' effect: after a refusal nothing is chosen for the recruiter, the mock call included.
  const refusedRef = useRef<readonly string[]>([]);
  refusedRef.current = refused;
  // Asks for the choices again (Try again, or after a refusal).
  const [readKey, setReadKey] = useState(0);

  const blocked = availability !== null && availability !== 'ready';
  const reason = blocked ? R1_AVAILABILITY_COPY[availability] : null;
  const name = candidateName?.trim() || 'this candidate';

  const closeConfirm = useCallback(() => {
    setConfirming(false);
    setAttested(false);
    setError(null);
    setChoices({ status: 'idle' });
    setInterview('');
    setRefused([]);
    triggerRef.current?.focus();
  }, []);

  // Availability can flip while the confirmation is open (a pause, a refused
  // send). A confirmation for a send that cannot happen is closed.
  useEffect(() => {
    if (blocked && confirming) {
      setConfirming(false);
      setAttested(false);
    }
  }, [blocked, confirming]);

  useEffect(() => {
    if (confirming) attestRef.current?.focus();
  }, [confirming]);

  // Opening the confirmation reads the interviews it may offer, with the flag only. Each read is bounded
  // (`boundedRead`); what did load is offered, and a failure is said, never hidden.
  useEffect(() => {
    if (!lexyBots || !confirming) return undefined;
    const controller = new AbortController();
    setChoices({ status: 'loading' });
    setInterview(NO_CHOICE);
    const bots = boundedRead((signal) => listLexyBots(false, signal), controller.signal);
    const suggestion = boundedRead(
      (signal) =>
        apiClient
          .request<unknown>(`/api/r1-bots/suggest?candidate_id=${encodeURIComponent(candidateId)}`, { signal })
          .then(readR1BotSuggestion),
      controller.signal,
    );
    void Promise.all([bots, suggestion]).then(([list, suggested]) => {
      if (controller.signal.aborted) return;
      if (list.status === 'off' || suggested.status === 'off' || (suggested.status === 'ok' && suggested.value.reason === 'structured_off')) {
        setChoices({ status: 'off' });
        setInterview('');
        return;
      }
      const known = suggested.status === 'ok' ? suggested.value : null;
      setChoices({
        status: 'ready',
        bots: list.status === 'ok' ? list.value.bots.filter((bot) => bot.status === 'live') : [],
        listFailed: list.status === 'failed',
        suggestion: known,
      });
      // The suggestion is chosen first; with no suggestion the mock call; with an unknown one, or after a
      // refusal, nothing: the recruiter chooses again, and never falls to the mock call in silence.
      setInterview(known === null || refusedRef.current.length > 0 ? NO_CHOICE : known.bot?.id ?? '');
    });
    return () => controller.abort();
  }, [lexyBots, confirming, candidateId, readKey]);

  /**
   * The select's options: the mock call, then each live bot, the suggested one included even when the
   * list could not show it, and no bot the API refused. None when there is nothing to offer and every read
   * worked (today's control); with a failed read the select is drawn with what loaded.
   */
  const options = useMemo(() => {
    if (choices.status !== 'ready') return null;
    const suggested = choices.suggestion?.bot ?? null;
    const listed = interviewOptions(choices.bots).filter((option) => !refused.includes(option.value));
    if (suggested && !refused.includes(suggested.id) && !listed.some((option) => option.value === suggested.id)) {
      listed.push({ value: suggested.id, label: suggested.name, description: 'Structured interview' });
    }
    const readFailed = choices.listFailed || choices.suggestion === null;
    // After a refusal the select stays, with what remains (the mock call at least), so the choice is seen.
    return listed.length > 1 || readFailed || refused.length > 0 ? listed : null;
  }, [choices, refused]);
  const chosen = options?.find((option) => option.value === interview) ?? null;
  /** The picker's rows: the suggested bot says so in its name. */
  const pickerOptions: ComboboxOption[] = (options ?? []).map((option) =>
    option.value !== '' && option.value === suggestedIdOf(choices) ? { ...option, label: `${option.label} (suggested)` } : option,
  );
  const botChosen = options !== null && chosen !== null && chosen.value !== '';
  const needsChoice = options !== null && chosen === null;
  const interviewLoading = lexyBots && choices.status === 'loading';
  const suggestedId = suggestedIdOf(choices);
  const suggestionUnknown = choices.status === 'ready' && choices.suggestion === null;
  const listFailed = choices.status === 'ready' && choices.listFailed;

  // Escape closes the (non-modal) confirmation and returns focus to its trigger.
  useEffect(() => {
    if (!confirming) return;
    const well = confirmRef.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy) return;
      event.preventDefault();
      closeConfirm();
    };
    well?.addEventListener('keydown', onKeyDown);
    return () => well?.removeEventListener('keydown', onKeyDown);
  }, [confirming, busy, closeConfirm]);

  async function send() {
    if (!attested || busy || needsChoice || interviewLoading) return;
    setBusy(true);
    setError(null);
    onMessage(null);
    onWriting?.();
    try {
      // The mock call sends exactly today's body; a chosen interview bot adds only its id.
      const sentBot = botChosen && chosen ? { id: interview, name: chosen.label } : null;
      const created = await api.sendR1Round(candidateId, r1SendBody(sentBot ? sentBot.id : ''));
      setConfirming(false);
      setAttested(false);
      onIssued({
        url: created.join_url,
        expiresAt: created.expires_at,
        roundId: created.id,
        kind: 'send',
      });
      // A send that named a bot: the answer says whether the round was made with it. If not (structured
      // interviews switched off since, say), the mock call was made, and that is said plainly. A mock-call
      // send keeps today's words and never reads the answer's `bot`.
      onMessage(
        !sentBot
          ? 'R1 link created. Copy it now: it is shown once.'
          : r1SendFellBackToMockCall(sentBot.id, created)
            ? r1MockCallInsteadMessage(sentBot.name)
            : r1BotSentMessage(r1SentBotName(created, sentBot.name)),
      );
      onSent();
    } catch (e) {
      onWriting?.();
      const code = e instanceof ApiError ? e.message : '';
      setError(r1ErrorMessage(code, 'send'));
      if (isAvailabilityRefusal(code)) onAvailabilityRefused();
      // The chosen bot cannot be used: it leaves the select, and the choices are read again.
      if (BOT_REFUSALS.has(code) && botChosen) {
        setRefused((current) => [...current, interview]);
        setReadKey((key) => key + 1);
      }
      // A 409 from a race (another tab, another recruiter) leaves a round
      // behind that this page has not seen yet.
      if (code === 'round_active') onSent();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      {reason && (
        <div
          id={reasonId}
          className="rounded-xl border border-[var(--c-caution)] bg-[var(--c-caution-light)] p-3"
        >
          <p className="text-sm font-medium text-ink">{reason.title}</p>
          <p className="mt-0.5 text-sm text-ink-secondary">{reason.detail}</p>
          {isAdmin && availability && availabilityFixableInSettings(availability) && (
            <Link
              to="/admin/r1"
              className="mt-1 inline-flex min-h-11 items-center text-sm font-medium text-ink underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
            >
              Open R1 settings
            </Link>
          )}
        </div>
      )}

      <div className={blocked ? 'mt-3' : undefined}>
        <CandidateButton
          ref={triggerRef}
          variant="primary"
          aria-disabled={blocked || undefined}
          aria-describedby={blocked ? reasonId : undefined}
          aria-expanded={confirming}
          aria-controls={confirming ? `${confirmHeadingId}-well` : undefined}
          className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          onClick={() => {
            if (blocked) return;
            onMessage(null);
            setConfirming(true);
          }}
        >
          Send R1
        </CandidateButton>
      </div>

      {confirming && !blocked && (
        <div
          id={`${confirmHeadingId}-well`}
          ref={confirmRef}
          role="group"
          aria-labelledby={confirmHeadingId}
          className="glass-sunken mt-4 p-4"
        >
          <h3 id={confirmHeadingId} className="text-label font-medium text-ink">
            Send R1 to {name}
          </h3>
          {needsChoice ? (
            <p className="mt-1 text-sm text-ink-secondary">
              Choose the interview below: this creates a one-time link to it. The link is shown once, is
              valid for {R1_LINK_VALID_HOURS} hours and allows one retake. Sending reserves {holdMinutes}{' '}
              minutes of this month’s R1 allowance.
            </p>
          ) : botChosen && chosen ? (
            <p className="mt-1 text-sm text-ink-secondary">
              This creates a one-time link to the “{chosen.label}” interview with Lexy. The link is
              shown once, is valid for {R1_LINK_VALID_HOURS} hours and allows one retake.
              Sending reserves {holdMinutes} minutes of this month’s R1 allowance.
            </p>
          ) : (
            <p className="mt-1 text-sm text-ink-secondary">
              This creates a one-time link to the Sales Program Advisor role-play. The link is
              shown once, is valid for {R1_LINK_VALID_HOURS} hours and allows one retake.
              Sending reserves {holdMinutes} minutes of this month’s R1 allowance.
            </p>
          )}
          {interviewLoading && (
            <p role="status" className="mt-3 text-sm text-ink-secondary">
              Loading the interviews you can send…
            </p>
          )}
          {(suggestionUnknown || listFailed) && (
            <div role="status" className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
              <p className="text-sm text-ink">
                {suggestionUnknown
                  ? 'The dashboard could not check which interview this candidate’s job uses. Choose one, or try again.'
                  : 'The dashboard could not load every interview, so some may be missing. Try again to see them all.'}
              </p>
              <CandidateButton variant="secondary" onClick={() => setReadKey((key) => key + 1)} disabled={busy}>
                Try again
              </CandidateButton>
            </div>
          )}
          {options && (
            <div className="mt-3">
              {/* The dashboard's own picker (never a native select on a recruiter screen). Its trigger is
                  named "Interview" plus the current choice; with nothing chosen it says so. */}
              <label id={interviewLabelId} htmlFor={interviewId} className="mb-1 block text-sm font-medium text-[var(--c-ink-secondary)]">
                Interview
              </label>
              <Combobox
                id={interviewId}
                labelId={interviewLabelId}
                value={chosen ? interview : NO_CHOICE}
                onChange={(value) => {
                  setInterview(value);
                  setError(null);
                }}
                options={pickerOptions}
                placeholder="Choose an interview"
                searchLabel="Search interviews"
                listLabel="Interviews"
                noun={['interview', 'interviews']}
                searchable={false}
                disabled={busy}
                aria-describedby={interviewHintId}
                size="lg"
              />
              <p id={interviewHintId} className="mt-1 text-sm text-ink-secondary">
                {needsChoice
                  ? 'Nothing is chosen yet.'
                  : botChosen && chosen
                    ? interviewHint(chosen.description, chosen.value === suggestedId)
                    : 'The built-in sales mock call.'}
              </p>
            </div>
          )}
          <label
            htmlFor={attestId}
            className="mt-3 flex min-h-11 cursor-pointer items-start gap-3 text-sm text-ink"
          >
            <input
              id={attestId}
              ref={attestRef}
              type="checkbox"
              checked={attested}
              onChange={(event) => setAttested(event.target.checked)}
              disabled={busy}
              className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-2"
            />
            <span>I confirm this candidate is located in India.</span>
          </label>
          {error && (
            <p role="alert" className="mt-2 text-sm text-ink">
              {error}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <CandidateButton
              variant="primary"
              onClick={() => void send()}
              loading={busy}
              disabled={!attested || interviewLoading || needsChoice}
            >
              Create link
            </CandidateButton>
            <CandidateButton variant="secondary" onClick={closeConfirm} disabled={busy}>
              Cancel
            </CandidateButton>
          </div>
        </div>
      )}
    </div>
  );
}

/** The line under the select for a chosen interview bot: its length, and whether it was suggested. */
function interviewHint(description: string | undefined, suggested: boolean): string {
  const what = `${description ?? 'Structured interview'}. Lexy asks its questions and rates each topic.`;
  return suggested ? `${what} Suggested: it is set for this candidate’s job.` : what;
}
