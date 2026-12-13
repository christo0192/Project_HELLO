/**
 * Mission Control: R1 usage and allocation.
 *
 * Every figure comes from two admin reads and nothing is invented:
 *
 *   - GET /api/admin/r1/settings  the switches, caps and the API's own R1 status
 *   - GET /api/admin/r1/usage     this month's budget row and WebRTC estimate
 *
 * The four tiles answer "is R1 live, how much of its allowance is gone, how
 * many interviews started, and how close is the shared LiveKit pool to the
 * pause line". Two breakdowns sit under them: the allowance (used, held by
 * links already sent, still free) and where the pool's minutes went (R1,
 * phone, legacy browser). A source that fails to load shows a dash, never a
 * zero it did not measure. The page shell owns the page header; this section
 * starts at a `SectionHeader`.
 *
 * Every capacity figure is the API's, read from the same 0119 snapshot Send
 * uses, so the page cannot promise a send the RPC refuses. The monthly cap is
 * the R1 allocation, held against R1's own committed minutes
 * (`committed_minutes`, `sends_left`) in both LiveKit targets. The pause line
 * belongs to the shared Cloud pool (phone and legacy browser included) and gates
 * sends only on the cloud target (Mode B); on the self-hosted r1 target (Mode A)
 * the pool tile is informational, and says so.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../../api';
import { plainErrorText } from '../../lib/api-error-copy';
import { ADMIN_READS, heldAdminAnswer, readAdmin, useAdminCache } from '../../lib/query/admin';
import type { AdminCache } from '../../lib/query/admin';
import type { R1SettingsResponse, R1UsageResponse } from '../../lib/r1-types';
import {
  Button,
  ChartCard,
  ErrorPanel,
  GlassPanel,
  InlineNotice,
  SectionHeader,
  StatusBadge,
} from '../design';
import { buttonClass } from '../design/Button';
import { MetricStrip } from '../design/MetricStrip';
import type { MetricItem } from '../design/MetricStrip';
import { BarList } from '../charts';
import { formatDateTime } from '../../lib/datetime';
import {
  formatMinutes,
  formatReading,
  isReadingStale,
  percentOf,
  r1Ceiling,
  poolGatesSends,
  r1FreeMinutes,
  r1RunState,
  r1UsedMinutes,
  readingMonthLabel,
  usageTone,
} from '../../lib/r1';

interface Source<T> {
  data: T | null;
  error: string | null;
}

function empty<T>(): Source<T> {
  return { data: null, error: null };
}

const DESCRIPTION =
  'Usage and allocation of the R1 sales role-play interviews, and the shared LiveKit ' +
  'pool they sit beside.';

function monthLabel(monthStart: string): string {
  const date = new Date(`${monthStart}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return monthStart;
  return date.toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** The two R1 reads (`GET /api/admin/r1/usage` and `/settings`, both write nothing). */
const readUsage = () => api.getR1Usage();
const readSettings = () => api.getR1Settings();

/** Both answers held for the section, and whether both are fresh; undefined unless both are held. */
function heldR1(admin: AdminCache) {
  const usage = heldAdminAnswer<R1UsageResponse>(admin, ADMIN_READS.r1Usage);
  const settings = heldAdminAnswer<R1SettingsResponse>(admin, ADMIN_READS.r1Settings);
  if (!usage || !settings) return undefined;
  return { usage: usage.data, settings: settings.data, fresh: usage.fresh && settings.fresh };
}

export function R1Section() {
  // M045 S14: a revisit shows the held figures at once (data cache, lib/query/admin.ts).
  const admin = useAdminCache();
  const [held] = useState(() => heldR1(admin));
  const [usage, setUsage] = useState<Source<R1UsageResponse>>(() =>
    held ? { data: held.usage, error: null } : empty(),
  );
  const [settings, setSettings] = useState<Source<R1SettingsResponse>>(() =>
    held ? { data: held.settings, error: null } : empty(),
  );
  const [loading, setLoading] = useState(held === undefined);

  /**
   * `fresh` (Refresh R1, Retry): always ask both, as today; else (the mount) fresh held answers are
   * enough. `keepShown`: the held figures stay on screen while they are re-read.
   */
  const read = useCallback(
    (fresh: boolean, keepShown: boolean) => {
      setLoading(true);
      if (!keepShown) {
        setUsage(empty());
        setSettings(empty());
      }
      const message = (e: unknown) =>
        e instanceof ApiError || e instanceof Error ? plainErrorText(e.message) : "Couldn't load";
      const usageDone = readAdmin(admin, ADMIN_READS.r1Usage, '', readUsage, { fresh })
        .then((data) => setUsage({ data, error: null }))
        .catch((e: unknown) => setUsage({ data: null, error: message(e) }));
      const settingsDone = readAdmin(admin, ADMIN_READS.r1Settings, '', readSettings, { fresh })
        .then((data) => setSettings({ data, error: null }))
        .catch((e: unknown) => setSettings({ data: null, error: message(e) }));
      void Promise.all([usageDone, settingsDone]).finally(() => setLoading(false));
    },
    [admin],
  );

  const load = useCallback(() => read(true, false), [read]);

  // On mount: nothing to ask while both held answers are fresh; stale ones stay shown while re-read.
  useEffect(() => {
    const now = heldR1(admin);
    if (now?.fresh) return;
    read(false, now !== undefined);
  }, [admin, read]);

  const u = usage.data;
  const s = settings.data;
  const run = s ? r1RunState(s, s.runtime ?? u?.runtime) : null;

  const ceiling = u ? r1Ceiling(u) : 0;
  const committed = u ? u.committed_minutes : 0;
  const committedPct = u ? percentOf(committed, ceiling) : null;
  const poolPct = u ? percentOf(u.guard_minutes, u.pause_line_minutes) : null;
  // The pause line gates sends only on the cloud target; elsewhere the pool is information.
  const poolGates = u ? poolGatesSends(u) : true;
  const readingStale =
    u && poolGates ? isReadingStale(u.dashboard_read_at, u.month_start) : false;

  const dash = (source: Source<unknown>, item: MetricItem): MetricItem =>
    source.error
      ? { ...item, value: '—', unit: undefined, context: "Couldn't load", title: source.error }
      : { ...item, loading: loading && source.data === null };

  const statusItem: MetricItem = settings.error
    ? { label: 'R1 status', value: '—', context: "Couldn't load", title: settings.error }
    : {
        label: 'R1 status',
        value: run ? (
          <StatusBadge tone={run.tone} className="px-2.5 py-1 text-label">
            {run.label}
          </StatusBadge>
        ) : (
          ''
        ),
        context: run?.detail,
        loading: loading && run === null,
      };

  const items: MetricItem[] = [
    statusItem,
    dash(usage, {
      label: 'R1 allowance used',
      value: u ? formatMinutes(committed) : '',
      unit: u ? `/ ${formatMinutes(ceiling)} min` : undefined,
      context: u
        ? `${u.sends_left} more ${u.sends_left === 1 ? 'send' : 'sends'} fit` +
          (committedPct !== null ? ` · ${committedPct}% committed` : '')
        : undefined,
      attention: committedPct !== null && committedPct >= 90,
    }),
    dash(usage, {
      label: 'Interviews started',
      value: u ? u.starts_admitted.toLocaleString() : '',
      context: u
        ? `${formatMinutes(u.minutes_used)} min taken · ` +
          `${formatMinutes(u.minutes_reserved)} min held`
        : undefined,
    }),
    dash(usage, {
      label: 'Shared WebRTC pool',
      value: u ? (poolPct === null ? '—' : `${poolPct}%`) : '',
      context: u
        ? `${formatMinutes(u.guard_minutes)} of ` +
          `${formatMinutes(u.pause_line_minutes)} min pause line` +
          (poolGates ? '' : ' · informational, R1 is self-hosted')
        : undefined,
      tone: poolGates ? usageTone(poolPct) : 'neutral',
      attention: poolGates && poolPct !== null && poolPct >= 75,
    }),
  ];

  return (
    <div className="space-y-6">
      <SectionHeader
        level={2}
        title="R1"
        description={DESCRIPTION}
        meta={u ? monthLabel(u.month_start) : undefined}
        actions={
          <>
            <Button variant="secondary" onClick={load}>
              Refresh R1
            </Button>
            <Link to="/admin/r1" className={buttonClass('secondary', 'md')}>
              R1 settings
            </Link>
          </>
        }
      />

      {run && run.tone === 'danger' && (
        <InlineNotice tone="danger" role="alert">
          {run.detail}
        </InlineNotice>
      )}

      <GlassPanel level="ruled" padding="none" className="overflow-hidden border-b border-line-strong">
        <MetricStrip className="-mx-4" label="R1 at a glance" hideLabel columns={4} items={items} />
      </GlassPanel>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <ChartCard
          ruled
          title="R1 allowance"
          description={
            u
              ? `Against the ${formatMinutes(ceiling)}-minute R1 allocation (the monthly cap). ` +
                'Used: R1’s own interview minutes, booked or estimated, whichever is higher. ' +
                'Held: links already sent.'
              : 'Minutes against the monthly allocation.'
          }
        >
          {usage.error ? (
            <ErrorPanel
              compact
              className="h-full min-h-40"
              message={`R1 allowance: ${usage.error}`}
              onRetry={load}
            />
          ) : (
            <BarList
              title="R1 allowance"
              data={
                u
                  ? [
                      { label: 'Used', value: r1UsedMinutes(u), tone: 'info' },
                      { label: 'Held', value: u.minutes_reserved, tone: 'warning' },
                      { label: 'Free', value: r1FreeMinutes(u), tone: 'neutral' },
                    ]
                  : []
              }
              order="none"
              categoryHeader="Part of the allowance"
              valueHeader="Minutes"
              total={ceiling}
              scale="total"
              isLoading={loading && usage.data === null}
              emptyTitle="No allowance configured"
              emptyHint="Set a monthly cap in R1 settings."
            />
          )}
        </ChartCard>

        <ChartCard
          ruled
          title="Where the pool’s minutes went"
          description="Estimated from our own records for the month, before the 15% safety margin."
        >
          {usage.error ? (
            <ErrorPanel
              compact
              className="h-full min-h-40"
              message={`WebRTC minutes: ${usage.error}`}
              onRetry={load}
            />
          ) : (
            <BarList
              title="WebRTC minutes by lane"
              data={
                u
                  ? [
                      // Three plain categories with no state: the chart cycle's first
                      // three slots, in its order (charts/theme.ts). They tell the lanes
                      // apart and mean nothing else.
                      { label: 'R1 interviews', value: u.r1_minutes, tone: 'moving' },
                      { label: 'Phone', value: u.phone_minutes, tone: 'ready' },
                      { label: 'Legacy browser', value: u.legacy_browser_minutes, tone: 'unresolved' },
                    ]
                  : []
              }
              categoryHeader="Lane"
              valueHeader="Minutes"
              isLoading={loading && usage.data === null}
              emptyTitle="No minutes recorded this month"
              emptyHint="Minutes appear here once calls or R1 interviews run."
            />
          )}
        </ChartCard>
      </div>

      {u && readingStale && u.dashboard_read_at && (
        <InlineNotice tone="warning" role="status">
          The last LiveKit dashboard reading is from {readingMonthLabel(u.dashboard_read_at)}, but
          the guard still counts it this month. Record this month’s reading in R1 settings.
        </InlineNotice>
      )}

      {u && (
        <p className="text-label text-ink-tertiary">
          {u.dashboard_read_at ? (
            <>
              LiveKit dashboard reading: {formatReading(u.dashboard_minutes)} min, read{' '}
              {formatDateTime(u.dashboard_read_at)}.{' '}
              {poolGates
                ? 'The guard never goes below it.'
                : 'It sets the shared-pool figure only; it does not limit R1 here.'}
            </>
          ) : (
            <>
              No LiveKit dashboard reading is recorded, so the guard relies on the estimate alone.
              Record a reading in R1 settings.
            </>
          )}
        </p>
      )}
    </div>
  );
}
