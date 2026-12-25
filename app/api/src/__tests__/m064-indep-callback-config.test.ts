/**
 * M064 independent tests (WP-T1): the call-back line's configuration,
 * `integrations/plivo-callback/config.ts`.
 *
 * Written blind from design-v4 §5.2 (config.ts table) and §5.7 only:
 *   - PLIVO_CALLBACK_ENABLED exactly 'on' enables;
 *   - PLIVO_CALLBACK_URL_KEY valid iff ^[A-Za-z0-9_-]{43,128}$, '' unless valid;
 *   - PLIVO_CALLBACK_BASE_URL https, no query, no fragment, no trailing slash, '' unless valid;
 *   - PLIVO_CALLBACK_AUDIO_BASE_URL https, no query, '' = Speak only;
 *   - PLIVO_AUTH_TOKEN kept when >= 16 characters, else null;
 *   - active = enabled && key valid && base URL valid;
 *   - describePlivoCallbackConfig returns booleans only.
 *
 * Every key and token below is built from parts (secret-scanner rule).
 */

import { describe, it, expect } from 'vitest';
import {
  loadPlivoCallbackConfig,
  describePlivoCallbackConfig,
  type PlivoCallbackConfig,
} from '../integrations/plivo-callback/config.js';

const BASE = 'https://api.example.test/api/integrations/plivo-callback';
const AUDIO_BASE = 'https://web.example.test/phone-callback';
/** 45 characters from the allowed class. */
const URL_KEY = ['cbk', 'Q'.repeat(18), '_', 'r'.repeat(18), '-', 'w'.repeat(4)].join('');
/** 18 characters: a provisioned carrier token. */
const CARRIER_TOKEN = ['plv', 'x'.repeat(14), '7'].join('');

function env(over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    PLIVO_CALLBACK_ENABLED: 'on',
    PLIVO_CALLBACK_URL_KEY: URL_KEY,
    PLIVO_CALLBACK_BASE_URL: BASE,
    ...over,
  } as NodeJS.ProcessEnv;
}

describe('M064 config: the switch', () => {
  it('on + valid key + valid base URL is active', () => {
    const c = loadPlivoCallbackConfig(env());
    expect(c.enabled).toBe(true);
    expect(c.key).toBe(URL_KEY);
    expect(c.baseUrl).toBe(BASE);
    expect(c.active).toBe(true);
  });

  it('only the exact string "on" enables (anything else is off and inactive)', () => {
    for (const v of ['ON', 'On', 'true', '1', 'yes', 'enabled', '', ' on', 'on ', 'off']) {
      const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_ENABLED: v }));
      expect(c.enabled, JSON.stringify(v)).toBe(false);
      expect(c.active, JSON.stringify(v)).toBe(false);
    }
  });

  it('unset switch: off and inactive', () => {
    const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_ENABLED: undefined }));
    expect(c.enabled).toBe(false);
    expect(c.active).toBe(false);
  });

  it('an empty environment is fully off: no key, no URLs, no token', () => {
    const c = loadPlivoCallbackConfig({} as NodeJS.ProcessEnv);
    expect(c).toEqual({
      enabled: false,
      key: '',
      baseUrl: '',
      audioBaseUrl: '',
      authToken: null,
      active: false,
    });
  });
});

describe('M064 config: the URL key ^[A-Za-z0-9_-]{43,128}$', () => {
  it('42 characters is invalid (empty key, inactive); 43 is valid', () => {
    const k42 = 'a'.repeat(42);
    const k43 = 'a'.repeat(43);
    const c42 = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_URL_KEY: k42 }));
    expect(c42.key).toBe('');
    expect(c42.active).toBe(false);
    expect(c42.enabled).toBe(true);
    const c43 = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_URL_KEY: k43 }));
    expect(c43.key).toBe(k43);
    expect(c43.active).toBe(true);
  });

  it('128 characters is valid; 129 is invalid', () => {
    const k128 = ['Z'.repeat(64), '_'.repeat(32), '-'.repeat(32)].join('');
    const k129 = k128 + 'Z';
    expect(k128).toHaveLength(128);
    expect(loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_URL_KEY: k128 })).key).toBe(k128);
    const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_URL_KEY: k129 }));
    expect(c.key).toBe('');
    expect(c.active).toBe(false);
  });

  it('a character outside the class anywhere makes the whole key invalid', () => {
    for (const bad of ['+', '/', '=', '.', ' ', '%', '~', '?', '#', 'é']) {
      const k = 'b'.repeat(30) + bad + 'b'.repeat(20);
      const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_URL_KEY: k }));
      expect(c.key, JSON.stringify(bad)).toBe('');
      expect(c.active, JSON.stringify(bad)).toBe(false);
    }
  });

  it('missing or empty key: inactive', () => {
    expect(loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_URL_KEY: undefined })).active).toBe(false);
    expect(loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_URL_KEY: '' })).active).toBe(false);
  });

  it('the env-example placeholder replace_me is not a valid key', () => {
    const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_URL_KEY: 'replace_me' }));
    expect(c.key).toBe('');
    expect(c.active).toBe(false);
  });
});

describe('M064 config: the base URL (https, no query, no fragment, no trailing slash)', () => {
  it('rejects http, a query, a fragment, a trailing slash and junk (empty base URL, inactive)', () => {
    for (const bad of [
      'http://api.example.test/api/integrations/plivo-callback',
      `${BASE}?x=1`,
      `${BASE}#frag`,
      `${BASE}/`,
      'api.example.test/api/integrations/plivo-callback',
      'not a url',
      'ftp://api.example.test/x',
      'javascript:alert(1)',
    ]) {
      const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_BASE_URL: bad }));
      expect(c.baseUrl, bad).toBe('');
      expect(c.active, bad).toBe(false);
    }
  });

  it('missing base URL: inactive even with the switch on and a valid key', () => {
    const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_BASE_URL: undefined }));
    expect(c.baseUrl).toBe('');
    expect(c.active).toBe(false);
  });
});

describe('M064 config: the audio base URL (https, no query; empty = Speak only)', () => {
  it('a valid https audio base URL is kept; it does not affect active', () => {
    const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO_BASE }));
    expect(c.audioBaseUrl).toBe(AUDIO_BASE);
    expect(c.active).toBe(true);
  });

  it('unset audio base URL: empty string, still active', () => {
    const c = loadPlivoCallbackConfig(env());
    expect(c.audioBaseUrl).toBe('');
    expect(c.active).toBe(true);
  });

  it('http or a query: dropped to empty (Speak only), still active', () => {
    for (const bad of ['http://web.example.test/phone-callback', `${AUDIO_BASE}?v=1`]) {
      const c = loadPlivoCallbackConfig(env({ PLIVO_CALLBACK_AUDIO_BASE_URL: bad }));
      expect(c.audioBaseUrl, bad).toBe('');
      expect(c.active, bad).toBe(true);
    }
  });
});

describe('M064 config: the carrier token (>= 16 characters, else not provisioned)', () => {
  it('15 characters is null; 16 is kept', () => {
    const t15 = 'm'.repeat(14) + '5';
    const t16 = 'm'.repeat(15) + '6';
    expect(loadPlivoCallbackConfig(env({ PLIVO_AUTH_TOKEN: t15 })).authToken).toBeNull();
    expect(loadPlivoCallbackConfig(env({ PLIVO_AUTH_TOKEN: t16 })).authToken).toBe(t16);
  });

  it('unset or empty token: null; the token never changes active', () => {
    expect(loadPlivoCallbackConfig(env()).authToken).toBeNull();
    expect(loadPlivoCallbackConfig(env({ PLIVO_AUTH_TOKEN: '' })).authToken).toBeNull();
    expect(loadPlivoCallbackConfig(env({ PLIVO_AUTH_TOKEN: CARRIER_TOKEN })).active).toBe(true);
    expect(loadPlivoCallbackConfig(env({ PLIVO_AUTH_TOKEN: undefined })).active).toBe(true);
  });
});

describe('M064 config: describePlivoCallbackConfig returns booleans only', () => {
  it('every field is a boolean and no secret or URL is present', () => {
    const c = loadPlivoCallbackConfig(env({
      PLIVO_AUTH_TOKEN: CARRIER_TOKEN,
      PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO_BASE,
    }));
    const d = describePlivoCallbackConfig(c);
    expect(Object.keys(d).sort()).toEqual(
      ['active', 'audioConfigured', 'baseUrlValid', 'enabled', 'keyValid', 'tokenProvisioned'].sort(),
    );
    for (const [k, v] of Object.entries(d)) expect(typeof v, k).toBe('boolean');
    expect(d).toEqual({
      enabled: true,
      keyValid: true,
      baseUrlValid: true,
      audioConfigured: true,
      tokenProvisioned: true,
      active: true,
    });
    const blob = JSON.stringify(d);
    expect(blob).not.toContain(URL_KEY);
    expect(blob).not.toContain(CARRIER_TOKEN);
    expect(blob).not.toContain('example.test');
  });

  it('reports each missing piece as false', () => {
    const d = describePlivoCallbackConfig(loadPlivoCallbackConfig({} as NodeJS.ProcessEnv));
    expect(d).toEqual({
      enabled: false,
      keyValid: false,
      baseUrlValid: false,
      audioConfigured: false,
      tokenProvisioned: false,
      active: false,
    });
  });

  it('describes a hand-built config without reading the environment', () => {
    const c: PlivoCallbackConfig = {
      enabled: true,
      key: URL_KEY,
      baseUrl: BASE,
      audioBaseUrl: '',
      authToken: null,
      active: true,
    };
    expect(describePlivoCallbackConfig(c)).toEqual({
      enabled: true,
      keyValid: true,
      baseUrlValid: true,
      audioConfigured: false,
      tokenProvisioned: false,
      active: true,
    });
  });
});
