/**
 * plivo-callback/inbound-wiring.ts: the real parts behind inbound.ts. The router imports this file only when
 * inbound calls are on (or for the end of a call that was bridged), so with the switch off none of it is
 * even loaded.
 */
import { env } from '../../lib/env.js';
import { createLogger } from '../../lib/logger.js';
import { createPhoneRoomClients, createPhoneRuntimeReader, createPhoneSessionPort } from '../../lib/phone-runtime/index.js';
import { supabase } from '../../lib/supabase.js';
import { createRoomAdmin } from '../livekit-phone-inbound/bridge/clients.js';
import { createInboundRooms } from '../livekit-phone-inbound/bridge/room.js';
import { phoneInboundServer } from '../livekit-phone-inbound/server/index.js';
import type { PhoneInboundConfig } from './config.js';
import { createInboundCalls, type InboundCalls } from './inbound.js';
import { createInboundCallStore } from './inbound-store.js';

export interface InboundWiring {
  readonly calls: InboundCalls;
  /**
   * Loads what the first call would otherwise wait for, and looks at the rooms every `everyMs` for a
   * caller's leg that was left behind (one look at a time). Safe to call twice; never keeps the process alive.
   */
  readonly start: (everyMs: number) => void;
}

export function createInboundWiring(config: PhoneInboundConfig): InboundWiring {
  const logger = createLogger('phone-inbound');
  const note = (code: string): void => logger.info('unknown_event', { error_category: code });
  const step = (name: string, ms: number): void =>
    logger.info('unknown_event', { error_type: 'phone_inbound_step', error_category: name, duration_sec: Math.round(ms) / 1_000 });

  const credentials = { url: env.livekitUrl, apiKey: env.livekitApiKey, apiSecret: env.livekitApiSecret };
  const agentName = config.agentName === '' ? 'phone-inbound' : config.agentName;
  const clients = createPhoneRoomClients(credentials, agentName);
  const missing = async (): Promise<never> => { throw new Error('livekit_not_configured'); };
  const admin = createRoomAdmin(credentials);
  const store = createInboundCallStore(supabase as never);
  const rooms = createInboundRooms({
    sessions: createPhoneSessionPort(createPhoneRuntimeReader(supabase as never)),
    calls: store,
    rooms: clients?.rooms ?? { createRoom: missing, updateRoomMetadata: missing, listParticipants: missing },
    dispatch: clients?.dispatch ?? { createDispatch: missing },
    admin,
    agentName,
    step,
    note,
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  let looking = false;
  return {
    calls: createInboundCalls({ server: phoneInboundServer(), store, rooms, note, step }),
    start(everyMs) {
      if (timer !== undefined) return;
      void admin.warm().catch(() => note('phone_inbound_sdk_load_failed'));
      timer = setInterval(() => {
        if (looking) return;
        looking = true;
        void rooms.sweepLeftLegs().catch(() => note('phone_inbound_orphan_list_failed')).finally(() => { looking = false; });
      }, everyMs);
      timer.unref?.();
    },
  };
}
