/**
 * Test helpers for the Candidates Filters panel (owner-approved picture "Filter A", 2026-12-10).
 *
 * The chips that used to sit on the page are checkboxes in one panel now, behind one "Filters" button.
 * These open it, find a group by its heading, and tick an option the way a recruiter does, so the
 * page tests keep asserting what they always did (rows, URL, counts) through the new control.
 */
import { fireEvent, screen, within } from '@testing-library/react';
import type { Candidate } from '../types';
import { countGroups } from '../components/talent/candidateGroupView';

/**
 * The panel's groups by heading: "Status" (the eight candidate groups, 2026-12-16), "Disconnected, by
 * reason" (nested under it), "AI recommendation", "Intake", "Resume".
 */
export type FilterGroupName = 'Status' | 'Disconnected, by reason' | 'AI recommendation' | 'Intake' | 'Resume';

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

/** The colour bar's number for a group (2026-12-16), as printed under the bar. */
export function groupFigure(group: string): string | undefined {
  return document.querySelector(`[data-group-bar] [data-group-count="${group}"]`)?.textContent ?? undefined;
}

/** The colour bar's entry for a group: a toggle button. */
export function groupEntry(group: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-group-bar] button[data-group-entry="${group}"]`);
  if (!found) throw new Error(`no group entry ${group}`);
  return found;
}

/** A group of the panel, or null when the panel does not offer it (the panel is opened first). */
export function queryFilterGroup(name: FilterGroupName): HTMLElement | null {
  return within(openFilters()).queryByRole('group', { name });
}

/** The row an option's checkbox sits in: its label, colour square, words and count. */
export function optionRow(checkbox: HTMLElement): HTMLElement {
  return checkbox.closest('label') as HTMLElement;
}

/**
 * The counts answer's candidate groups (2026-12-16) for these rows, as the server counts them: per group
 * (non-zero only), per Disconnected reason, and their total. For a fake counts answer in a page test.
 */
export function groupFacets(rows: ReadonlyArray<Candidate>): { group: Record<string, number>; group_sub: Record<string, number>; group_total: number } {
  const counted = countGroups(rows);
  return {
    group: Object.fromEntries(Object.entries(counted.counts).filter(([, n]) => n > 0)),
    group_sub: Object.fromEntries(counted.subs),
    group_total: counted.total,
  };
}
