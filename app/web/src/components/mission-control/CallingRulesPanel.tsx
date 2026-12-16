/**
 * CallingRulesPanel: the two calling switches at the top of Ashby Live Jobs (0208).
 *
 *   Cold calling (New Lead)       People added to New Lead are called by the job's cold bot.
 *   Warm calling (Hello Christy)  Hello Christy is called only by the job's warm bot.
 *
 * Each row shows its state as text ("On" / "Off"), when it last changed and what it does now,
 * always visible. An admin turns a switch on or off through a confirmation that quotes the real
 * counts (live jobs that will and will not call, people already queued). Anyone else reads the
 * same text with no button. Keyboard: the action is an ordinary button; the confirmation well
 * takes Escape. The panel reads nothing itself: `usePhoneRouting` (usePhoneRouting.ts) is shared with the
 * per-job pickers so the page makes one read.
 */
import { useState } from 'react';
import { GlassPanel, InlineNotice, SectionHeader, StatusBadge, cx } from '../design';
import { ConfirmButton } from './ConfirmButton';
import type { PhoneRoutingState } from './usePhoneRouting';
import {
  LANE_TITLE,
  routingErrorCopy,
  setRoutingSwitch,
  switchConfirmation,
  switchLine,
  switchState,
  type Lane,
  type RoutingJob,
} from '../../lib/phone-routing';

export interface CallingRulesPanelProps {
  state: PhoneRoutingState;
  canEdit: boolean;
  /** The job's display name (Ashby title or mapping label). */
  jobName: (job: RoutingJob) => string;
  className?: string;
}

const LANES: Lane[] = ['cold', 'warm'];

export function CallingRulesPanel({ state, canEdit, jobName, className }: CallingRulesPanelProps) {
  const { routing, status, reload } = state;
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  async function flip(which: Lane, on: boolean) {
    if (!routing || !routing.available) return;
    setError(null);
    setSaved(null);
    try {
      await setRoutingSwitch(which, on, routing.control.version);
      setSaved(`${LANE_TITLE[which]} is now ${on ? 'on' : 'off'}.`);
    } catch (e) {
      setError(routingErrorCopy(e));
    } finally {
      await reload();
    }
  }

  return (
    <GlassPanel as="section" level="ruled" className={className} aria-labelledby="calling-rules-title">
      <SectionHeader
        level={2}
        title={<span id="calling-rules-title">Calling rules</span>}
        description="Who is called, and by which bot. These apply to every live job."
      />
      {status === 'loading' && !routing && <p className="mt-3 text-sm text-ink-secondary">Loading calling rules…</p>}
      {status === 'error' && !routing && (
        <InlineNotice tone="danger" role="alert" className="mt-3">
          Calling rules could not load. Reload the page to try again.
        </InlineNotice>
      )}
      {routing && !routing.available && (
        <InlineNotice tone="neutral" className="mt-3">
          {routing.reason === 'database_not_ready'
            ? 'Calling rules are not set up in the database yet. Calls follow today’s rules.'
            : 'Calling rules could not load. Calls follow the last saved rules.'}
        </InlineNotice>
      )}
      {routing?.available && !routing.lanesEnabled && (
        <InlineNotice tone="neutral" className="mt-3">
          The server switch for calling rules is off: New Lead is not imported and the rules below cannot be changed.
        </InlineNotice>
      )}
      {error && (
        <InlineNotice tone="danger" role="alert" className="mt-3">
          {error}
        </InlineNotice>
      )}
      <div role="status" className={saved ? 'mt-3' : undefined}>
        {saved && (
          <InlineNotice tone="success" role="none">
            {saved}
          </InlineNotice>
        )}
      </div>
      {routing?.available && (
        <ul className="mt-2 divide-y divide-glass-ring">
          {LANES.map((which) => {
            const on = routing.control[which].on;
            const state = switchState(which, routing.control);
            return (
              <li
                key={which}
                className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between"
                data-testid={`calling-rule-${which}`}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-ink">{LANE_TITLE[which]}</h3>
                    <StatusBadge tone={on ? 'success' : 'neutral'}>{state}</StatusBadge>
                  </div>
                  <p className="mt-1 text-sm text-ink-secondary">{switchLine(which, routing.control)}</p>
                </div>
                {canEdit && (
                  <ConfirmButton
                    quiet
                    triggerSize="lg"
                    className={cx('sm:shrink-0')}
                    variant={on ? 'danger' : 'secondary'}
                    label={on ? `Turn off ${which} calling` : `Turn on ${which} calling`}
                    confirmLabel={on ? 'Turn off' : 'Turn on'}
                    disabled={!routing.lanesEnabled}
                    summary={switchConfirmation(which, !on, routing, jobName)}
                    onConfirm={() => flip(which, !on)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </GlassPanel>
  );
}
