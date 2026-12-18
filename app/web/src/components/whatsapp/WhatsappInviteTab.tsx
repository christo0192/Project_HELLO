/**
 * WhatsApp page, Invite (M052 design 6.2): pick a screening job, see its candidates, tick up to 50
 * who can be invited, and send Lexy's WhatsApp invite after a confirmation that shows the message.
 * People who cannot be invited show why, in plain words, and cannot be ticked.
 *
 * Ruling R4: AI Interview jobs are not offered here in this release (their candidates are not in
 * HIKU until they book). Lexy's invites on R1 still cover them.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { lexyRefusalLabel, type LexyEligibleItem } from '../../lib/whatsapp';
import type { CandidateAshbyJob } from '../../types';
import {
  Button,
  EmptyPanel,
  ErrorPanel,
  Field,
  InlineNotice,
  LoadingPanel,
  Combobox,
  TBody,
  THead,
  Table,
  Td,
  Th,
  Tr,
} from '../design';
import { LexyInviteDialog } from './LexyInviteDialog';
import { whatsappErrorLine } from './whatsappErrors';

export const INVITE_MAX = 50;

type State =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; items: LexyEligibleItem[]; next: string | null; more: boolean; unsupported: boolean }
  | { status: 'failed'; message: string };

export function WhatsappInviteTab({
  jobs,
  manualOn,
  canInvite,
  onChanged,
}: {
  jobs: readonly CandidateAshbyJob[];
  manualOn: boolean;
  canInvite: boolean;
  onChanged: () => void;
}) {
  // Screening jobs only (R4): an AI Interview mapping has no role.
  const screeningJobs = useMemo(() => jobs.filter((j) => j.role_id !== null && j.status === 'enabled'), [jobs]);
  const [jobId, setJobId] = useState('');
  const [state, setState] = useState<State>({ status: 'idle' });
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const sendRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setSelected(new Set());
    if (!jobId) {
      setState({ status: 'idle' });
      return undefined;
    }
    const ctrl = new AbortController();
    setState({ status: 'loading' });
    api
      .listLexyEligible(jobId, null, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setState({
          status: 'ready',
          items: Array.isArray(res?.items) ? res.items : [],
          next: res?.next_cursor ?? null,
          more: false,
          unsupported: res?.unsupported === 'ai_interview',
        });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setState({ status: 'failed', message: whatsappErrorLine(e, 'load') });
      });
    return () => ctrl.abort();
  }, [jobId, reload]);

  async function loadMore() {
    if (state.status !== 'ready' || !state.next) return;
    setState({ ...state, more: true });
    try {
      const res = await api.listLexyEligible(jobId, state.next);
      setState({ ...state, items: [...state.items, ...(res.items ?? [])], next: res.next_cursor ?? null, more: false });
    } catch {
      setState({ ...state, more: false });
    }
  }

  const items = state.status === 'ready' ? state.items : [];
  const invitable = items.filter((i) => i.can_invite);
  const full = selected.size >= INVITE_MAX;
  const jobName = screeningJobs.find((j) => j.id === jobId)?.name ?? null;
  const people = items.filter((i) => selected.has(i.application_link_id)).map((i) => ({ application_link_id: i.application_link_id, name: i.name }));

  function toggle(id: string, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on && next.size < INVITE_MAX) next.add(id);
      if (!on) next.delete(id);
      return next;
    });
  }

  const allChecked = invitable.length > 0 && invitable.slice(0, INVITE_MAX).every((i) => selected.has(i.application_link_id));

  if (!canInvite) {
    return <EmptyPanel compact title="Not available to your role" hint="Interviewers and admins can invite candidates to Lexy's interview." />;
  }

  return (
    <div className="space-y-4">
      {!manualOn && (
        <InlineNotice tone="info">Lexy invites by hand are switched off. An admin can switch them on in Overview.</InlineNotice>
      )}
      <Field label="Job" hint="Screening jobs only. Candidates of AI Interview jobs get Lexy's invite when they enter R1, once that switch is on." className="max-w-xl">
        {({ id, labelId, describedBy }) => (
          <Combobox
            id={id}
            labelId={labelId}
            aria-describedby={describedBy}
            value={jobId}
            onChange={setJobId}
            options={screeningJobs.map((j) => ({ value: j.id, label: j.name || 'Job not named' }))}
            placeholder="Choose a job"
            searchLabel="Search screening jobs"
            listLabel="Screening jobs"
            noun={['job', 'jobs']}
            size="md"
          />
        )}
      </Field>

      {state.status === 'idle' && screeningJobs.length === 0 && (
        <EmptyPanel compact title="No screening jobs" hint="Set up a job in Ashby Live Jobs first." />
      )}
      {state.status === 'loading' && <LoadingPanel label="Loading candidates…" compact />}
      {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={() => setReload((n) => n + 1)} compact />}
      {state.status === 'ready' && state.unsupported && (
        <InlineNotice tone="info">This job's candidates cannot be invited from here yet.</InlineNotice>
      )}
      {state.status === 'ready' && !state.unsupported && items.length === 0 && (
        <EmptyPanel compact title="No candidates on this job" hint="Candidates appear once their application is in HIKU." />
      )}
      {state.status === 'ready' && items.length > 0 && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-label text-ink-secondary" aria-live="polite">
              {selected.size === 0 ? `${invitable.length} of ${items.length} can be invited.` : `${selected.size} selected${full ? `, the most for one send` : ''}.`}
            </p>
            <Button
              ref={sendRef}
              variant="primary"
              size="sm"
              disabled={selected.size === 0 || !manualOn}
              onClick={() => setOpen(true)}
            >
              {selected.size === 0 ? 'Send invites' : `Send invites (${selected.size})`}
            </Button>
          </div>
          <Table caption={`Candidates on ${jobName ?? 'this job'}`} focusWhenScrolling>
            <THead>
              <Tr>
                <Th className="w-10">
                  <input
                    type="checkbox"
                    className="h-4 w-4"
                    aria-label="Select everyone who can be invited, up to 50"
                    checked={allChecked}
                    disabled={invitable.length === 0}
                    onChange={(e) =>
                      setSelected(e.target.checked ? new Set(invitable.slice(0, INVITE_MAX).map((i) => i.application_link_id)) : new Set())
                    }
                  />
                </Th>
                <Th>Candidate</Th>
                <Th>Lexy invite</Th>
              </Tr>
            </THead>
            <TBody>
              {items.map((i) => {
                const name = i.name || 'Name not on file';
                const checked = selected.has(i.application_link_id);
                return (
                  <Tr key={i.application_link_id}>
                    <Td>
                      <input
                        type="checkbox"
                        className="h-4 w-4"
                        aria-label={`Select ${name}`}
                        checked={checked}
                        disabled={!i.can_invite || (!checked && full)}
                        onChange={(e) => toggle(i.application_link_id, e.target.checked)}
                      />
                    </Td>
                    <Td className="max-w-[20rem] break-words [overflow-wrap:anywhere]">{name}</Td>
                    <Td className="text-ink-secondary">{i.can_invite ? 'Can be invited' : lexyRefusalLabel(i.code)}</Td>
                  </Tr>
                );
              })}
            </TBody>
          </Table>
          {state.next && (
            <div className="flex justify-center">
              <Button variant="secondary" size="sm" onClick={() => void loadMore()} loading={state.more}>
                Show more candidates
              </Button>
            </div>
          )}
        </>
      )}
      <LexyInviteDialog
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        people={people}
        jobTitle={jobName}
        returnFocusRef={sendRef}
        onDone={() => {
          setSelected(new Set());
          setReload((n) => n + 1);
          onChanged();
        }}
      />
    </div>
  );
}
