/**
 * Pointer events for jsdom, which has no `PointerEvent`: without one, `fireEvent.pointerDown` builds a
 * plain `Event` and drops `clientX`, so a press on a strip would land nowhere. The stand-in is a
 * `MouseEvent` that also carries the pointer's id and type, which is all the strips read.
 */
import { act, fireEvent } from '@testing-library/react';

export function installPointerEvent(): void {
  if (typeof window.PointerEvent === 'function') return;
  class PointerEventStandIn extends MouseEvent {
    pointerId: number;
    pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? 'mouse';
    }
  }
  window.PointerEvent = PointerEventStandIn as unknown as typeof PointerEvent;
}

const POINTER = { pointerId: 1, pointerType: 'mouse', button: 0 } as const;

/** Wait out the frame a strip coalesces its drag previews into. */
export async function nextFrame(): Promise<void> {
  await act(
    () =>
      new Promise<void>((resolve) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
        else resolve();
      }),
  );
}

/** Press at the first x, move through the rest, a frame at each, and let go at the last. */
export async function dragAcross(el: Element, xs: readonly number[]): Promise<void> {
  fireEvent.pointerDown(el, { ...POINTER, clientX: xs[0] });
  for (const x of xs.slice(1)) {
    fireEvent.pointerMove(el, { ...POINTER, clientX: x });
    await nextFrame();
  }
  fireEvent.pointerUp(el, { ...POINTER, clientX: xs[xs.length - 1] });
}

/** A press that does not move: a click. */
export function pressAt(el: Element, x: number): void {
  fireEvent.pointerDown(el, { ...POINTER, clientX: x });
  fireEvent.pointerUp(el, { ...POINTER, clientX: x });
}

export function pointerMove(el: Element, x: number): void {
  fireEvent.pointerMove(el, { ...POINTER, clientX: x });
}

export function pointerDown(el: Element, x: number): void {
  fireEvent.pointerDown(el, { ...POINTER, clientX: x });
}
