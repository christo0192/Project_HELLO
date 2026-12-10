import { describe, expect, it } from 'vitest';
import { drawnScale, scaledPortalHost } from './drawn-scale';

function element(own: { height: number; width: number }, drawn: { height: number; width: number }): HTMLElement {
  const el = document.createElement('div');
  Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => own.height });
  Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => own.width });
  el.getBoundingClientRect = () => ({ ...drawn, top: 0, left: 0, right: drawn.width, bottom: drawn.height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  return el;
}

describe('drawnScale', () => {
  it('is 0.8 for an element drawn at 80% of its own pixels', () => {
    expect(drawnScale(element({ height: 576, width: 500 }, { height: 460.8, width: 400 }))).toBeCloseTo(0.8, 5);
  });

  it('reads the width when the element has no height', () => {
    expect(drawnScale(element({ height: 0, width: 500 }, { height: 0, width: 400 }))).toBeCloseTo(0.8, 5);
  });

  it('is 1 with no layout, as in a test DOM or a hidden panel', () => {
    expect(drawnScale(element({ height: 0, width: 0 }, { height: 0, width: 0 }))).toBe(1);
    expect(drawnScale(document.createElement('div'))).toBe(1);
  });
});

describe('scaledPortalHost', () => {
  it('is the scaled shell a pop-up opens from, so the pop-up is drawn at the page scale', () => {
    const shell = document.createElement('div');
    shell.className = 'app-scale-80';
    const inner = document.createElement('span');
    shell.append(inner);
    document.body.append(shell);
    try {
      expect(scaledPortalHost(inner)).toBe(shell);
      expect(scaledPortalHost()).toBe(shell);
    } finally {
      shell.remove();
    }
  });

  it('is the body where there is no scaled shell (a public page)', () => {
    expect(scaledPortalHost()).toBe(document.body);
    expect(scaledPortalHost(document.createElement('div'))).toBe(document.body);
  });
});
