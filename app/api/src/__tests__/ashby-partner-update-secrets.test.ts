/**
 * M042 part B, S6: a customer's Ashby key at rest (integrations/ashby-partner/secrets.ts) and the update
 * switches (config.ts). Seal/open round trip; the stored shape fits the 0166 CHECK; a key sealed for one
 * connection cannot be opened for another (AAD); a changed byte fails; the previous sealing key still
 * opens; rekey moves a value to the current key and leaves a current one alone; failures are closed codes
 * that never carry the key. Config: read per call, booleans only in describe. Invented data; every
 * key-like value is built from parts at run time.
 */
import { describe, expect, it } from 'vitest';
import {
  ashbyKeyFingerprint,
  isUsableAshbyKey,
  openAshbyKey,
  resealAshbyKey,
  sealAshbyKey,
  sealingKeyId,
} from '../integrations/ashby-partner/secrets.js';
import {
  describeAshbyPartnerUpdatesConfig,
  loadAshbyPartnerUpdatesConfig,
} from '../integrations/ashby-partner/config.js';

const CONN_1 = '6e000000-0000-4000-8000-000000000001';
const CONN_2 = '6e000000-0000-4000-8000-000000000002';
const SEAL_NOW = Buffer.alloc(32, 3);
const SEAL_OLD = Buffer.alloc(32, 4);
/** An invented Ashby key, built from parts. */
const ASHBY = ['inv', 'ented', '-ashby-', 'k3y-', 'x'.repeat(20)].join('');
/** The 0166 CHECK on partner_connections.ashby_key_ciphertext. */
const COLUMN_CHECK = /^v1\.[a-z0-9]{1,16}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{8,}$/;

describe('seal and open', () => {
  it('round trip; the shape fits the column CHECK; the fingerprint is 8 hex of sha256(key)', () => {
    const s = sealAshbyKey(ASHBY, CONN_1, SEAL_NOW);
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(s.sealed).toMatch(COLUMN_CHECK);
    expect(s.sealed.length).toBeLessThanOrEqual(1460);
    expect(s.sealed.split('.')[1]).toBe(sealingKeyId(SEAL_NOW));
    expect(s.sealed).not.toContain(ASHBY);
    expect(s.fingerprint).toBe(ashbyKeyFingerprint(ASHBY));
    expect(s.fingerprint).toMatch(/^[a-f0-9]{8}$/);
    expect(openAshbyKey(s.sealed, CONN_1, { current: SEAL_NOW, previous: null })).toEqual({ ok: true, key: ASHBY, sealedWith: 'current' });
    // A fresh IV each time.
    const again = sealAshbyKey(ASHBY, CONN_1, SEAL_NOW);
    expect(again.ok && again.sealed !== s.sealed).toBe(true);
  });

  it('a key sealed for one connection cannot be opened for another (the AAD binds the connection id)', () => {
    const s = sealAshbyKey(ASHBY, CONN_1, SEAL_NOW);
    if (!s.ok) throw new Error('seal');
    expect(openAshbyKey(s.sealed, CONN_2, { current: SEAL_NOW, previous: null })).toEqual({ ok: false, code: 'auth_failed' });
  });

  it('a changed byte, a wrong sealing key, an unknown key id and a malformed value fail closed', () => {
    const s = sealAshbyKey(ASHBY, CONN_1, SEAL_NOW);
    if (!s.ok) throw new Error('seal');
    const parts = s.sealed.split('.');
    const body = parts[4]!;
    const flipped = [...parts.slice(0, 4), (body[0] === 'A' ? 'B' : 'A') + body.slice(1)].join('.');
    expect(openAshbyKey(flipped, CONN_1, { current: SEAL_NOW, previous: null })).toEqual({ ok: false, code: 'auth_failed' });
    expect(openAshbyKey(s.sealed, CONN_1, { current: SEAL_OLD, previous: null })).toEqual({ ok: false, code: 'unknown_sealing_key' });
    expect(openAshbyKey(s.sealed, CONN_1, { current: null, previous: null })).toEqual({ ok: false, code: 'unknown_sealing_key' });
    for (const bad of ['', 'v2.' + s.sealed.slice(3), s.sealed + '.x', 'v1.zz.short']) {
      expect(openAshbyKey(bad, CONN_1, { current: SEAL_NOW, previous: null })).toEqual({ ok: false, code: 'malformed' });
    }
    expect(openAshbyKey(s.sealed, 'not-a-uuid', { current: SEAL_NOW, previous: null })).toEqual({ ok: false, code: 'malformed' });
  });

  it('refuses to seal without a 32-byte key, for a bad connection id, or an unusable Ashby key', () => {
    expect(sealAshbyKey(ASHBY, CONN_1, null)).toEqual({ ok: false, code: 'no_sealing_key' });
    expect(sealAshbyKey(ASHBY, CONN_1, Buffer.alloc(16, 1))).toEqual({ ok: false, code: 'no_sealing_key' });
    expect(sealAshbyKey(ASHBY, 'x', SEAL_NOW)).toEqual({ ok: false, code: 'bad_connection' });
    for (const bad of ['short', `${ASHBY}:x`, `${ASHBY} x`, 'k'.repeat(513)]) {
      expect(isUsableAshbyKey(bad)).toBe(false);
      expect(sealAshbyKey(bad, CONN_1, SEAL_NOW)).toEqual({ ok: false, code: 'bad_key' });
    }
    expect(isUsableAshbyKey(ASHBY)).toBe(true);
  });

  it('no failure answer carries the key', () => {
    const s = sealAshbyKey(ASHBY, CONN_1, SEAL_NOW);
    if (!s.ok) throw new Error('seal');
    const answers = [
      openAshbyKey(s.sealed, CONN_2, { current: SEAL_NOW, previous: null }),
      openAshbyKey(s.sealed, CONN_1, { current: SEAL_OLD, previous: null }),
      resealAshbyKey(s.sealed, CONN_2, { current: SEAL_NOW, previous: null }),
    ];
    for (const a of answers) expect(JSON.stringify(a)).not.toContain(ASHBY);
  });
});

describe('rotation of the sealing key', () => {
  it('the previous key still opens what it sealed', () => {
    const s = sealAshbyKey(ASHBY, CONN_1, SEAL_OLD);
    if (!s.ok) throw new Error('seal');
    expect(openAshbyKey(s.sealed, CONN_1, { current: SEAL_NOW, previous: SEAL_OLD })).toEqual({ ok: true, key: ASHBY, sealedWith: 'previous' });
  });

  it('rekey re-seals a previous-key value under the current key, and leaves a current one unchanged', () => {
    const old = sealAshbyKey(ASHBY, CONN_1, SEAL_OLD);
    if (!old.ok) throw new Error('seal');
    const r = resealAshbyKey(old.sealed, CONN_1, { current: SEAL_NOW, previous: SEAL_OLD });
    expect(r.ok && r.changed).toBe(true);
    if (!r.ok || !r.changed) return;
    expect(r.sealed.split('.')[1]).toBe(sealingKeyId(SEAL_NOW));
    expect(openAshbyKey(r.sealed, CONN_1, { current: SEAL_NOW, previous: null })).toEqual({ ok: true, key: ASHBY, sealedWith: 'current' });
    expect(resealAshbyKey(r.sealed, CONN_1, { current: SEAL_NOW, previous: SEAL_OLD })).toEqual({ ok: true, changed: false });
    expect(resealAshbyKey(old.sealed, CONN_1, { current: null, previous: SEAL_OLD })).toEqual({ ok: false, code: 'no_sealing_key' });
    expect(resealAshbyKey(old.sealed, CONN_1, { current: SEAL_NOW, previous: null })).toEqual({ ok: false, code: 'unknown_sealing_key' });
  });
});

describe('the update switches (config.ts)', () => {
  const b64 = (b: Buffer) => b.toString('base64');

  it('off by default; on only for the literal true; sealing keys exactly 32 bytes; read per call', () => {
    expect(loadAshbyPartnerUpdatesConfig({})).toEqual({ updatesEnabled: false, secretKey: null, secretKeyPrevious: null });
    expect(loadAshbyPartnerUpdatesConfig({ ASHBY_PARTNER_UPDATES_ENABLED: 'TRUE' }).updatesEnabled).toBe(false);
    expect(loadAshbyPartnerUpdatesConfig({ ASHBY_PARTNER_UPDATES_ENABLED: 'true' }).updatesEnabled).toBe(true);
    const c = loadAshbyPartnerUpdatesConfig({ ASHBY_PARTNER_SECRET_KEY: b64(SEAL_NOW), ASHBY_PARTNER_SECRET_KEY_PREVIOUS: b64(SEAL_OLD).replace(/\+/g, '-') });
    expect(c.secretKey?.equals(SEAL_NOW)).toBe(true);
    expect(c.secretKeyPrevious?.equals(SEAL_OLD)).toBe(true);
    for (const bad of ['replace_me', '', b64(Buffer.alloc(16, 1)), b64(Buffer.alloc(48, 1)), 'not base64!']) {
      expect(loadAshbyPartnerUpdatesConfig({ ASHBY_PARTNER_SECRET_KEY: bad }).secretKey).toBeNull();
    }
  });

  it('describe returns booleans only', () => {
    const d = describeAshbyPartnerUpdatesConfig(loadAshbyPartnerUpdatesConfig({
      ASHBY_PARTNER_UPDATES_ENABLED: 'true', ASHBY_PARTNER_SECRET_KEY: b64(SEAL_NOW),
    }));
    expect(d).toEqual({ updatesEnabled: true, secretKeyConfigured: true, previousSecretKeyConfigured: false });
    for (const v of Object.values(d)) expect(typeof v).toBe('boolean');
  });
});
