/** livekit-phone-inbound/server: the door to the inbound call server. See types.ts for how to use it. */
import { inboundServerRuntime } from './runtime.js';
import type { PhoneInboundServer } from './types.js';

export type { PhoneInboundServer, TakeOutcome, WaitOutcome } from './types.js';
export { callerDigest } from './pilot.js';

/** The process's one instance. Never throws; "off" when the settings are missing or bad. */
export function phoneInboundServer(): PhoneInboundServer {
  return inboundServerRuntime().server;
}
