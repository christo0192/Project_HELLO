/**
 * The two-way control at the top of the Agents page (design 1.1 item 1, 7.1): "Christy · TA screening"
 * (today's Agents page, `/roles`) and "Lexy · AI screening" (`/roles/lexy`). Two links, the current one
 * marked `aria-current="page"`, drawn like the segmented controls of the dashboard.
 *
 * Shown only when GET /api/me says `lexy_bots: true`; otherwise it renders nothing, so the Agents page
 * looks and behaves exactly as before. It lives outside the folders `lib/r1-no-christy.test.ts` scans,
 * because it names Christy.
 */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '../design';
import { useAuthMe } from '../../lib/auth';
import { lexyBotsEnabledFor } from '../../lib/lexy-bots';
import { usePrefetchIntent } from '../../lib/query/intent';
// The registry itself, not route-prefetch.ts: the app shell loads every entry; this file adds no import of them.
import { routePrefetchTask } from '../../lib/query/route-registry';
import { useAppQueryClient, useQueryPrefix } from '../../lib/query/scope';
import type { MeResponse } from '../../types';

export type AgentsLane = 'christy' | 'lexy';

const LANES: Array<{ lane: AgentsLane; to: string; label: string }> = [
  { lane: 'christy', to: '/roles', label: 'Christy · TA screening' },
  { lane: 'lexy', to: '/roles/lexy', label: 'Lexy · AI screening' },
];

export function AgentsLaneSwitch({ current, className }: { current: AgentsLane; className?: string }) {
  const me = useAuthMe();
  if (!lexyBotsEnabledFor(me)) return null;
  return (
    <nav aria-label="Agents" className={className}>
      <ul className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-control border border-[var(--control)] bg-surface p-0.5">
        {LANES.map(({ lane, to, label }) => (
          <li key={lane} className="shrink-0">
            <LaneLink to={to} label={label} selected={lane === current} me={me} />
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** One side of the control; hovering or focusing the other side warms its page, as a sidebar link does. */
function LaneLink({ to, label, selected, me }: { to: string; label: string; selected: boolean; me: MeResponse | null }) {
  const { client } = useAppQueryClient();
  const prefix = useQueryPrefix();
  const task = useMemo(
    () => (selected ? undefined : routePrefetchTask(to, { client, prefix, me })),
    [selected, to, client, prefix, me],
  );
  const intent = usePrefetchIntent(task);
  return (
    <Link
      to={to}
      aria-current={selected ? 'page' : undefined}
      {...(task ? intent : {})}
      className={cx(
        'inline-flex h-[30px] items-center whitespace-nowrap rounded-evidence px-3 text-label font-medium transition-colors duration-hover ease-out max-sm:h-11',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-inset',
        selected ? 'bg-info text-surface focus-visible:ring-surface' : 'text-ink-secondary hover:bg-surface-secondary hover:text-ink focus-visible:ring-ink',
      )}
    >
      {label}
    </Link>
  );
}
