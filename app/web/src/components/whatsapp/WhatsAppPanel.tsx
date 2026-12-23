/**
 * The candidate page's WhatsApp panel (M050 ruling W15, M052): the candidate's WhatsApp chats with
 * Christy (before her calls) and with Lexy (the AI interview invite), one block per chat, oldest
 * message first; and Lexy's invite button.
 *
 * - Read only: nobody replies from HIKU in this release. The one action is "Invite to the AI
 *   interview", shown to interviewers and admins only when the server says this candidate can be
 *   invited. When Lexy invites by hand are switched on but this candidate cannot be invited, one
 *   quiet line says why (never when the switch is off: then the button simply is not there).
 * - Never for a shared view-only visitor (M039 rules): the panel lives on the Profile tab, which they do
 *   not get, and it also refuses itself here. Same staff access as the page's other phone data.
 * - Nothing is drawn while the read runs, and nothing at all when there is no chat and nothing to
 *   say about an invite (most candidates): a placeholder would flash and vanish on nearly every page
 *   (the TA feedback rule, S8). A route that is not there (404) or an access refusal draws nothing;
 *   any other failure says so.
 * - Messages are text, never markup; long words wrap; each chat scrolls inside a bounded region.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../../api';
import { ApiError } from '../../lib/api-client';
import { useAuthRole, useIsSharedViewer } from '../../lib/auth';
import { hasFullAccess } from '../../lib/roles';
import {
  laneLabel,
  lexyRefusalLabel,
  threadStateLabel,
  type CandidateWhatsappPanel,
  type WhatsappThread,
} from '../../lib/whatsapp';
import { Button, GlassPanel, InlineNotice, SectionHeader, StatusBadge } from '../design';
import { LexyInviteDialog } from './LexyInviteDialog';
import { WhatsappMessageList } from './WhatsappMessages';
import { WhatsAppIcon } from './WhatsAppIcon';

type Lexy = CandidateWhatsappPanel['lexy'];
type State =
  | { status: 'loading' }
  | { status: 'ready'; threads: WhatsappThread[]; lexy: Lexy }
  | { status: 'failed' }
  | { status: 'hidden' };

async function readPanel(candidateId: string, signal: AbortSignal): Promise<{ threads: WhatsappThread[]; lexy: Lexy } | null> {
  const full = (api as Partial<typeof api>).getCandidateWhatsappPanel;
  if (typeof full === 'function') return full(candidateId, signal);
  // An older API module (or a test double of `api`) without the M052 read: Christy's threads only.
  const old = (api as Partial<typeof api>).getCandidateWhatsapp;
  if (typeof old === 'function') return { threads: await old(candidateId, signal), lexy: null };
  return null;
}

export function WhatsAppPanel({ candidateId, enabled = true }: { candidateId: string; enabled?: boolean }) {
  const shared = useIsSharedViewer();
  const role = useAuthRole();
  const on = enabled && !shared;
  const [state, setState] = useState<State>({ status: 'loading' });
  /** The application the open invite dialog is for; null while closed. Kept apart from the read so a
   *  re-read after the send (the button goes away) does not close the dialog with its result. */
  const [inviteLink, setInviteLink] = useState<{ id: string; title: string | null } | null>(null);
  const sentRef = useRef(false);
  const [reload, setReload] = useState(0);
  const headingId = useId();
  const inviteButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!on) return undefined;
    const ctrl = new AbortController();
    if (reload === 0) setState({ status: 'loading' });
    Promise.resolve()
      .then(() => readPanel(candidateId, ctrl.signal))
      .then((body) => {
        if (ctrl.signal.aborted) return;
        setState(body === null ? { status: 'hidden' } : { status: 'ready', threads: body.threads, lexy: body.lexy });
      })
      .catch((error: unknown) => {
        if (ctrl.signal.aborted) return;
        const quiet = error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404);
        setState(quiet ? { status: 'hidden' } : { status: 'failed' });
      });
    return () => ctrl.abort();
  }, [candidateId, on, reload]);

  const closeInvite = useCallback(() => {
    setInviteLink(null);
    if (sentRef.current) {
      sentRef.current = false;
      setReload((n) => n + 1);
    }
  }, []);

  if (!on) return null;
  if (state.status === 'loading' || state.status === 'hidden') return null;

  const lexy = state.status === 'ready' ? state.lexy : null;
  const canAct = hasFullAccess(role);
  const showButton = canAct && lexy !== null && lexy.can_invite && lexy.application_link_id !== null;
  // A refusal line only while invites by hand are on (code lexy_off means the switch is off).
  const refusal = canAct && lexy !== null && !lexy.can_invite && lexy.code !== null && lexy.code !== 'lexy_off'
    ? lexyRefusalLabel(lexy.code)
    : null;
  if (state.status === 'ready' && state.threads.length === 0 && !showButton && refusal === null) return null;

  return (
    <GlassPanel as="section" level="ruled" padding="md" aria-labelledby={headingId} data-whatsapp-panel="">
      <SectionHeader
        title={<span className="inline-flex items-center gap-2"><WhatsAppIcon className="h-4 w-4 shrink-0" />WhatsApp</span>}
        id={headingId}
        level={3}
        description="The candidate's WhatsApp chats with Christy before her calls and with Lexy about the AI interview. Read only."
        actions={
          showButton ? (
            <Button ref={inviteButtonRef} variant="secondary" size="sm" onClick={() => setInviteLink(lexy?.application_link_id ? { id: lexy.application_link_id, title: lexy.job_title ?? null } : null)}>
              Invite to the AI interview
            </Button>
          ) : undefined
        }
      />
      {refusal !== null && (
        <p className="mt-2 text-label text-ink-secondary">
          Lexy invite not available: {refusal}.
        </p>
      )}
      {state.status === 'failed' && (
        <InlineNotice tone="warning" className="mt-3">
          WhatsApp messages couldn't load. Reload the page to try again.
        </InlineNotice>
      )}
      {state.status === 'ready' && state.threads.length > 0 && (
        <div className="mt-3 space-y-6">
          {state.threads.map((thread, index) => (
            <ThreadView key={thread.id} thread={thread} number={sameTitle(state.threads, index)} />
          ))}
        </div>
      )}
      {inviteLink !== null && (
        <LexyInviteDialog
          open
          onClose={closeInvite}
          people={[{ application_link_id: inviteLink.id, name: null }]}
          jobTitle={inviteLink.title}
          returnFocusRef={inviteButtonRef}
          onDone={() => {
            sentRef.current = true;
          }}
        />
      )}
    </GlassPanel>
  );
}

/** Two chats with the same job title get "(1)", "(2)" so their regions keep distinct names. */
function sameTitle(threads: readonly WhatsappThread[], index: number): number | null {
  const title = threads[index].job_title;
  const same = threads.filter((t) => t.job_title === title);
  return same.length > 1 ? same.indexOf(threads[index]) + 1 : null;
}

function ThreadView({ thread, number }: { thread: WhatsappThread; number: number | null }) {
  const titleId = useId();
  const title = `${thread.job_title || 'Job not named'}${number === null ? '' : ` (${number})`}`;
  const s = threadStateLabel(thread.lane, thread.state);

  return (
    <div role="group" aria-labelledby={titleId} className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <h4 id={titleId} className="min-w-0 break-words text-label font-medium text-ink [overflow-wrap:anywhere]">
          {title}
        </h4>
        <StatusBadge tone="neutral" dot={false}>{laneLabel(thread.lane)}</StatusBadge>
        <StatusBadge tone={s.tone} wrap>{s.label}</StatusBadge>
        {thread.needs_team && <StatusBadge tone="warning" wrap>Needs the hiring team</StatusBadge>}
      </div>
      <WhatsappMessageList messages={thread.messages} label={`WhatsApp messages about ${title}`} className="mt-2" />
    </div>
  );
}
