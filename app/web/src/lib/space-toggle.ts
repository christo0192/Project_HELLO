/**
 * The space bar plays and pauses the recording on screen (owner, 2026-12-08), on the phone Review screen
 * and on the R1 review page alike.
 *
 * Wherever focus is on the page: on text, a pane, a strip's bar, or a control last pressed with the
 * pointer. A field that takes typing keeps its space, and so does a control a keyboard user has reached,
 * which is how they press it. A host that toggles calls `preventDefault`, so the key neither scrolls the
 * page nor presses again a button that was clicked.
 *
 * "Reached by the keyboard" is tracked here, not read from `:focus-visible`: Chromium makes a focused
 * element match `:focus-visible` as soon as a key is pressed, so a button clicked with the mouse kept the
 * space and was pressed again. A pointer press remembers the control it landed on; Tab or an arrow key
 * (moving by the keyboard) forgets it. A control keeps its space only when it is not that control.
 */
import { useEffect, useRef } from 'react';

const TYPES_TEXT =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="listbox"], [role="dialog"]';
const PRESSES_ON_SPACE = 'button, a[href], summary, [role="tab"], [role="option"]';

/** The control the last pointer press landed on, until the keyboard moves focus. */
let pressedWithPointer: Element | null = null;
let watching = false;

function watchModality(): void {
  if (watching || typeof document === 'undefined') return;
  watching = true;
  document.addEventListener(
    'pointerdown',
    (event) => {
      pressedWithPointer = event.target instanceof Element ? event.target.closest(PRESSES_ON_SPACE) : null;
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Tab' || event.key.startsWith('Arrow')) pressedWithPointer = null;
    },
    true,
  );
}

/** Whether this press of the space bar should play or pause, by the rules above. */
export function spaceTogglesPlayback(event: KeyboardEvent): boolean {
  if (event.key !== ' ' || event.defaultPrevented || event.repeat) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(TYPES_TEXT)) return false;
  const control = target?.closest(PRESSES_ON_SPACE) ?? null;
  // A control reached by the keyboard keeps its space; the one last pressed with the pointer does not.
  if (control && control !== pressedWithPointer) return false;
  return true;
}

/** Space plays and pauses from anywhere on the page while `enabled`. */
export function useSpaceToggle(enabled: boolean, toggle: () => void): void {
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => {
    watchModality();
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!spaceTogglesPlayback(event)) return;
      event.preventDefault();
      toggleRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
