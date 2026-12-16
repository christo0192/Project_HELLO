/**
 * M042 part A: the partner API inside the real app, its switches, and its isolation.
 *
 * Proves: `createApp()` mounts the router before staff auth; with the default environment
 * every partner path is an empty 404 with no database call (spied on the service-role
 * client); with the flag on, an unauthenticated call gets the partner 401 (never the staff
 * one) and only the request log is written; the config never throws and ignores unknown
 * products; nothing under integrations/ashby imports the partner module, and app.ts is the
 * only existing source file that does; the key format and the Basic-header parser.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { supabase } from '../lib/supabase.js';
import { isPublicRoute } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { describeAshbyPartnerConfig, loadAshbyPartnerConfig } from '../integrations/ashby-partner/config.js';
import {
  hashPartnerSecret,
  mintKeyId,
  mintPartnerApiKey,
  parsePartnerApiKey,
  partnerSecretMatches,
} from '../integrations/ashby-partner/keys.js';
import { presentedPartnerKey } from '../integrations/ashby-partner/auth.js';

const MOUNT = '/api/integrations/ashby-partner';
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAMES = ['ASHBY_PARTNER_ENABLED', 'ASHBY_PARTNER_PRODUCTS', 'ASHBY_PARTNER_IP_SALT'] as const;

describe('createApp()', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore());
    for (const name of NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('default environment: every partner path is an empty 404 with no database call', async () => {
    const from = vi.spyOn(supabase, 'from');
    const rpc = vi.spyOn(supabase, 'rpc');
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    for (const route of ['assessment.list', 'assessment.start', 'assessment.cancel', 'anything']) {
      const res = await request(app).post(`${MOUNT}/${route}`)
        .set('Authorization', `Basic ${Buffer.from('hlp_aaaaaaaaaaaa_x:').toString('base64')}`)
        .send({ assessment_id: '6a000000-0000-4000-8000-0000000000dd' });
      expect(res.status, route).toBe(404);
      expect(res.text, route).toBe('');
    }
    expect((await request(app).get(`${MOUNT}/assessment.list`)).status).toBe(404);
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(['false', 'TRUE', '1', 'yes', ''])('ASHBY_PARTNER_ENABLED=%j is still dark', async (value) => {
    process.env.ASHBY_PARTNER_ENABLED = value;
    const from = vi.spyOn(supabase, 'from');
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    expect((await request(app).post(`${MOUNT}/assessment.list`).send({})).status).toBe(404);
    expect(from).not.toHaveBeenCalled();
  });

  it('enabled: an unauthenticated call gets the partner 401, never the staff middleware, and only the request log is written', async () => {
    process.env.ASHBY_PARTNER_ENABLED = 'true';
    process.env.ASHBY_PARTNER_PRODUCTS = 'r1';
    const tables: string[] = [];
    const inserted: unknown[] = [];
    vi.spyOn(supabase, 'from').mockImplementation(((table: string) => {
      tables.push(table);
      return { insert: async (row: unknown) => { inserted.push(row); return { error: null }; } };
    }) as never);
    const rpc = vi.spyOn(supabase, 'rpc');
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    const res = await request(app).post(`${MOUNT}/assessment.list`).send({});
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, errors: ['unauthorized'], errorInfo: { code: 'unauthorized' } });
    expect(tables).toEqual(['partner_request_log']);
    expect(inserted).toEqual([expect.objectContaining({ connection_id: null, endpoint: 'assessment.list', outcome: 'unauthorized', http_status: 401 })]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('the partner paths are not in the staff public-route allowlist (the router answers them itself)', () => {
    for (const route of ['assessment.list', 'assessment.start', 'assessment.cancel']) {
      expect(isPublicRoute('POST', `${MOUNT}/${route}`)).toBe(false);
    }
  });
});

describe('config', () => {
  it('only the literal true enables; only implemented products count; never throws', () => {
    expect(loadAshbyPartnerConfig({}).enabled).toBe(false);
    expect(loadAshbyPartnerConfig({ ASHBY_PARTNER_ENABLED: 'True' }).enabled).toBe(false);
    expect(loadAshbyPartnerConfig({ ASHBY_PARTNER_ENABLED: 'true' }).enabled).toBe(true);
    expect([...loadAshbyPartnerConfig({}).products]).toEqual([]);
    // Christy's phone screening is implemented since 0213; unknown words are still ignored.
    expect([...loadAshbyPartnerConfig({ ASHBY_PARTNER_PRODUCTS: ' R1 , phone,zzz,,' }).products]).toEqual(['r1', 'phone']);
    expect([...loadAshbyPartnerConfig({ ASHBY_PARTNER_PRODUCTS: 'phone' }).products]).toEqual(['phone']);
    expect([...loadAshbyPartnerConfig({ ASHBY_PARTNER_PRODUCTS: 'r1' }).products]).toEqual(['r1']);
    expect(() => loadAshbyPartnerConfig({ ASHBY_PARTNER_PRODUCTS: '\u0000,,,' })).not.toThrow();
  });

  it('the IP salt: a placeholder or short value falls back to a per-process random salt, never shown', () => {
    const fallback = loadAshbyPartnerConfig({ ASHBY_PARTNER_IP_SALT: 'replace_me' });
    expect(fallback.ipSaltConfigured).toBe(false);
    expect(fallback.ipSalt).toMatch(/^[a-f0-9]{64}$/);
    expect(loadAshbyPartnerConfig({ ASHBY_PARTNER_IP_SALT: 'short' }).ipSaltConfigured).toBe(false);
    const set = loadAshbyPartnerConfig({ ASHBY_PARTNER_IP_SALT: 'a-long-enough-fixture-salt' });
    expect(set.ipSalt).toBe('a-long-enough-fixture-salt');
    expect(JSON.stringify(describeAshbyPartnerConfig(set))).not.toContain('fixture-salt');
  });
});

describe('keys', () => {
  it('mints hlp_<12 base32>_<43 base64url>, stores only the SHA-256 of the secret', () => {
    const k = mintPartnerApiKey();
    expect(k.plaintext).toMatch(/^hlp_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/);
    const parsed = parsePartnerApiKey(k.plaintext)!;
    expect(parsed.keyId).toBe(k.keyId);
    expect(k.secretSha256).toBe(hashPartnerSecret(parsed.secret));
    expect(k.secretSha256).not.toContain(parsed.secret);
    expect(mintKeyId()).toMatch(/^[a-z2-7]{12}$/);
    expect(mintPartnerApiKey().plaintext).not.toBe(k.plaintext);
  });

  it('parses only the exact shape', () => {
    for (const bad of ['', 'hlp_', `hlp_AAAAAAAAAAAA_${'a'.repeat(43)}`, `hlp_aaaaaaaaaaaa_${'a'.repeat(42)}`, `xlp_aaaaaaaaaaaa_${'a'.repeat(43)}`, `hlp_aaaaaaaaaaaa_${'a'.repeat(43)} `]) {
      expect(parsePartnerApiKey(bad), bad).toBeNull();
    }
  });

  it('compares secrets in constant time and never matches without a stored digest', () => {
    const k = mintPartnerApiKey();
    const { secret } = parsePartnerApiKey(k.plaintext)!;
    expect(partnerSecretMatches(secret, k.secretSha256)).toBe(true);
    expect(partnerSecretMatches(`${secret}x`, k.secretSha256)).toBe(false);
    expect(partnerSecretMatches(secret, null)).toBe(false);
    expect(partnerSecretMatches(secret, 'not-hex')).toBe(false);
  });

  it('reads the key from the Basic username (empty password) or password (empty username) only', () => {
    const b = (s: string) => `Basic ${Buffer.from(s).toString('base64')}`;
    expect(presentedPartnerKey(b('key:'))).toBe('key');
    expect(presentedPartnerKey(b(':key'))).toBe('key');
    expect(presentedPartnerKey(b('key:other'))).toBeNull();
    expect(presentedPartnerKey(b(':'))).toBeNull();
    expect(presentedPartnerKey(b('key'))).toBeNull();
    expect(presentedPartnerKey(`Bearer ${Buffer.from('key:').toString('base64')}`)).toBeNull();
    expect(presentedPartnerKey(undefined)).toBeNull();
  });
});

describe('isolation from the custom Ashby integration (ruling M2)', () => {
  function filesUnder(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      return statSync(full).isDirectory() ? filesUnder(full) : full.endsWith('.ts') ? [full] : [];
    });
  }

  it('nothing under integrations/ashby imports integrations/ashby-partner', () => {
    const offenders = filesUnder(path.join(SRC, 'integrations', 'ashby'))
      .filter((file) => /ashby-partner/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('app.ts (routes) and index.ts (the partner runtime, part B S2) are the only non-test source files outside the module that import it', () => {
    const importers = filesUnder(SRC)
      .filter((file) => !file.includes(`${path.sep}__tests__${path.sep}`) && !file.includes(`${path.sep}ashby-partner${path.sep}`))
      .filter((file) => /from '\.[^']*ashby-partner\//.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC, file))
      .sort();
    expect(importers).toEqual(['app.ts', 'index.ts']);
  });

  it('the partner module never imports the custom integration', () => {
    const offenders = filesUnder(path.join(SRC, 'integrations', 'ashby-partner'))
      .filter((file) => /from '[^']*integrations\/ashby\/|from '\.\.\/ashby\//.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('user-visible text in the module says mock call, never role-play, and has no em dash', () => {
    for (const file of filesUnder(path.join(SRC, 'integrations', 'ashby-partner'))) {
      const strings = readFileSync(file, 'utf8').match(/'[^'\n]*'/g) ?? [];
      for (const s of strings) {
        expect(s, file).not.toMatch(/role-?play/i);
        expect(s, file).not.toContain('—');
      }
    }
  });
});
