import { describe, expect, it } from 'vitest';
import { chartPixelRatio, ownPointerOffsets } from '../pointer-offsets';

/** A chart container whose own CSS box is `own` and which is drawn as `drawn`, at `left`, `top`. */
function container(own: { width: number; height: number }, drawn: { width: number; height: number }, left = 100, top = 50): HTMLElement {
  const node = document.createElement('div');
  Object.defineProperty(node, 'offsetHeight', { configurable: true, get: () => own.height });
  Object.defineProperty(node, 'offsetWidth', { configurable: true, get: () => own.width });
  if (Math.abs(drawn.height / own.height - 1) > 0.001) node.style.setProperty('--app-zoom', String(drawn.height / own.height));
  node.getBoundingClientRect = () =>
    ({ x: left, y: top, left, top, width: drawn.width, height: drawn.height, right: left + drawn.width, bottom: top + drawn.height, toJSON: () => ({}) }) as DOMRect;
  return node;
}

describe('ownPointerOffsets', () => {
  it('restates the pointer in the chart own pixels when the app is drawn at 80%', () => {
    const node = container({ width: 500, height: 200 }, { width: 400, height: 160 });
    const event = new MouseEvent('mousemove', { clientX: 100 + 320, clientY: 50 + 80 });
    ownPointerOffsets(node, event);
    // 320 screen pixels in is 400 of the chart's own: 80% of the way across, where the pointer is.
    expect(event.offsetX).toBeCloseTo(400, 5);
    expect(event.offsetY).toBeCloseTo(100, 5);
  });

  it('leaves the browser offsets alone when the chart is drawn at its own size', () => {
    const node = container({ width: 400, height: 160 }, { width: 400, height: 160 });
    const event = new MouseEvent('mousemove', { clientX: 420, clientY: 130 });
    const before = Object.getOwnPropertyDescriptor(event, 'offsetX');
    ownPointerOffsets(node, event);
    expect(Object.getOwnPropertyDescriptor(event, 'offsetX')).toBe(before);
  });

  it('ignores an event with no pointer position', () => {
    const node = container({ width: 500, height: 200 }, { width: 400, height: 160 });
    const event = new Event('focus');
    ownPointerOffsets(node, event);
    expect('offsetX' in event).toBe(false);
  });
});

describe('chartPixelRatio', () => {
  it('draws the canvas at the screen pixels the scaled shell shows, so a line and its labels stay crisp', () => {
    const node = document.createElement('div');
    node.style.setProperty('--app-zoom', '0.8');
    expect(chartPixelRatio(node, 1)).toBeCloseTo(0.8, 5);
    expect(chartPixelRatio(node, 2)).toBeCloseTo(1.6, 5);
  });

  it('is the window ratio where nothing is scaled', () => {
    expect(chartPixelRatio(document.createElement('div'), 2)).toBe(2);
    expect(chartPixelRatio(document.createElement('div'), 0)).toBe(1);
  });
});
