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
  // jsdom does not inherit custom properties, so each element here carries the factor itself; a browser
  // hands the shell's to everything inside it (pinned in e2e/app-scale.e2e.ts).
  it('is the factor the scaled shell names', () => {
    const inner = element({ height: 576, width: 500 }, { height: 460.8, width: 400 });
    inner.style.setProperty('--app-zoom', '0.8');
    expect(drawnScale(inner)).toBe(0.8);
  });

  // A pressed button is drawn at 0.97 for 120ms (`active:scale-[0.97]`). Its box shrinks, the page does not:
  // a factor read from the box would place a menu 30px off after a real click.
  it('ignores transforms and rounding: a pressed trigger in the scaled shell is still 0.8', () => {
    const pressed = element({ height: 45, width: 120 }, { height: 45 * 0.8 * 0.97, width: 120 * 0.8 * 0.97 });
    pressed.style.setProperty('--app-zoom', '0.8');
    expect(drawnScale(pressed)).toBe(0.8);
  });

  it('is 1 outside the scaled shell, whatever the box says', () => {
    expect(drawnScale(element({ height: 576, width: 500 }, { height: 460.8, width: 400 }))).toBe(1);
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
