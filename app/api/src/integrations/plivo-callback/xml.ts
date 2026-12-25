/**
 * plivo-callback/xml.ts — the Plivo XML of the call-back line (design §5.2).
 *
 * ── NOTHING THE CALLER SENT IS EVER ECHOED ────────────────────────────
 * Every value placed in the XML comes from configuration (the base URL, the
 * path key, the audio base URL) or from the fixed script (§5.5). No request
 * parameter reaches this module: the caller's number, the digits and the call
 * id never appear in a response, so the XML cannot reveal whether a number
 * belongs to a candidate, and one closing line serves every caller.
 *
 * ── EVERY DYNAMIC VALUE IS XML-ESCAPED ────────────────────────────────
 * Configuration is operator-controlled, but a `&` in a URL emitted unescaped
 * is malformed XML that Plivo rejects, hanging up a real call. So every value
 * goes through `xmlEscape` (copied from `plivo-phone/xml.ts`).
 *
 * The responses carry the path key (in the `GetDigits` action URL), so the
 * XML is the response body ONLY: it is never logged.
 */

import { CALLBACK_CLIPS, type CallbackAudio, type CallbackClipKey } from './audio.js';
import type { CallbackGreeting, CallbackSay } from './stores.js';

/** Minimal XML text/attribute escaping. Covers the five predefined entities. */
function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface CallbackXmlContext { readonly baseUrl: string; readonly key: string;
  readonly audioBaseUrl: string; readonly audio: CallbackAudio; }

/** A stale or refused step: answer, then hang up. Carries nothing. */
export const CALLBACK_STALE_XML: string = '<Response><Hangup/></Response>';

/** The rate-limited greeting: reject as busy before anything plays. */
const LIMITED_XML = '<Response><Hangup reason="busy"/></Response>';

/** One prompt: the clip when it is usable, else Plivo's voice with the same words. */
function prompt(key: CallbackClipKey, ctx: CallbackXmlContext): string {
  const clip = CALLBACK_CLIPS[key];
  if (ctx.audioBaseUrl !== '' && ctx.audio.usable(key)) {
    return `<Play>${xmlEscape(`${ctx.audioBaseUrl}/${clip.file}`)}</Play>`;
  }
  return `<Speak voice="WOMAN" language="en-US">${xmlEscape(clip.text)}</Speak>`;
}

/** The `GetDigits` element that posts the key press to `/digits`. */
function getDigits(validDigits: string, inner: string, ctx: CallbackXmlContext): string {
  const action = xmlEscape(`${ctx.baseUrl}/${ctx.key}/digits`);
  return (
    `<GetDigits action="${action}" method="POST" timeout="8" digitTimeout="2" numDigits="1"`
    + ` retries="1" validDigits="${xmlEscape(validDigits)}" redirect="true" log="false">`
    + inner
    + '</GetDigits>'
  );
}

export function buildCallbackGreetingXml(g: CallbackGreeting, ctx: CallbackXmlContext): string {
  if (g === 'open') {
    return `<Response>${getDigits('19', prompt('greet_open', ctx), ctx)}${prompt('goodbye', ctx)}<Hangup/></Response>`;
  }
  if (g === 'closed') {
    return `<Response>${getDigits('9', prompt('greet_closed', ctx), ctx)}${prompt('goodbye', ctx)}<Hangup/></Response>`;
  }
  // 'limited', and anything unexpected: no prompt, no digits.
  return LIMITED_XML;
}

export function buildCallbackSayXml(s: CallbackSay, ctx: CallbackXmlContext): string {
  switch (s) {
    case 'confirm9':
      return `<Response>${getDigits('0123456789*#', prompt('confirm9', ctx), ctx)}${prompt('goodbye', ctx)}<Hangup/></Response>`;
    case 'press1':
      return `<Response>${prompt('press1', ctx)}<Hangup/></Response>`;
    case 'optout_done':
      return `<Response>${prompt('optout_done', ctx)}<Hangup/></Response>`;
    case 'goodbye':
    default:
      return `<Response>${prompt('goodbye', ctx)}<Hangup/></Response>`;
  }
}
