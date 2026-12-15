/**
 * M047 S7 switches: HIKU_REPORTS_ENABLED (the `reports` capability) and HIKU_DIGEST_ENABLED, both
 * off by default, on only for exactly "true"; a read tool may sit on `reports`, a write tool may not.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readHikuConfig } from '../config.js';
import { HikuToolRegistry, type HikuToolDefinition } from '../tools/registry.js';

describe('the S7 switches', () => {
  it('are off by default and with any value but "true"', () => {
    const off = readHikuConfig({ HIKU_ENABLED: 'true' }).config;
    expect(off.capabilities.reports).toBe(false);
    expect(off.digestEnabled).toBe(false);
    for (const v of ['True', '1', 'yes', 'on']) {
      const r = readHikuConfig({ HIKU_REPORTS_ENABLED: v, HIKU_DIGEST_ENABLED: v });
      expect(r.config.capabilities.reports).toBe(false);
      expect(r.config.digestEnabled).toBe(false);
      expect(r.problems.join(' ')).toContain('HIKU_REPORTS_ENABLED');
      expect(r.problems.join(' ')).toContain('HIKU_DIGEST_ENABLED');
    }
    const on = readHikuConfig({ HIKU_REPORTS_ENABLED: 'true', HIKU_DIGEST_ENABLED: 'true' }).config;
    expect(on.capabilities.reports).toBe(true);
    expect(on.digestEnabled).toBe(true);
  });

  it('the registry takes a read tool on `reports` and refuses a draft tool there', () => {
    const base = {
      name: 'report.test', class: 'read', roles: ['admin'], capability: 'reports', description: 'A test report.',
      input: z.object({}).strict(), label: 'Testing', handler: async () => ({ status: 'ok', raw: {} }), shaper: () => ({ data: {} }),
    } as unknown as HikuToolDefinition;
    expect(new HikuToolRegistry([base]).size).toBe(1);
    const draft = { ...base, class: 'draft', verify: { name: 'v', reads: 1, run: async () => [] } } as unknown as HikuToolDefinition;
    expect(() => new HikuToolRegistry([draft])).toThrow('hiku_tool_write_on_reads_switch');
  });
});
