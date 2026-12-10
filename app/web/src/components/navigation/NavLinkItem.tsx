/**
 * NavLinkItem: accessible sidebar navigation link.
 *
 * - Uses react-router `NavLink`. The current page is a fully rounded ink pill
 *   with its text and icon in paper (sidebar B "Pill", the owner's pick of
 *   2026-12-10), and it is reflected semantically with `aria-current="page"`.
 *   Paper on ink is 16.8:1. Hover is a faint tint pill, never the only cue.
 *   The same pill at every width, so the phone drawer and the sidebar agree;
 *   the sizes change only at 1024px and wider (30px rows, 12px insets, 15px
 *   icons), where the app is drawn at 80%.
 * - Every row keeps a 1px transparent edge, so both states are one box size.
 * - Keyboard focus is an ink ring set off by a 2px desk gap: it reads around
 *   the ink pill as well as around a plain row.
 * - Renders an inline leading icon and a label; the whole row is a single
 *   link, so icon buttons never need their own accessible name.
 */

import { NavLink } from 'react-router-dom';
import type { ReactNode } from 'react';
import { cx } from '../design/cx';

export interface NavLinkItemProps {
  to: string;
  label: string;
  icon: ReactNode;
  /** True when this item must be reachable but currently out of scope. */
  end?: boolean;
  onNavigate?: () => void;
}

export function NavLinkItem({
  to,
  label,
  icon,
  end,
  onNavigate,
}: NavLinkItemProps) {
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onNavigate}
      className={({ isActive }) =>
        cx(
          'group flex h-8 items-center gap-2.5 rounded-full border border-transparent px-2.5 text-sm transition-colors duration-hover ease-out lg:h-[30px] lg:px-[11px]',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-info focus-visible:ring-offset-2 focus-visible:ring-offset-surface-tertiary',
          isActive
            ? 'bg-ink font-medium text-surface'
            : 'text-ink-secondary hover:bg-ink/[0.06] hover:text-ink',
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
        </>
      )}
    </NavLink>
  );
}
