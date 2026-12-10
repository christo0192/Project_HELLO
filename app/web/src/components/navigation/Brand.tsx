import { cx } from '../design/cx';

/**
 * Brand — authorized InterviewKickstart logo on a neutral plate + HELLO
 * wordmark.
 *
 * Rule (mission): the brand logo is NEVER CSS-inverted; it sits on its own
 * white plate (`bg-plate`) so its original colors survive on the desk. The logo file is
 * byte-identical to the authorized source
 * (`SIP dashboard/public/ik-logo.png`, md5 b3440bdbd91a65946c05928ba7f74e8a).
 */

interface BrandProps {
  /** When true (mobile top bar), hide the tagline. */
  compact?: boolean;
  /**
   * The app sidebar: at 1024px and wider a smaller plate and the wordmark alone (sidebar B, the owner's
   * pick of 2026-12-10). Below that, and on the public pages that render the brand, it is unchanged.
   */
  sidebar?: boolean;
}

export function Brand({ compact = false, sidebar = false }: BrandProps) {
  return (
    <div className={cx('flex min-w-0 items-center gap-3', sidebar && 'lg:gap-2.5')}>
      <div
        aria-hidden="true"
        className={cx(
          'flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-control border border-line-strong bg-plate',
          sidebar && 'lg:h-[30px] lg:w-[30px]',
        )}
      >
        {/* Neutral plate — original brand colors preserved, never inverted. */}
        <img
          src="/ik-logo.png"
          alt=""
          className={cx('h-7 w-7 object-contain', sidebar && 'lg:h-[23px] lg:w-[23px]')}
          draggable={false}
        />
      </div>
      <div className="min-w-0">
        <p className="truncate text-section text-ink">
          HELLO
        </p>
        {!compact && (
          // A short scope line: the full name ("Talent Workspace & Mission Control")
          // was cut to "Mission Co…". In the 232px phone drawer, beside the close
          // button, even this one is cut ("Recruiting works…"); the sidebar from
          // 1024px up leaves it out (`sidebar`).
          <p className={cx('truncate text-meta font-medium text-ink-tertiary', sidebar && 'lg:hidden')}>Recruiting workspace</p>
        )}
      </div>
    </div>
  );
}
