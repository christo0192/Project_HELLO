/**
 * livekit-phone-inbound/server/config.ts: the three settings of the inbound call server.
 *
 *   PHONE_INBOUND_SERVER_APP   the Fly app that answers inbound calls. Unset: there is no such server.
 *   PHONE_INBOUND_FLY_TOKEN    a deploy token for that app only. SECRET. Never the outbound token.
 *   PHONE_INBOUND_SERVER_MODE  `suspend` (default: asleep until a call) or `running` (awake from 08:45 to
 *                              21:00 IST, asleep at night).
 *
 * A bad value never throws and never stops the API: it means no caller gets the server, and /health says
 * which setting is wrong. While the app name is good the sweep still runs, because an awake machine that
 * nobody watches costs money.
 */

export type InboundServerMode = 'suspend' | 'running';
export type InboundSettingsState = 'ok' | 'off' | 'bad_app' | 'no_token' | 'bad_mode';

export interface InboundServerConfig {
  readonly state: InboundSettingsState;
  /** The app the sweep watches; null when unset or bad. */
  readonly app: string | null;
  readonly token: string;
  readonly mode: InboundServerMode;
}

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [
  process.env.PHONE_INBOUND_SERVER_APP,
  process.env.PHONE_INBOUND_FLY_TOKEN,
  process.env.PHONE_INBOUND_SERVER_MODE,
];
void _contractVisibleEnvReads;

/**
 * The name must say `inbound`. The sweep stops machines, so another app's name typed here by mistake (the
 * outbound callers', the interview servers') must never be accepted.
 */
const APP_RE = /^(?=.*inbound)[a-z0-9][a-z0-9-]{1,62}$/;
/** Header-safe: a token with a line break or a space would fail every call in a confusing way. */
const TOKEN_RE = /^[\x21-\x7e]+(?: [\x21-\x7e]+)?$/;

export function loadInboundServerConfig(source: NodeJS.ProcessEnv = process.env): InboundServerConfig {
  const read = (name: string): string => (typeof source[name] === 'string' ? (source[name] as string).trim() : '');
  const app = read('PHONE_INBOUND_SERVER_APP');
  const rawToken = read('PHONE_INBOUND_FLY_TOKEN');
  const rawMode = read('PHONE_INBOUND_SERVER_MODE').toLowerCase();
  const token = TOKEN_RE.test(rawToken) && rawToken !== 'replace_me' ? rawToken : '';
  const mode: InboundServerMode = rawMode === 'running' ? 'running' : 'suspend';
  if (app === '') return { state: 'off', app: null, token: '', mode };
  if (!APP_RE.test(app)) return { state: 'bad_app', app: null, token: '', mode };
  if (token === '') return { state: 'no_token', app, token, mode };
  if (rawMode !== '' && rawMode !== 'suspend' && rawMode !== 'running') return { state: 'bad_mode', app, token, mode };
  return { state: 'ok', app, token, mode };
}

const IST_OFFSET_MS = 330 * 60_000;

/** What the worker and the sweep go by right now: `running` means awake only in and just before calling hours. */
export function inboundModeAt(mode: InboundServerMode, nowMs: number): InboundServerMode {
  if (mode !== 'running') return 'suspend';
  const minute = Math.floor((((nowMs + IST_OFFSET_MS) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
  return minute >= 8 * 60 + 45 && minute < 21 * 60 ? 'running' : 'suspend';
}
