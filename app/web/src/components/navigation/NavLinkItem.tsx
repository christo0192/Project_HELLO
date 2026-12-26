/**
 * NavLinkItem: accessible sidebar navigation link.
 *
 * - Uses react-router `NavLink`. The current page is a fully rounded pill in
 *   the terracotta accent with its text and icon in white (sidebar B "Pill",
 *   the owner's pick of 2026-12-10, in the colours of theme Option B, his pick
 *   of 2026-12-13), and it is reflected semantically with `aria-current="page"`.
 *   White on terracotta is 3.12:1, the owner's recorded exception ("white
 *   text, as pictured"). Hover is a faint tint pill, never the only cue.
 *   The same pill at every width, so the phone drawer and the sidebar agree;
 *   the sizes change only at 1024px and wider (30px rows, 12px insets, 15px
 *   icons), where the app is drawn at 80%.
 * - Every row keeps a 1px transparent edge, so both states are one box size.
 * - Keyboard focus, 2px on screen at any scale, in INK, not the accent: the
 *   ring sits on the desk, where terracotta is 2.59:1 and ink 13.81:1 (the
 *   3:1 a focus indicator needs):
 *   - on the pill, an ink ring outside it set off by a desk gap, 2px as drawn
 *     (2.5px at 1024px and wider, where the app is drawn at 0.8), so the ring
 *     reads apart from the fill;
 *   - on a plain row, an ink ring inside the row's own box with no gap. The
 *     rows stand 2px apart, so an outer ring on the row beside the pill would
 *     cover that gap and land its whole width on the fill.
 * - Renders an inline leading icon and a label; the whole row is a single
 *   link, so icon buttons never need their own accessible name.
 * - M045 S14: `onIntent`, when given, warms the route (its chunk and first read) after 100 ms of hover
 *   or keyboard focus, through the prefetch guard (lib/query/intent.ts: at most four at once, none on a
 *   touch device or under saveData). Nothing visible changes.
 */

import { NavLink } from 'react-router-dom';
import type { ReactNode } from 'react';
import { cx } from '../design/cx';
import { usePrefetchIntent } from '../../lib/query/intent';

export interface NavLinkItemProps {
  to: string;
  label: string;
  icon: ReactNode;
  /** True when this item must be reachable but currently out of scope. */
  end?: boolean;
  /** Things waiting behind this link (M067). 0 or absent: nothing is drawn and the name stays the label. */
  count?: number;
  /** What the count means, for somebody who hears it: "2 sources to review". */
  countLabel?: string;
  onNavigate?: () => void;
  /** Warm the route before it is opened (see above). */
  onIntent?: () => Promise<unknown> | void;
}

export function NavLinkItem({
  to,
  label,
  icon,
  end,
  count = 0,
  countLabel,
  onNavigate,
  onIntent,
}: NavLinkItemProps) {
  const intent = usePrefetchIntent(onIntent);
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onNavigate}
      {...(onIntent ? intent : {})}
      className={({ isActive }) =>
        cx(
          'group flex h-8 items-center gap-2.5 rounded-full border border-transparent px-2.5 text-sm transition-colors duration-hover ease-out lg:h-[30px] lg:px-[11px]',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-ink',
          isActive
            ? 'bg-info font-medium text-surface focus-visible:ring-offset-2 focus-visible:ring-offset-surface-tertiary lg:focus-visible:ring-offset-[2.5px]'
            : 'text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:ring-inset focus-visible:ring-offset-0',
        )
      }
    >
      {({ isActive }) => (
        <>
          <span
            aria-hidden="true"
            className={cx(
              'flex h-4 w-4 items-center justify-center transition-colors duration-hover lg:h-[15px] lg:w-[15px] [&>svg]:h-full [&>svg]:w-full',
              isActive ? 'text-surface' : 'text-ink-tertiary group-hover:text-ink-secondary',
            )}
          >
            {icon}
          </span>
          <span className="truncate">{label}</span>
          {count > 0 && (
            <>
              <span
                aria-hidden="true"
                className="ml-auto min-w-5 shrink-0 rounded-chip border border-line-strong bg-surface px-1.5 text-center text-meta font-medium tabular-nums text-ink"
              >
                {count > 99 ? '99+' : count}
              </span>
              <span className="sr-only">{`, ${countLabel ?? count}`}</span>
            </>
          )}
        </>
      )}
    </NavLink>
  );
}
