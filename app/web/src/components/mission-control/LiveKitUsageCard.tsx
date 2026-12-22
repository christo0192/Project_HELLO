/**
 * Mission Control > Overview: LiveKit Cloud usage this month (0232).
 *
 * One admin read, `GET /api/admin/livekit-usage`, through the data cache like
 * the other admin reads (lib/query/admin.ts): a held answer paints at once,
 * Retry always asks again. Two meters, WebRTC first, each with its share of the
 * plan's allowance and its month-end pace; the bar takes that meter's level
 * (ok neutral, warn warning, alert and over error).
 *
 * The figures are estimates from our own call records, and the card says so.
 * A failed read, or an `unavailable` answer, says "could not be checked" with a
 * Retry: a broken meter must never read as a low one. A 404 draws nothing
 * (spec A6: an API older than this route, during the deploy gap). Nothing is
 * stopped at 100 %.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { ADMIN_READS, heldAdminAnswer, readAdmin, useAdminCache } from '../../lib/query/admin';
import {
  formatMinutes,
  formatPercent,
  isUsageOk,
  meterLevel,
  planLine,
  projectionLine,
} from '../../lib/livekitUsage';
import type {
  LiveKitUsageLevel,
  LiveKitUsageMeter,
  LiveKitUsageMeterName,
  LiveKitUsageOk,
  LiveKitUsageResponse,
} from '../../lib/livekitUsage';
import { ChartCard, ErrorPanel, LoadingPanel } from '../design';

const TITLE = 'LiveKit Cloud usage this month';

const UNAVAILABLE_TEXT =
  'LiveKit Cloud usage could not be checked. Try again in a minute. If this stays, the usage read is broken.';

const FOOTNOTE =
  "Estimated from our own call records, not read from LiveKit. In December 2026 it was within 2% of LiveKit's " +
  'dashboard. The month follows UTC and resets at 05:30 IST on the 1st. Warnings start at 70% and 90%. ' +
  'Nothing is stopped at 100%.';

const FILL: Record<LiveKitUsageLevel, string> = {
  ok: 'bg-ink-muted',
  warn: 'bg-warning',
  alert: 'bg-error',
  over: 'bg-error',
};

const METERS: ReadonlyArray<{ name: LiveKitUsageMeterName; label: string }> = [
  { name: 'webrtc', label: 'WebRTC minutes' },
  { name: 'sip', label: 'SIP (phone-line) minutes' },
];

type View =
  | { kind: 'loading' }
  | { kind: 'ok'; answer: LiveKitUsageOk }
  | { kind: 'unavailable' }
  /** 404 (spec A6): the API is older than this route (deploy gap); the card is not drawn. */
  | { kind: 'absent' };

function statusOf(error: unknown): unknown {
  return error !== null && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
}

function viewOf(answer: unknown): View {
  return isUsageOk(answer) ? { kind: 'ok', answer } : { kind: 'unavailable' };
}

function MeterRow({
  label,
  meter,
  level,
}: {
  label: string;
  meter: LiveKitUsageMeter;
  level: LiveKitUsageLevel;
}) {
  const width = Math.max(0, Math.min(100, meter.percent));
  return (
    <div data-livekit-meter-level={level}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm font-medium text-ink">{label}</p>
        <p className="text-sm tabular-nums text-ink-secondary">
          {`${formatMinutes(meter.used_minutes)} of ${formatMinutes(meter.allowance_minutes)} (${formatPercent(meter.percent)})`}
        </p>
      </div>
      <div aria-hidden="true" className="mt-2 h-2 w-full overflow-hidden rounded-full bg-ink/[0.08]">
        <div className={`h-full rounded-full ${FILL[level]}`} style={{ width: `${width}%` }} />
      </div>
      <p className="mt-1.5 text-label text-ink-tertiary">{projectionLine(meter.projected_percent)}</p>
    </div>
  );
}

export function LiveKitUsageCard() {
  const admin = useAdminCache();
  const [view, setView] = useState<View>(() => {
    const held = heldAdminAnswer<LiveKitUsageResponse>(admin, ADMIN_READS.livekitUsage);
    return held ? viewOf(held.data) : { kind: 'loading' };
  });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const read = useCallback(
    (fresh: boolean) => {
      void readAdmin(admin, ADMIN_READS.livekitUsage, '', () => api.getLiveKitUsage(), { fresh })
        .then((answer) => {
          if (alive.current) setView(viewOf(answer));
        })
        .catch((error: unknown) => {
          if (alive.current) setView(statusOf(error) === 404 ? { kind: 'absent' } : { kind: 'unavailable' });
        });
    },
    [admin],
  );

  // On mount: a fresh held answer is enough; a stale one stays shown while it is read again.
  useEffect(() => {
    const held = heldAdminAnswer<LiveKitUsageResponse>(admin, ADMIN_READS.livekitUsage);
    if (held?.fresh) return;
    read(false);
  }, [admin, read]);

  const retry = useCallback(() => {
    setView({ kind: 'loading' });
    read(true);
  }, [read]);

  if (view.kind === 'absent') return null;

  if (view.kind === 'loading') {
    return (
      <ChartCard ruled title={TITLE}>
        <LoadingPanel compact label="Loading LiveKit Cloud usage…" />
      </ChartCard>
    );
  }

  if (view.kind === 'unavailable') {
    return (
      <ChartCard ruled title={TITLE} tabIndex={-1}>
        <ErrorPanel compact message={<span>{UNAVAILABLE_TEXT}</span>} onRetry={retry} retryLabel="Retry" />
      </ChartCard>
    );
  }

  const answer = view.answer;
  const browserMinutes = answer.webrtc.browser_minutes;
  return (
    <ChartCard ruled title={TITLE} meta={<span className="text-label text-ink-tertiary">{planLine(answer.plan_label)}</span>}>
      <div className="space-y-5" data-livekit-usage-level={answer.level}>
        {METERS.map(({ name, label }) => (
          <MeterRow key={name} label={label} meter={answer[name]} level={meterLevel(answer, name)} />
        ))}
        <p className="text-sm tabular-nums text-ink-secondary">
          {`Calls on LiveKit Cloud: ${formatMinutes(answer.cloud_calls)}`}
        </p>
        {typeof browserMinutes === 'number' && browserMinutes > 0 && (
          <p className="text-label text-ink-secondary">
            {`Includes ${formatMinutes(browserMinutes)} WebRTC minutes from browser interviews.`}
          </p>
        )}
        <p className="text-label text-ink-tertiary">{FOOTNOTE}</p>
      </div>
    </ChartCard>
  );
}
