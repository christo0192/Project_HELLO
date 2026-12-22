/**
 * Slice S2: the two structured-bot switch readers in `lib/r1/config.ts` (design v3 sections 3.1, 8.1,
 * 9.1 S2; ruling V2-M2 removed the `staff` mode). `off | on` only: `on` (trimmed, any case) reads on;
 * unset, blank, `off`, `staff` and any other value read off. Never throws; read lazily.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as r1Config from '../lib/r1/config.js';

// ---------------------------------------------------------------------------------------------
// ASSUMED BUILDER API (align with the builder here, in one edit).
// Named by the design: r1StructuredBuilderEnabled(), r1StructuredInterviewsEnabled().
// Assumed by the test writer: like the other R1 readers they take an optional env source
// (default process.env) and return a boolean.
// ---------------------------------------------------------------------------------------------
type Reader = (source?: NodeJS.ProcessEnv) => boolean;
const configExports = r1Config as unknown as Record<string, unknown>;
function reader(name: string): Reader {
  const fn = configExports[name];
  if (typeof fn !== 'function') throw new Error(`assumed export "${name}" is missing: align the assumption block`);
  return fn as Reader;
}
// ---------------------------------------------------------------------------------------------

const SWITCHES = [
  ['r1StructuredBuilderEnabled', 'R1_STRUCTURED_BUILDER'],
  ['r1StructuredInterviewsEnabled', 'R1_STRUCTURED_INTERVIEWS'],
] as const;

describe.each(SWITCHES)('%s reads %s', (readerName, variable) => {
  const read = (value: unknown) => reader(readerName)({ [variable]: value } as unknown as NodeJS.ProcessEnv);

  it('is off when unset', () => {
    expect(reader(readerName)({} as NodeJS.ProcessEnv)).toBe(false);
    expect(read(undefined)).toBe(false);
  });
  it('is off when blank', () => {
    expect(read('')).toBe(false);
    expect(read('   ')).toBe(false);
  });
  it('is off for "off" in any case', () => {
    for (const v of ['off', 'OFF', ' Off ']) expect(read(v)).toBe(false);
  });
  it('is on for "on", trimmed and in any case', () => {
    for (const v of ['on', 'ON', ' ON ', 'On', '\ton\n']) expect(read(v)).toBe(true);
  });
  it('is off for the removed "staff" mode (V2-M2)', () => {
    for (const v of ['staff', 'STAFF', ' staff ']) expect(read(v)).toBe(false);
  });
  it('is off for any other value, including true/1/yes', () => {
    for (const v of ['true', '1', 'yes', 'enabled', 'onn', 'o n', 'on,off', 'definitely']) expect(read(v)).toBe(false);
  });
  it('never throws on a non-string value and reads it off', () => {
    expect(() => read(123)).not.toThrow();
    expect(read(123)).toBe(false);
    expect(read(true)).toBe(false);
  });
  it('reads process.env lazily when called without a source', () => {
    const previous = process.env[variable];
    try {
      process.env[variable] = 'on';
      expect(reader(readerName)()).toBe(true);
      process.env[variable] = 'staff';
      expect(reader(readerName)()).toBe(false);
      delete process.env[variable];
      expect(reader(readerName)()).toBe(false);
    } finally {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    }
  });
});

describe('the two switches are independent', () => {
  it('turning the builder on does not turn interviews on, and the reverse', () => {
    const builder = reader('r1StructuredBuilderEnabled');
    const interviews = reader('r1StructuredInterviewsEnabled');
    expect(interviews({ R1_STRUCTURED_BUILDER: 'on' } as NodeJS.ProcessEnv)).toBe(false);
    expect(builder({ R1_STRUCTURED_INTERVIEWS: 'on' } as NodeJS.ProcessEnv)).toBe(false);
  });
  it('the existing R1 switches do not turn either on', () => {
    const env = { R1_ENABLED: 'true', R1_STAGED_ROLEPLAY_ENABLED: 'true', R1_VERDICT_ALWAYS_ACTS: '1' } as NodeJS.ProcessEnv;
    expect(reader('r1StructuredBuilderEnabled')(env)).toBe(false);
    expect(reader('r1StructuredInterviewsEnabled')(env)).toBe(false);
  });
});

describe('the switches are declared for operators', () => {
  const schema = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../../config/environment.schema.json', import.meta.url)), 'utf8'),
  ) as { components: { api: { variables: Record<string, { requiredInProduction: boolean; secret: boolean }> } } };
  const example = readFileSync(fileURLToPath(new URL('../../.env.example', import.meta.url)), 'utf8');

  it.each(SWITCHES.map(([, v]) => v))('%s is in config/environment.schema.json, not required in production, not secret', (variable) => {
    expect(schema.components.api.variables[variable]).toMatchObject({ requiredInProduction: false, secret: false });
  });
  it.each(SWITCHES.map(([, v]) => v))('%s is in app/api/.env.example and not switched on there', (variable) => {
    const line = example.split(/\r?\n/).find((l) => new RegExp(`^#?\\s*${variable}=`).test(l));
    expect(line, `${variable} missing from .env.example`).toBeDefined();
    expect(line!.split('=')[1]!.trim().toLowerCase()).not.toBe('on');
  });
});
