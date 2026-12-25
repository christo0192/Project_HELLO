/**
 * M064 independent tests (WP-T1): the call-back line's XML and script,
 * `integrations/plivo-callback/xml.ts` and the `CALLBACK_CLIPS` table of
 * `integrations/plivo-callback/audio.ts`.
 *
 * Written blind from design-v4 §5.2 (xml.ts templates), §5.5 (the final
 * wording), §5.6 and §5.7. The expected documents are rebuilt here from the
 * design text by an independent template, never from the code under test.
 *
 * Covers AC-B8 (string compare of open / closed), AC-B10 (limited XML),
 * AC-B31 (Speak text exact; Play when usable), AC-B32 (escaping in `action`
 * and `<Play>`), plus well-formedness of every document.
 */

import { describe, it, expect } from 'vitest';
import {
  buildCallbackGreetingXml,
  buildCallbackSayXml,
  CALLBACK_STALE_XML,
  type CallbackXmlContext,
} from '../integrations/plivo-callback/xml.js';
import {
  CALLBACK_CLIPS,
  createCallbackAudio,
  type CallbackAudio,
  type CallbackClipKey,
} from '../integrations/plivo-callback/audio.js';
import type { CallbackGreeting, CallbackSay } from '../integrations/plivo-callback/stores.js';

// ── The design's script (§5.5), copied verbatim ─────────────────────────
const TEXT: Record<CallbackClipKey, string> = {
  greet_open:
    'Hello! This is Christy, from the hiring team at Interview Kickstart. You may have missed our call about a job opportunity. For a call back now, press 1. To stop calls from us, press 9.',
  greet_closed:
    'Hello! This is Christy, from the hiring team at Interview Kickstart. Our calling hours are 9 AM to 9 PM, India time. To stop calls from us, press 9.',
  press1:
    'Thank you. If a call back is possible right now, you will get a call from us within a couple of minutes. Please keep your phone nearby.',
  confirm9:
    'You pressed 9. To confirm that you do not want any more calls from us, press 9 again. To cancel, press any other key.',
  optout_done:
    'Thank you. Your request is noted. You will not get any more calls from us on this number. Goodbye.',
  goodbye: 'Thank you for calling. Goodbye.',
};
const FILE: Record<CallbackClipKey, string> = {
  greet_open: 'cb-greet-open-v1.wav',
  greet_closed: 'cb-greet-closed-v1.wav',
  press1: 'cb-press1-v1.wav',
  confirm9: 'cb-confirm9-v1.wav',
  optout_done: 'cb-optout-done-v1.wav',
  goodbye: 'cb-goodbye-v1.wav',
};
const ALL_KEYS = Object.keys(TEXT) as CallbackClipKey[];

const BASE = 'https://api.example.test/api/integrations/plivo-callback';
const AUDIO_BASE = 'https://web.example.test/phone-callback';
const URL_KEY = ['cbk', 'Q'.repeat(18), '_', 'r'.repeat(18), '-', 'w'.repeat(4)].join('');

const SPEAK_ONLY: CallbackAudio = { usable: () => false };
const PLAY_ALL: CallbackAudio = { usable: () => true };

function ctx(over: Partial<CallbackXmlContext> = {}): CallbackXmlContext {
  return { baseUrl: BASE, key: URL_KEY, audioBaseUrl: AUDIO_BASE, audio: SPEAK_ONLY, ...over };
}

// ── Independent template of §5.2 ────────────────────────────────────────
function esc(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
function prompt(k: CallbackClipKey, c: CallbackXmlContext): string {
  return c.audio.usable(k)
    ? `<Play>${esc(`${c.audioBaseUrl}/${FILE[k]}`)}</Play>`
    : `<Speak voice="WOMAN" language="en-US">${esc(TEXT[k])}</Speak>`;
}
function getDigits(valid: string, inner: string, c: CallbackXmlContext): string {
  return `<GetDigits action="${esc(`${c.baseUrl}/${c.key}/digits`)}" method="POST" timeout="8" digitTimeout="2" numDigits="1" retries="1" validDigits="${valid}" redirect="true" log="false">${inner}</GetDigits>`;
}
function expectedGreeting(g: CallbackGreeting, c: CallbackXmlContext): string {
  if (g === 'limited') return '<Response><Hangup reason="busy"/></Response>';
  if (g === 'open') {
    return `<Response>${getDigits('19', prompt('greet_open', c), c)}${prompt('goodbye', c)}<Hangup/></Response>`;
  }
  return `<Response>${getDigits('9', prompt('greet_closed', c), c)}${prompt('goodbye', c)}<Hangup/></Response>`;
}
function expectedSay(s: CallbackSay, c: CallbackXmlContext): string {
  if (s === 'confirm9') {
    return `<Response>${getDigits('0123456789*#', prompt('confirm9', c), c)}${prompt('goodbye', c)}<Hangup/></Response>`;
  }
  return `<Response>${prompt(s, c)}<Hangup/></Response>`;
}

/** A small strict well-formedness check for the closed Plivo vocabulary. */
function assertWellFormed(xml: string): void {
  const tokens = xml.match(/<[^<>]*>|[^<>]+/g) ?? [];
  expect(tokens.join(''), 'stray < or > outside a tag').toBe(xml);
  const stack: string[] = [];
  let roots = 0;
  for (const t of tokens) {
    if (t.startsWith('<')) {
      const m = /^<(\/)?([A-Za-z]+)((?:\s+[A-Za-z]+="[^"]*")*)\s*(\/)?>$/.exec(t);
      expect(m, `malformed tag ${t}`).not.toBeNull();
      const [, close, name, attrs, self] = m!;
      expect(['Response', 'GetDigits', 'Speak', 'Play', 'Hangup'], `unknown element ${name}`).toContain(name);
      for (const a of attrs.matchAll(/="([^"]*)"/g)) {
        expect(/&(?!(amp|lt|gt|quot|apos);)/.test(a[1]), `raw & in attribute ${t}`).toBe(false);
      }
      if (close) {
        expect(stack.pop(), `unbalanced </${name}>`).toBe(name);
      } else if (!self) {
        if (stack.length === 0) roots += 1;
        stack.push(name);
      } else if (stack.length === 0) {
        roots += 1;
      }
    } else {
      expect(stack.length, `text outside the root: ${t}`).toBeGreaterThan(0);
      expect(/&(?!(amp|lt|gt|quot|apos);)/.test(t), `raw & in text ${t}`).toBe(false);
    }
  }
  expect(stack, 'unclosed elements').toEqual([]);
  expect(roots, 'exactly one root').toBe(1);
  expect(xml.startsWith('<Response>'), 'root is <Response>').toBe(true);
}

describe('M064 script: CALLBACK_CLIPS is the §5.5 table', () => {
  it('exactly the six keys, each with its file and its exact text', () => {
    expect(Object.keys(CALLBACK_CLIPS).sort()).toEqual([...ALL_KEYS].sort());
    for (const k of ALL_KEYS) {
      expect(CALLBACK_CLIPS[k].file, k).toBe(FILE[k]);
      expect(CALLBACK_CLIPS[k].text, k).toBe(TEXT[k]);
    }
  });

  it('no line reveals whether the caller is a candidate (no "you applied", no slot)', () => {
    for (const k of ALL_KEYS) {
      expect(CALLBACK_CLIPS[k].text.toLowerCase(), k).not.toContain('applied');
      expect(CALLBACK_CLIPS[k].text, k).not.toMatch(/[{}<>$]/);
    }
  });
});

describe('M064 XML: greetings (AC-B8, AC-B10)', () => {
  it('open (Speak): byte-for-byte the §5.2 template with validDigits="19"', () => {
    const xml = buildCallbackGreetingXml('open', ctx());
    expect(xml).toBe(expectedGreeting('open', ctx()));
    expect(xml).toContain('validDigits="19"');
    expect(xml).toContain(`action="${BASE}/${URL_KEY}/digits"`);
    assertWellFormed(xml);
  });

  it('closed (Speak): validDigits="9" and the closed greeting', () => {
    const xml = buildCallbackGreetingXml('closed', ctx());
    expect(xml).toBe(expectedGreeting('closed', ctx()));
    expect(xml).toContain('validDigits="9"');
    expect(xml).not.toContain('validDigits="19"');
    expect(xml).toContain(TEXT.greet_closed);
    expect(xml).not.toContain(TEXT.greet_open);
    assertWellFormed(xml);
  });

  it('limited: exactly <Response><Hangup reason="busy"/></Response>, whatever the audio', () => {
    expect(buildCallbackGreetingXml('limited', ctx())).toBe('<Response><Hangup reason="busy"/></Response>');
    expect(buildCallbackGreetingXml('limited', ctx({ audio: PLAY_ALL }))).toBe(
      '<Response><Hangup reason="busy"/></Response>',
    );
  });

  it('open and closed with every clip usable: <Play> of the audio base + file', () => {
    for (const g of ['open', 'closed'] as const) {
      const c = ctx({ audio: PLAY_ALL });
      const xml = buildCallbackGreetingXml(g, c);
      expect(xml, g).toBe(expectedGreeting(g, c));
      expect(xml, g).not.toContain('<Speak');
      expect(xml, g).toContain(`<Play>${AUDIO_BASE}/${FILE.goodbye}</Play>`);
      assertWellFormed(xml);
    }
  });

  it('each prompt is decided per clip: a missing clip speaks while the others play', () => {
    const onlyGoodbye: CallbackAudio = { usable: (k) => k === 'goodbye' };
    const c = ctx({ audio: onlyGoodbye });
    const xml = buildCallbackGreetingXml('open', c);
    expect(xml).toBe(expectedGreeting('open', c));
    expect(xml).toContain(`<Speak voice="WOMAN" language="en-US">${TEXT.greet_open}</Speak>`);
    expect(xml).toContain(`<Play>${AUDIO_BASE}/${FILE.goodbye}</Play>`);
  });

  it('the goodbye prompt follows the GetDigits (no digit = goodbye, then hang up)', () => {
    const xml = buildCallbackGreetingXml('open', ctx());
    const gdEnd = xml.indexOf('</GetDigits>');
    const goodbye = xml.indexOf(TEXT.goodbye);
    const hangup = xml.indexOf('<Hangup/>');
    expect(gdEnd).toBeGreaterThan(0);
    expect(goodbye).toBeGreaterThan(gdEnd);
    expect(hangup).toBeGreaterThan(goodbye);
  });
});

describe('M064 XML: what is said after a key press', () => {
  for (const s of ['press1', 'optout_done', 'goodbye'] as const) {
    it(`${s}: one prompt then <Hangup/> (Speak and Play)`, () => {
      expect(buildCallbackSayXml(s, ctx())).toBe(
        `<Response><Speak voice="WOMAN" language="en-US">${TEXT[s]}</Speak><Hangup/></Response>`,
      );
      expect(buildCallbackSayXml(s, ctx({ audio: PLAY_ALL }))).toBe(
        `<Response><Play>${AUDIO_BASE}/${FILE[s]}</Play><Hangup/></Response>`,
      );
      assertWellFormed(buildCallbackSayXml(s, ctx()));
    });
  }

  it('confirm9: a GetDigits that accepts every key, then goodbye and hang up', () => {
    const xml = buildCallbackSayXml('confirm9', ctx());
    expect(xml).toBe(expectedSay('confirm9', ctx()));
    expect(xml).toContain('validDigits="0123456789*#"');
    expect(xml).toContain(`action="${BASE}/${URL_KEY}/digits"`);
    assertWellFormed(xml);
    const played = buildCallbackSayXml('confirm9', ctx({ audio: PLAY_ALL }));
    expect(played).toBe(expectedSay('confirm9', ctx({ audio: PLAY_ALL })));
    assertWellFormed(played);
  });

  it('press1 / optout_done / goodbye carry no key and no GetDigits (nothing more to collect)', () => {
    for (const s of ['press1', 'optout_done', 'goodbye'] as const) {
      const xml = buildCallbackSayXml(s, ctx());
      expect(xml, s).not.toContain('GetDigits');
      expect(xml, s).not.toContain(URL_KEY);
    }
  });

  it('CALLBACK_STALE_XML is exactly <Response><Hangup/></Response>', () => {
    expect(CALLBACK_STALE_XML).toBe('<Response><Hangup/></Response>');
    assertWellFormed(CALLBACK_STALE_XML);
  });
});

describe('M064 XML: Speak fallback with no audio base URL (AC-B31)', () => {
  it('with createCallbackAudio({ baseUrl: "" }) every prompt is the exact §5.5 Speak text', () => {
    const audio = createCallbackAudio({
      baseUrl: '',
      fetchImpl: (() => {
        throw new Error('no fetch expected');
      }) as unknown as typeof fetch,
    });
    const c = ctx({ audioBaseUrl: '', audio });
    for (const g of ['open', 'closed'] as const) {
      const xml = buildCallbackGreetingXml(g, c);
      expect(xml, g).toBe(expectedGreeting(g, { ...c, audio: SPEAK_ONLY }));
      expect(xml, g).not.toContain('<Play');
    }
    for (const s of ['press1', 'confirm9', 'optout_done', 'goodbye'] as const) {
      const xml = buildCallbackSayXml(s, c);
      expect(xml, s).toBe(expectedSay(s, { ...c, audio: SPEAK_ONLY }));
      expect(xml, s).toContain(`<Speak voice="WOMAN" language="en-US">${TEXT[s]}</Speak>`);
    }
  });
});

describe('M064 XML: escaping (AC-B32)', () => {
  it('a base URL containing & is escaped in action', () => {
    const c = ctx({ baseUrl: 'https://api.example.test/a&b' });
    const xml = buildCallbackGreetingXml('open', c);
    expect(xml).toContain(`action="https://api.example.test/a&amp;b/${URL_KEY}/digits"`);
    expect(xml).not.toContain('a&b');
    assertWellFormed(xml);
    const confirm = buildCallbackSayXml('confirm9', c);
    expect(confirm).toContain('a&amp;b/');
    expect(confirm).not.toContain('a&b');
    assertWellFormed(confirm);
  });

  it('an audio base URL containing & is escaped in <Play>', () => {
    const c = ctx({ audioBaseUrl: 'https://web.example.test/c&d', audio: PLAY_ALL });
    const xml = buildCallbackGreetingXml('open', c);
    expect(xml).toContain(`<Play>https://web.example.test/c&amp;d/${FILE.greet_open}</Play>`);
    expect(xml).not.toContain('c&d');
    assertWellFormed(xml);
    expect(buildCallbackSayXml('goodbye', c)).toBe(
      `<Response><Play>https://web.example.test/c&amp;d/${FILE.goodbye}</Play><Hangup/></Response>`,
    );
  });

  it('quotes and angle brackets in a URL cannot break out of the attribute or the element', () => {
    const c = ctx({
      baseUrl: 'https://api.example.test/x"><Hangup/><y a="',
      audioBaseUrl: 'https://web.example.test/</Play><Hangup/>',
      audio: PLAY_ALL,
    });
    const xml = buildCallbackGreetingXml('open', c);
    expect(xml).toBe(expectedGreeting('open', c));
    assertWellFormed(xml);
    // Exactly one hang-up element: the injected ones are inert text.
    expect(xml.match(/<Hangup\/>/g)).toHaveLength(1);
    const confirm = buildCallbackSayXml('confirm9', c);
    assertWellFormed(confirm);
    expect(confirm.match(/<Hangup\/>/g)).toHaveLength(1);
  });

  it('every document for every greeting / say / audio state is well-formed', () => {
    const audios: CallbackAudio[] = [SPEAK_ONLY, PLAY_ALL, { usable: (k) => k.startsWith('greet') }];
    for (const audio of audios) {
      for (const g of ['open', 'closed', 'limited'] as const) {
        assertWellFormed(buildCallbackGreetingXml(g, ctx({ audio })));
      }
      for (const s of ['press1', 'confirm9', 'optout_done', 'goodbye'] as const) {
        assertWellFormed(buildCallbackSayXml(s, ctx({ audio })));
      }
    }
  });
});
