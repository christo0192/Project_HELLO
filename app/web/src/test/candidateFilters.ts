/**
 * Test helpers for the Candidates Filters panel (owner-approved picture "Filter A", 2026-12-10).
 *
 * The chips that used to sit on the page are checkboxes in one panel now, behind one "Filters" button.
 * These open it, find a group by its heading, and tick an option the way a recruiter does, so the
 * page tests keep asserting what they always did (rows, URL, counts) through the new control.
 */
import { fireEvent, screen, within } from '@testing-library/react';

/** The panel's groups by heading: "Stage", "AI recommendation", "Intake", "Resume". */
export type FilterGroupName = 'Stage' | 'AI recommendation' | 'Intake' | 'Resume';

/** The Filters button, whatever its count. */
export function filtersButton(): HTMLElement {
  return screen.getByRole('button', { name: /^Filters(, \d+ active)?$/ });
}

/** Opens the panel if it is closed, and returns it. */
export function openFilters(): HTMLElement {
  const button = filtersButton();
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button);
  return screen.getByRole('dialog', { name: 'Filters' });
}

/** Closes the panel with its Done button, if it is open. */
export function closeFilters(): void {
  const panel = screen.queryByRole('dialog', { name: 'Filters' });
  if (panel) fireEvent.click(within(panel).getByRole('button', { name: 'Done' }));
}

/** A group of the panel, opening the panel first. */
export function filterGroup(name: FilterGroupName): HTMLElement {
  return within(openFilters()).getByRole('group', { name });
}

/** Ticks or unticks one option (by its label, as a regex on the checkbox name), then closes the panel. */
export function toggleFilter(group: FilterGroupName, option: RegExp): void {
  fireEvent.click(within(filterGroup(group)).getByRole('checkbox', { name: option }));
  closeFilters();
}

/** The count printed beside an option, read off its data hook. */
export function optionCount(group: FilterGroupName, key: string): string | undefined {
  return filterGroup(group).querySelector(`[data-option-count="${key}"]`)?.textContent ?? undefined;
}

/** The slim status strip's legend, kept for assistive tech: its figures by status key. */
export function stripFigure(key: string): string | undefined {
  return screen.getByRole('list', { name: 'Candidates by status' }).querySelector(`[data-segment-value="${key}"]`)?.textContent ?? undefined;
}

/** A group of the panel, or null when the panel does not offer it (the panel is opened first). */
export function queryFilterGroup(name: FilterGroupName): HTMLElement | null {
  return within(openFilters()).queryByRole('group', { name });
}

/** The row an option's checkbox sits in: its label, colour square, words and count. */
export function optionRow(checkbox: HTMLElement): HTMLElement {
  return checkbox.closest('label') as HTMLElement;
}
