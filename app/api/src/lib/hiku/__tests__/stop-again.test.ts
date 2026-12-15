/**
 * Run-6 findings A1 and A2 (the emergency stop):
 * - a STOP tool (halt, pause) that is not confirmed carries a fixed model-only note in the
 *   confirmation turn's result: doing it again is the safe move; any other live tool does not;
 * - the halt reads tell the model who clears a halt (`cleared_by`), from one constant that the
 *   refusal sentence also uses.
 */

import { describe, expect, it } from 'vitest';
import { confirmAction } from '../confirm.js';
import { HIKU_DIALLER_TEXT, HIKU_HALT_CLEARED_BY, HIKU_STOP_AGAIN_NOTE, haltClearedBy } from '../dialler-messages.js';
import { createDiallerTools } from '../tools/dialler-tools.js';
import { createGoLiveTools } from '../tools/go-live-tools.js';
import { shapePhoneHaltState } from '../tools/shapers.js';
import { enableMappingTool, fakeTools, MAPPING_ID, reply, setup } from './helpers.js';

const NOTE = 'STOP-AGAIN-TEST-NOTE';
const ENABLE = { tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } };

async function confirmWith(note: string | undefined, arrange: (w: ReturnType<typeof setup>['toolState']['world']) => void) {
  const t = setup({
    outcomes: [reply('Here is the card.', { tool_calls: [ENABLE] })],
    tools: (s) => [...fakeTools(s).filter((d) => d.name !== 'test.enable_mapping'), { ...enableMappingTool(s), ...(note ? { stopAgainNote: note } : {}) }],
    timing: { toolTimeoutMs: 50 },
  });
  await t.send('stop it');
  const action = t.store.pendingActions.at(-1)!;
  arrange(t.toolState.world);
  t.driver.push(reply('Noted.'));
  const result = await confirmAction(t.actionDeps({ toolTimeoutMs: 50 }), { actionId: action.id, user: t.user, previewHash: action.previewHash });
  if (result.ok) await result.turn;
  return { result, transcript: t.driver.calls.at(-1)?.transcript ?? '' };
}

describe('a stop that is not confirmed: doing it again is the safe move (A1)', () => {
  it('an unknown outcome carries the note to the model; a confirmed one does not', async () => {
    const unknown = await confirmWith(NOTE, (w) => { w.handlerMode = 'apply_then_timeout_code'; });
    expect(unknown.result).toMatchObject({ status: 'unknown' });
    expect(unknown.transcript).toContain(NOTE);
    const done = await confirmWith(NOTE, () => undefined);
    expect(done.result).toMatchObject({ status: 'executed' });
    expect(done.transcript).not.toContain(NOTE);
  });

  it('a live tool without the note never gets one', async () => {
    const unknown = await confirmWith(undefined, (w) => { w.handlerMode = 'apply_then_timeout_code'; });
    expect(unknown.result).toMatchObject({ status: 'unknown' });
    expect(unknown.transcript).not.toContain('stop_again');
  });

  it('the halt and the job pause carry it; going live and resuming do not', () => {
    const routes = { call: async () => ({ status: 'ok' as const, raw: {} }) };
    const all = [...createDiallerTools({ routes }), ...createGoLiveTools({ routes })];
    const note = (name: string) => {
      const d = all.find((t) => t.name === name);
      return d?.class === 'live' ? d.stopAgainNote : undefined;
    };
    expect(note('dialler.pause_all')).toBe(HIKU_STOP_AGAIN_NOTE.halt);
    expect(note('ashby.pause_mapping')).toBe(HIKU_STOP_AGAIN_NOTE.pause);
    expect(note('dialler.resume')).toBeUndefined();
    expect(note('ashby.enable_mapping')).toBeUndefined();
    for (const text of Object.values(HIKU_STOP_AGAIN_NOTE)) {
      expect(text).toMatch(/safe/);
      expect(text).toMatch(/Never advise against/);
    }
  });
});

describe('who clears a halt (A2)', () => {
  it('an operator pause: Hiku card or Mission Control; every other reason: the phone halt runbook', () => {
    expect(haltClearedBy('operator_pause')).toBe('hiku_card_or_mission_control');
    for (const r of ['cost_control', 'provider_incident', 'legal_hold', 'emergency_stop']) expect(haltClearedBy(r)).toBe('phone_halt_runbook');
    expect(haltClearedBy(null)).toBeNull();
  });

  it('phone.halt_state says it, and the refusal sentence is built from the same constant', () => {
    const shaped = (reason: string | null, halted: boolean) => shapePhoneHaltState({ ok: true, enabled: true, admission: { control_present: true, halted, halt_reason: reason } }).data as { halt: Record<string, unknown> };
    expect(shaped('legal_hold', true).halt).toMatchObject({ halted: true, halt_reason: 'legal_hold', cleared_by: 'phone_halt_runbook' });
    expect(shaped('operator_pause', true).halt).toMatchObject({ cleared_by: 'hiku_card_or_mission_control' });
    expect(shaped(null, false).halt).toMatchObject({ halted: false, cleared_by: null });
    expect(HIKU_DIALLER_TEXT.safetyHalt).toContain(HIKU_HALT_CLEARED_BY.runbook.replace(/_/g, ' '));
    expect(HIKU_DIALLER_TEXT.safetyHalt).not.toMatch(/Mission Control/);
  });
});
