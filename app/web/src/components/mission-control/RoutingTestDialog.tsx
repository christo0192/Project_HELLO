/**
 * RoutingTestDialog: test a job's cold or warm bot on ONE Ashby candidate while the switches
 * stay off (0208).
 *
 * The admin pastes the candidate's Ashby link. The API arms a test for that person on this job
 * and lane, looks them up in Ashby once and says what it found: already in the lane's stage (the
 * call is queued now), not there yet ("Add them to New Lead, then press Check again"), or no
 * application on this job. The candidate's name is shown back once so the admin can see it is the
 * right person; it lives only in this dialog's state. Calling hours and the no-resume delay are
 * always written out, never behind a hover.
 */
import { useEffect, useId, useState } from 'react';
import type { RefObject } from 'react';
import { Button, Dialog, Field, InlineNotice, SelectField, TextField } from '../design';
import {
  CALLING_HOURS_NOTE,
  LANE_STAGE,
  NO_RESUME_NOTE,
  WARM_TEST_AFTER_NOTE,
  armRoutingTest,
  checkRoutingTest,
  endRoutingTest,
  routingErrorCopy,
  testCheckText,
  type Lane,
  type TestCheck,
} from '../../lib/phone-routing';

export interface RoutingTestDialogProps {
  open: boolean;
  onClose: () => void;
  jobName: string;
  mappingId: string;
  lane: Lane;
  /** Set when the dialog opens on a running test ("Check again"). */
  passId?: string | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onChanged: () => Promise<void> | void;
}

const DURATIONS: Array<{ minutes: number; label: string }> = [
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
  { minutes: 240, label: '4 hours' },
  { minutes: 480, label: '8 hours' },
  { minutes: 720, label: '12 hours' },
];

export function RoutingTestDialog({ open, onClose, jobName, mappingId, lane, passId: initialPass, returnFocusRef, onChanged }: RoutingTestDialogProps) {
  const rawId = useId().replace(/:/g, '-');
  const [link, setLink] = useState('');
  const [minutes, setMinutes] = useState(120);
  const [passId, setPassId] = useState<string | null>(initialPass ?? null);
  const [name, setName] = useState<string | null>(null);
  const [check, setCheck] = useState<TestCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A fresh dialog every time it opens: nothing about the last person is kept.
  useEffect(() => {
    if (!open) return;
    setLink('');
    setMinutes(120);
    setPassId(initialPass ?? null);
    setName(null);
    setCheck(null);
    setError(null);
  }, [open, initialPass]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(routingErrorCopy(e));
    } finally {
      setBusy(false);
      await onChanged();
    }
  }

  const arm = () =>
    run(async () => {
      const r = await armRoutingTest({ mappingId, lane, ashbyLink: link, minutes });
      setPassId(r.passId);
      setName(r.candidateName);
      setCheck(r.check);
      setLink('');
    });

  const again = () =>
    run(async () => {
      if (!passId) return;
      const r = await checkRoutingTest(passId);
      setName(r.candidateName);
      setCheck(r.check);
    });

  const end = () =>
    run(async () => {
      if (!passId) return;
      await endRoutingTest(passId);
      setPassId(null);
      setCheck(null);
      setName(null);
      onClose();
    });

  const stage = LANE_STAGE[lane];
  const title = lane === 'cold' ? 'Test the cold bot' : 'Test the warm bot';
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={`${jobName}. Only this one candidate is affected; everyone else follows the switches.`}
      idPrefix={`routing-test-${rawId}`}
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      <div className="flex flex-col gap-4">
        <ul className="list-disc space-y-1 pl-5 text-sm text-ink-secondary">
          <li>{`Use a test candidate who is (or will be) on this job in ${stage}.`}</li>
          <li>{CALLING_HOURS_NOTE}</li>
          <li>{NO_RESUME_NOTE}</li>
          {lane === 'warm' && <li className="font-medium text-ink">{WARM_TEST_AFTER_NOTE}</li>}
        </ul>

        {!passId && (
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (link.trim()) void arm();
            }}
          >
            <Field label="Ashby candidate link" hint="Open the candidate in Ashby and copy that page's link (it has /candidates/ in it), or paste their candidate id. A job or application link will not work.">
              {({ id, describedBy }) => (
                <TextField
                  id={id}
                  aria-describedby={describedBy}
                  value={link}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setLink(e.target.value)}
                  className="w-full"
                />
              )}
            </Field>
            <Field label="Test ends after">
              {({ id }) => (
                <SelectField id={id} value={String(minutes)} onChange={(e) => setMinutes(Number(e.target.value))}>
                  {DURATIONS.map((d) => (
                    <option key={d.minutes} value={d.minutes}>
                      {d.label}
                    </option>
                  ))}
                </SelectField>
              )}
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!link.trim()}>
                Start test
              </Button>
              <Button type="button" variant="secondary" size="lg" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
            </div>
          </form>
        )}

        <div role="status" className="flex flex-col gap-2">
          {passId && name && <p className="text-sm font-medium text-ink">{`Test candidate: ${name}`}</p>}
          {passId && check && <p className="text-sm text-ink">{testCheckText(check, lane)}</p>}
          {passId && !check && <p className="text-sm text-ink">Test running. Press Check again to look the candidate up in Ashby.</p>}
        </div>
        {error && (
          <InlineNotice tone="danger" role="alert">
            {error}
          </InlineNotice>
        )}

        {passId && (
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="lg" loading={busy} onClick={() => void again()}>
              Check again
            </Button>
            <Button variant="secondary" size="lg" disabled={busy} onClick={() => void end()}>
              End test
            </Button>
            <Button variant="ghost" size="lg" disabled={busy} onClick={onClose}>
              Close
            </Button>
          </div>
        )}
      </div>
    </Dialog>
  );
}
