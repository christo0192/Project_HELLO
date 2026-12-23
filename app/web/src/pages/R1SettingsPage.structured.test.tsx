/**
 * S9 (structured Lexy bots, web runtime): the R1 settings page says, in one line, that its scoring
 * thresholds do not apply to structured interview bots (design v3, S9 row: "R1SettingsPage.tsx (one
 * line: R1 thresholds do not apply to structured bots)"; 6.2: each structured bot has its own
 * scorecard and thresholds).
 *
 * Written by the independent test writer without the builder's code. The page reads its settings
 * through the fetch router of test/lexy-bots-harness.tsx. The wording is the builder's: the test
 * asks for one sentence, beside the thresholds, that names structured (interview) bots and says the
 * thresholds do not apply to them, or that they apply only to the mock call.
 */
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── The page under test (exists today; S9 row) ──
import { R1SettingsPage } from './R1SettingsPage';
// ── Test harness ──
import { ADMIN_ME, installLexyApi, lexyAuth, ok, withFlag, type LexyApi } from '../test/lexy-bots-harness';
import { textItems } from '../test/r1-structured-runtime';

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

let api: LexyApi;

const SAVED = {
  enabled: true,
  paused: false,
  auto_status_enabled: false,
  monthly_cap_minutes: 4000,
  pause_line_minutes: 4000,
  admission_hold_minutes: 55,
  advance_threshold: 65,
  hold_threshold: 45,
  livekit_target: 'cloud',
  dashboard_minutes: 0,
  dashboard_read_at: null,
  updated_at: '2026-10-06T11:00:00.000Z',
  runtime: { enabled: true, status: 'enabled' },
};

/**
 * A sentence that says the thresholds are not the structured bots' ("...do not apply to structured
 * interview bots...", "Structured bots use their own scorecard...") or are only the mock call's.
 */
const NOT_FOR_STRUCTURED =
  /(structured|interview bots?|Lexy bots?)[^.]*\b(do not|don't|does not|doesn't|never|not)\b[^.]*\b(apply|used|use)\b|\b(do not|don't|does not|doesn't|never|not)\b[^.]*\b(apply|used)\b[^.]*\b(structured|interview bots?)|(structured|interview bots?)[^.]*\bown (scorecard|thresholds?)\b|\bonly\b[^.]*\b(mock call|role-play)\b[^.]*\b(structured|interview bots?)\b/i;

async function quiet() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  api = installLexyApi();
  api.on('GET', '/api/admin/r1/settings', ok(SAVED));
});

describe('the R1 thresholds and structured bots', () => {
  it('says beside the thresholds, in one line, that they do not apply to structured bots', async () => {
    lexyAuth.me = withFlag(ADMIN_ME);
    render(
      <MemoryRouter>
        <R1SettingsPage />
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { level: 1, name: 'R1 settings' });
    await quiet();
    const scoring = screen.getByRole('region', { name: 'Scoring and status' });
    const lines = textItems(scoring).filter((line) => NOT_FOR_STRUCTURED.test(line));
    expect(lines, textItems(scoring).join(' | ')).toHaveLength(1);
    // Said once on the page, not repeated beside every field.
    expect(textItems().filter((line) => NOT_FOR_STRUCTURED.test(line))).toHaveLength(1);
    expect(lines[0]).not.toMatch(/_/);
  });
});
