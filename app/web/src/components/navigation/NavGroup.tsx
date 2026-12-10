/**
 * NavGroup — labelled sidebar navigation section.
 *
 * Groups related navigation under a small label (e.g. "Workspace" for
 * TA/HR daily items, "Operations" for the admin-only Mission Control area).
 * Sentence case, quiet weight — the label is a real heading for the group
 * so screen-reader users get section landmarks.
 */

import type { ReactNode } from 'react';

export interface NavGroupProps {
  label: string;
  children: ReactNode;
}

export function NavGroup({ label, children }: NavGroupProps) {
  return (
    // 20px apart and the label in line with the rows' icons at 1024px and wider (sidebar B, 2026-12-10).
    <div role="group" aria-label={label} className="mt-6 first:mt-0 lg:mt-5">
      <p className="mb-1.5 px-2.5 text-meta text-ink-tertiary lg:px-3">{label}</p>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}
