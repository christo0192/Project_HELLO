/**
 * M060: the accent listening agent's switch, scorer URL and token (config.ts).
 */
import { describe, expect, it } from 'vitest';
import { isAccentAudioEnabled, loadAccentAudioConfig, parseAccentAudioSwitch, parseScorerToken, parseScorerUrl } from '../config.js';

// Built at run time: never a key-like literal in the source.
const TOKEN = 'x'.repeat(40);

describe('the switch', () => {
  it.each([
    ['on', true], [' ON ', true], ['On', true], ['off', false], ['', false], ['1', false], ['true', false], ['onn', false],
  ])('ACCENT_AUDIO_ENABLED=%j is %s', (raw, on) => {
    expect(parseAccentAudioSwitch(raw)).toBe(on);
    expect(isAccentAudioEnabled({ ACCENT_AUDIO_ENABLED: raw })).toBe(on);
  });

  it('unset is off', () => {
    expect(isAccentAudioEnabled({})).toBe(false);
    expect(parseAccentAudioSwitch(undefined)).toBe(false);
  });
});

describe('the scorer URL', () => {
  it.each([
    ['http://project-hello-accent-scorer.flycast', 'http://project-hello-accent-scorer.flycast'],
    ['http://project-hello-accent-scorer.flycast/', 'http://project-hello-accent-scorer.flycast'],
    ['https://scorer.example.test:8443', 'https://scorer.example.test:8443'],
  ])('%j is the origin %j', (raw, origin) => {
    expect(parseScorerUrl(raw)).toBe(origin);
  });

  it.each([
    'ftp://scorer.example.test', 'http://scorer.example.test/v1/score', 'http://user:pw@scorer.example.test',
    'http://scorer.example.test/?a=1', 'http://scorer.example.test/#x', 'not a url', '', '   ',
  ])('%j is refused', (raw) => {
    expect(parseScorerUrl(raw)).toBeNull();
  });
});

describe('the token', () => {
  it('32 characters or more, no whitespace', () => {
    expect(parseScorerToken('x'.repeat(32))).toBe('x'.repeat(32));
    expect(parseScorerToken('x'.repeat(31))).toBeNull();
    expect(parseScorerToken(`${'x'.repeat(20)} ${'x'.repeat(20)}`)).toBeNull();
    expect(parseScorerToken(undefined)).toBeNull();
  });
});

describe('the whole configuration', () => {
  const on = { ACCENT_AUDIO_ENABLED: 'on', ACCENT_SCORER_URL: 'http://project-hello-accent-scorer.flycast', ACCENT_SCORER_TOKEN: TOKEN };

  it('on with both values is usable', () => {
    expect(loadAccentAudioConfig(on)).toEqual({ ok: true, scorerUrl: 'http://project-hello-accent-scorer.flycast', token: TOKEN });
  });

  it('each missing or malformed value names its problem (never the value)', () => {
    expect(loadAccentAudioConfig({ ...on, ACCENT_AUDIO_ENABLED: 'off' })).toEqual({ ok: false, problem: 'disabled' });
    expect(loadAccentAudioConfig({ ...on, ACCENT_SCORER_URL: '' })).toEqual({ ok: false, problem: 'url_missing' });
    expect(loadAccentAudioConfig({ ...on, ACCENT_SCORER_URL: undefined })).toEqual({ ok: false, problem: 'url_missing' });
    expect(loadAccentAudioConfig({ ...on, ACCENT_SCORER_URL: 'http://h/path' })).toEqual({ ok: false, problem: 'url_invalid' });
    expect(loadAccentAudioConfig({ ...on, ACCENT_SCORER_TOKEN: undefined })).toEqual({ ok: false, problem: 'token_missing' });
    expect(loadAccentAudioConfig({ ...on, ACCENT_SCORER_TOKEN: 'replace_me' })).toEqual({ ok: false, problem: 'token_invalid' });
  });
});
