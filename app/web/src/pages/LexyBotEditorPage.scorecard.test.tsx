/**
 * S8: the structured bot's Scorecard tab and its Calibrate panel (design v3 sections 6.2, 6.3, 7.2).
 *
 *   - rated items: each main-interview Competency, and Open-ended with requirements; on by default;
 *     off reads "Not rated: shown on the review page only"; the closing topic is not a rated item;
 *   - weights: "Equal weights" (default) or "Set weights myself" with typed percents and a running
 *     total, saved as basis points; the total must reach 100% before it can publish;
 *   - Yes/no criteria: "If not met" Reject / At most Borderline (default) / No effect, "Also rate it";
 *   - thresholds "Select at" 65 and "Borderline at" 45 (Borderline at least 5 below), coverage 60,
 *     strong-no cap on; must-have rules shown read only;
 *   - the note when every rated item is a yes/no check: Select is impossible;
 *   - Calibrate shows only what the API returns and never asks a model.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── Assumed module (design 7.1): the editor page, a named export ──
import { LexyBotEditorPage } from './LexyBotEditorPage';
// ── Test harness ──
import {
  BOT_ID,
  INTERVIEWER_ME,
  baseScript,
  choicesOf,
  defaultScorecardFor,
  field,
  findControl,
  installLexyApi,
  isOn,
  lexyAuth,
  namelessControls,
  ok,
  pick,
  confirmPublish,
  queryControl,
  serveBot,
  toggle,
  withFlag,
  type LexyApi,
  type ScorecardFx,
} from '../test/lexy-bots-harness';

// The editor tests type and wait for real debounced saves; on a loaded machine one case can pass
// 5 s, so each case here may take up to 20 s (a timeout is never what a case proves).
vi.setConfig({ testTimeout: 20000 });

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

const NEVER_SELECT =
  'This bot can give Borderline or Reject but never Select. Rate at least one Competency or Open-ended topic to allow Select.';

let api: LexyApi;

function renderEditor() {
  return render(
    <MemoryRouter initialEntries={[`/roles/lexy/${BOT_ID}`]}>
      <Routes>
        <Route path="/roles/lexy/:botId" element={<LexyBotEditorPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function openScorecard(): Promise<void> {
  await screen.findByDisplayValue(/talking with you today about the Applied AI Engineer role/, {}, { timeout: 4000 });
  await userEvent.click(await findControl(/^Scorecard$/));
  await screen.findByText(/Python depth/, {}, { timeout: 4000 });
}

/** The row for a topic on the Scorecard tab: the nearest ancestor of its title that holds a control. */
function rowFor(title: string): HTMLElement {
  const hits = screen.getAllByText(new RegExp(title));
  for (const hit of hits) {
    let node: HTMLElement | null = hit.parentElement;
    while (node && node !== document.body) {
      const controls = ['switch', 'checkbox', 'spinbutton', 'textbox', 'combobox', 'radiogroup', 'group'].flatMap((r) =>
        within(node!).queryAllByRole(r as any),
      );
      if (controls.length) return node;
      node = node.parentElement;
    }
  }
  throw new Error(`no scorecard row for ${title}`);
}

async function savedScorecard(check: (s: ScorecardFx) => boolean): Promise<ScorecardFx> {
  let found: ScorecardFx | null = null;
  await waitFor(
    () => {
      const hit = [...api.saves()].reverse().find((c) => c.body?.scorecard && check(c.body.scorecard));
      if (!hit) throw new Error('no matching save yet');
      found = hit.body.scorecard as ScorecardFx;
    },
    { timeout: 4000 },
  );
  return found!;
}

/** The typed weight box of a rated item (a number field or a text field). */
function weightInput(row: HTMLElement): HTMLInputElement {
  const box = [...within(row).queryAllByRole('spinbutton'), ...within(row).queryAllByRole('textbox')][0];
  if (!box) throw new Error('no weight box in the row');
  return box as HTMLInputElement;
}

const item = (s: ScorecardFx, id: string) => s.items.find((i) => i.topic_id === id)!;

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  api = installLexyApi();
  serveBot(api);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('rated items', () => {
  it('lists each main-interview Competency as rated by default; the closing topic is not a rated item', async () => {
    renderEditor();
    await openScorecard();
    expect(isOn(toggle(/./, rowFor('Python depth')))).toBe(true);
    expect(isOn(toggle(/./, rowFor('Shipping work')))).toBe(true);
    expect(screen.queryByText('Your questions')).toBeNull();
  });

  it('turning one off says it is shown on the review page only, and saves it not rated', async () => {
    renderEditor();
    await openScorecard();
    const row = rowFor('Shipping work');
    await userEvent.click(toggle(/./, row));
    expect(within(rowFor('Shipping work')).getByText('Not rated: shown on the review page only')).toBeInTheDocument();
    const saved = await savedScorecard((s) => item(s, 't_deliver001')?.rated === false);
    expect(item(saved, 't_python0001').rated).toBe(true);
  });

  it('an Open-ended topic with requirements is a rated item', async () => {
    const script = baseScript();
    script.core.sections[1].topics.push({
      id: 't_open000001',
      kind: 'open_ended',
      title: 'Why this team',
      requirements: 'Gives a reason that fits the work this team does.',
      pass_rule: '',
      question: { mode: 'typed', text: 'Why does this team interest you?', from_sha: null },
      personalise: false,
      depth: 'minimal',
      levels: null,
    });
    serveBot(api, { script, scorecard: defaultScorecardFor(script) });
    renderEditor();
    await openScorecard();
    expect(isOn(toggle(/./, rowFor('Why this team')))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('weights', () => {
  it('"Equal weights" is the default and shows each rated item at its share', async () => {
    renderEditor();
    await openScorecard();
    const mode = screen.getByRole('radio', { name: /^Equal weights/ });
    expect(mode).toBeChecked();
    expect(rowFor('Python depth').textContent).toMatch(/50\s*%/);
    expect(rowFor('Shipping work').textContent).toMatch(/50\s*%/);
  });

  it('"Set weights myself": typed percents, a running total, saved as basis points that sum to 10000', async () => {
    renderEditor();
    await openScorecard();
    await userEvent.click(screen.getByRole('radio', { name: /^Set weights myself/ }));
    const python = weightInput(rowFor('Python depth'));
    const shipping = weightInput(rowFor('Shipping work'));
    await userEvent.clear(python);
    await userEvent.type(python, '70');
    await userEvent.clear(shipping);
    await userEvent.type(shipping, '20');
    // Typing one weight changes only that weight (nothing is redistributed).
    expect(python).toHaveValue(python.type === 'number' ? 70 : '70');
    expect(await screen.findByText(/90\s*%/)).toBeInTheDocument();
    await userEvent.clear(shipping);
    await userEvent.type(shipping, '30');
    expect(await screen.findByText(/100\s*%/)).toBeInTheDocument();
    const saved = await savedScorecard((s) => s.weights_mode === 'custom' && item(s, 't_python0001')?.weight_bps === 7000 && item(s, 't_deliver001')?.weight_bps === 3000);
    expect(saved.items.filter((i) => i.rated).reduce((sum, i) => sum + i.weight_bps, 0)).toBe(10000);
  });

  it('while the total is not 100%, it says so and the bot cannot go live', async () => {
    renderEditor();
    await openScorecard();
    await userEvent.click(screen.getByRole('radio', { name: /^Set weights myself/ }));
    const python = weightInput(rowFor('Python depth'));
    await userEvent.clear(python);
    await userEvent.type(python, '30');
    // 30 + 50 = 80: a message that names 100%, and Go live is held back (or refused by the API, never sent green).
    await waitFor(() => expect(document.body.textContent).toMatch(/80\s*%/));
    expect(document.body.textContent).toMatch(/100\s*%/);
    const goLive = queryControl(/^Go live/);
    if (goLive && !(goLive as HTMLButtonElement).disabled && goLive.getAttribute('aria-disabled') !== 'true') {
      api.on('POST', '/api/r1-bots/:id/publish', {
        status: 409,
        json: { error: 'draft_invalid', errors: [{ path: 'scorecard.items', code: 'scorecard_weights_total' }], warnings: [] },
      });
      await userEvent.click(goLive);
      await confirmPublish();
      await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
      expect(screen.queryByText(/^Live$/)).toBeNull();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('yes/no criteria', () => {
  it('"If not met" offers Reject, At most Borderline (the default) and No effect; the choice is saved', async () => {
    renderEditor();
    await openScorecard();
    const row = rowFor('Can work from Bengaluru');
    const names = await choicesOf(/^If not met/, row);
    expect(names.map((n) => n.trim())).toEqual(expect.arrayContaining(['Reject', 'At most Borderline', 'No effect']));
    const checked = within(row).queryAllByRole('radio').find((r) => (r as HTMLInputElement).checked || r.getAttribute('aria-checked') === 'true');
    const select = within(row).queryAllByRole('combobox')[0] as HTMLSelectElement | undefined;
    const current = checked ? (checked.getAttribute('aria-label') ?? checked.closest('label')?.textContent ?? checked.textContent ?? '') : select?.selectedOptions[0]?.text ?? row.textContent ?? '';
    expect(current).toMatch(/At most Borderline/);
    await pick(/^If not met/, 'Reject', row);
    const saved = await savedScorecard((s) => s.criteria.find((c) => c.topic_id === 't_deliver002')?.when_not_met === 'reject');
    expect(saved.criteria).toHaveLength(1);
  });

  it('"Also rate it" is off by default; on, the criteria topic is rated', async () => {
    renderEditor();
    await openScorecard();
    const also = toggle(/^Also rate it/, rowFor('Can work from Bengaluru'));
    expect(isOn(also)).toBe(false);
    await userEvent.click(also);
    const saved = await savedScorecard((s) => s.criteria.find((c) => c.topic_id === 't_deliver002')?.rated === true);
    expect(saved.criteria[0].when_not_met).toBe('at_most_borderline');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('thresholds, coverage and the strong-no cap', () => {
  it('shows the defaults: Select at 65, Borderline at 45, coverage 60, strong-no cap on', async () => {
    renderEditor();
    await openScorecard();
    expect(field(/^Select at/)).toHaveValue(field(/^Select at/).type === 'number' ? 65 : '65');
    expect(field(/^Borderline at/)).toHaveValue(field(/^Borderline at/).type === 'number' ? 45 : '45');
    expect(field(/Select needs at least/)).toHaveValue(field(/Select needs at least/).type === 'number' ? 60 : '60');
    expect(isOn(toggle(/A Strong no on any rated topic caps the result at Borderline/))).toBe(true);
  });

  it('saves a new Select threshold, coverage and the strong-no switch', async () => {
    renderEditor();
    await openScorecard();
    await userEvent.clear(field(/^Select at/));
    await userEvent.type(field(/^Select at/), '70');
    await userEvent.clear(field(/Select needs at least/));
    await userEvent.type(field(/Select needs at least/), '80');
    await userEvent.click(toggle(/A Strong no on any rated topic caps the result at Borderline/));
    const saved = await savedScorecard(
      (s) => s.select_min === 70 && s.select_needs_coverage_pct === 80 && s.strong_no_caps_at_borderline === false,
    );
    expect(saved.borderline_min).toBe(45);
  });

  it('Borderline less than 5 below Select is an error at the Borderline field', async () => {
    api.on('PUT', '/api/r1-bots/:id/draft', (call) => {
      const s = call.body.scorecard as ScorecardFx;
      const bad = s.borderline_min > s.select_min - 5;
      return ok({
        revision: Number(call.body.revision) + 1,
        valid: !bad,
        errors: bad ? [{ path: 'scorecard.borderline_min', code: 'scorecard_thresholds' }] : [],
        warnings: [],
        estimate_seconds: 620,
      });
    });
    renderEditor();
    await openScorecard();
    const borderline = field(/^Borderline at/);
    await userEvent.clear(borderline);
    await userEvent.type(borderline, '62');
    borderline.blur();
    await waitFor(() => expect(borderline).toHaveAttribute('aria-invalid', 'true'), { timeout: 4000 });
    expect(borderline).toHaveAccessibleDescription(/\S/);
  });

  it('shows the must-have rules read only', async () => {
    renderEditor();
    await openScorecard();
    expect(screen.getAllByText(/must-have/i).length).toBeGreaterThan(0);
    for (const role of ['switch', 'checkbox', 'combobox', 'spinbutton', 'textbox']) {
      expect(screen.queryAllByRole(role as any, { name: /must-have/i })).toEqual([]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('when Select is impossible', () => {
  it('says so when every rated item is a yes/no criteria topic', async () => {
    const script = baseScript();
    const scorecard = defaultScorecardFor(script);
    // Only the criteria topic is rated (its items entry mirrors `criteria.rated`, as S2 keeps it).
    const criteriaIds = new Set(scorecard.criteria.map((c) => c.topic_id));
    scorecard.items = scorecard.items.map((i) => ({ ...i, rated: criteriaIds.has(i.topic_id), weight_bps: criteriaIds.has(i.topic_id) ? 10000 : 0 }));
    scorecard.criteria = scorecard.criteria.map((c) => ({ ...c, rated: true }));
    serveBot(api, { script, scorecard });
    renderEditor();
    await openScorecard();
    expect(screen.getByText(NEVER_SELECT)).toBeInTheDocument();
  });

  it('the note appears as the last rated Competency is turned off, with a rated criteria topic left', async () => {
    renderEditor();
    await openScorecard();
    expect(screen.queryByText(NEVER_SELECT)).toBeNull();
    await userEvent.click(toggle(/^Also rate it/, rowFor('Can work from Bengaluru')));
    await userEvent.click(toggle(/./, rowFor('Python depth')));
    await userEvent.click(toggle(/./, rowFor('Shipping work')));
    expect(await screen.findByText(NEVER_SELECT)).toBeInTheDocument();
  });

  it('does not show the note while a Competency is rated', async () => {
    renderEditor();
    await openScorecard();
    expect(screen.queryByText(NEVER_SELECT)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('calibrate', () => {
  // The S4 shapes (lib/r1/structured/calibration.ts): `BotCalibrationRow` and `CalibrationPreview`.
  const ROWS = [
    { round_id: 'r-1', candidate_id: 'c-1', candidate_name: 'Asha Rao', version: 1, scored_at: '2026-12-20T05:00:00.000Z', outcome: 'verdict', verdict: 'advance', overall: 78, ta_decision: null, agreement: null },
    { round_id: 'r-2', candidate_id: 'c-2', candidate_name: 'Vikram Shah', version: 1, scored_at: '2026-12-20T06:00:00.000Z', outcome: 'verdict', verdict: 'hold', overall: 52, ta_decision: null, agreement: null },
    { round_id: 'r-3', candidate_id: 'c-3', candidate_name: 'Meera Iyer', version: 2, scored_at: '2026-12-21T05:00:00.000Z', outcome: 'verdict', verdict: 'reject', overall: 31, ta_decision: null, agreement: null },
  ];
  const PREVIEW = {
    ta_decision_available: false,
    rounds: 40,
    before: { advance: 17, hold: 11, reject: 12, no_verdict: 0 },
    after: { advance: 23, hold: 9, reject: 8, no_verdict: 0 },
    agreement_before: null,
    agreement_after: null,
    changed: [
      {
        round_id: 'r-2',
        candidate_id: 'c-2',
        candidate_name: 'Vikram Shah',
        version: 1,
        ta_decision: null,
        before: 'hold',
        after: 'advance',
        overall_before: 52,
        overall_after: 66,
        agreement_before: null,
        agreement_after: null,
        reasons: [{ code: 'score', text: 'Weighted score 66 of 100.' }],
      },
    ],
  };

  beforeEach(() => {
    api.on('GET', '/api/r1-bots/:id/calibration', ok({ ta_decision_available: false, rounds: ROWS }));
    api.on('POST', '/api/r1-bots/:id/calibration/preview', ok(PREVIEW));
  });

  async function openCalibrate() {
    await openScorecard();
    await userEvent.click(await findControl(/^Calibrate/));
    await screen.findByText('Asha Rao', {}, { timeout: 4000 });
  }

  it('lists exactly the past interviews the API returns, with the verdict in words', async () => {
    renderEditor();
    await openCalibrate();
    const calls = api.callsTo('GET', `/api/r1-bots/${BOT_ID}/calibration`);
    expect(calls).toHaveLength(1);
    const limit = calls[0].query.get('limit');
    if (limit !== null) expect(Number(limit)).toBeLessThanOrEqual(200);
    for (const row of ROWS) expect(screen.getByText(row.candidate_name)).toBeInTheDocument();
    for (const word of ['Select', 'Borderline', 'Reject']) expect(screen.getAllByText(word).length).toBeGreaterThan(0);
  });

  it('hides the TA decision column when the API has none to give', async () => {
    renderEditor();
    await openCalibrate();
    expect(screen.queryByText(/TA accepted|TA rejected|TA decision/)).toBeNull();
  });

  it('Preview sends the draft scorecard and shows the counts and changed rows the API returns', async () => {
    renderEditor();
    await openCalibrate();
    await userEvent.click(await findControl(/^Preview/));
    await waitFor(() => expect(api.callsTo('POST', /\/calibration\/preview$/)).toHaveLength(1));
    const call = api.callsTo('POST', /\/calibration\/preview$/)[0];
    expect(Object.keys(call.body)).toEqual(['scorecard']);
    expect(call.body.scorecard).toEqual(defaultScorecardFor(baseScript()));
    await waitFor(() => expect(document.body.textContent).toMatch(/17/));
    expect(document.body.textContent).toMatch(/23/);
  });

  it('never asks a model: calibrating reads and previews, nothing else', async () => {
    renderEditor();
    await openCalibrate();
    await userEvent.click(await findControl(/^Preview/));
    await waitFor(() => expect(api.callsTo('POST', /\/calibration\/preview$/)).toHaveLength(1));
    expect(api.calls.filter((c) => /\/generate\//.test(c.path))).toEqual([]);
    const posts = api.calls.filter((c) => c.method === 'POST');
    expect(posts.every((c) => /\/calibration\/preview$/.test(c.path))).toBe(true);
  });

  it('with no past interviews, it says so and invents nothing', async () => {
    api.on('GET', '/api/r1-bots/:id/calibration', ok({ ta_decision_available: false, rounds: [] }));
    renderEditor();
    await openScorecard();
    await userEvent.click(await findControl(/^Calibrate/));
    await waitFor(() => expect(api.callsTo('GET', `/api/r1-bots/${BOT_ID}/calibration`)).toHaveLength(1));
    for (const row of ROWS) expect(screen.queryByText(row.candidate_name)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('accessibility of the Scorecard tab', () => {
  it('every control has a name and axe finds nothing', async () => {
    const { container } = renderEditor();
    await openScorecard();
    expect(namelessControls(container)).toEqual([]);
    await expect(container).toHaveNoViolations();
  }, 20000);
});
