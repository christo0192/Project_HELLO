import '@fontsource-variable/figtree/wght.css';
import '../../styles/r1-book-lexy.css';
import { useRef, type ReactNode } from 'react';
import type { R1BookOrbMode } from '../../lib/r1/r1-book-orb';
import { R1BookOrb } from './R1BookOrb';
import { R1Brand } from './R1Screens';

interface R1BookShellProps {
  /**
   * `form`: Lexy's panel carries the page's heading and introduction beside the form.
   * `card`: the panel is the orb alone, and the outcome or the booking sits beside it.
   */
  layout: 'form' | 'card';
  /** How Lexy's orb looks (`r1BookOrbMode` of the page's facts). */
  orb: R1BookOrbMode;
  /** The panel's eyebrow, heading and introduction (layout `form`); the page's own copy. */
  intro?: ReactNode;
  children: ReactNode;
}

/**
 * The chrome of the two public booking pages, `/book` and `/book/manage` ("Same Lexy",
 * owner-approved 2026-12-07; light since theme Option B, 2026-12-13): Figtree, terracotta as the one accent.
 *
 * On a laptop, Lexy's panel (the brand, her orb and, on the form, the heading and introduction) is
 * sticky on the left and the page's content is on the right. On a phone the panel is a compact
 * header with a small orb beside the heading. The look lives in r1-book-lexy.css, scoped to
 * `.r1-lexy`, so every other candidate page (R1Shell: the join page, the browser interview) looks
 * exactly as before.
 *
 * Reading order stays the page's: the brand, then the heading and introduction, then the form or
 * the outcome. The orb is decoration (R1BookOrb): aria-hidden and never focusable.
 */
export function R1BookShell({ layout, orb, intro, children }: R1BookShellProps) {
  const rootRef = useRef<HTMLElement | null>(null);
  return (
    <main ref={rootRef} className="r1-lexy" data-layout={layout} data-orb-mode={orb}>
      <div className="r1-lexy__panel">
        <R1Brand />
        <R1BookOrb mode={orb} scope={rootRef} />
        {layout === 'form' && intro ? <div className="r1-lexy__intro">{intro}</div> : null}
      </div>
      <div className="r1-lexy__work">{children}</div>
    </main>
  );
}
