/**
 * The confirmation before Lexy's WhatsApp invite goes (M052 design 6.2): one line on what happens,
 * the exact message, and the result per person afterwards. The server decides who is invited and
 * answers per person: queued, already invited, waiting for Christy to finish (M052 fix F6: stored, it goes
 * when her phone screening on that number is done), or refused with a reason (shown in plain words).
 */
import { useId, useState, type RefObject } from 'react';
import { api } from '../../api';
import { lexyInvitePreview, lexyRefusalLabel, type LexyInviteItemResult } from '../../lib/whatsapp';
import { Button, Dialog, InlineNotice } from '../design';
import { whatsappErrorLine } from './whatsappErrors';

export interface InvitePerson {
  application_link_id: string;
  name: string | null;
}

function resultLine(r: LexyInviteItemResult): string {
  if (r.outcome === 'queued') return 'Invite on its way';
  if (r.outcome === 'exists') return 'Already invited';
  if (r.outcome === 'waiting') return 'Waiting for Christy to finish';
  return lexyRefusalLabel(r.code);
}

export function LexyInviteDialog({
  open,
  onClose,
  people,
  jobTitle,
  returnFocusRef,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  people: readonly InvitePerson[];
  jobTitle: string | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Called once with the per-person results after a send. */
  onDone?: (results: LexyInviteItemResult[]) => void;
}) {
  const idPrefix = `lexy-invite-${useId().replace(/:/g, '')}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<LexyInviteItemResult[] | null>(null);
  // The people as they were when sent: the caller may clear its selection once the results are in.
  const [sentPeople, setSentPeople] = useState<readonly InvitePerson[]>([]);
  const shownPeople = results === null ? people : sentPeople;
  const count = shownPeople.length;
  const one = count === 1;
  const nameOf = (linkId: string) => shownPeople.find((p) => p.application_link_id === linkId)?.name || 'Name not on file';

  function close() {
    if (busy) return;
    setError(null);
    setResults(null);
    onClose();
  }

  async function send() {
    setBusy(true);
    setError(null);
    setSentPeople([...people]);
    try {
      const res = await api.inviteToLexy(people.map((p) => p.application_link_id));
      const list = Array.isArray(res?.results) ? res.results : [];
      setResults(list);
      onDone?.(list);
    } catch (e) {
      setError(whatsappErrorLine(e, 'invite'));
    } finally {
      setBusy(false);
    }
  }

  const sent = results !== null;
  const queued = results?.filter((r) => r.outcome === 'queued').length ?? 0;
  const waiting = results?.filter((r) => r.outcome === 'waiting').length ?? 0;

  return (
    <Dialog
      open={open}
      onClose={close}
      idPrefix={idPrefix}
      title={one ? 'Invite to the AI interview' : `Invite ${count} candidates to the AI interview`}
      description={
        sent
          ? undefined
          : `Lexy sends ${one ? 'this candidate' : 'each candidate'} a WhatsApp invite to book an online interview on Google Meet, within today's message limit.`
      }
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      {!sent && (
        <div className="space-y-3">
          {one && people[0]?.name && (
            <p className="break-words text-body text-ink [overflow-wrap:anywhere]">
              <span className="text-ink-secondary">Candidate: </span>
              {people[0].name}
            </p>
          )}
          <figure className="rounded-control border border-rule bg-field px-3 py-2">
            <figcaption className="text-meta text-ink-secondary">The message</figcaption>
            <p className="mt-1 whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">
              {lexyInvitePreview(jobTitle)}
            </p>
            <p className="mt-2 text-meta text-ink-secondary">Buttons: Pick a time (opens the booking page), Not interested</p>
          </figure>
          {error && (
            <InlineNotice tone="danger" role="alert">
              {error}
            </InlineNotice>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void send()} loading={busy}>
              {one ? 'Send invite' : `Send ${count} invites`}
            </Button>
          </div>
        </div>
      )}
      {sent && (
        <div className="space-y-3">
          <p role="status" className="text-body text-ink">
            {queued === count
              ? one
                ? 'The invite is on its way.'
                : `All ${count} invites are on their way.`
              : one
                ? waiting === 1
                  ? 'Waiting for Christy to finish. The invite goes when her phone screening is done.'
                  : 'The invite was not sent.'
                : waiting > 0
                  ? `${queued} of ${count} invites are on their way, ${waiting} waiting for Christy to finish.`
                  : `${queued} of ${count} invites are on their way.`}
          </p>
          {(!one || queued !== count) && results.length > 0 && (
            <ul className="max-h-64 space-y-1 overflow-y-auto text-label" aria-label="Result for each candidate">
              {results.map((r) => (
                <li key={r.application_link_id} className="flex flex-wrap justify-between gap-x-3 break-words [overflow-wrap:anywhere]">
                  <span className="min-w-0 text-ink">{nameOf(r.application_link_id)}</span>
                  <span className="text-ink-secondary">{resultLine(r)}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
