/** livekit-phone-inbound/server: the door to the inbound call server. See types.ts for how to use it. */
import type { PhoneInboundServer } from './types.js';

export type { PhoneInboundServer, TakeOutcome, WaitOutcome } from './types.js';

const OFF: PhoneInboundServer = Object.freeze({
  configured: false,
  take: async () => ({ claimed: false as const, reason: 'off' as const }),
  waitRegistered: async () => 'off' as const,
  release: async () => {},
  pilotDigests: () => [],
});

/** The process's one instance. Never throws; "off" when the settings are missing or bad. */
export function phoneInboundServer(): PhoneInboundServer {
  return OFF;
}
