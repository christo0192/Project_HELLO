/**
 * Mission Control — Sessions (bounded admin session view + override).
 *
 * Data: GET /api/admin/sessions (optional status filter) and the bounded
 * override POST /api/admin/sessions/:id/override (target status + required
 * reason). Updates are response-confirmed — the list refreshes and the
 * message renders only after the API responds. Sessions in a terminal
 * state (failed/cancelled/expired/deleted) are immutable: the override
 * form is locked for them and no resurrection transition is offered.
 *
 * Layout: a paginated glass table on the left, a sticky override inspector
 * on the right. The row radios and the inspector's session select are two
 * views of the same `selectedId`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { plainErrorText } from '../../lib/api-error-copy';
import { areaKeys } from '../../lib/query/keys';
import { sessionKeys } from '../../lib/query/sessions';
import {
  ADMIN_READS,
  adminReadRoots,
  everyCandidateRoot,
  heldAdminAnswer,
  invalidateKeys,
  readAdmin,
  useAdminCache,
} from '../../lib/query/admin';
import type { AdminSessionListResponse, AdminSessionRow } from '../../types';
import {
  Button,
  Combobox,
  EmptyPanel,
  ErrorPanel,
  GlassPanel,
  InlineNotice,
  LoadingPanel,
  Pagination,
  SectionHeader,
  StatusBadge,
  TBody,
  THead,
  Table,
  Td,
  TextField,
  Th,
  Tr,
  usePagination,
} from '../design';
import { formatDayTime } from '../charts/dates';
import { ConfirmButton } from './ConfirmButton';
import { sessionStatusLabel, sessionStatusTone } from '../talent';
import {
  OVERRIDE_TARGET_STATUSES,
  SESSION_FILTER_STATUSES,
  formatDateTime,
  isTerminalSessionStatus,
  shortId,
  stableMutationMessage,
} from './statusMeta';

/** Stable empty reference so `usePagination` doesn't re-slice every render. */
const NO_SESSIONS: AdminSessionRow[] = [];

/** The cache key's query for a status filter ('' is every status, as the Overview reads it). */
function sessionsQuery(status: string): string {
  return status === 'all' ? '' : `status=${status}`;
}

export function SessionsSection() {
  // M045 S14: a revisit shows the held list (every status, the filter's start) at once (lib/query/admin.ts).
  const admin = useAdminCache();
  const [held] = useState(() => heldAdminAnswer<AdminSessionListResponse>(admin, ADMIN_READS.sessions, sessionsQuery('all')));
  const [sessions, setSessions] = useState<AdminSessionRow[] | null>(held?.data.sessions ?? null);
  /** The API left sessions out of this page, so its length is not a total. */
  const [truncated, setTruncated] = useState(held?.data.truncated === true);
  const [filter, setFilter] = useState<string>('all');
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState(held?.data.sessions[0]?.id ?? '');
  const [targetStatus, setTargetStatus] =
    useState<(typeof OVERRIDE_TARGET_STATUSES)[number]>('waiting');
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);

  // Keep the current filter in a ref so `load` stays stable (mount-only
  // effect, explicit filter changes via changeFilter).
  const filterRef = useRef(filter);
  filterRef.current = filter;

  const loadGen = useRef(0);
  /**
   * `fresh` (Refresh, Retry, a filter change, after an override): always ask, as today; else (the mount)
   * a fresh held answer is enough. `keepShown`: the held list stays on screen while it is re-read.
   */
  const read = useCallback((status: string, { fresh, keepShown }: { fresh: boolean; keepShown: boolean }) => {
    const gen = ++loadGen.current;
    setLoadError(null);
    if (!keepShown) setSessions(null);
    readAdmin(admin, ADMIN_READS.sessions, sessionsQuery(status), () =>
      api.listAdminSessions(status === 'all' ? undefined : status), { fresh })
      .then((r) => {
        if (gen !== loadGen.current) return;
        setSessions(r.sessions);
        setTruncated(r.truncated === true);
        setSelectedId((prev) =>
          prev && r.sessions.some((s) => s.id === prev)
            ? prev
            : (r.sessions[0]?.id ?? ''),
        );
      })
      .catch((e: ApiError) => {
        if (gen !== loadGen.current) return;
        setSessions(null);
        setLoadError(`Sessions couldn't load. ${plainErrorText(e.message)}`);
      });
  }, [admin]);

  const load = useCallback(
    (nextFilter?: string) => read(nextFilter ?? filterRef.current, { fresh: true, keepShown: false }),
    [read],
  );

  // On mount: nothing to ask while the held list is fresh; a stale one stays shown while it is re-read.
  useEffect(() => {
    const now = heldAdminAnswer<AdminSessionListResponse>(admin, ADMIN_READS.sessions, sessionsQuery('all'));
    if (now?.fresh) return;
    read('all', { fresh: false, keepShown: now !== undefined });
  }, [admin, read]);

  /**
   * After an override: every sessions view (every filter, the Overview's) is stale, and so is that
   * session's own record (the Session detail page's read, whose status the override changed) and whatever
   * shows that session's candidate (its record, the lists, the Dashboard, R1), which this view knows
   * only by an opaque id. Then re-read, as today.
   */
  const reloadAfterOverride = useCallback((sessionId: string) => {
    void invalidateKeys(admin, [
      ...adminReadRoots(admin, ADMIN_READS.sessions),
      sessionKeys.session(admin.prefix, sessionId),
      everyCandidateRoot(admin),
      areaKeys.candidates(admin.prefix),
      areaKeys.dashboard(admin.prefix),
      areaKeys.r1(admin.prefix),
    ]);
    load();
  }, [admin, load]);

  // The admin list is bounded at 50 rows on this surface; pagination pages
  // through that bound rather than widening it.
  const bounded = useMemo(
    () => (sessions ? sessions.slice(0, 50) : NO_SESSIONS),
    [sessions],
  );
  const paged = usePagination(bounded, 10, filter);

  if (loadError && !sessions) {
    return <ErrorPanel message={loadError} onRetry={() => load()} />;
  }
  if (!sessions) {
    return <LoadingPanel label="Loading sessions…" />;
  }

  const selected = sessions.find((s) => s.id === selectedId) ?? null;
  const terminal = selected ? isTerminalSessionStatus(selected.status) : false;

  async function runOverride() {
    if (!selected || !reason.trim()) return;
    setMessage(null);
    try {
      const res = await api.overrideSession(selected.id, {
        target_status: targetStatus,
        reason: reason.trim(),
      });
      setMessage({
        text:
          res.prior_status != null
            ? `Session updated to ${targetStatus} (was ${res.prior_status}).`
            : `Session updated to ${targetStatus}.`,
        tone: 'ok',
      });
      setReason('');
      reloadAfterOverride(selected.id);
    } catch (e) {
      setMessage({
        text: stableMutationMessage(
          e instanceof ApiError ? e.message : null,
          'Failed to override the session.',
        ),
        tone: 'error',
      });
      reloadAfterOverride(selected.id);
    }
  }

  function changeFilter(next: string) {
    setFilter(next);
    load(next);
  }

  const terminalCount = sessions.filter((s) =>
    isTerminalSessionStatus(s.status),
  ).length;

  return (
    <div className="space-y-5">
      <SectionHeader
        level={2}
        title="Sessions"
        meta={
          <span className="text-label tabular-nums text-ink-tertiary">
            {truncated ? `The ${sessions.length} most recently updated` : `${sessions.length} total`} · {terminalCount} closed
          </span>
        }
        description="Listed by reference, with no candidate details. Closed sessions can't be changed."
        actions={
          <Button size="sm" variant="secondary" onClick={() => load()}>
            Refresh
          </Button>
        }
      />

      {message && (
        <InlineNotice role="status" tone={message.tone === 'ok' ? 'success' : 'danger'}>
          {message.text}
        </InlineNotice>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <label
          id="session-filter-label"
          htmlFor="session-filter"
          className="text-label font-medium text-ink-secondary"
        >
          Status filter
        </label>
        <div className="w-56">
          <Combobox
            id="session-filter"
            labelId="session-filter-label"
            size="md"
            floating
            value={filter}
            onChange={changeFilter}
            options={[
              { value: 'all', label: 'All statuses' },
              ...SESSION_FILTER_STATUSES.map((status) => ({ value: status, label: sessionStatusLabel(status) })),
            ]}
            placeholder="All statuses"
            searchLabel="Search statuses"
            listLabel="Session statuses"
            noun={['status', 'statuses']}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0">
          {sessions.length === 0 ? (
            <EmptyPanel
              title="No sessions found"
              hint={
                filter === 'all'
                  ? 'No sessions have been created yet.'
                  : 'No sessions match this status filter.'
              }
            />
          ) : (
            <>
              <Table bare flush className="[&_td]:px-2.5 [&_th]:px-2.5" caption="Admin session list — id, status, candidate, created, started, ended">
                <THead>
                  <Tr>
                    <Th className="w-10">
                      <span className="sr-only">Select</span>
                    </Th>
                    <Th>ID</Th>
                    <Th>Status</Th>
                    <Th>Candidate</Th>
                    <Th>Created</Th>
                    <Th>Started</Th>
                    <Th>Ended</Th>
                  </Tr>
                </THead>
                <TBody>
                  {paged.items.map((session) => (
                    <Tr
                      key={session.id}
                      className={session.id === selectedId ? 'bg-info-soft' : undefined}
                    >
                      <Td className="pr-0">
                        <input
                          type="radio"
                          name="override-session"
                          value={session.id}
                          checked={session.id === selectedId}
                          onChange={() => setSelectedId(session.id)}
                          aria-label={`Select session ${shortId(session.id)}`}
                          className="h-4 w-4 cursor-pointer accent-info"
                        />
                      </Td>
                      <Td className="whitespace-nowrap text-xs text-ink-secondary">
                        {shortId(session.id)}
                      </Td>
                      <Td>
                        <StatusBadge tone={sessionStatusTone(session.status)}>
                          {sessionStatusLabel(session.status)}
                        </StatusBadge>
                      </Td>
                      <Td className="whitespace-nowrap text-xs text-ink-secondary">
                        {shortId(session.candidate_id)}
                      </Td>
                      {/* Short dates, with the full one a hover away: three
                          long ones ran the table past its column at 1440. */}
                      {[session.created_at, session.started_at, session.ended_at].map((at, i) => (
                        <Td
                          key={i}
                          title={at ? formatDateTime(at) : undefined}
                          className="whitespace-nowrap tabular-nums text-ink-secondary"
                        >
                          {at ? formatDayTime(at) : '—'}
                        </Td>
                      ))}
                    </Tr>
                  ))}
                </TBody>
              </Table>
              <Pagination state={paged} noun="sessions" />
              {sessions.length > bounded.length && (
                <p className="mt-2 text-label text-ink-tertiary">
                  This table and the override list hold the {bounded.length} most recently updated.
                  Older sessions cannot be overridden from here.
                </p>
              )}
            </>
          )}
        </div>

        <div>
          <GlassPanel level="ruled" className="lg:sticky lg:top-6">
            <SectionHeader
              level={3}
              title="Override session status"
              description="Every change needs a reason and is recorded in the audit log. Closed sessions (failed, cancelled, expired, deleted) can't be changed."
            />

            {sessions.length === 0 ? (
              <p className="mt-4 text-sm text-ink-tertiary">Nothing to override yet.</p>
            ) : (
              <div className="mt-4 space-y-3.5">
                {selected && (
                  <div className="glass-sunken flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                    <span className="text-xs text-ink-secondary">
                      {shortId(selected.id)}
                    </span>
                    <StatusBadge tone={sessionStatusTone(selected.status)}>
                      {sessionStatusLabel(selected.status)}
                    </StatusBadge>
                  </div>
                )}

                <div className="flex flex-col gap-1.5">
                  <label
                    id="override-session-label"
                    htmlFor="override-session"
                    className="text-label font-medium text-ink-secondary"
                  >
                    Session
                  </label>
                  <Combobox
                    id="override-session"
                    labelId="override-session-label"
                    size="md"
                    value={selectedId}
                    disabled={terminal}
                    onChange={setSelectedId}
                    options={bounded.map((session) => ({
                      value: session.id,
                      label: `${shortId(session.id)} — ${session.status}${
                        isTerminalSessionStatus(session.status) ? ' (closed, locked)' : ''
                      }`,
                    }))}
                    placeholder="Choose a session"
                    searchLabel="Search sessions"
                    listLabel="Sessions"
                    noun={['session', 'sessions']}
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label
                    id="override-target-label"
                    htmlFor="override-target"
                    className="text-label font-medium text-ink-secondary"
                  >
                    Target status
                  </label>
                  <Combobox
                    id="override-target"
                    labelId="override-target-label"
                    size="md"
                    searchable={false}
                    value={targetStatus}
                    disabled={terminal}
                    onChange={(value) =>
                      setTargetStatus(value as (typeof OVERRIDE_TARGET_STATUSES)[number])
                    }
                    options={OVERRIDE_TARGET_STATUSES.map((status) => ({ value: status, label: status }))}
                    placeholder="Target status"
                    searchLabel="Target status"
                    listLabel="Target statuses"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="override-reason"
                    className="text-label font-medium text-ink-secondary"
                  >
                    Reason (required)
                  </label>
                  <TextField
                    id="override-reason"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={200}
                    placeholder="Audit reason…"
                    disabled={terminal}
                  />
                </div>

                {terminal && selected ? (
                  <InlineNotice tone="warning">
                    This session is closed (
                    {sessionStatusLabel(selected.status)}) and can't be changed.
                  </InlineNotice>
                ) : (
                  <ConfirmButton
                    label="Apply override"
                    confirmLabel="Confirm override"
                    disabled={!selected || reason.trim().length === 0}
                    summary={
                      <span>
                        Set session <strong>{selected ? shortId(selected.id) : '—'}</strong>{' '}
                        from <strong>{selected ? sessionStatusLabel(selected.status) : '—'}</strong>{' '}
                        to <strong>{targetStatus}</strong>? Reason: “{reason.trim() || '—'}”.
                      </span>
                    }
                    onConfirm={runOverride}
                  />
                )}
              </div>
            )}
          </GlassPanel>
        </div>
      </div>
    </div>
  );
}
