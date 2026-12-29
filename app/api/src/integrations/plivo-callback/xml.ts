/**
 * plivo-callback/xml.ts — the Plivo XML of the call-back line (design §5.2).
 *
 * ── NOTHING THE CALLER SENT IS EVER ECHOED ────────────────────────────
 * Every value placed in the XML comes from configuration (the base URL, the
 * path key, the audio base URL) or from the fixed script (§5.5). No request
 * parameter reaches this module: the caller's number, the digits and the call
 * id never appear in a response, so the XML cannot reveal whether a number
 * belongs to a candidate, and one closing line serves every caller.
 * The bridge XML adds two ids of our own (the session and the attempt) and, only
 * when asked for, the line that was called; each is checked for its exact shape.
 *
 * ── EVERY DYNAMIC VALUE IS XML-ESCAPED ────────────────────────────────
 * Configuration is operator-controlled, but a `&` in a URL emitted unescaped
 * is malformed XML that Plivo rejects, hanging up a real call. So every value
 * goes through `xmlEscape` (copied from `plivo-phone/xml.ts`).
 *
 * The responses carry the path key (in the `GetDigits` action URL), so the
 * XML is the response body ONLY: it is never logged.
 */

import { CALLBACK_CLIPS, INBOUND_CLIPS, RING_CLIP, type CallbackAudio, type CallbackClipKey } from './audio.js';
import { PLIVO_WAITS } from './config.js';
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

/** What the bridge XML is made of. */
export interface InboundBridgeXmlInput {
  readonly baseUrl: string;
  readonly key: string;
  readonly sipUser: string;
  readonly sipPassword: string;
  readonly sipSubdomain: string;
  readonly sessionId: string;
  readonly attemptId: string;
  /** Our own line as the caller id of the bridge leg; null leaves Plivo's default. */
  readonly ourLine: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Puts the caller into the room `phone-<session>`. Null when an id has the wrong shape: a leg into a room
 * nobody waits in is silence, so the caller must hear the recorded message instead.
 */
export function buildInboundBridgeXml(i: InboundBridgeXmlInput): string | null {
  if (!UUID_RE.test(i.sessionId) || !UUID_RE.test(i.attemptId)) return null;
  const line = i.ourLine !== null && /^\+[0-9]{8,15}$/.test(i.ourLine) ? ` callerId="${i.ourLine.slice(1)}"` : '';
  return `<Response><Dial action="${xmlEscape(`${i.baseUrl}/${i.key}/inbound-dial-result${PLIVO_WAITS['inbound-dial-result']}`)}" method="POST"`
    + ` redirect="true" timeout="10" timeLimit="1800"${line}>`
    + `<User sipHeaders="HikuAttempt=${i.attemptId.replace(/-/g, '')}" sipAuthUsername="${xmlEscape(i.sipUser)}"`
    + ` sipAuthPassword="${xmlEscape(i.sipPassword)}">`
    + `sip:phone-${i.sessionId}@${xmlEscape(i.sipSubdomain)}.india.sip.livekit.cloud;transport=tcp</User></Dial></Response>`;
}

/**
 * Ringing at once: without a sign of life the caller's network gives the call up after about five seconds.
 * Then Plivo asks /inbound-go what comes next. Used only while the clip is usable.
 * `answered`: the call is picked up first and rings inside. Otherwise it rings before it is picked up
 * (PreAnswer); on 28 December 2026 a real mobile heard nothing at all in such calls, also after the pick-up.
 */
export function buildInboundRingXml(ctx: CallbackXmlContext, answered: boolean): string {
  const clip = `<Play>${xmlEscape(`${ctx.audioBaseUrl}/${RING_CLIP.file}`)}</Play>`;
  return `<Response>${answered ? clip : `<PreAnswer>${clip}</PreAnswer>`}`
    + `<Redirect method="POST">${xmlEscape(`${ctx.baseUrl}/${ctx.key}/inbound-go${PLIVO_WAITS['inbound-go']}`)}</Redirect></Response>`;
}

/** An unknown caller: the pick-up line, time to answer it, then the approved line. Used only while both clips are usable. */
export function buildUnknownCallerXml(audioBaseUrl: string): string {
  const play = (file: string): string => `<Play>${xmlEscape(`${audioBaseUrl}/${file}`)}</Play>`;
  return `<Response>${play(INBOUND_CLIPS.inbound_pickup.file)}<Wait length="4"/>`
    + `${play(INBOUND_CLIPS.inbound_unknown.file)}<Hangup/></Response>`;
}
