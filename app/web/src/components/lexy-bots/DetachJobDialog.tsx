/**
 * "Remove" a job from a bot (design 1.1 item 8): asks what interviews already booked for that job get,
 * and says how many are booked and not started. Keeping them on the bot is the default.
 */
import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import { Button, Dialog, InlineNotice } from '../design';
import { bookedWords, countLexyJobBooked, detachLexyBotJob, lexyBotErrorCopy } from '../../lib/lexy-bots';
import type { JobBookedCounts } from '../../lib/lexy-bots';
import { TOUCH } from './TopicCard';

export interface DetachJobDialogProps {
  open: boolean;
  botId: string;
  botName: string;
  externalJobId: string;
  jobName: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onDone: (message: string) => void;
}

export function DetachJobDialog({ open, botId, botName, externalJobId, jobName, returnFocusRef, onClose, onDone }: DetachJobDialogProps) {
  const [booked, setBooked] = useState<JobBookedCounts | null>(null);
  const [bookedError, setBookedError] = useState(false);
  const [keep, setKeep] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    setBooked(null);
    setBookedError(false);
    setKeep(true);
    setError(null);
    countLexyJobBooked(externalJobId, controller.signal)
      .then(setBooked)
      .catch(() => { if (!controller.signal.aborted) setBookedError(true); });
    return () => controller.abort();
  }, [open, externalJobId]);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await detachLexyBotJob(botId, externalJobId, keep);
      onDone(
        keep
          ? `${jobName} no longer uses ${botName}. ${result.kept} booked ${result.kept === 1 ? 'interview stays' : 'interviews stay'} on ${botName}.`
          : `${jobName} no longer uses ${botName}. ${result.untied} booked ${result.untied === 1 ? 'interview gets' : 'interviews get'} the mock call role-play.`,
      );
    } catch (e) {
      setError(lexyBotErrorCopy(e, 'The job was not removed.'));
    } finally {
      setBusy(false);
    }
  }

  const bookedLine = bookedWords(booked, bookedError);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      idPrefix="lexy-detach-job"
      title={`Remove ${jobName} from ${botName}?`}
      description="New interviews for this job will use the mock call role-play, unless you attach another bot."
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void confirm(); }}>
        <p className="text-label text-ink" aria-live="polite">{bookedLine}</p>
        <fieldset className="flex flex-col gap-2">
          <legend className="form-label mb-1">What do booked interviews get?</legend>
          <label className="flex items-start gap-2 text-label text-ink max-sm:min-h-11">
            <input type="radio" name="lexy-detach-keep" className="mt-1" checked={keep} onChange={() => setKeep(true)} />
            <span>{`Keep interviews already booked on '${botName}' (recommended)`}</span>
          </label>
          <label className="flex items-start gap-2 text-label text-ink max-sm:min-h-11">
            <input type="radio" name="lexy-detach-keep" className="mt-1" checked={!keep} onChange={() => setKeep(false)} />
            <span>Give them the mock call role-play</span>
          </label>
        </fieldset>
        {error && <InlineNotice tone="danger" role="alert">{error}</InlineNotice>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" className={TOUCH} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" className={TOUCH} loading={busy}>
            Remove
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
