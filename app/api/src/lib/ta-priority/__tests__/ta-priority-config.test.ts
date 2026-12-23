/**
 * M058: the switch and the job allowlist (config.ts), with the intersection rule (ruling M5).
 */
import { describe, expect, it } from 'vitest';
import { isTaPriorityEnabled, loadTaPriorityConfig, parseTaPriorityJobIds, parseTaPrioritySwitch, TA_PRIORITY_MAX_JOBS } from '../config.js';
import { TA_PRIORITY_MODEL_V1, type TaPriorityModel } from '../model.js';

const VALIDATED = '22fcd2e7-ed30-4852-8be0-c8cbca3033a2';
const OTHER = '0b580000-0000-4000-8000-0000000000aa';

describe('the switch', () => {
  it.each([
    ['on', true], [' ON ', true], ['On', true], ['off', false], ['', false], ['1', false], ['true', false], ['yes', false], ['onn', false],
  ])('TA_PRIORITY_ENABLED=%j is %s', (raw, on) => {
    expect(parseTaPrioritySwitch(raw)).toBe(on);
    expect(isTaPriorityEnabled({ TA_PRIORITY_ENABLED: raw })).toBe(on);
  });

  it('unset is off', () => {
    expect(isTaPriorityEnabled({})).toBe(false);
    expect(parseTaPrioritySwitch(undefined)).toBe(false);
  });
});

describe('the job allowlist', () => {
  it('unset or empty is no job (the pass does nothing)', () => {
    expect(parseTaPriorityJobIds(undefined)).toEqual({ jobIds: [], dropped: 0 });
    expect(parseTaPriorityJobIds('')).toEqual({ jobIds: [], dropped: 0 });
    expect(parseTaPriorityJobIds(' , ,')).toEqual({ jobIds: [], dropped: 0 });
  });

  it('trims and lower-cases; keeps the validated job', () => {
    expect(parseTaPriorityJobIds(` ${VALIDATED.toUpperCase()} `)).toEqual({ jobIds: [VALIDATED], dropped: 0 });
  });

  it('is intersected with the model\'s validated jobs: another well-formed job is dropped and counted', () => {
    expect(parseTaPriorityJobIds(`${OTHER},${VALIDATED}`)).toEqual({ jobIds: [VALIDATED], dropped: 1 });
    expect(parseTaPriorityJobIds(OTHER)).toEqual({ jobIds: [], dropped: 1 });
  });

  it('drops malformed entries and duplicates, and counts them', () => {
    expect(parseTaPriorityJobIds(`not-a-uuid,${VALIDATED},${VALIDATED},{${VALIDATED}}`)).toEqual({ jobIds: [VALIDATED], dropped: 3 });
  });

  it(`keeps at most ${TA_PRIORITY_MAX_JOBS} well-formed jobs before the intersection`, () => {
    const many = Array.from({ length: 25 }, (_, i) => `0b580000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const model: TaPriorityModel = { ...TA_PRIORITY_MODEL_V1, validated_ashby_job_ids: many };
    const r = parseTaPriorityJobIds(many.join(','), model);
    expect(r.jobIds).toEqual(many.slice(0, 20));
    expect(r.dropped).toBe(5);
  });

  it('loadTaPriorityConfig reads both variables', () => {
    expect(loadTaPriorityConfig({ TA_PRIORITY_ENABLED: 'on', TA_PRIORITY_ASHBY_JOB_IDS: `${VALIDATED},${OTHER}` }))
      .toEqual({ enabled: true, jobIds: [VALIDATED], dropped: 1 });
    expect(loadTaPriorityConfig({})).toEqual({ enabled: false, jobIds: [], dropped: 0 });
  });
});
