/**
 * Natural chat off is today, byte for byte (M066 N13), for both bots: the same conversations as before 0260.
 *
 * fixtures/whatsapp-indep-before.json was written by this file on the tree of 7c110955b (the last commit without
 * 0260, its own code and its own migrations): WHATSAPP_INDEP_RECORD=<file> writes instead of comparing.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { transcript, WALKS, type Transcript } from './support/whatsapp-indep-walks.js';
import { PGLITE_DIR, World } from './support/whatsapp-indep-world.js';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/whatsapp-indep-before.json');
const RECORD = process.env.WHATSAPP_INDEP_RECORD;

/** Only the columns of before are compared; a new column must be at rest (see `atRest`). */
function onlyOld(now: string, before: string[]): string {
  const keys = new Set(before.flatMap((b) => Object.keys(JSON.parse(b) as object)));
  return JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(now) as Record<string, unknown>).filter(([k]) => keys.has(k))));
}
function added(now: string, before: string[]): Record<string, unknown> {
  const keys = new Set(before.flatMap((b) => Object.keys(JSON.parse(b) as object)));
  return Object.fromEntries(Object.entries(JSON.parse(now) as Record<string, unknown>).filter(([k]) => !keys.has(k)));
}

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!PGLITE_DIR)('natural chat off is the chat of before', () => {
  let w: World;
  const golden: Record<string, Transcript> = RECORD ? {} : JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Transcript>;
  beforeAll(async () => { w = await World.open(); }, 900_000);
  afterAll(async () => { await w?.close(); if (RECORD) writeFileSync(RECORD, `${JSON.stringify(golden, null, 1)}\n`); });

  const modes = RECORD ? [['recording', { env: false, db: false }] as const] : [
    ['both off', { env: false, db: false }] as const,
    ['only the server setting on', { env: true, db: false }] as const,
    ['only the database switch on', { env: false, db: true }] as const,
  ];
  for (const [mode, sw] of modes) {
    describe(mode, () => {
      for (const [name, start, run] of WALKS) {
        it(name, async () => {
          let t!: Transcript;
          w.people = 0;
          await w.scene(sw, start, async (s) => { t = await transcript(s, await run(s)); });
          if (RECORD) { golden[name] = t; return; }
          const g = golden[name]!;
          expect(t.phone).toEqual(g.phone);
          expect(t.model).toEqual(g.model);
          expect(t.calls).toEqual(g.calls);
          expect(t.dialWakes).toBe(g.dialWakes);
          for (const [table, before] of Object.entries(g.rows)) {
            const now = t.rows[table]!;
            if (before.length === 0) { expect(now, table).toEqual([]); continue; }
            // The recording was made with cycles created on the wall clock (masked 'T'); the test world now writes that
            // one value itself, on the scene's clock (N53). Every other column is compared as it is.
            const old = (r: string): string => (table === 'phone_engagements'
              ? onlyOld(r, before).replace(/"created_at":"[^"]*"/, '"created_at":"T"') : onlyOld(r, before));
            expect(now.map(old).sort(), table).toEqual([...before].sort());
            for (const r of now) {
              const { seq: _seq, ...rest } = added(r, before);
              // Only the database switch on: the trigger marks the row, the words sent are still the old ones (checked above).
              if (sw.db && table === 'whatsapp_messages' && rest.voice === 'en') delete rest.voice;
              for (const [k, v] of Object.entries(rest)) expect([null, false, 0], `${table}.${k}`).toContain(v);
            }
          }
        });
      }
    });
  }
});
