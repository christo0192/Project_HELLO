import { drawnScale } from '../../lib/drawn-scale';

/**
 * The pointer events ECharts reads its position from. It takes the native `offsetX` / `offsetY`, which
 * the browser reports in screen pixels, and lays the chart out in the chart's own CSS pixels. Inside the
 * app drawn at 80% (`.app-scale-80`) those differ by the zoom, and every hover and click landed at 0.8
 * of where the pointer was: the last days of a line could not be reached.
 */
export const CHART_POINTER_EVENTS = [
  'click', 'dblclick', 'contextmenu', 'wheel', 'mousewheel',
  'mousedown', 'mousemove', 'mouseup', 'mouseover', 'mouseout',
  'pointerdown', 'pointermove', 'pointerup', 'pointerover', 'pointerout', 'pointercancel',
] as const;

/**
 * Restates a pointer event's offsets in the chart's own CSS pixels, from the chart's origin (where its
 * canvas or svg sits), before ECharts reads them. Does nothing when the chart is drawn at its own size.
 */
export function ownPointerOffsets(node: HTMLElement, event: Event): void {
  if (!('clientX' in event)) return;
  const scale = drawnScale(node);
  if (Math.abs(scale - 1) < 0.001) return;
  const pointer = event as MouseEvent;
  const box = node.getBoundingClientRect();
  Object.defineProperty(pointer, 'offsetX', { configurable: true, value: (pointer.clientX - box.left) / scale });
  Object.defineProperty(pointer, 'offsetY', { configurable: true, value: (pointer.clientY - box.top) / scale });
}

/**
 * The pixel ratio to draw a chart's canvas at. ECharts sizes the canvas from the chart's own CSS pixels
 * times this; inside the app drawn at 80% those CSS pixels are shown at 0.8, so the window's ratio alone
 * gives a canvas larger than the screen area and the browser shrinks it, which softens every line and
 * label. Times the drawn scale, one canvas pixel lands on one screen pixel, as at real 80% browser zoom.
 */
export function chartPixelRatio(node: Element, windowRatio: number): number {
  const ratio = windowRatio > 0 ? windowRatio : 1;
  return ratio * drawnScale(node);
}
