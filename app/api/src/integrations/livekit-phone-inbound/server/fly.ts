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
  type FlyMachinesErrorCode,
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

/** A start Fly answered with a no. `detail` is `<status>:<Fly's words>`, made safe for a log line. */
export class FlyStartRefused extends Error {
  constructor(public readonly code: FlyMachinesErrorCode, public readonly status: number, public readonly detail: string) {
    super(`fly_start_refused_${status}`);
    this.name = 'FlyStartRefused';
  }
}
export function flyRefusal(err: unknown): FlyStartRefused | null {
  return err instanceof FlyStartRefused ? err : null;
}

/** A stable code for a log line; never the provider's text. */
export function flyErrorCode(err: unknown): string {
  return isFlyMachinesError(err) || err instanceof FlyStartRefused ? err.code : 'unknown';
}

/** The logger takes 64 characters of a small alphabet. Ids, addresses and numbers in Fly's text become `x`. */
export function refusalDetail(status: number, body: string): string {
  let text = body;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown } | null;
    const said = parsed?.error ?? parsed?.message;
    if (typeof said === 'string') text = said;
  } catch { /* not JSON: as it is */ }
  const words = text.slice(0, 500).toLowerCase()
    .replace(/\S*[@/\\]\S*/g, 'x')
    .replace(/[a-z0-9]*[0-9][a-z0-9]*/g, 'x')
    .replace(/[^a-z]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${status}:${words || 'no_text'}`.slice(0, 64);
}

export function createInboundFly(options: {
  app: string;
  token: string;
  transport?: FlyTransport;
  sleep?: (ms: number) => Promise<void>;
}): InboundFly {
  const send = options.transport ?? bodyBoundTransport;
  /** Fly's last no to a start. There is never more than one start on the way (starter.ts). */
  let said: string | null = null;
  const transport: FlyTransport = async (req) => {
    const res = await send(req);
    if (!res.ok && req.url.endsWith('/start')) said = await res.text().catch(() => '');
    return res;
  };
  const client = createFlyMachinesClient({
    token: options.token,
    transport,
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
    start: (id) => counted(async () => {
      said = null;
      try {
        await client.startMachine(app, id);
      } catch (err) {
        // Only a no that Fly means: not our key, not a machine that is gone, not an overload.
        if (isFlyMachinesError(err) && err.code === 'invalid_request' && err.httpStatus !== null) {
          throw new FlyStartRefused(err.code, err.httpStatus, refusalDetail(err.httpStatus, said ?? ''));
        }
        throw err;
      }
    }),
    stop: (id) => counted(async () => { await client.stopMachine(app, id); }),
    suspend: (id) => counted(async () => { await client.suspendMachine(app, id); }),
    authFailing: () => refusals >= FLY_AUTH_ALARM_AFTER,
  };
}
