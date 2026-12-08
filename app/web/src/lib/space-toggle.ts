/**
 * Whether a press of the space bar should play or pause the recording on screen (owner, 2026-12-08).
 *
 * Wherever focus is on the page: on text, a pane, a strip's bar, or a control last pressed with the
 * pointer. A field that takes typing keeps its space, and so does a control a keyboard user has focused,
 * which is how they press it. A host that toggles calls `preventDefault`, so the key neither scrolls the
 * page nor presses again a button that was clicked.
 *
 * The phone Review screen keeps its own copy of these rules (TranscriptionSyncWorkspace); they say the same.
 */

const TYPES_TEXT =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="listbox"], [role="dialog"]';
const PRESSES_ON_SPACE = 'button, a[href], summary, [role="tab"], [role="option"]';

/** The control shows keyboard focus: a keyboard user is on it, and space is how they press it. */
function focusShown(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return el === document.activeElement;
  }
}

export function spaceTogglesPlayback(event: KeyboardEvent): boolean {
  if (event.key !== ' ' || event.defaultPrevented || event.repeat) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(TYPES_TEXT)) return false;
  if (target?.matches(PRESSES_ON_SPACE) && focusShown(target)) return false;
  return true;
}
