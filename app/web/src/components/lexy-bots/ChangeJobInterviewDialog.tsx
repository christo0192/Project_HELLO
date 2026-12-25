/**
 * "Change" the interview of one job, from Ashby Live Jobs (design 7.3): the mock call role-play or a live
 * interview bot. Switching from one bot to another asks first; going back to the mock call asks what
 * interviews already booked on the bot get, as the bot's Jobs tab does.
 */
import { useEffect, useMemo, useState } from 'react';
import type { RefObject } from 'react';
import { Button, Combobox, Dialog, InlineNotice } from '../design';
import type { ComboboxOption } from '../design';
import { attachLexyBotJob, attachWarningLines, bookedWords, countLexyJobBooked, detachLexyBotJob, lexyBotErrorCopy } from '../../lib/lexy-bots';
import type { JobBookedCounts } from '../../lib/lexy-bots';
import type { LexyBotSummary } from '../../lib/lexy-bots';
import { estimateMinutes } from '../../lib/lexy-bots-estimate';
import { AttachResultDone, AttachResultStatus } from './AttachJobDialog';
import type { AttachOutcome } from './AttachJobDialog';
import { TOUCH } from './TopicCard';

export const MOCK_CALL_LABEL = 'Mock call role-play';

/** The interview options of a job picker: the mock call first (value ''), then every live bot. */
export function interviewOptions(bots: readonly LexyBotSummary[]): ComboboxOption[] {
  return [
    { value: '', label: MOCK_CALL_LABEL, description: 'The built-in sales mock call.' },
    ...bots.filter((bot) => bot.status === 'live').map((bot) => ({ value: bot.id, label: bot.name || 'Untitled bot', description: bot.estimate_seconds === null ? 'Structured interview' : `Structured interview, about ${estimateMinutes(bot.estimate_seconds)} min` })),
  ];
}

export interface ChangeJobInterviewDialogProps {
  open: boolean;
  externalJobId: string;
  jobName: string;
  current: { id: string; name: string } | null;
  bots: readonly LexyBotSummary[];
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onDone: (message: string) => void;
}

export function ChangeJobInterviewDialog({ open, externalJobId, jobName, current, bots, returnFocusRef, onClose, onDone }: ChangeJobInterviewDialogProps) {
  const [choice, setChoice] = useState(current?.id ?? '');
  const [confirming, setConfirming] = useState(false);
  const [keep, setKeep] = useState(true);
  const [booked, setBooked] = useState<JobBookedCounts | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A switch to a bot that went through with warnings: shown here until Done. */
  const [result, setResult] = useState<AttachOutcome | null>(null);
  const options = useMemo(() => interviewOptions(bots), [bots]);
  const chosenBot = bots.find((bot) => bot.id === choice) ?? null;
  const toMockCall = choice === '' && current !== null;
  const replacing = chosenBot !== null && current !== null && current.id !== chosenBot.id;
  const unchanged = (current?.id ?? '') === choice;
  const currentId = current?.id ?? '';

  useEffect(() => {
    if (!open) return;
    setChoice(currentId);
    setConfirming(false);
    setKeep(true);
    setBooked(null);
    setError(null);
    setResult(null);
  }, [open, currentId]);

  useEffect(() => {
    if (!open || !toMockCall) return undefined;
    const controller = new AbortController();
    countLexyJobBooked(externalJobId, controller.signal).then(setBooked).catch(() => undefined);
    return () => controller.abort();
  }, [open, toMockCall, externalJobId]);

  async function save() {
    if (busy || unchanged) return;
    if (replacing && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (toMockCall && current) {
        const detached = await detachLexyBotJob(current.id, externalJobId, keep);
        onDone(
          keep
            ? `${jobName} now uses the mock call role-play. ${detached.kept} booked ${detached.kept === 1 ? 'interview stays' : 'interviews stay'} on ${current.name}.`
            : `${jobName} now uses the mock call role-play, for booked interviews too.`,
        );
      } else if (chosenBot) {
        const answer = await attachLexyBotJob(chosenBot.id, externalJobId, replacing);
        const message = answer.unchanged
          ? `${jobName} already uses ${chosenBot.name}.`
          : `${jobName} now uses ${chosenBot.name}.${answer.tied > 0 ? ` ${answer.tied} booked ${answer.tied === 1 ? 'interview' : 'interviews'} will use it too.` : ''}`;
        const lines = attachWarningLines(answer.warnings, chosenBot.estimate_seconds);
        if (lines.length === 0) onDone(message);
        else setResult({ message, lines });
      }
    } catch (e) {
      setError(lexyBotErrorCopy(e, 'The interview was not changed.'));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      // Closed on the result: the job was switched, so the page is told as by Done.
      onClose={() => (result ? onDone(result.message) : onClose())}
      idPrefix="lexy-job-interview"
      title={`Interview for ${jobName}`}
      description={result ? undefined : 'Interviews for this job that have not started yet use the interview chosen here.'}
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      <AttachResultStatus result={result} />
      {result ? (
        <AttachResultDone onDone={() => onDone(result.message)} />
      ) : (
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="flex flex-col gap-1.5">
          <label id="lexy-job-interview-label" htmlFor="lexy-job-interview-picker" className="form-label">
            Interview
          </label>
          <Combobox
            id="lexy-job-interview-picker"
            labelId="lexy-job-interview-label"
            value={choice}
            onChange={(value) => { setChoice(value); setConfirming(false); setError(null); }}
            options={options}
            placeholder={MOCK_CALL_LABEL}
            searchLabel="Search interviews"
            listLabel="Interviews"
            noun={['interview', 'interviews']}
            disabled={busy}
            size="lg"
          />
        </div>
        {toMockCall && current && (
          <fieldset className="flex flex-col gap-2">
            <legend className="form-label mb-1">{`What do interviews already booked on '${current.name}' get?`}</legend>
            <p className="text-label text-ink-secondary" aria-live="polite">
              {bookedWords(booked, false)}
            </p>
            <label className="flex items-start gap-2 text-label text-ink max-sm:min-h-11">
              <input type="radio" name="lexy-job-keep" className="mt-1" checked={keep} onChange={() => setKeep(true)} />
              <span>{`Keep interviews already booked on '${current.name}' (recommended)`}</span>
            </label>
            <label className="flex items-start gap-2 text-label text-ink max-sm:min-h-11">
              <input type="radio" name="lexy-job-keep" className="mt-1" checked={!keep} onChange={() => setKeep(false)} />
              <span>Give them the mock call role-play</span>
            </label>
          </fieldset>
        )}
        {confirming && replacing && current && chosenBot && (
          <InlineNotice tone="warning" role="alert">
            {`This job uses '${current.name}'. Switch it to '${chosenBot.name}'? Interviews for this job that have not started yet will use '${chosenBot.name}'.`}
          </InlineNotice>
        )}
        {error && <InlineNotice tone="danger" role="alert">{error}</InlineNotice>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" className={TOUCH} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" className={TOUCH} loading={busy} disabled={unchanged}>
            {confirming && replacing ? 'Switch it' : 'Save'}
          </Button>
        </div>
      </form>
      )}
    </Dialog>
  );
}
