/**
 * How large an element is drawn against its own CSS pixels: 0.8 inside the candidate page's 80% rule
 * (`.page-scale-80`, index.css), 1 everywhere else. Under CSS `zoom`, `getBoundingClientRect` and pointer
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
