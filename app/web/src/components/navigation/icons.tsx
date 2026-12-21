/**
 * HIKU navigation icon set — inline SVG (no icon dependency).
 *
 * All icons inherit `currentColor`, are `aria-hidden`, and use
 * `strokeWidth={2}` round-capped strokes to match the restrained
 * design system. Icons are decorative; every interactive element
 * carries its own accessible name.
 */

interface IconProps {
  className?: string;
}

function base(className?: string) {
  return {
    className,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
    focusable: false as const,
  };
}

export function DashboardIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <rect x="3" y="3" width="7" height="9" rx="1.5" />
      <rect x="14" y="3" width="7" height="5" rx="1.5" />
      <rect x="14" y="12" width="7" height="9" rx="1.5" />
      <rect x="3" y="16" width="7" height="5" rx="1.5" />
    </svg>
  );
}

/** A video camera: R1 is the recorded interview. */
export function InterviewIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <rect x="3" y="6" width="13" height="12" rx="2" />
      <path d="m16 10.5 5-3v9l-5-3" />
    </svg>
  );
}

export function UsersIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

export function BriefcaseIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

export function ShieldIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  );
}

export function MenuIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </svg>
  );
}

export function CloseIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

export function SunIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

export function MoonIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  );
}

export function LogOutIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5" />
      <path d="M21 12H9" />
    </svg>
  );
}

export function ArrowLeftIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M19 12H5" />
      <path d="m12 19-7-7 7-7" />
    </svg>
  );
}

/**
 * Calendar — the phone screening schedule.
 *
 * Drawn from the same primitives as the rest of the set rather than fetched
 * from an icon service: this app ships no external icon or logo requests, and
 * a calendar is four strokes. It is decorative and `aria-hidden` like its
 * siblings; the nav item's own text is the accessible name.
 */
export function CalendarIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M3 10h18" />
      <path d="M8 3v4" />
      <path d="M16 3v4" />
    </svg>
  );
}

/**
 * Linked nodes — an integration: Ashby Live Jobs, where the Ashby
 * connection is operated.
 *
 * Two nodes on the left joined to one on the right, so it reads as "things
 * connected" rather than as a share or a network diagram. The connectors stop
 * at each circle's edge instead of running to its centre, which keeps the
 * strokes from doubling up inside the nodes at 16px. Decorative and
 * `aria-hidden` like every sibling; the nav item's text is its name.
 */
export function IntegrationIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="12" r="3" />
      <path d="M8.7 7.3 15.3 10.7" />
      <path d="M8.7 16.7 15.3 13.3" />
    </svg>
  );
}

/**
 * A rising line on an axis: Business impact, what happened after Christy.
 * Decorative and `aria-hidden` like every sibling; the nav item's text is its name.
 */
export function ImpactIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M4 4v16h16" />
      <path d="m8 15 3.5-4 3 2.5L19 8" />
    </svg>
  );
}

/**
 * A balance: Calibration, our bot's verdict weighed against the TA's decision.
 * Decorative and `aria-hidden` like every sibling; the nav item's text is its name.
 */
export function CalibrationIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M12 4v16" />
      <path d="M8 20h8" />
      <path d="M5 7h14" />
      <path d="m5 7-3 6a3 3 0 0 0 6 0z" />
      <path d="m19 7-3 6a3 3 0 0 0 6 0z" />
    </svg>
  );
}

/** A speech bubble: the Ask Hiku chat (M047). */
export function ChatIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H9l-5 4v-4.5z" />
    </svg>
  );
}

/** A bell: the bucket notifications. */
export function BellIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9z" />
      <path d="M10 20a2 2 0 0 0 4 0" />
    </svg>
  );
}

/** A tray: a candidate bucket. */
export function BucketIcon({ className }: IconProps) {
  return (
    <svg {...base(className)}>
      <path d="M3.5 8h17l-1.7 11a1.5 1.5 0 0 1-1.5 1.3H6.7a1.5 1.5 0 0 1-1.5-1.3z" />
      <path d="M8 8V6.5A1.5 1.5 0 0 1 9.5 5h5A1.5 1.5 0 0 1 16 6.5V8" />
    </svg>
  );
}
