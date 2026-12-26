/**
 * Mission Control — Funnel (observability, 0090 / PR2).
 *
 * Data: GET /api/admin/funnel/summary (stored rollup → totals + step
 * conversions + per-day series) and GET /api/admin/funnel/failures (the
 * unified failure taxonomy). Counts, sanitized codes and opaque ids only —
 * the views/rollup carry no PII by construction, so none is rendered.
 *
 * The rollup is refreshed by a background loop (off by default) OR on demand:
 * "Recompute" calls POST /api/admin/funnel/refresh, so an operator can
 * populate/refresh the funnel without waiting for the loop.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { plainErrorText } from '../../lib/api-error-copy';
import { areaKeys } from '../../lib/query/keys';
import { ADMIN_READS, adminReadRoots, heldAdminAnswer, invalidateKeys, readAdmin, useAdminCache } from '../../lib/query/admin';
import type { AdminCache } from '../../lib/query/admin';
import type { FunnelSummaryResponse, FunnelFailuresResponse } from '../../types';
import {
  Button,
  EmptyPanel,
  ErrorPanel,
  LoadingPanel,
  SectionHeader,
  StatusBadge,
  TBody,
  THead,
  Table,
  Td,
  Th,
  Tr,
} from '../design';
import { countTone, figureToneClass, type FigureTone } from '../design/tones';
import { formatDateTime } from './statusMeta';

function pct(r: number | null): string {
  return r == null ? '—' : `${(r * 100).toFixed(0)}%`;
}

/** A low conversion is worth a second look. It is not a fault on our side, so not crimson. */
function convTone(r: number | null): 'success' | 'neutral' | 'warning' {
  if (r == null) return 'neutral';
  if (r >= 0.6) return 'success';
  if (r >= 0.3) return 'neutral';
  return 'warning';
}

/** The two funnel reads (`GET /api/admin/funnel/summary`, which may refresh the roll-up first, and `/failures`). */
const readSummary = () => api.getFunnelSummary();
const readFailures = () => api.listFunnelFailures();

/** Both answers held for the section, and whether both are fresh; undefined unless both are held. */
function heldFunnel(admin: AdminCache) {
  const summary = heldAdminAnswer<FunnelSummaryResponse>(admin, ADMIN_READS.funnelSummary);
  const failures = heldAdminAnswer<FunnelFailuresResponse>(admin, ADMIN_READS.funnelFailures);
  if (!summary || !failures) return undefined;
  return { summary: summary.data, failures: failures.data, fresh: summary.fresh && failures.fresh };
}

export function FunnelSection() {
  // M045 S14: a revisit shows the held funnel at once (data cache, lib/query/admin.ts).
  const admin = useAdminCache();
  const [held] = useState(() => heldFunnel(admin));
  const [summary, setSummary] = useState<FunnelSummaryResponse | null>(held?.summary ?? null);
  const [failures, setFailures] = useState<FunnelFailuresResponse | null>(held?.failures ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [recomputing, setRecomputing] = useState(false);
  const [recomputeError, setRecomputeError] = useState<string | null>(null);

  const loadGen = useRef(0);
  /**
   * `fresh` (Refresh, Retry, after Recompute): always ask both, as today; else (the mount) fresh held
   * answers are enough. `keepShown`: the held funnel stays on screen while it is re-read.
   */
  const read = useCallback(
    (fresh: boolean, keepShown: boolean) => {
      const gen = ++loadGen.current;
      setLoadError(null);
      if (!keepShown) {
        setSummary(null);
        setFailures(null);
      }
      Promise.all([
        readAdmin(admin, ADMIN_READS.funnelSummary, '', readSummary, { fresh }),
        readAdmin(admin, ADMIN_READS.funnelFailures, '', readFailures, { fresh }),
      ])
        .then(([s, f]) => {
          if (gen !== loadGen.current) return;
          setSummary(s);
          setFailures(f);
        })
        .catch((e: ApiError) => {
          if (gen !== loadGen.current) return;
          setSummary(null);
          setFailures(null);
          setLoadError(`The funnel couldn't load. ${plainErrorText(e.message)}`);
        });
    },
    [admin],
  );

  const load = useCallback(() => read(true, false), [read]);

  // On mount: nothing to ask while both held answers are fresh; stale ones stay shown while re-read.
  useEffect(() => {
    const now = heldFunnel(admin);
    if (now?.fresh) return;
    read(false, now !== undefined);
  }, [admin, read]);

  const recompute = useCallback(() => {
    setRecomputing(true);
    setRecomputeError(null);
    api
      .refreshFunnel(30)
      .then(() => {
        // The rollup was recomputed: every funnel figure held anywhere is stale (the Dashboard's
        // funnel and KPIs read the same rollup), then this section re-reads, as today.
        void invalidateKeys(admin, [
          ...adminReadRoots(admin, ADMIN_READS.funnelSummary, ADMIN_READS.funnelFailures),
          areaKeys.funnel(admin.prefix),
          areaKeys.dashboard(admin.prefix),
        ]);
        load();
      })
      .catch((e: ApiError) => setRecomputeError(e.message))
      .finally(() => setRecomputing(false));
  }, [admin, load]);

  if (loadError && !summary) {
    return <ErrorPanel message={loadError} onRetry={load} />;
  }
  if (!summary || !failures) {
    return <LoadingPanel label="Loading funnel…" />;
  }

  const t = summary.totals;
  const c = summary.conversions;
  // The reference-check step is HR's, and until that tracking is wired a 0 here
  // would read as nobody getting there. Unknown is a dash, as on the Dashboard.
  const untracked = summary.meta?.hr_tracking_configured === false;
  const stages: Array<{ label: string; value: number; conv: number | null; untracked?: boolean }> = [
    { label: 'Entered parser', value: t.entered_parse, conv: null },
    { label: 'Parsed OK', value: t.parsed_ok, conv: t.entered_parse > 0 ? t.parsed_ok / t.entered_parse : null },
    { label: 'Dialed', value: t.dialed, conv: c.parse_to_dial },
    { label: 'Connected', value: t.connected, conv: c.dial_to_connect },
    { label: 'Consent passed', value: t.consent_passed, conv: c.connect_to_consent },
    { label: 'Answered ≥1', value: t.answered_ge1, conv: c.consent_to_answered },
    { label: 'Scored', value: t.scored, conv: c.answered_to_scored },
    { label: 'Qualified', value: t.qualified, conv: c.scored_to_qualified },
    { label: 'Reached reference check', value: t.reached_reference_check, conv: c.qualified_to_reference_check, untracked },
  ];

  const dropBuckets: Array<{ label: string; value: number; tone: FigureTone }> = [
    { label: 'Needs manual review', value: t.needs_review, tone: 'warning' },
    // A resume with no readable text counts here as well as a parser fault, so this is
    // not shown to be ours, and it is the same kind of event as the Ashby row above it.
    { label: 'Parse failed', value: t.parse_failed, tone: 'warning' },
    { label: 'Dropped at consent', value: t.consent_dropped, tone: 'closed' },
    { label: 'Disqualified', value: t.disqualified, tone: 'closed' },
    { label: 'Borderline', value: t.on_hold, tone: 'warning' },
    { label: 'Human review', value: t.human_review, tone: 'warning' },
  ];

  const totalMinutes = Math.round(t.total_call_seconds / 60);
  const avgMinsPerConnect = t.connects_total > 0 ? (t.total_call_seconds / t.connects_total / 60).toFixed(1) : '—';
  const isEmpty = t.entered_parse === 0 && summary.series.length === 0;
  // When the figures were last checked. `refreshed_at` only moves when a figure changed, so it is the
  // fallback for an API that does not say (or could not read) the check's own time.
  const refreshedAt = (summary.meta?.rollup_freshness_known ? summary.meta.rollup_refreshed_at : null) ?? summary.refreshed_at;

  return (
    <div className="space-y-5">
      <SectionHeader
        level={2}
        title="Funnel"
        description={`Candidate funnel from resume parse to reference check, ${summary.range.from} → ${summary.range.to}. Derived from operational data; counts only, no PII.`}
        actions={
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={load}>
              Refresh
            </Button>
            <Button size="sm" variant="primary" onClick={recompute} disabled={recomputing}>
              {recomputing ? 'Recomputing…' : 'Recompute'}
            </Button>
          </div>
        }
      />

      {recomputeError ? (
        <p className="px-1 text-xs text-error-text" role="alert">
          Recompute failed: {recomputeError}
        </p>
      ) : null}

      {isEmpty ? (
        <EmptyPanel
          title="No funnel data yet"
          hint="The rollup has not been computed for this window. Click Recompute to populate it (or enable the background refresh loop)."
        />
      ) : (
        <>
          {/* Stat strip */}
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-y border-line-strong py-3 sm:grid-cols-4">
            {[
              { k: 'Total call minutes', v: String(totalMinutes) },
              { k: 'Avg mins / connect', v: String(avgMinsPerConnect) },
              { k: 'Attempts', v: String(t.attempts_total) },
              { k: 'Connects', v: String(t.connects_total) },
            ].map((s) => (
              <div key={s.k}>
                <p className="form-label">{s.k}</p>
                <p className="tabular-nums text-lg font-semibold text-ink">{s.v}</p>
              </div>
            ))}
          </div>

          <Table bare flush caption="Funnel stages with step-to-step conversion" maxHeight="30rem">
            <THead>
              <Tr>
                <Th>Stage</Th>
                <Th>Count</Th>
                <Th>Step conversion</Th>
              </Tr>
            </THead>
            <TBody>
              {stages.map((s) => (
                <Tr key={s.label}>
                  <Td className="text-ink">{s.label}</Td>
                  <Td className="tabular-nums text-ink">{s.untracked ? '—' : s.value}</Td>
                  <Td>
                    {s.untracked ? (
                      <span className="text-ink-tertiary">Not tracked yet</span>
                    ) : s.conv == null ? (
                      <span className="text-ink-tertiary">—</span>
                    ) : (
                      <StatusBadge tone={convTone(s.conv)}>{pct(s.conv)}</StatusBadge>
                    )}
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>

          {/* Disqualification / drop buckets */}
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-y border-line-strong py-3 sm:grid-cols-3">
            {dropBuckets.map((b) => (
              <div key={b.label}>
                <p className="form-label">{b.label}</p>
                <p className={`tabular-nums text-base font-semibold ${figureToneClass(countTone(b.value, b.tone))}`}>
                  {b.value}
                </p>
              </div>
            ))}
          </div>

          {/* Failure taxonomy */}
          <SectionHeader
            level={3}
            title="Failures by stage"
            description={`Pipeline failures grouped by stage and sanitized code (${failures.range.from} → ${failures.range.to}).`}
          />
          {failures.truncated ? (
            <p className="px-1 text-xs text-ink-secondary" role="status">
              Showing the most recent {failures.recent.length}+ failures in the window — counts are a lower bound. Narrow the date range for exact totals.
            </p>
          ) : null}
          {failures.groups.length === 0 ? (
            <EmptyPanel title="No failures recorded" hint="Nothing has failed in the fetched window." />
          ) : (
            <Table bare flush caption="Failure taxonomy — stage, code, count" maxHeight="24rem">
              <THead>
                <Tr>
                  <Th>Stage</Th>
                  <Th>Code</Th>
                  <Th>Count</Th>
                </Tr>
              </THead>
              <TBody>
                {failures.groups.map((g) => (
                  <Tr key={`${g.stage}:${g.code}`}>
                    <Td className="text-ink">{g.stage}</Td>
                    <Td>
                      <span className="inline-block rounded-md bg-surface-tertiary px-1.5 py-0.5 text-xs text-ink">
                        {g.code}
                      </span>
                    </Td>
                    <Td className="tabular-nums text-ink">{g.count}</Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
          )}

          <p className="px-1 pt-1 text-xs text-ink-tertiary" role="status">
            Rollup last refreshed: {refreshedAt ? formatDateTime(refreshedAt) : 'never'} · {summary.series.length} day(s) in window.
          </p>
        </>
      )}
    </div>
  );
}
