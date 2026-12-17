import { cx } from '../design/cx';

/**
 * Brand — the HIKU logo, "the bolt" (the owner's pick of 2026-12-17): the bar of the H slides out
 * like a door bolt, in the candidate's colour.
 *
 * Drawn inline, not as an image: the letters take the text colour, so a forced-colours theme repaints
 * them and they never vanish on a dark canvas. The bolt keeps its terracotta everywhere.
 * The browser tab icon (`public/favicon.svg`) is the H alone, from the same paths.
 */

const LOGO_H = 'M90 96H172V416H90ZM268 96H350V206H268ZM268 306H350V416H268Z';
const LOGO_BOLT = 'M182 216H424V296H182Z';
const LOGO_IKU =
  'M607.13 416H454.92V360.53H496.18V151.47H454.92V96H607.13V151.47H565.87V360.53H607.13ZM871.57 416 786.76 276.63 745.04 327.06V416H675.35V96H745.04V186.32V248.21H747.79L793.17 186.32L865.15 96H944.01L836.27 227.58L953.63 416ZM1002.6 96H1070.45V292.22Q1070.45 314.68 1076.18 329.58Q1081.91 344.48 1094.75 352.05Q1107.59 359.61 1128.22 359.61Q1148.85 359.61 1161.46 352.05Q1174.06 344.48 1180.02 329.58Q1185.98 314.68 1185.98 292.22V96H1253.83V284.88Q1253.83 332.1 1241.46 362.36Q1229.08 392.62 1201.57 407.06Q1174.06 421.5 1128.22 421.5Q1082.37 421.5 1054.87 407.06Q1027.36 392.62 1014.98 362.36Q1002.6 332.1 1002.6 284.88Z';

interface BrandProps {
  /** When true (mobile top bar), a smaller logo without the scope line. */
  compact?: boolean;
  /** The app sidebar: at 1024px and wider the logo stands alone, without the scope line. */
  sidebar?: boolean;
}

export function Brand({ compact = false, sidebar = false }: BrandProps) {
  return (
    // The colour sits on the wrapper: an SVG takes its parent's forced colour, not its own class.
    <div className="min-w-0 text-ink">
      <svg
        role="img"
        aria-label="HIKU"
        viewBox="90 96 1164 326"
        className={cx('inline-block w-auto align-top', compact ? 'h-[22px]' : sidebar ? 'h-7' : 'h-8')}
      >
        <path fill="currentColor" d={LOGO_H} />
        <path className="fill-voice-mark" d={LOGO_BOLT} />
        <path fill="currentColor" d={LOGO_IKU} />
      </svg>
      {!compact && (
        <p className={cx('mt-1.5 truncate text-meta font-medium text-ink-tertiary', sidebar && 'lg:hidden')}>
          Recruiting workspace
        </p>
      )}
    </div>
  );
}
