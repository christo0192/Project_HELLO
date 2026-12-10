/** The class that draws a staff shell at 80% on a wide screen (index.css; owner, 2026-12-10). */
export const APP_SCALE_CLASS = 'app-scale-80';

/**
 * How large an element is drawn against its own CSS pixels: 0.8 inside a staff shell drawn at 80%
 * (`.app-scale-80`, index.css) on a screen 1024px and wider, 1 everywhere else. Under CSS `zoom`, `getBoundingClientRect` and pointer
 * positions are in the window's pixels, while `scrollTop`, `offsetTop`, `clientWidth` and an inline
 * `left: …px` are in the element's own. A distance measured one way and applied the other is converted
 * by this. 1 where the element has no layout (a test DOM, a hidden panel).
 */
export function drawnScale(el: HTMLElement): number {
  const own = el.offsetHeight || el.offsetWidth;
  if (!own) return 1;
  const box = el.getBoundingClientRect();
  const drawn = el.offsetHeight ? box.height : box.width;
  return drawn > 0 ? drawn / own : 1;
}

/**
 * Where a pop-up that must escape its ancestors is portalled: the scaled staff shell, so it is drawn at the
 * page's scale, or `<body>` when there is none (a public page, a test DOM). The shell has no transform and
 * no filter, so a `position: fixed` overlay in it still covers the window.
 */
export function scaledPortalHost(from?: Element | null): HTMLElement {
  return (
    from?.closest<HTMLElement>(`.${APP_SCALE_CLASS}`) ??
    document.querySelector<HTMLElement>(`.${APP_SCALE_CLASS}`) ??
    document.body
  );
}
