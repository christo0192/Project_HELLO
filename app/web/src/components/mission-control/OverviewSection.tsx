/**
 * Mission Control — Overview (truthful ops summary).
 *
 * Every figure and chart here is derived from an actual API response:
 *
 *   - service / maintenance state  ← GET /api/status
 *   - session mix + activity       ← GET /api/admin/sessions
 *   - access entries (linked/…)    ← GET /api/admin/allowlist
 *   - quota policy state           ← GET /api/admin/quotas
 *   - recent audit volume          ← GET /api/admin/audit (bounded page)
 *   - the Ashby sync line          ← GET /api/integrations/ashby/mission-control/health
 *     (M045 S1w: the reconcile's state in plain words, see `ashbySync.ts`)
 *
 * Deliberately absent: provider health, uptime, SLO, deployment status and
 * cost. Nothing here reads them, so the page names them once, in one quiet line,
 * instead of estimating. Audit volume is presented with
 * its bounded-page caveat, never a fabricated total. A source that fails to
 * load shows "—", never a zero it did not measure.
 *
 * The six headline figures are ONE strip (hairlines between them), not six
 * cards: they are read together as "is anything off", and a card each made
 * them look like six separate stories.
 *
 * The page shell owns the page header; this section starts at a
 * `SectionHeader` so the surface never carries two titles.
 */

import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../../api';
import { plainErrorText } from '../../lib/api-error-copy';
import type {
  AdminAllowlistEntry,
  AshbyMcHealthResponse,
  AdminAuditRow,
  AdminSessionListResponse,
  PublicStatus,
  QuotaPolicy,
} from '../../types';
import {
  Button,
  ChartCard,
  ErrorPanel,
  GlassPanel,
  SectionHeader,
  StatusBadge,
  countTone,
} from '../design';
import { MetricStrip } from '../design/MetricStrip';
import type { MetricItem } from '../design/MetricStrip';
import { BarList, LineChart } from '../charts';
import { countPerDay, formatDayTime } from '../charts/dates';
import { sessionStatusCounts } from '../talent';
import {
  auditEventsInWindow,
  maintenanceMeta,
} from './statusMeta';
import { ASHBY_SYNC_CODE_MAX, ashbySyncLine, ashbySyncNeedsAttention, ashbySyncState } from './ashbySync';
import type { AshbySyncState } from './ashbySync';

interface SourceState<T> {
  data: T | null;
  error: string | null;
}

function initialState<T>(): SourceState<T> {
  return { data: null, error: null };
}

/** Not answered yet, either way. */
function pending(source: SourceState<unknown>): boolean {
  return source.data === null && source.error === null;
}

export function OverviewSection() {
  const [status, setStatus] = useState<SourceState<PublicStatus>>(initialState);
  const [sessions, setSessions] = useState<SourceState<AdminSessionListResponse>>(
    initialState,
  );
  const [allowlist, setAllowlist] = useState<SourceState<AdminAllowlistEntry[]>>(
    initialState,
  );
  const [quotas, setQuotas] = useState<SourceState<QuotaPolicy[]>>(
    initialState,
  );
  const [audit, setAudit] = useState<SourceState<AdminAuditRow[]>>(
    initialState,
  );
  /** The Ashby sync line's state; null until the health read has answered, either way. */
  const [ashbySync, setAshbySync] = useState<AshbySyncState | null>(null);

  const load = useCallback(() => {
    setStatus(initialState());
    setSessions(initialState());
    setAllowlist(initialState());
    setQuotas(initialState());
    setAudit(initialState());
    setAshbySync(null);

    const settle = <T,>(setter: (s: SourceState<T>) => void) => ({
      ok: (data: T) => setter({ data, error: null }),
      fail: (e: ApiError) => setter({ data: null, error: plainErrorText(e.message) }),
    });

    api
      .status()
      .then(settle(setStatus).ok, settle(setStatus).fail);
    api
      .listAdminSessions()
      .then(settle(setSessions).ok, settle(setSessions).fail);
    api
      .listAdminAllowlist()
      .then(
        (r) => settle(setAllowlist).ok(r.entries),
        settle(setAllowlist).fail,
      );
    api
      .listAdminQuotas()
      .then(
        (r) => settle(setQuotas).ok(r.policies),
        settle(setQuotas).fail,
      );
    api
      .listAdminAudit(50, 0)
      .then((r) => settle(setAudit).ok(r.audit), settle(setAudit).fail);
    // `Promise.resolve().then`: an API adapter without the call must not take the section down.
    // A failed read is "could not be read", never OK.
    Promise.resolve()
      .then(() => api.getAshbyHealth())
      .then(
        (health: AshbyMcHealthResponse) => setAshbySync(ashbySyncState(health)),
        () => setAshbySync({ kind: 'unknown' }),
      );
  }, []);

  useEffect(load, [load]);

  const statusData = status.data;
  const sessionsData = sessions.data?.sessions ?? [];
  const allowlistData = allowlist.data ?? [];
  const quotasData = quotas.data ?? [];
  const auditData = audit.data ?? [];

  const activeNow = sessionsData.filter((s) =>
    ['created', 'waiting', 'in_progress'].includes(s.status),
  ).length;
  // The API left sessions out of its one page: the figures below then cover that
  // page and say so, like the audit figure.
  const sessionsCut = sessions.data?.truncated === true;
  const newestSessions = `${sessionsData.length} most recently updated`;
  const linkedAccess = allowlistData.filter(
    (e) => e.active && e.linked_user_id != null,
  ).length;
  const enabledQuotas = quotasData.filter((p) => p.enabled).length;
  const recentAudit = auditEventsInWindow(auditData, 24);

  const maintenance = maintenanceMeta(statusData);

  /**
   * One figure per source, honest about each source on its own: still
   * loading, failed ("—", never a zero it did not measure), or loaded. Each read
   * answers for itself: with one flag for the page, a read that finished first
   * ended the loading state for the others, and they read "0" until they landed.
   */
  const figure = (
    source: SourceState<unknown>,
    item: Omit<MetricItem, 'value'> & { value: number },
  ): MetricItem => {
    if (source.error) {
      return { ...item, value: '—', context: "Couldn't load", title: source.error };
    }
    return {
      ...item,
      value: item.value.toLocaleString(),
      loading: pending(source),
    };
  };

  const updated = statusData ? formatDayTime(statusData.updated_at) : null;

  return (
    <div className="space-y-6">
      <div>
        <SectionHeader
          level={2}
          title="Overview"
          description="Live figures from the audited admin API."
          meta={
            updated ? (
              <span className="text-label tabular-nums text-ink-tertiary">Updated {updated}</span>
            ) : undefined
          }
          actions={
            <Button variant="secondary" onClick={load}>
              Refresh overview
            </Button>
          }
        />
        {/* M045 S1w: the Ashby sync, one line. Mounted empty before the read answers, so the
            line is announced when it arrives, and its room is held so nothing below moves. */}
        <div role="status" data-ashby-sync={ashbySync?.kind ?? 'loading'} className="mt-2 min-h-5">
          {ashbySync && (
            <p
              // The exact Ashby code stays one hover away, as on every surface that shows one.
              title={ashbySync.kind === 'blocked' ? ashbySync.code.slice(0, ASHBY_SYNC_CODE_MAX) : undefined}
              className={`text-label ${
                ashbySyncNeedsAttention(ashbySync) ? 'font-medium text-warning-text' : 'text-ink-secondary'
              }`}
            >
              {ashbySyncLine(ashbySync)}
            </p>
          )}
        </div>
      </div>

      <GlassPanel level="ruled" padding="none" className="overflow-hidden border-b border-line-strong">
        <MetricStrip
          className="-mx-4"
          label="Operations at a glance"
          hideLabel
          columns={6}
          items={[
            {
              label: 'Service state',
              value: status.error ? (
                <span className="text-sm font-medium tracking-normal text-ink-secondary">Not available</span>
              ) : statusData ? (
                <StatusBadge tone={maintenance.tone} className="px-2.5 py-1 text-label">
                  {maintenance.label}
                </StatusBadge>
              ) : (
                ''
              ),
              context: status.error ? status.error : statusData ? maintenance.detail : undefined,
              loading: !status.error && statusData === null,
            },
            figure(sessions, {
              label: 'Sessions',
              value: sessionsData.length,
              context: sessionsCut ? `The ${newestSessions}` : 'In the admin session view',
            }),
            figure(sessions, {
              label: 'Active sessions',
              value: activeNow,
              figureTone: countTone(activeNow, 'info'),
              context: sessionsCut ? `Within the ${newestSessions}` : 'Created, waiting or in progress',
            }),
            figure(allowlist, {
              label: 'Linked access',
              value: linkedAccess,
              context: `Of ${allowlistData.length} access entries`,
            }),
            figure(quotas, {
              label: 'Quota policies enabled',
              value: enabledQuotas,
              context: `Of ${quotasData.length} configured`,
            }),
            figure(audit, {
              label: 'Audit events · 24h',
              value: recentAudit,
              context: 'Within the 50 most recent events',
            }),
          ]}
        />
      </GlassPanel>

      {/* Charts, bounded by the returned session data. Rows STRETCH (no
          `items-start`): the two cards in a row are peers and share a bottom
          edge; `ChartCard` fills the row and its body takes the slack. */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <ChartCard
          ruled
          title="Session status mix"
          description={
            sessionsCut
              ? `The ${newestSessions} sessions, largest first.`
              : sessions.data
                ? `${sessionsData.length} sessions in the admin view, largest first.`
                : 'Sessions in the admin view, largest first.'
          }
        >
          {sessions.error ? (
            <SourceError label="Session status mix" detail={sessions.error} onRetry={load} />
          ) : (
            <BarList
              title="Session status"
              data={sessionStatusCounts(sessionsData)}
              categoryHeader="Status"
              valueHeader="Sessions"
              isLoading={pending(sessions)}
              emptyTitle="No sessions yet"
              emptyHint="Sessions will appear here once screening starts."
            />
          )}
        </ChartCard>

        <ChartCard
          ruled
          title="Session activity"
          description={
            sessionsCut
              ? `Sessions created per day, last 14 days, within the ${newestSessions}.`
              : 'Sessions created per day, last 14 days.'
          }
        >
          {sessions.error ? (
            <SourceError label="Session activity" detail={sessions.error} onRetry={load} />
          ) : (
            <LineChart
              title="Sessions created per day"
              data={countPerDay(sessionsData)}
              unit="sessions"
              isLoading={pending(sessions)}
              height={200}
            />
          )}
        </ChartCard>
      </div>

      {/* Access + quotas summary (no emails anywhere in Overview) */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <ChartCard
          ruled
          title="Access entries"
          description="Allowlist state. No email addresses are shown here."
        >
          {allowlist.error ? (
            <SourceError label="Access entries" detail={allowlist.error} onRetry={load} />
          ) : (
            <BarList
              title="Access entries summary"
              data={[
                { label: 'Linked', value: linkedAccess, tone: 'success' },
                {
                  label: 'Pending',
                  value: allowlistData.filter((e) => e.active && e.linked_user_id == null).length,
                  tone: 'warning',
                },
                {
                  label: 'Disabled',
                  value: allowlistData.filter((e) => !e.active).length,
                  tone: 'closed',
                },
              ]}
              order="none"
              categoryHeader="State"
              valueHeader="Entries"
              total={allowlistData.length}
              scale="total"
              isLoading={pending(allowlist)}
              emptyTitle="No access entries yet"
            />
          )}
        </ChartCard>

        <ChartCard
          ruled
          title="Quota policy state"
          description="Enabled policies enforce session limits; disabled ones do not."
          meta={
            quotas.data && quotasData.length > 0 ? (
              <span className="text-label tabular-nums text-ink-tertiary">{quotasData.length} configured</span>
            ) : undefined
          }
        >
          {quotas.error ? (
            <SourceError label="Quota policy state" detail={quotas.error} onRetry={load} />
          ) : (
            <BarList
              title="Quota policy state"
              data={[
                { label: 'Enabled', value: enabledQuotas, tone: 'success' },
                { label: 'Global scope', value: quotasData.filter((p) => p.scope === 'global').length },
              ]}
              order="none"
              categoryHeader="State"
              valueHeader="Policies"
              // Overlapping facts about one set of policies, not parts of a
              // whole: each bar is measured against every policy, and no
              // share column pretends they add up.
              total={quotasData.length}
              scale="total"
              showShare={false}
              isLoading={pending(quotas)}
              emptyTitle="No quota policies configured"
              emptyHint="Quota enforcement is off."
            />
          )}
        </ChartCard>
      </div>

      {/* Truthful "not available", once. It used to be a panel of five
          identical "X · Not available" pills, which gave five missing
          signals the visual weight of five present ones. */}
      <p className="text-label text-ink-tertiary">
        <span className="font-medium text-ink-secondary">Operational areas without source data</span>
        {': '}
        {NOT_AVAILABLE.map((item, index) => (
          <span key={item.label}>
            <span title={item.note}>{item.label}</span>
            {index < NOT_AVAILABLE.length - 2 ? ', ' : index === NOT_AVAILABLE.length - 2 ? ' and ' : '. '}
          </span>
        ))}
        Mission Control reads none of them, so it does not estimate them.
      </p>
    </div>
  );
}

const NOT_AVAILABLE: ReadonlyArray<{ label: string; note: string }> = [
  { label: 'Provider health', note: 'No infrastructure-health API is exposed.' },
  { label: 'Uptime / SLO', note: 'No uptime or SLO measurement is exposed.' },
  { label: 'Deployment status', note: 'No deployment or rollout API is exposed.' },
  {
    label: 'Cost',
    note: 'Quota units are abstract; no cost or currency data is exposed.',
  },
];

function SourceError({
  label,
  detail,
  onRetry,
}: {
  label: string;
  detail: string;
  onRetry: () => void;
}) {
  return (
    <ErrorPanel
      compact
      className="h-full min-h-40"
      message={`${label}: ${detail}`}
      onRetry={onRetry}
    />
  );
}
