/**
 * livekit-phone-inbound/server/fly.ts: the Fly client of the inbound app, with its own token and limits.
 *
 * The outbound client is a separate instance and is not touched. Every call here ends within
 * FLY_CALL_LIMIT_MS: two tries of 1.5 s, and the time covers the answer's body as well as its headers (the
 * shared client bounds the headers only, so the transport below reads the body before it answers).
 *
 * The second try of a start is for the NEXT caller: the one waiting has 5.5 s in all and never waits here.
 */
import {
  createFlyMachinesClient,
  isFlyMachinesError,
  type FlyTransport,
} from '../../../lib/fly-machines.js';

export const FLY_TRY_TIMEOUT_MS = 1_500;
export const FLY_BACKOFF_MS = 200;
export const FLY_CALL_LIMIT_MS = 2 * FLY_TRY_TIMEOUT_MS + FLY_BACKOFF_MS;
/** So many refusals of our key in a row are an alarm. */
export const FLY_AUTH_ALARM_AFTER = 3;

export interface InboundFlyMachine { readonly id: string; readonly state: string }

export interface InboundFly {
  list(): Promise<InboundFlyMachine[]>;
  state(machineId: string): Promise<string>;
  start(machineId: string): Promise<void>;
  stop(machineId: string): Promise<void>;
  suspend(machineId: string): Promise<void>;
  /** True after three refusals of our key in a row, until a call succeeds. */
  authFailing(): boolean;
}

/** fetch with the body read under the same abort signal. */
export const bodyBoundTransport: FlyTransport = async (req) => {
  const res = await fetch(req.url, { method: req.method, headers: req.headers, signal: req.signal });
  const body = await res.text();
  return { status: res.status, ok: res.ok, headers: res.headers, text: async () => body };
};

/** A stable code for a log line; never the provider's text. */
export function flyErrorCode(err: unknown): string {
  return isFlyMachinesError(err) ? err.code : 'unknown';
}

export function createInboundFly(options: {
  app: string;
  token: string;
  transport?: FlyTransport;
  sleep?: (ms: number) => Promise<void>;
}): InboundFly {
  const client = createFlyMachinesClient({
    token: options.token,
    transport: options.transport ?? bodyBoundTransport,
    timeoutMs: FLY_TRY_TIMEOUT_MS,
    maxAttempts: 2,
    backoffBaseMs: FLY_BACKOFF_MS,
    backoffMaxMs: FLY_BACKOFF_MS,
    // A 429 may ask for half a minute; nothing here waits that long.
    maxRetryAfterMs: 0,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  const { app } = options;
  let refusals = 0;

  async function counted<T>(call: () => Promise<T>): Promise<T> {
    try {
      const result = await call();
      refusals = 0;
      return result;
    } catch (err) {
      if (flyErrorCode(err) === 'auth') refusals += 1;
      throw err;
    }
  }

  return {
    list: () => counted(async () => (await client.listMachines(app)).map((m) => ({ id: m.id, state: m.state }))),
    state: (id) => counted(async () => (await client.getMachine(app, id)).state),
    start: (id) => counted(async () => { await client.startMachine(app, id); }),
    stop: (id) => counted(async () => { await client.stopMachine(app, id); }),
    suspend: (id) => counted(async () => { await client.suspendMachine(app, id); }),
    authFailing: () => refusals >= FLY_AUTH_ALARM_AFTER,
  };
}
